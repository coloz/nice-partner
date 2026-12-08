import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { handleAdmin } from './management.js';
import { DeviceSession } from './voice-session.js';
import { TalkJobs, json } from './voice-http.js';

const staticAssets = new Map([['index.html','text/html; charset=utf-8'],['console.css','text/css; charset=utf-8'],
  ['console.js','application/javascript; charset=utf-8'],['user-console.html','text/html; charset=utf-8'],
  ['user-console.js','application/javascript; charset=utf-8'],['favicon.svg','image/svg+xml']]);
const entryPages = new Map([['/','index.html'],['/console','user-console.html'],['/console/','user-console.html'],
  ['/user','user-console.html']]);

export function createService({store, tls, agent=null, publicDir = fileURLToPath(new URL('../public/',import.meta.url))}) {
  const jobs = new TalkJobs(store,agent);
  async function serve(req,res) {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    const path = new URL(req.url,'https://localhost').pathname;
    if (await handleAdmin(req,res,store,agent)) return;
    if (path === '/v1/talk' || path.startsWith('/v1/talk/')) { await jobs.handle(req,res,path); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { json(res,405,{error:'MethodNotAllowed'}); return; }
    if (path === '/healthz') { json(res,200,{status:'ok',ready:true,protocol_version:1,mode:'managed'}); return; }
    if (path === '/ca.pem') {
      res.writeHead(200,{'Content-Type':'application/x-pem-file','Content-Disposition':'attachment; filename="ca.pem"',
        'Cache-Control':'no-store'}); res.end(tls.ca); return;
    }
    const file = entryPages.get(path) ?? path.slice(1);
    if (!staticAssets.has(file)) { json(res,404,{error:'NotFound'}); return; }
    let data;
    try { data = await readFile(join(publicDir,file)); } catch { json(res,404,{error:'NotFound'}); return; }
    res.writeHead(200,{'Content-Type':staticAssets.get(file),'Cache-Control':'no-cache',
      'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'"});
    res.end(data);
  }
  const server = https.createServer({...tls,minVersion:'TLSv1.2',maxHeaderSize:16384,requestTimeout:75000},
    (req,res) => { serve(req,res).catch(() => { if (!res.headersSent && !res.destroyed) json(res,500,{error:'InternalError'}); }); });
  const wss = new WebSocketServer({noServer:true,maxPayload:16384,perMessageDeflate:false});
  const sessions = new Map();
  const onOwnerChanged = deviceId => {
    jobs.revokeDevice(deviceId);
    for (const [ws,state] of sessions) {
      if (state.deviceId === deviceId) ws.terminate();
    }
  };
  store.on?.('device-owner-changed',onOwnerChanged);
  let stopping = false;
  server.on('upgrade',(req,socket,head) => {
    const reject = (code,label) => socket.end('HTTP/1.1 '+code+' '+label+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (req.url !== '/v1/device/connect') { reject(404,'Not Found'); return; }
    const bearer = req.headers.authorization;
    const device = /^Bearer /i.test(bearer ?? '') && store.authenticateDevice(bearer);
    if (!device) { reject(401,'Unauthorized'); return; }
    if (stopping || sessions.size >= 64) { reject(503,'Service Unavailable'); return; }
    wss.handleUpgrade(req,socket,head,ws => {
      socket.setNoDelay(true);
      const authenticate = () => store.authenticateDevice(bearer)?.id === device.id;
      const state = { deviceId:device.id, authenticate, lastPong:Date.now(), pingAt:0 };
      sessions.set(ws,state); store.deviceConnected(device.id);
      ws.on('error',()=>ws.terminate());
      ws.on('pong',()=>{ state.lastPong = Date.now(); store.deviceSeen(device.id); });
      new DeviceSession(ws,store,device,authenticate,agent);
      ws.once('close',()=>{ sessions.delete(ws); store.deviceDisconnected(device.id); });
    });
  });
  const monitor = setInterval(()=>{
    const now = Date.now();
    for (const [ws,state] of sessions) {
      if (!state.authenticate() || now - state.lastPong > 45000) { ws.terminate(); continue; }
      if (ws.readyState === ws.OPEN && now - state.pingAt >= 15000) { state.pingAt=now; ws.ping(); }
    }
  },5000).unref();
  const closeHttp = server.close.bind(server);
  server.close = function(callback) {
    stopping = true; clearInterval(monitor);
    store.off?.('device-owner-changed',onOwnerChanged);
    for (const ws of sessions.keys()) ws.terminate();
    const jobEnd = jobs.close();
    const socketEnd = new Promise(resolve=>wss.close(resolve));
    closeHttp(error=>{ Promise.all([jobEnd,socketEnd]).then(()=>callback?.(error),err=>callback?.(err)); });
    return server;
  };
  return server;
}
