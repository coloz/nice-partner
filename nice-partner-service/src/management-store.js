import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

export class ManagementError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (message) => new ManagementError(400, 'InvalidInput', message);
const missing = (message) => new ManagementError(404, 'NotFound', message);
const opaque = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const derivePassword = promisify(scrypt);
const scryptOptions = {N:32768,r:8,p:1,maxmem:64*1024*1024};
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,47}$/i;

const ttsStandard = ['alloy','ash','coral','echo','fable','nova','onyx','sage','shimmer'];
const ttsMini = [...ttsStandard,'ballad','verse','marin','cedar'];
const realtimeVoices = ['alloy','ash','ballad','coral','echo','sage','shimmer','verse','marin','cedar'];
function profileVoices(profile) {
  if (profile.provider === 'openai') {
    if (profile.mode === 'realtime' && /^(?:gpt-realtime|gpt-4o(?:-mini)?-realtime)(?:-|$)/.test(profile.realtimeModel)) return realtimeVoices;
    if (profile.mode === 'live' && /^gpt-4o-mini-tts(?:-\d{4}-\d{2}-\d{2})?$/.test(profile.ttsModel)) return ttsMini;
    if (profile.mode === 'live' && ['tts-1','tts-1-hd'].includes(profile.ttsModel)) return ttsStandard;
  }
  return [profile.voice];
}

function requireFields(data, allowed) {
  if (!Object.keys(data).length || Object.keys(data).some(k=>!allowed.includes(k))) throw invalid('配置包含不支持的字段。');
}

function roleText(value) {
  if (typeof value !== 'string' || [...value].length>1200 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw invalid('角色提示词最多 1200 个字符，可使用换行。');
  return value.replace(/\r\n?/g,'\n').trim();
}

export const providers = [
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', modes: ['live', 'realtime'],
    asrModel: 'gpt-4o-mini-transcribe', chatModel: 'gpt-4o-mini', ttsModel: 'gpt-4o-mini-tts',
    realtimeModel: 'gpt-realtime', voice: 'alloy', requiresSecret: true },
  { id: 'compatible', name: 'OpenAI 兼容服务', baseUrl: '', modes: ['live'],
    asrModel: 'whisper-1', chatModel: 'gpt-4o-mini', ttsModel: 'tts-1',
    realtimeModel: '', voice: 'alloy', requiresSecret: false },
];

const inputLanguages = ['zh','en','ja','ko','es','fr','de','it','pt','ru','ar','hi','id','ms','vi','th','tr','nl','pl','sv','uk','he','da','fi','el','ro'];
function inputLanguage(value) {
  if (value === null || value === 'auto') return null;
  if (typeof value !== 'string' || !inputLanguages.includes(value.toLowerCase())) throw invalid('请选择列表中的输入语言或自动识别。');
  return value.toLowerCase();
}

function textField(value, field, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw invalid(`请填写有效的${field}。`);
  }
  return value.trim();
}

function enabledFlag(value) {
  if (typeof value !== 'boolean') throw invalid('启用状态须为布尔值。');
  return Number(value);
}

function secureFile(file, generate) {
  if (!existsSync(file)) {
    try { writeFileSync(file, generate() + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const value = readFileSync(file, 'utf8').trim();
  if (value.length < 24) throw new Error(`凭证文件无效：${file}`);
  return value;
}

function normalizedBase(value, provider) {
  const raw = textField(value, '服务地址', 2048);
  let url;
  try { url = new URL(raw); } catch { throw invalid('服务地址须为有效的绝对 URL。'); }
  const name = url.hostname.toLowerCase();
  const local = /^[^.:\[\]]+$/.test(name) || name.endsWith('.local')
    || (isIP(name) === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(name))
    || name === '[::1]' || /^\[(fc|fd|fe[89ab])/.test(name);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw invalid('请使用 HTTPS 服务地址，局域网服务也可使用 HTTP。');
  }
  const normalized = url.href.replace(/\/+$/, '');
  if (provider === 'openai' && normalized !== providers[0].baseUrl) {
    throw invalid('自托管或第三方服务请选择 OpenAI 兼容服务。');
  }
  return normalized;
}

const keyColumns = 'id,name,provider,base_url AS baseUrl,mode,asr_model AS asrModel,input_language AS inputLanguage,chat_model AS chatModel,tts_model AS ttsModel,voice,realtime_model AS realtimeModel,enabled,secret IS NOT NULL AS hasSecret,tested_at AS testedAt,test_ok AS testOk,created_at AS createdAt,pool_id AS poolId,priority,weight,max_concurrent AS maxConcurrent,successes,failures,cancellations,cooldown_until AS cooldownUntil,quota_blocked AS quotaBlocked,last_failure AS lastFailure,last_failure_at AS lastFailureAt';
const deviceColumns = 'id,name,key_id AS keyId,pool_id AS poolId,owner_id AS ownerId,mode,enabled,last_seen AS lastSeen,created_at AS createdAt';
const userColumns = 'id,username,display_name AS displayName,enabled,created_at AS createdAt';
const accountView = row=>({...row,enabled:!!row.enabled});
const poolColumns = 'id,name,policy,cooldown_seconds AS cooldownSeconds,created_at AS createdAt';
const publicKey = (row) => ({ ...row, enabled: !!row.enabled, hasSecret: !!row.hasSecret, quotaBlocked: !!row.quotaBlocked, testOk: row.testOk == null ? null : !!row.testOk });

function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${name}须为 ${min} 至 ${max} 的整数。`);
  return value;
}

// Older installations created these three tables before routing pools were introduced.
function upgradeColumns(db, table, definitions) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  for (const definition of definitions) {
    if (!existing.has(definition.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

const knownCodes = new Set(['InputTooLong','InputTimeout','UpstreamTimeout','OutputOverrun','ReplyTooLong',
  'UpstreamError','InputOverrun','InvalidAudio','NoSpeech','RateLimited','ProviderUnavailable',
  'ProviderAuthenticationFailed','ProviderPermissionDenied','QuotaExhausted',
  'UpstreamRateLimited','ProfileUnavailable','PoolUnavailable','KeyBusy','DeviceDisabled','Unauthorized',
  'ConnectionClosed','InvalidState','InvalidPacket','UnsupportedCodec','Cancelled','Interrupted',
  'SessionClosed','DeviceDisconnected','InternalError','ClientDisconnected','PlaybackTimeout']);
const safeCode = value => value ? (knownCodes.has(value) ? value : 'OtherError') : null;
const inputErrors = new Set(['InputTooLong','InputTimeout','NoSpeech','InvalidAudio','OutputOverrun',
  'InvalidPacket','UnsupportedCodec','DeviceDisconnected','DeviceDisabled','PlaybackTimeout']);
const oneOf = (value, choices) => choices.includes(value) ? value : null;
const metric = value => Number.isFinite(value) && value >= 0 ? Math.min(86_400_000,Math.round(value)) : null;
const recordId = value => value === 'starter' || (typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) ? value : null;
function percentile95(turns, field) {
  const samples = turns.map(turn => turn[field]).filter(value => value !== null).sort((a,b) => a-b);
  return samples.length ? samples[Math.ceil(samples.length * 0.95) - 1] : null;
}

class Store extends EventEmitter {
  constructor(directory) {
    super();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'management.sqlite3');
    const masterFile = join(directory, 'master.key');
    if (existsSync(file) && !existsSync(masterFile)) throw new Error('管理数据库缺少配套的 master.key。请从同一备份还原。');
    this.master = Buffer.from(secureFile(masterFile, () => randomBytes(32).toString('hex')), 'hex');
    if (this.master.length !== 32) throw new Error('master.key 无效。');
    this.adminHash = Buffer.from(hash(secureFile(join(directory, 'admin-password.txt'), opaque)), 'hex');
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, base_url TEXT NOT NULL,
        mode TEXT NOT NULL, asr_model TEXT NOT NULL, chat_model TEXT NOT NULL, tts_model TEXT NOT NULL,
        realtime_model TEXT NOT NULL, voice TEXT NOT NULL, secret TEXT, enabled INTEGER NOT NULL,
        created_at TEXT NOT NULL, tested_at TEXT, test_ok INTEGER, version INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS config (
        id INTEGER PRIMARY KEY CHECK(id=1), default_key TEXT REFERENCES profiles(id) ON DELETE SET NULL,
        initialized INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO config(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS user_accounts (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        password_salt BLOB NOT NULL,password_hash BLOB NOT NULL,session_version INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS managed_devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL, key_id TEXT REFERENCES profiles(id), mode TEXT NOT NULL,
        created_at TEXT NOT NULL, last_seen TEXT);
      CREATE TABLE IF NOT EXISTS pair_claims (
        device_id TEXT PRIMARY KEY REFERENCES managed_devices(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pools (
        id TEXT PRIMARY KEY,name TEXT NOT NULL,policy TEXT NOT NULL,cooldown_seconds INTEGER NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,deviceId TEXT,keyId TEXT,poolId TEXT,
        route TEXT,mode TEXT,outcome TEXT NOT NULL,code TEXT,stage TEXT,durationMs INTEGER,
        firstAudioMs INTEGER,asrMs INTEGER,chatMs INTEGER,ttsMs INTEGER);
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,action TEXT NOT NULL,resource TEXT NOT NULL,id TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS trim_turns AFTER INSERT ON turns BEGIN
        DELETE FROM turns WHERE seq <= NEW.seq - 500; END;
      CREATE TRIGGER IF NOT EXISTS trim_audit AFTER INSERT ON audit BEGIN
        DELETE FROM audit WHERE seq <= NEW.seq - 500; END;
    `);
    this.transaction(() => {
      upgradeColumns(this.db, 'profiles', ['pool_id TEXT REFERENCES pools(id)', 'priority INTEGER NOT NULL DEFAULT 50',
        'weight INTEGER NOT NULL DEFAULT 1', 'successes INTEGER NOT NULL DEFAULT 0', 'failures INTEGER NOT NULL DEFAULT 0',
        'cancellations INTEGER NOT NULL DEFAULT 0', 'cooldown_until TEXT', 'last_failure TEXT', 'last_failure_at TEXT',
        'max_concurrent INTEGER NOT NULL DEFAULT 0','quota_blocked INTEGER NOT NULL DEFAULT 0',
        'health_generation INTEGER NOT NULL DEFAULT 0','input_language TEXT']);
      upgradeColumns(this.db, 'managed_devices', ['pool_id TEXT REFERENCES pools(id)','owner_id TEXT REFERENCES user_accounts(id)',
        "role_prompt TEXT NOT NULL DEFAULT ''",'voice_override TEXT','persona_revision INTEGER NOT NULL DEFAULT 0']);
      this.db.exec('CREATE INDEX IF NOT EXISTS devices_by_owner ON managed_devices(owner_id)');
      upgradeColumns(this.db, 'config', ['default_pool TEXT REFERENCES pools(id) ON DELETE SET NULL']);
      upgradeColumns(this.db, 'turns', ['previousKeyId TEXT','retryCode TEXT','playbackLeadMs INTEGER',
        'txFrames INTEGER','maxTxGapMs INTEGER','txGapsOver100Ms INTEGER','maxPcmWaitMs INTEGER','ttsRequests INTEGER']);
      if (this.db.prepare('SELECT initialized FROM config').get().initialized) return;
      const token = secureFile(join(directory, 'device-token.txt'), opaque);
      this.insertDevice('starter', '起步设备', hash(token), null, 'inherit', 1);
      const old = join(directory, 'devices.sqlite3');
      if (existsSync(old)) {
        const legacy = new DatabaseSync(old, { readOnly: true });
        try {
          for (const row of legacy.prepare('SELECT name,token_hash FROM devices').all()) {
            if (row.name !== 'starter' && /^[a-f0-9]{64}$/i.test(row.token_hash)) {
              this.insertDevice(randomUUID(), row.name, row.token_hash, null, 'inherit', 1);
            }
          }
        } finally { legacy.close(); }
      }
      this.db.exec('UPDATE config SET initialized=1');
    });
    this.connections = new Map();
    this.lastSeenWrites = new Map();
    this.sessions = new Map();
    this.failedLogins = new Map();
    this.userSessions = new Map();
    this.userLoginAttempts = new Map();
    this.userLoginPending = 0;
    this.inFlight = new Map();
    this.leases = new Map();
    this.credits = new Map();
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  close() { this.removeAllListeners(); this.sessions.clear(); this.userSessions.clear(); this.connections.clear(); this.db.close(); }
  auditChange(action,resource,id) {
    this.db.prepare('INSERT INTO audit(at,action,resource,id) VALUES (?,?,?,?)').run(now(),action,resource,id);
  }
  audit() {
    return {limit:500,events:this.db.prepare('SELECT at,action,resource,id FROM audit ORDER BY seq DESC').all()};
  }
  validPassword(value) {
    return typeof value === 'string' && value.length <= 512 &&
      timingSafeEqual(this.adminHash, Buffer.from(hash(value), 'hex'));
  }
  encrypt(id, secret) {
    if (!secret) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.master, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }
  decrypt(id, encoded) {
    if (!encoded) return '';
    const bytes = Buffer.from(encoded, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.master, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  }
  deviceView(row) { return { ...row, enabled: !!row.enabled, online: (this.connections.get(row.id) || 0) > 0 }; }
  keyView(row) { return {...publicKey(row),inFlight:this.inFlight.get(row.id) || 0}; }
  state() {
    const config = this.db.prepare('SELECT default_key AS defaultKeyId,default_pool AS defaultPoolId FROM config').get();
    return {
      users:this.db.prepare(`SELECT ${userColumns} FROM user_accounts ORDER BY username`).all().map(accountView),
      devices: this.db.prepare(`SELECT ${deviceColumns} FROM managed_devices ORDER BY created_at,id`).all().map(row => this.deviceView(row)),
      keys: this.db.prepare(`SELECT ${keyColumns} FROM profiles ORDER BY created_at,id`).all().map(row => this.keyView(row)),
      pools: this.db.prepare(`SELECT ${poolColumns} FROM pools ORDER BY created_at,id`).all(),
      ...config, providers, inputLanguages,
    };
  }
  getKey(id) {
    const row = this.db.prepare(`SELECT ${keyColumns} FROM profiles WHERE id=?`).get(id);
    if (!row) throw missing('此密钥配置已移除。');
    return this.keyView(row);
  }
  saveKey(id, data) {
    return this.transaction(() => {
      const previous = id ? this.getKey(id) : null;
      const provider = data.provider ?? previous?.provider ?? 'openai';
      const preset = providers.find(p => p.id === provider);
      if (!preset) throw invalid('请选择已支持的服务类型。');
      const sameProvider = previous?.provider === provider;
      const name = textField(data.name ?? previous?.name ?? preset.name, '名称', 80);
      const mode = data.mode ?? (sameProvider ? previous.mode : 'live');
      if (!preset.modes.includes(mode)) throw invalid('此服务类型不支持所选模式。');
      const base = normalizedBase(data.baseUrl ?? (sameProvider ? previous.baseUrl : preset.baseUrl), provider);
      const enabled = enabledFlag(data.enabled ?? previous?.enabled ?? true);
      const poolId = data.poolId === undefined ? previous?.poolId ?? null : data.poolId;
      if (poolId !== null) this.getPool(poolId);
      const priority = integer(data.priority ?? previous?.priority ?? 50,0,100,'优先级');
      const weight = integer(data.weight ?? previous?.weight ?? 1,1,100,'权重');
      const maxConcurrent = integer(data.maxConcurrent ?? previous?.maxConcurrent ?? 0,0,256,'并发上限');
      const profileId = id || randomUUID();
      let secret = previous ? this.db.prepare('SELECT secret FROM profiles WHERE id=?').get(id).secret : null;
      if (data.secret !== undefined) {
        if (typeof data.secret !== 'string' || data.secret.length > 8192 || /[\x00-\x1f\x7f]/.test(data.secret)) throw invalid('密钥格式无效。');
        secret = this.encrypt(profileId, data.secret.trim());
      } else if (previous && secret && new URL(previous.baseUrl).origin !== new URL(base).origin) {
        throw invalid('服务主机已改变，请为新地址重新填写密钥。');
      }
      if (preset.requiresSecret && !secret) throw invalid('请填写此服务的 API Key。');
      const model = (field) => textField(data[field] ?? (sameProvider ? previous[field] : preset[field]), field, 160);
      const language = data.inputLanguage === undefined ? previous?.inputLanguage ?? null : inputLanguage(data.inputLanguage);
      const realtime = preset.modes.includes('realtime') ? model('realtimeModel') : '';
      const values = [name, provider, base, mode, model('asrModel'), model('chatModel'), model('ttsModel'), realtime, model('voice'), secret, enabled];
      if (previous) {
        this.db.prepare('UPDATE profiles SET name=?,provider=?,base_url=?,mode=?,asr_model=?,chat_model=?,tts_model=?,realtime_model=?,voice=?,secret=?,enabled=?,tested_at=NULL,test_ok=NULL,version=version+1 WHERE id=?')
          .run(...values, profileId);
      } else {
        this.db.prepare('INSERT INTO profiles(name,provider,base_url,mode,asr_model,chat_model,tts_model,realtime_model,voice,secret,enabled,id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(...values, profileId, now());
      }
      this.db.prepare('UPDATE profiles SET pool_id=?,priority=?,weight=?,max_concurrent=?,input_language=? WHERE id=?').run(poolId,priority,weight,maxConcurrent,language,profileId);
      if (data.secret !== undefined || previous?.baseUrl !== base) {
        this.db.prepare('UPDATE profiles SET cooldown_until=NULL,quota_blocked=0,health_generation=health_generation+1 WHERE id=?').run(profileId);
      }
      if (enabled) this.db.prepare('UPDATE config SET default_key=? WHERE default_key IS NULL AND default_pool IS NULL').run(profileId);
      this.credits.delete(profileId);
      this.auditChange(previous ? 'update' : 'create','key',profileId);
      return this.getKey(profileId);
    });
  }
  resumeQuota(id) {
    return this.transaction(() => {
      const key = this.getKey(id);
      if (!key.quotaBlocked) return key;
      this.db.prepare('UPDATE profiles SET quota_blocked=0,cooldown_until=NULL,health_generation=health_generation+1 WHERE id=?').run(id);
      this.auditChange('resume-quota','key',id);
      return this.getKey(id);
    });
  }
  defaultKey(id) {
    this.transaction(() => {
      if (!this.getKey(id).enabled) throw invalid('请先启用这项配置。');
      this.db.prepare('UPDATE config SET default_key=?,default_pool=NULL').run(id);
      this.auditChange('default','key',id);
    });
  }
  deleteKey(id) {
    this.transaction(() => {
      this.getKey(id);
      if (this.db.prepare('SELECT id FROM managed_devices WHERE key_id=? LIMIT 1').get(id)) {
        throw new ManagementError(409, 'KeyInUse', '设备正在使用此配置，请先为设备选择其他密钥或恢复默认配置。');
      }
      this.db.prepare('DELETE FROM profiles WHERE id=?').run(id);
      this.credits.delete(id);
      this.auditChange('delete','key',id);
    });
  }
  getPool(id) {
    if (typeof id !== 'string') throw invalid('密钥池标识无效。');
    const row = this.db.prepare(`SELECT ${poolColumns} FROM pools WHERE id=?`).get(id);
    if (!row) throw missing('此密钥池已移除。');
    return row;
  }
  savePool(id, data) {
    const previous = id ? this.getPool(id) : null;
    const name = textField(data.name ?? previous?.name, '密钥池名称',80);
    const policy = data.policy ?? previous?.policy ?? 'least-inflight';
    if (!['least-inflight','weighted'].includes(policy)) throw invalid('密钥池调度策略无效。');
    const cooldown = integer(data.cooldownSeconds ?? previous?.cooldownSeconds ?? 30,1,3600,'冷却秒数');
    const poolId = id ?? randomUUID();
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO pools(id,name,policy,cooldown_seconds,created_at) VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,policy=excluded.policy,cooldown_seconds=excluded.cooldown_seconds`)
        .run(poolId,name,policy,cooldown,now());
      this.auditChange(previous ? 'update':'create','pool',poolId);
      return this.getPool(poolId);
    });
  }
  defaultPool(id) {
    this.transaction(() => {
      this.getPool(id);
      this.db.prepare('UPDATE config SET default_pool=?,default_key=NULL').run(id);
      this.auditChange('default','pool',id);
    });
  }
  deletePool(id) {
    this.transaction(() => {
      this.getPool(id);
      if (this.db.prepare('SELECT 1 FROM managed_devices WHERE pool_id=? UNION ALL SELECT 1 FROM profiles WHERE pool_id=? LIMIT 1').get(id,id)) {
        throw new ManagementError(409,'PoolInUse','请先移出池内的密钥，并为使用此池的设备重新选择配置。');
      }
      this.db.prepare('DELETE FROM pools WHERE id=?').run(id);
      this.auditChange('delete','pool',id);
    });
  }
  getDevice(id) {
    const row = this.db.prepare(`SELECT ${deviceColumns} FROM managed_devices WHERE id=?`).get(id);
    if (!row) throw missing('此设备已移除。');
    return this.deviceView(row);
  }
  getUser(id) {
    const row = this.db.prepare(`SELECT ${userColumns} FROM user_accounts WHERE id=?`).get(id);
    if (!row) throw missing('用户不存在。');
    return accountView(row);
  }
  async saveUser(id,data) {
    requireFields(data,id ? ['displayName','password','enabled'] : ['username','displayName','password','enabled']);
    let username, salt, passwordHash;
    if (!id) {
      if (typeof data.username !== 'string' || !usernamePattern.test(data.username)) throw invalid('用户名须为 3 至 48 个字母、数字、点、下划线或连字符，以字母或数字开头。');
      username = data.username.toLowerCase();
    }
    if (!id || data.password !== undefined) {
      if (typeof data.password !== 'string' || [...data.password].length<12 || [...data.password].length>128 || !data.password.trim()) throw invalid('密码须为 12 至 128 个字符。');
      salt = randomBytes(16);
      passwordHash = await derivePassword(data.password,salt,32,scryptOptions);
    }
    return this.transaction(()=>{
      const previous = id ? this.getUser(id) : null;
      const displayName = textField(data.displayName === undefined ? previous?.displayName ?? username : data.displayName,'显示名称',80);
      const enabled = enabledFlag(data.enabled === undefined ? previous?.enabled ?? true : data.enabled);
      const userId = id ?? randomUUID();
      if (previous) {
        const revoke = !!passwordHash || previous.enabled !== !!enabled;
        this.db.prepare(`UPDATE user_accounts SET display_name=?,enabled=?,password_hash=COALESCE(?,password_hash),
          password_salt=COALESCE(?,password_salt),session_version=session_version+? WHERE id=?`)
          .run(displayName,enabled,passwordHash ?? null,salt ?? null,Number(revoke),userId);
      } else {
        if (this.db.prepare('SELECT 1 FROM user_accounts WHERE username=?').get(username)) throw new ManagementError(409,'UsernameInUse','用户名已被使用。');
        this.db.prepare('INSERT INTO user_accounts(id,username,display_name,enabled,password_salt,password_hash,created_at) VALUES(?,?,?,?,?,?,?)')
          .run(userId,username,displayName,enabled,salt,passwordHash,now());
      }
      this.auditChange(id ? 'update' : 'create','user',userId);
      return this.getUser(userId);
    });
  }
  sessionUser(id,version) {
    return this.db.prepare('SELECT id,username,display_name AS displayName FROM user_accounts WHERE id=? AND enabled=1 AND session_version=?').get(id,version) ?? null;
  }
  async verifyUser(username,password) {
    if (typeof username !== 'string' || !usernamePattern.test(username) || typeof password !== 'string' || !password || password.length>256) return null;
    const row = this.db.prepare('SELECT id,password_salt,password_hash,session_version FROM user_accounts WHERE username=?').get(username.toLowerCase());
    // Unknown and disabled accounts incur the same KDF as known accounts.
    const derived = await derivePassword(password,row?.password_salt ?? Buffer.alloc(16),32,scryptOptions);
    if (!row || !timingSafeEqual(derived,row.password_hash)) return null;
    const user = this.sessionUser(row.id,row.session_version);
    return user ? {user,version:row.session_version} : null;
  }
  devicePreferences(id) {
    const row=this.db.prepare('SELECT owner_id AS ownerId,role_prompt AS rolePrompt,voice_override AS voice,persona_revision AS personaRevision FROM managed_devices WHERE id=?').get(id);
    if (!row) throw missing('设备不存在。');
    return row;
  }
  agentOwner(deviceId) {
    return this.db.prepare(`SELECT d.owner_id AS userId,d.persona_revision AS revision
      FROM managed_devices d JOIN user_accounts u ON u.id=d.owner_id
      WHERE d.id=? AND d.enabled=1 AND u.enabled=1`).get(deviceId);
  }
  voiceOptions(device) {
    if (device.mode === 'fixture') return [];
    const defaults=this.db.prepare('SELECT default_key,default_pool FROM config').get();
    const poolId=device.keyId ? null : device.poolId ?? defaults.default_pool;
    const id=device.keyId ?? defaults.default_key;
    const columns='provider,mode,voice,tts_model AS ttsModel,realtime_model AS realtimeModel';
    const profiles = poolId ? this.db.prepare(`SELECT ${columns} FROM profiles WHERE pool_id=? AND enabled=1 ORDER BY id`).all(poolId) :
      id ? this.db.prepare(`SELECT ${columns} FROM profiles WHERE id=? AND enabled=1`).all(id) : [];
    if (!profiles.length) return [];
    const choices=profiles.map(profileVoices);
    return choices[0].filter(voice=>choices.every(options=>options.includes(voice)));
  }
  personalDevice(row) {
    const {id,name,enabled,lastSeen,rolePrompt,voice} = row;
    const voiceOptions = this.voiceOptions(row);
    return {id,name,enabled:!!enabled,lastSeen,online:(this.connections.get(id) ?? 0)>0,rolePrompt,
      voice:voiceOptions.includes(voice) ? voice : null,voiceOptions};
  }
  userState(user) {
    const rows=this.db.prepare(`SELECT ${deviceColumns},role_prompt AS rolePrompt,voice_override AS voice FROM managed_devices WHERE owner_id=? ORDER BY created_at,id`).all(user.id);
    return {user,devices:rows.map(row=>this.personalDevice(row))};
  }
  savePersonalDevice(userId,id,data) {
    return this.transaction(()=>{
      const row=this.db.prepare(`SELECT ${deviceColumns},role_prompt AS rolePrompt,voice_override AS voice FROM managed_devices WHERE id=? AND owner_id=?`).get(id,userId);
      if (!row) throw missing('设备不存在。');
      requireFields(data,['rolePrompt','voice']);
      const prompt=data.rolePrompt === undefined ? row.rolePrompt : roleText(data.rolePrompt);
      const voice=data.voice === undefined ? row.voice : data.voice;
      if (data.voice !== undefined && voice !== null && !this.voiceOptions(row).includes(voice)) throw invalid('此设备当前的语音服务不支持所选音色。');
      this.db.prepare('UPDATE managed_devices SET role_prompt=?,voice_override=?,persona_revision=persona_revision+? WHERE id=? AND owner_id=?')
        .run(prompt,voice,Number(prompt !== row.rolePrompt),id,userId);
      this.auditChange('preferences','device',id);
      return this.personalDevice({...row,rolePrompt:prompt,voice});
    });
  }
  insertDevice(id, name, tokenHash, keyId, mode, enabled) {
    this.db.prepare('INSERT INTO managed_devices(id,name,token_hash,enabled,key_id,mode,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, name, tokenHash, enabled, keyId, mode, now());
  }
  saveDevice(id, data) {
    let ownershipChanged=false;
    const result=this.transaction(() => {
      const prev = id ? this.getDevice(id) : null;
      const name = textField(data.name ?? prev?.name, '设备名称', 80);
      const mode = data.mode ?? prev?.mode ?? 'inherit';
      if (!['inherit','fixture'].includes(mode)) throw invalid('设备模式无效。');
      if (data.keyId != null && data.poolId != null) throw invalid('每台设备只能同时选择一项密钥或密钥池。');
      const keyId = data.poolId != null ? null : data.keyId === undefined ? prev?.keyId ?? null : data.keyId;
      const poolId = data.keyId != null ? null : data.poolId === undefined ? prev?.poolId ?? null : data.poolId;
      if (poolId !== null) this.getPool(poolId);
      if (keyId !== null) {
        if (typeof keyId !== 'string') throw invalid('密钥标识无效。');
        if (!this.getKey(keyId).enabled && keyId !== prev?.keyId) throw invalid('所选密钥已停用。');
      }
      const enabled = enabledFlag(data.enabled ?? prev?.enabled ?? true);
      const ownerId = data.ownerId === undefined ? prev?.ownerId ?? null : data.ownerId;
      if (ownerId !== null) {
        if (typeof ownerId !== 'string') throw invalid('用户标识无效。');
        this.getUser(ownerId);
      }
      if (prev) {
        this.db.prepare('UPDATE managed_devices SET name=?,key_id=?,pool_id=?,mode=?,enabled=? WHERE id=?').run(name,keyId,poolId,mode,enabled,id);
        if (prev.ownerId !== ownerId) {
          ownershipChanged=true;
          this.db.prepare("UPDATE managed_devices SET owner_id=?,role_prompt='',voice_override=NULL,persona_revision=persona_revision+1 WHERE id=?").run(ownerId,id);
          this.db.prepare('DELETE FROM pair_claims WHERE device_id=?').run(id);
        }
        if (!enabled) this.db.prepare('DELETE FROM pair_claims WHERE device_id=?').run(id);
        this.auditChange('update','device',id);
        return {device: this.getDevice(id)};
      }
      const deviceId = randomUUID(), token = opaque();
      this.insertDevice(deviceId, name, hash(token), keyId, mode, enabled);
      this.db.prepare('UPDATE managed_devices SET pool_id=?,owner_id=? WHERE id=?').run(poolId,ownerId,deviceId);
      this.auditChange('create','device',deviceId);
      return {device: this.getDevice(deviceId), token};
    });
    if (ownershipChanged) this.emit('device-owner-changed',id);
    return result;
  }
  rotate(id) {
    return this.transaction(() => {
      const device = this.getDevice(id), token = this.replaceToken(id);
      this.auditChange('rotate','device',id);
      return {device,token};
    });
  }
  deleteDevice(id) {
    this.transaction(() => {
      if (!this.db.prepare('DELETE FROM managed_devices WHERE id=?').run(id).changes) throw missing('此设备已移除。');
      this.auditChange('delete','device',id);
      this.connections.delete(id);
      this.lastSeenWrites.delete(id);
    });
  }
  pair(id) {
    return this.transaction(() => {
      if (!this.getDevice(id).enabled) throw invalid('请先启用此设备。');
      const code = randomBytes(18).toString('base64url'), expires = Date.now() + 300000;
      this.db.prepare('INSERT OR REPLACE INTO pair_claims(device_id,code_hash,expires) VALUES(?,?,?)').run(id,hash(code),expires);
      this.auditChange('pair','device',id);
      return {code,expiresAt: new Date(expires).toISOString()};
    });
  }
  claim(code) {
    if (typeof code !== 'string' || code.length > 256) throw invalid('配对码格式无效。');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT device_id FROM pair_claims WHERE code_hash=? AND expires>?').get(hash(code),Date.now());
      if (!row) throw new ManagementError(403, 'InvalidClaim', '配对码无效或已过期。');
      if (!this.getDevice(row.device_id).enabled) throw new ManagementError(403,'DeviceDisabled','设备已停用。');
      const token = this.replaceToken(row.device_id);
      this.auditChange('claim','device',row.device_id);
      return {device_id: row.device_id, token};
    });
  }
  replaceToken(id) {
    const token = opaque();
    this.db.prepare('UPDATE managed_devices SET token_hash=? WHERE id=?').run(hash(token),id);
    this.db.prepare('DELETE FROM pair_claims WHERE device_id=?').run(id);
    return token;
  }
  authenticateDevice(token) {
    if (typeof token !== 'string' || token.length > 512) return null;
    token = token.replace(/^Bearer /i, '');
    if (!token) return null;
    const row = this.db.prepare(`SELECT ${deviceColumns} FROM managed_devices WHERE token_hash=? AND enabled=1`).get(hash(token));
    return row ? this.deviceView(row) : null;
  }
  deviceConnected(id) {
    this.connections.set(id, (this.connections.get(id) || 0) + 1);
    this.lastSeenWrites.set(id,Date.now());
    this.db.prepare('UPDATE managed_devices SET last_seen=? WHERE id=?').run(now(),id);
  }
  deviceSeen(id) {
    const timestamp = Date.now();
    if (!this.connections.has(id) || timestamp - (this.lastSeenWrites.get(id) ?? 0) < 60_000) return;
    this.db.prepare('UPDATE managed_devices SET last_seen=? WHERE id=?').run(new Date(timestamp).toISOString(),id);
    this.lastSeenWrites.set(id,timestamp);
  }
  deviceDisconnected(id) {
    const left = (this.connections.get(id) || 0) - 1;
    if (left > 0) {
      this.connections.set(id, left);
      this.lastSeenWrites.set(id,Date.now());
    } else {
      this.connections.delete(id);
      this.lastSeenWrites.delete(id);
    }
    this.db.prepare('UPDATE managed_devices SET last_seen=? WHERE id=?').run(now(),id);
  }
  choosePoolKey(pool, excluded, acquire) {
    let candidates = this.db.prepare(`SELECT id,priority,weight,max_concurrent AS maxConcurrent FROM profiles WHERE pool_id=? AND enabled=1 AND quota_blocked=0
      AND (cooldown_until IS NULL OR cooldown_until<=?) ORDER BY priority,created_at,id`).all(pool.id,now())
      .filter(row => !excluded.includes(row.id) && (!row.maxConcurrent || (this.inFlight.get(row.id) || 0) < row.maxConcurrent));
    if (!candidates.length) throw new ManagementError(503,'PoolUnavailable','池内暂无可用密钥，请检查成员、并发上限、启用状态和冷却时间。');
    candidates = candidates.filter(row => row.priority === candidates[0].priority);
    if (pool.policy === 'least-inflight') {
      const least = Math.min(...candidates.map(row => this.inFlight.get(row.id) || 0));
      candidates = candidates.filter(row => (this.inFlight.get(row.id) || 0) === least);
    }
    // Smooth weighted round robin also breaks ties between equally busy keys.
    let selected, highest = -Infinity, total = 0;
    for (const row of candidates) {
      const score = (this.credits.get(row.id) ?? 0) + row.weight;
      total += row.weight;
      if (acquire) this.credits.set(row.id,score);
      if (score > highest) { selected = row.id; highest = score; }
    }
    if (acquire) this.credits.set(selected,highest - total);
    return selected;
  }
  selectVoice(device, excluded, acquire) {
    const current = this.getDevice(typeof device === 'string' ? device : device.id);
    if (!current.enabled) throw new ManagementError(403,'DeviceDisabled','设备已停用。');
    const defaults = this.db.prepare('SELECT default_key,default_pool FROM config').get();
    const poolId = current.keyId ? null : current.poolId ?? defaults.default_pool;
    let id = current.keyId ?? defaults.default_key;
    const preferences=this.devicePreferences(current.id);
    const persona = {rolePrompt:preferences.rolePrompt,personaRevision:preferences.personaRevision};
    if (current.mode === 'fixture' || (!poolId && !id)) return {mode:'fixture',route:'fixture',keyId:null,poolId:null,...persona};
    const pool = poolId ? this.getPool(poolId) : null;
    const route = pool ? 'pool' : current.keyId ? 'pinned' : 'default';
    if (pool) {
      try { id = this.choosePoolKey(pool,excluded,acquire); }
      catch (error) { error.routeProfile = {poolId,keyId:null,route}; throw error; }
    }
    const profile = this.getKey(id);
    if (!profile.enabled || excluded.includes(id)) {
      const error = new ManagementError(409,'ProfileUnavailable','设备指定的模型密钥暂时不可用。');
      error.routeProfile = {poolId,keyId:id,route,mode:profile.mode};
      throw error;
    }
    if (profile.quotaBlocked) {
      const error = new ManagementError(409,'QuotaExhausted','所选密钥额度已耗尽，请补足额度并在管理台恢复。');
      error.routeProfile = {poolId,keyId:id,route,mode:profile.mode};
      throw error;
    }
    if (profile.maxConcurrent && profile.inFlight >= profile.maxConcurrent) {
      const error = new ManagementError(503,'KeyBusy','所选密钥已达到并发上限，请稍后重试。');
      error.routeProfile = {poolId,keyId:id,route,mode:profile.mode};
      throw error;
    }
    const row = this.db.prepare('SELECT secret,health_generation AS generation FROM profiles WHERE id=?').get(id);
    const voice = preferences.voice && this.voiceOptions(current).includes(preferences.voice) ? preferences.voice : profile.voice;
    const result = { keyId:id,poolId,route,...persona,
      mode:profile.mode,provider:profile.provider,key:this.decrypt(id,row.secret),baseUrl:profile.baseUrl,
      asrModel:profile.asrModel, inputLanguage:profile.inputLanguage, chatModel:profile.chatModel, ttsModel:profile.ttsModel, voice,
      realtimeModel:profile.realtimeModel,realtimeUrl:'wss://api.openai.com/v1/realtime' };
    if (acquire) {
      result.leaseId = randomUUID();
      this.leases.set(result.leaseId,{id,generation:row.generation,cooldownSeconds:pool?.cooldownSeconds ?? 30});
      this.inFlight.set(id,(this.inFlight.get(id) ?? 0) + 1);
    }
    return result;
  }
  resolveVoice(device) { return this.selectVoice(device,[],false); }
  beginVoice(device, excludeKeyIds = []) { return this.selectVoice(device,excludeKeyIds,true); }
  finishVoice(profile, result = {}) {
    const lease = this.leases.get(profile?.leaseId);
    if (!lease) return;
    const {id,cooldownSeconds,generation} = lease;
    const outcome = oneOf(result.outcome,['success','cancelled','error']) ?? (result.code ? 'error':'success');
    if (outcome === 'error' && !inputErrors.has(result.code)) {
      const quota = result.code === 'QuotaExhausted';
      const transient = !quota && ([429,503].includes(result.httpStatus) || ['RateLimited','UpstreamRateLimited','ProviderUnavailable'].includes(result.code));
      const unauthorized = profile.route === 'pool' && [401,403].includes(result.httpStatus);
      const requested = transient && Number.isFinite(result.retryAfterSeconds) ? result.retryAfterSeconds : 0;
      const seconds = Math.min(86400,Math.max(cooldownSeconds,requested));
      const until = transient || unauthorized ? new Date(Date.now() + 1000 * seconds).toISOString() : null;
      // A stale response from the old credential or before a manual recovery
      // counts as an attempt but must not suspend the restored configuration.
      this.transaction(() => {
        this.db.prepare('UPDATE profiles SET failures=failures+1 WHERE id=?').run(id);
        this.db.prepare(`UPDATE profiles SET last_failure=?,last_failure_at=?,quota_blocked=MAX(quota_blocked,?),
          cooldown_until=CASE WHEN ? IS NULL OR cooldown_until>? THEN cooldown_until ELSE ? END WHERE id=? AND health_generation=?`)
          .run(safeCode(result.code) || 'OtherError',now(),Number(quota),until,until,until,id,generation);
      });
    } else if (outcome !== 'error') {
      const count = outcome === 'cancelled' ? 'cancellations' : 'successes';
      this.db.prepare(`UPDATE profiles SET ${count}=${count}+1 WHERE id=?`).run(id);
    }
    this.leases.delete(profile.leaseId);
    const remaining = this.inFlight.get(id) - 1;
    if (remaining > 0) this.inFlight.set(id,remaining);
    else this.inFlight.delete(id);
  }
  recordTurn(turn) {
    const fields = [now(),recordId(turn.deviceId),recordId(turn.keyId),recordId(turn.poolId),
      oneOf(turn.route,['fixture','pool','pinned','default']),oneOf(turn.mode,['fixture','live','realtime']),
      oneOf(turn.outcome,['success','error','cancelled']) ?? 'error',safeCode(turn.code),
      oneOf(turn.stage,['input','capture','route','routing','asr','chat','tts','realtime','output','playback','complete','response']),
      metric(turn.durationMs),metric(turn.firstAudioMs),metric(turn.asrMs),metric(turn.chatMs),metric(turn.ttsMs),
      recordId(turn.previousKeyId),safeCode(turn.retryCode),metric(turn.playbackLeadMs),metric(turn.txFrames),
      metric(turn.maxTxGapMs),metric(turn.txGapsOver100Ms),metric(turn.maxPcmWaitMs),metric(turn.ttsRequests)];
    this.db.prepare(`INSERT INTO turns(at,deviceId,keyId,poolId,route,mode,outcome,code,stage,durationMs,
      firstAudioMs,asrMs,chatMs,ttsMs,previousKeyId,retryCode,playbackLeadMs,txFrames,maxTxGapMs,txGapsOver100Ms,maxPcmWaitMs,ttsRequests)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...fields);
  }
  diagnostics(deviceId = null) {
    const where = deviceId === null ? '' : ' WHERE deviceId=?';
    const args = deviceId === null ? [] : [deviceId];
    const summary = this.db.prepare(`SELECT COUNT(*) AS total,COUNT(*) FILTER (WHERE outcome='success') AS success,
      COUNT(*) FILTER (WHERE outcome='error') AS error,COUNT(*) FILTER (WHERE outcome='cancelled') AS cancelled,
      ROUND(AVG(durationMs)) AS avgDurationMs,ROUND(AVG(firstAudioMs)) AS avgFirstAudioMs FROM turns${where}`).get(...args);
    const turns = this.db.prepare(`SELECT seq AS id,at,deviceId,keyId,poolId,route,mode,outcome,code,stage,
      durationMs,firstAudioMs,asrMs,chatMs,ttsMs,previousKeyId,retryCode,playbackLeadMs,txFrames,maxTxGapMs,
      txGapsOver100Ms,maxPcmWaitMs,ttsRequests FROM turns${where} ORDER BY seq DESC`).all(...args);
    summary.p95FirstAudioMs = percentile95(turns,'firstAudioMs');
    summary.p95DurationMs = percentile95(turns,'durationMs');
    return {limit:500,summary,turns};
  }
  async testKey(id) {
    const profile = this.getKey(id);
    const row = this.db.prepare('SELECT version,secret FROM profiles WHERE id=?').get(id);
    let ok = false, message;
    try {
      const secret = this.decrypt(id, row.secret);
      const response = await fetch(profile.baseUrl + '/models', {
        headers: secret ? { Authorization:'Bearer ' + secret } : {}, redirect:'error', signal:AbortSignal.timeout(8000),
      });
      if (response.ok && response.body) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > 1_048_576) break;
          chunks.push(chunk);
        }
        if (bytes <= 1_048_576) {
          try { ok = Array.isArray(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.data); }
          catch { /* An HTML landing page is not a models endpoint. */ }
        }
        message = ok ? '已读取服务的模型列表。语音和模型权限需通过一次实际对话验证。' : '服务响应缺少有效的模型列表，请核对 API 基础地址。';
      } else {
        await response.body?.cancel();
        message = `服务返回 HTTP ${response.status}。`;
      }
    } catch { message = '无法连接模型列表接口，请检查地址、网络和服务状态。'; }
    if (!this.db.prepare('UPDATE profiles SET tested_at=?,test_ok=? WHERE id=? AND version=?').run(now(),Number(ok),id,row.version).changes) {
      throw new ManagementError(409,'ConfigurationChanged','测试期间配置已修改，请重新测试。');
    }
    return {ok,message,key:this.getKey(id)};
  }
}

export function openStore(directory) { return new Store(directory); }
