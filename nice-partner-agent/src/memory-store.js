import {DatabaseSync} from 'node:sqlite';
import {randomUUID,randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export class AgentError extends Error {
  constructor(status,code,message) {super(message);this.status=status;this.code=code;}
}
const invalid=message=>new AgentError(400,'InvalidInput',message);
const missing=message=>new AgentError(404,'NotFound',message);
const now=()=>new Date().toISOString();
function textField(value,name,max) {
  if (typeof value!=='string' || !value.trim() || value.length>max || /[\x00-\x1f\x7f]/u.test(value)) throw invalid('请检查'+name+'和长度。');
  return value.trim();
}
function requireFields(data,fields) {
  if (!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).some(k=>!fields.includes(k))) throw invalid('字段不正确。');
}
export function localSecret(path) {
  try {writeFileSync(path,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});}
  catch (err) {if (err.code!=='EEXIST') throw err;}
  const value=readFileSync(path,'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Agent 密钥文件无效。');
  return value;
}
export class MemoryStore {
  constructor(directory) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    const dbFile=join(directory,'agent.sqlite3'), keyFile=join(directory,'memory.key');
    if (existsSync(dbFile) && !existsSync(keyFile)) throw Error('Agent 缺少配套的 memory.key。');
    this.key=Buffer.from(localSecret(keyFile),'hex');
    this.db=new DatabaseSync(dbFile);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS memory_users (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS user_memories (id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES memory_users(id) ON DELETE CASCADE,
        payload TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS memories_by_user ON user_memories(user_id,updated_at);`);
  }
  close() {this.db.close();}
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const result=fn();this.db.exec('COMMIT');return result;}
    catch (err) {this.db.exec('ROLLBACK');throw err;}
  }
  encrypt(id,text) {
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from(id));
    const data=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }
  decrypt(id,encoded) {
    const data=Buffer.from(encoded,'base64'),cipher=createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));
    cipher.setAAD(Buffer.from(id));cipher.setAuthTag(data.subarray(12,28));
    return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8');
  }
  settings(userId) {
    const row=this.db.prepare('SELECT enabled,epoch FROM memory_users WHERE id=?').get(userId);
    return {enabled:!!row?.enabled,epoch:row?.epoch ?? 0};
  }
  personalMemory(userId) {
    const rows=this.db.prepare('SELECT id,payload,updated_at FROM user_memories WHERE user_id=? ORDER BY updated_at DESC,rowid DESC').all(userId);
    return {enabled:this.settings(userId).enabled,items:rows.map(row=>({
      id:row.id,...JSON.parse(this.decrypt('memory/'+userId+'/'+row.id,row.payload)),updatedAt:row.updated_at
    }))};
  }
  setMemoryEnabled(userId,data) {
    requireFields(data,['enabled']);
    if (typeof data.enabled!=='boolean') throw invalid('启用状态须为布尔值。');
    this.db.prepare(`INSERT INTO memory_users(id,enabled,epoch) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,epoch=epoch+1 WHERE enabled<>excluded.enabled`)
      .run(userId,Number(data.enabled),Number(data.enabled));
  }
  saveMemory(userId,data,id=null) {
    requireFields(data,['label','value']);
    const label=textField(data.label,'记忆名称',48).normalize('NFC');
    const value=textField(data.value,'记忆内容',160);
    return this.transaction(()=>{
      const {items}=this.personalMemory(userId);
      const same=items.find(item=>item.label.toLowerCase()===label.toLowerCase());
      const old=id ? items.find(item=>item.id===id) : same;
      if (id && !old) throw missing('记忆不存在。');
      if (id && same && same.id!==id) throw new AgentError(409,'MemoryConflict','这个记忆名称已被使用。');
      if (old?.label===label && old.value===value) return old;
      if (!old && items.length>=32) throw new AgentError(409,'MemoryFull','记忆已满，请先删除一条。');
      const item={id:old?.id ?? randomUUID(),label,value,updatedAt:now()};
      const payload=this.encrypt('memory/'+userId+'/'+item.id,JSON.stringify({label,value}));
      if (old) {
        this.db.prepare('UPDATE user_memories SET payload=?,updated_at=? WHERE user_id=? AND id=?').run(payload,item.updatedAt,userId,item.id);
        this.db.prepare('UPDATE memory_users SET epoch=epoch+1 WHERE id=?').run(userId);
      } else {
        this.db.prepare('INSERT OR IGNORE INTO memory_users(id) VALUES(?)').run(userId);
        this.db.prepare('INSERT INTO user_memories(id,user_id,payload,updated_at) VALUES(?,?,?,?)').run(item.id,userId,payload,item.updatedAt);
      }
      return item;
    });
  }
  deleteMemory(userId,id) {
    this.transaction(()=>{
      if (!this.db.prepare('DELETE FROM user_memories WHERE user_id=? AND id=?').run(userId,id).changes) throw missing('记忆不存在。');
      this.db.prepare('UPDATE memory_users SET epoch=epoch+1 WHERE id=?').run(userId);
    });
  }
}
