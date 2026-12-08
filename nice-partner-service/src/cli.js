import { resolve, join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { isIP } from 'node:net';
import { createService } from './server.js';
import { openStore } from './management.js';
import { certificateHosts, loadTLS } from './tls.js';
import { startAgent } from './agent-process.js';

function lockStateDirectory(directory) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  const lock = new DatabaseSync(join(directory,'.service-lock.sqlite'));
  try {
    // SQLite releases the OS file lock even when this process is killed.
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) {
      throw new Error('另一服务实例正在使用此状态目录。请停止该实例，或指定独立的 --state-dir。');
    }
    throw error;
  }
  return lock;
}

function main() {
  // Keep an existing project database in place. New Windows installations
  // inherit the account's profile permissions for credentials and CA keys.
  const localData = resolve('data');
  const existingLocal = ['management.sqlite3','devices.sqlite3'].some(name => existsSync(join(localData,name)));
  const stateDefault = process.platform === 'win32' && process.env.LOCALAPPDATA && !existingLocal
    ? join(process.env.LOCALAPPDATA,'NicePartner','data') : localData;
  const {values} = parseArgs({ options:{ help:{type:'boolean',short:'h'},bind:{type:'string',default:'0.0.0.0'},
    port:{type:'string',default:'8443'},host:{type:'string',multiple:true,default:[]},'state-dir':{type:'string',default:stateDefault} } });
  if (values.help) {
    console.log('npm start -- [--bind 0.0.0.0] [--port 8443] [--host LAN-DNS-or-IP] [--state-dir data]\n--host 可重复填写；自动加入本机 IPv4 地址、计算机名和 localhost。'); return;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !isIP(values.bind)) throw new Error('请指定有效的监听 IP 地址和端口。');
  const dir = resolve(values['state-dir']);
  const names = [...values.host];
  if (!['0.0.0.0','::'].includes(values.bind)) names.push(values.bind);
  const hosts = certificateHosts(names);
  const lock = lockStateDirectory(dir);
  let store, server, agent;
  try {
    const tls = loadTLS(dir,hosts);
    store = openStore(dir);
    agent=startAgent(dir);
    server = createService({store,tls,agent:agent.client});
  } catch (error) {
    try { agent?.close();store?.close(); } finally { lock.close(); }
    throw error;
  }
  let closed = false;
  const shutdown = (error) => {
    if (closed) return; closed=true;
    if (error) { console.error('无法启动服务：'+(error.code ?? '监听失败')); process.exitCode=1; }
    server.close(()=>{ try {agent.close();store.close();} finally { lock.close(); } });
  };
  server.on('error',shutdown);
  process.once('SIGINT',()=>shutdown()); process.once('SIGTERM',()=>shutdown());
  server.listen(port,values.bind,()=>{
    const display = values.bind === '0.0.0.0' || values.bind === '::' ? 'localhost' : values.bind;
    console.log('管理台 https://' + (isIP(display) === 6 ? '['+display+']' : display) + ':' + port);
    console.log('设备 TLS 主机名及地址 '+hosts.join(', '));
    console.log('管理员密码文件 '+join(dir,'admin-password.txt')+'\n设备 CA '+join(dir,'ca.pem'));
  });
}

try { main(); } catch (error) { console.error('启动失败：'+error.message); process.exitCode=1; }
