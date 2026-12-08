import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadTLS } from '../src/tls.js';
import { openStore } from '../src/management.js';
import { createService } from '../src/server.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const close = server => new Promise(resolve => server.close(resolve));

test('managed device routes a real gateway turn through the configured pool and persists recovery metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nice-partner-managed-'));
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* consume the uploaded request */ }
    const auth = req.headers.authorization;
    calls.push([req.url, auth]);
    if (req.url.endsWith('/transcriptions')) {
      if (auth === 'Bearer test-primary') { res.writeHead(429); res.end(); return; }
      res.end(JSON.stringify({text:'你好'})); return;
    }
    if (req.url.endsWith('/completions')) {
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      res.end('data: {"choices":[{"delta":{"content":"你好。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); return;
    }
    if (req.url.endsWith('/speech')) { res.end(Buffer.alloc(960, 35)); return; }
    res.writeHead(404); res.end();
  });
  let store, gateway;
  try {
    const baseUrl = 'http://127.0.0.1:' + await listen(upstream) + '/v1';
    const tls = loadTLS(directory, ['127.0.0.1']);
    store = openStore(directory);
    gateway = createService({store,tls});
    const port = await listen(gateway);
    let admin = {};
    async function request(path, method = 'GET', input, deviceToken) {
      const headers = deviceToken ? {Authorization:'Bearer ' + deviceToken} : {...admin};
      if (input) headers['Content-Type'] = Buffer.isBuffer(input) ? 'application/octet-stream' : 'application/json';
      const req = https.request({hostname:'127.0.0.1', port, path, method, headers, ca:tls.ca, agent:false});
      const ready = once(req,'response');
      req.end(!input || Buffer.isBuffer(input) ? input : JSON.stringify(input));
      const [res] = await ready, parts = [];
      for await (const part of res) parts.push(part);
      const data = JSON.parse(Buffer.concat(parts));
      return {data, status:res.statusCode, headers:res.headers};
    }
    async function manage(path, method, data) {
      const result = await request('/api/admin/'+path,method,data);
      assert.ok(result.status < 300, 'admin endpoint '+path+' returned '+result.status);
      return result.data;
    }
    const password = (await readFile(join(directory,'admin-password.txt'),'utf8')).trim();
    const login = await request('/api/admin/login','POST',{password});
    admin = {Cookie:login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token':login.data.csrfToken};
    const {pool} = await manage('pools','POST',{name:'业务组',policy:'weighted',cooldownSeconds:60});
    const common = {provider:'compatible',poolId:pool.id,baseUrl};
    const {key:primary} = await manage('keys','POST',{...common,name:'主要',priority:10,secret:'test-primary'});
    const {key:backup} = await manage('keys','POST',{...common,name:'备用',priority:20,secret:'test-backup'});
    await manage('pools/'+pool.id+'/default','POST',{});
    const {device,token} = await manage('devices','POST',{name:'继承默认配置'});
    async function speak() {
      const job = await request('/v1/talk','POST',Buffer.alloc(640,22),token);
      assert.equal(job.status,202);
      for (let i = 0; i < 100; i++) {
        const {data} = await request(job.data.url,'GET',undefined,token);
        if (data.status !== 'pending') return data;
        await delay(15);
      }
      assert.fail('voice job did not terminate');
    }
    assert.equal((await speak()).status,'completed');
    assert.equal((await speak()).status,'completed');
    assert.equal(calls.filter(([,k]) => k === 'Bearer test-primary').length,1);
    assert.equal(calls.filter(([,k]) => k === 'Bearer test-backup').length,6);
    const {turns} = await manage('diagnostics?deviceId='+device.id);
    assert.equal(turns.length,2);
    assert.equal(turns[1].outcome,'success');
    assert.equal(turns[1].previousKeyId,primary.id);
    assert.equal(turns[1].keyId,backup.id);
    assert.equal(turns[1].retryCode,'RateLimited');
    assert.equal(turns[0].previousKeyId,null);
    assert.ok(turns[0].firstAudioMs >= 0);
    const state = await manage('state');
    assert.ok(state.keys.every(k => k.inFlight === 0));
    assert.equal(state.keys.find(k=>k.id===primary.id).failures,1);
    assert.equal(state.keys.find(k=>k.id===backup.id).successes,2);
    await manage('devices/'+device.id,'PATCH',{keyId:primary.id});
    assert.equal((await speak()).error,'RateLimited');
    assert.equal(calls.filter(([,k])=>k==='Bearer test-backup').length,6);
    await manage('devices/'+device.id+'/rotate','POST',{});
    assert.equal((await request('/v1/talk','POST',Buffer.alloc(640,22),token)).status,401);
    await close(gateway); gateway = null;
    store.close(); store = openStore(directory);
    assert.equal(store.diagnostics(device.id).summary.total,3);
    assert.equal(store.state().defaultPoolId,pool.id);
  } finally {
    if (gateway) await close(gateway);
    store?.close();
    await close(upstream);
    await rm(directory,{recursive:true,force:true});
  }
});
