import { randomBytes, createHash } from 'node:crypto';
import { ManagementError } from './management-store.js';
export { openStore, ManagementError, providers } from './management-store.js';

const LOGIN_WINDOW = 10 * 60_000;
const SESSION_TTL = 12 * 3600_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const cookieAttributes = 'HttpOnly; Secure; SameSite=Strict; Path=/api/admin';
const userCookieAttributes = 'HttpOnly; Secure; SameSite=Strict; Path=/api/user';

async function body(req) {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new ManagementError(415,'UnsupportedMediaType','请发送 JSON 对象。');
  const chunks = [];
  let size = 0;
  for await (const part of req.iterator({destroyOnReturn:false})) {
    size += part.length;
    if (size > 16_384) throw new ManagementError(413,'RequestTooLarge','配置请求过大。');
    chunks.push(part);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    return input;
  } catch { throw new ManagementError(400,'InvalidJson','请提供有效的 JSON 对象。'); }
}

function send(res, code, data) {
  res.writeHead(code, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store',
    'x-content-type-options':'nosniff' });
  res.end(JSON.stringify(data));
}

function assertOrigin(req) {
  const origin = req.headers.origin;
  if (origin && origin !== (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host) {
    throw new ManagementError(403,'InvalidOrigin','请从本服务的管理台发起此操作。');
  }
}

function sessionFor(req, store, personal=false) {
  const pattern = personal ? /(?:^|;\s*)np_user=([A-Za-z0-9_-]{43})(?:;|$)/ : /(?:^|;\s*)np_admin=([A-Za-z0-9_-]{43})(?:;|$)/;
  const value = pattern.exec(req.headers.cookie || '')?.[1];
  if (!value) return null;
  const sessions = personal ? store.userSessions : store.sessions;
  const id = digest(value), session = sessions.get(id);
  if (!session) return null;
  if (session.expires <= Date.now()) { sessions.delete(id); return null; }
  if (personal) {
    const user = store.sessionUser(session.userId,session.version);
    if (!user) { sessions.delete(id); return null; }
    return {id,csrfToken:session.csrfToken,user};
  }
  return { id, csrfToken:session.csrfToken };
}

function prune(map, max) {
  for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key);
  while (map.size >= max) map.delete(map.keys().next().value);
}

async function login(req, res, store) {
  const ip = req.socket.remoteAddress ?? 'local';
  const attempt = store.failedLogins.get(ip);
  if (attempt?.expires > Date.now() && attempt.count >= 10) {
    throw new ManagementError(429,'LoginThrottled','尝试次数过多，请稍后再登录。');
  }
  const { password } = await body(req);
  if (!store.validPassword(password)) {
    const current = store.failedLogins.get(ip);
    if (current?.expires > Date.now()) current.count++;
    else {
      prune(store.failedLogins, 1024);
      store.failedLogins.set(ip, {count:1,expires:Date.now() + LOGIN_WINDOW});
    }
    throw new ManagementError(401,'InvalidPassword','管理密码错误。');
  }
  store.failedLogins.delete(ip);
  prune(store.sessions, 256);
  const existing = sessionFor(req,store);
  if (existing) store.sessions.delete(existing.id);
  const token = random(), csrfToken = random();
  store.sessions.set(digest(token), {csrfToken,expires:Date.now() + SESSION_TTL});
  res.setHeader('Set-Cookie', `np_admin=${token}; ${cookieAttributes}; Max-Age=${SESSION_TTL / 1000}`);
  return {authenticated:true,csrfToken};
}

async function userLogin(req,res,store) {
  const {username,password} = await body(req);
  const ip='ip/'+(req.socket.remoteAddress ?? 'local');
  const account='user/'+(typeof username === 'string' ? username.toLowerCase().slice(0,48) : '');
  const attempts=store.userLoginAttempts, time=Date.now();
  function reserve(key,max) {
    let record = attempts.get(key);
    if (!record || record.expires <= time) {
      prune(attempts,4096);
      record={count:0,expires:time+LOGIN_WINDOW};attempts.set(key,record);
    }
    if (record.count>=max) return null;
    record.count++;return record;
  }
  const throttled = () => new ManagementError(429,'LoginThrottled','尝试次数过多，请稍后再登录。');
  if (store.userLoginPending>=8) throw throttled();
  const ipAttempt=reserve(ip,40);
  if (!ipAttempt) throw throttled();
  const userAttempt=reserve(account,10);
  if (!userAttempt) throw throttled();
  store.userLoginPending++;
  let result;
  try { result=await store.verifyUser(username,password); } finally { store.userLoginPending--; }
  if (!result) throw new ManagementError(401,'InvalidCredentials','用户名或密码错误。');
  ipAttempt.count--;
  if (attempts.get(account) === userAttempt) attempts.delete(account);
  prune(store.userSessions,1024);
  const existing=sessionFor(req,store,true);
  if (existing) store.userSessions.delete(existing.id);
  const token=random(),csrfToken=random();
  store.userSessions.set(digest(token),{userId:result.user.id,version:result.version,csrfToken,expires:Date.now()+SESSION_TTL});
  res.setHeader('Set-Cookie',`np_user=${token}; ${userCookieAttributes}; Max-Age=${SESSION_TTL/1000}`);
  return {authenticated:true,csrfToken,user:result.user};
}

async function userApi(req,res,store,pathname,agent) {
  const path=pathname.slice('/api/user/'.length), method=req.method;
  if (path==='login' && method==='POST') { send(res,200,await userLogin(req,res,store));return; }
  const session=sessionFor(req,store,true);
  if (path==='session' && method==='GET') {
    send(res,200,session ? {authenticated:true,csrfToken:session.csrfToken,user:session.user} : {authenticated:false});return;
  }
  if (!session) throw new ManagementError(401,'LoginRequired','请先登录个人控制台。');
  if (method !== 'GET' && req.headers['x-csrf-token'] !== session.csrfToken) throw new ManagementError(403,'InvalidCsrf','登录状态已改变，请刷新页面后再操作。');
  if (path==='logout' && method==='POST') {
    store.userSessions.delete(session.id);
    res.setHeader('Set-Cookie',`np_user=; ${userCookieAttributes}; Max-Age=0`);
    send(res,200,{authenticated:false});return;
  }
  if (path==='state' && method==='GET') {send(res,200,store.userState(session.user));return;}
  const memory=/^memory(?:\/(settings|[\da-f-]{36}))?$/.exec(path);
  if (memory) {
    const target=memory[1];
    if (!agent) throw new ManagementError(503,'AgentUnavailable','个人助手暂时离线，请稍后重试。');
    if (!((!target && ['GET','POST'].includes(method)) || (target && method==='PATCH') || (target && target!=='settings' && method==='DELETE')))
      throw new ManagementError(405,'MethodNotAllowed','不支持此操作。');
    const input=method==='POST' || method==='PATCH' ? await body(req) : undefined;
    const current=sessionFor(req,store,true);
    if (!current) throw new ManagementError(401,'LoginRequired','请重新登录个人控制台。');
    const result=await agent.request(current.user.id,path,method,input);
    if (!sessionFor(req,store,true)) throw new ManagementError(401,'LoginRequired','请重新登录个人控制台。');
    send(res,200,result);return;
  }
  const target=/^devices\/([^/]+)$/.exec(path);
  if (target && method==='PATCH') {
    const input=await body(req);
    // A slow request may straddle revocation. Recheck immediately before the ownership-guarded write.
    const current=sessionFor(req,store,true);
    if (!current) throw new ManagementError(401,'LoginRequired','请重新登录个人控制台。');
    send(res,200,{device:store.savePersonalDevice(current.user.id,target[1],input)});return;
  }
  throw new ManagementError(404,'NotFound','接口不存在。');
}

/** Handle the admin JSON API and public one-use device claim endpoint. */
export async function handleAdmin(req, res, store,agent=null) {
  const pathname = (req.url || '').split('?')[0];
  if (pathname !== '/v1/pair/claim' && !pathname.startsWith('/api/admin/') && !pathname.startsWith('/api/user/')) return false;
  try {
    const method = req.method;
    if (method !== 'GET' && method !== 'HEAD') assertOrigin(req);
    if (pathname.startsWith('/api/user/')) { await userApi(req,res,store,pathname,agent);return true; }
    if (pathname === '/v1/pair/claim') {
      if (method !== 'POST') throw new ManagementError(405,'MethodNotAllowed','此接口使用 POST。');
      send(res,200,store.claim((await body(req)).code)); return true;
    }
    const path = pathname.slice('/api/admin/'.length);
    if (method === 'POST' && path === 'login') { send(res,200,await login(req,res,store)); return true; }
    const session = sessionFor(req,store);
    if (method === 'GET' && path === 'session') {
      send(res,200,session ? {authenticated:true,csrfToken:session.csrfToken} : {authenticated:false}); return true;
    }
    if (!session) throw new ManagementError(401,'LoginRequired','请先登录管理台。');
    if (method !== 'GET' && req.headers['x-csrf-token'] !== session.csrfToken) {
      throw new ManagementError(403,'InvalidCsrf','登录状态已改变，请刷新页面后再操作。');
    }
    if (method === 'POST' && path === 'logout') {
      store.sessions.delete(session.id);
      res.setHeader('Set-Cookie', `np_admin=; ${cookieAttributes}; Max-Age=0`);
      send(res,200,{authenticated:false}); return true;
    }
    if (method === 'GET' && path === 'state') { send(res,200,store.state()); return true; }
    if (method === 'GET' && path === 'agent') {
      if (!agent) throw new ManagementError(503,'AgentUnavailable','个人助手暂时离线。');
      send(res,200,await agent.health()); return true;
    }
    if (method === 'GET' && path === 'audit') { send(res,200,store.audit()); return true; }
    if (method === 'GET' && path === 'diagnostics') {
      const query = new URLSearchParams((req.url || '').split('?')[1]);
      send(res,200,store.diagnostics(query.get('deviceId'))); return true;
    }
    const parts = path.split('/');
    const [group, id, action] = parts;
    if (parts.length > 3 || !['keys','devices','pools','users'].includes(group)) throw new ManagementError(404,'NotFound','接口不存在。');
    if (group === 'users') {
      if ((!id && method==='POST') || (parts.length===2 && id && method==='PATCH')) {
        send(res,id ? 200 : 201,{user:await store.saveUser(id || null,await body(req))});return true;
      }
      throw new ManagementError(404,'NotFound','接口不存在。');
    }
    if (group === 'pools') {
      if (!action && ((method === 'POST' && !id) || (method === 'PATCH' && id))) {
        send(res,id ? 200 : 201,{pool:store.savePool(id || null,await body(req))}); return true;
      }
      if (id && !action && method === 'DELETE') { store.deletePool(id); send(res,200,{ok:true}); return true; }
      if (id && action === 'default' && method === 'POST') { store.defaultPool(id); send(res,200,{defaultPoolId:id}); return true; }
      throw new ManagementError(404,'NotFound','接口不存在。');
    }
    if (!id && method === 'POST' && !action) {
      const input = await body(req);
      send(res,201,group === 'keys' ? {key:store.saveKey(null,input)} : store.saveDevice(null,input)); return true;
    }
    if (id && !action && method === 'PATCH') {
      const input = await body(req);
      send(res,200,group === 'keys' ? {key:store.saveKey(id,input)} : store.saveDevice(id,input)); return true;
    }
    if (id && !action && method === 'DELETE') {
      if (group === 'keys') store.deleteKey(id); else store.deleteDevice(id);
      send(res,200,{ok:true}); return true;
    }
    if (id && method === 'POST') {
      if (group === 'keys' && action === 'default') { store.defaultKey(id); send(res,200,{defaultKeyId:id}); return true; }
      if (group === 'keys' && action === 'test') { send(res,200,await store.testKey(id)); return true; }
      if (group === 'keys' && action === 'resume-quota') { send(res,200,{key:store.resumeQuota(id)}); return true; }
      if (group === 'devices' && action === 'rotate') { send(res,200,store.rotate(id)); return true; }
      if (group === 'devices' && action === 'pair') { send(res,200,store.pair(id)); return true; }
    }
    throw new ManagementError(404,'NotFound','接口不存在。');
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      if (err?.code === 'RequestTooLarge') res.setHeader('Connection','close');
      send(res, err instanceof ManagementError ? err.status : 500, {
        error: err instanceof ManagementError ? err.code : 'InternalError',
        message: err instanceof ManagementError ? err.message : '管理操作失败，请检查服务状态。',
      });
    }
  }
  return true;
}
