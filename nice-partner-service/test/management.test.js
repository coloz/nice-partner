import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, handleAdmin } from '../src/management.js';

function installation(t) {
  const directory = mkdtempSync(join(tmpdir(), 'nice-management-test-'));
  const site = {directory,store:openStore(directory)};
  site.reopen = () => { site.store.close(); site.store = openStore(directory); };
  t.after(() => { site.store.close(); rmSync(directory,{recursive:true,force:true}); });
  return site;
}

const compatible = (name, extra = {}) => ({name,provider:'compatible',baseUrl:'http://127.0.0.1/v1',...extra});

test('existing profiles migrate to auto language and persist language independently across edits and restarts', t => {
  const site=installation(t);
  const primary=site.store.saveKey(null,compatible('primary'));
  const secondary=site.store.saveKey(null,compatible('secondary'));
  site.store.db.exec('ALTER TABLE profiles DROP COLUMN input_language');
  site.store.recordTurn({deviceId:'starter',outcome:'success',durationMs:23});
  const wireMetrics=['playbackLeadMs','txFrames','maxTxGapMs','txGapsOver100Ms','maxPcmWaitMs'];
  for(const column of wireMetrics) site.store.db.exec(`ALTER TABLE turns DROP COLUMN ${column}`);
  site.reopen();
  const prior=site.store.diagnostics('starter').turns[0];
  assert.equal(prior.durationMs,23);
  for(const column of wireMetrics) assert.equal(prior[column],null);
  assert.equal(site.store.resolveVoice('starter').inputLanguage,null);
  for (const bad of ['zz','zh-CN',7,'zh\n','']) {
    assert.throws(()=>site.store.saveKey(primary.id,{inputLanguage:bad}),{status:400,code:'InvalidInput'});
  }
  assert.equal(site.store.saveKey(primary.id,{inputLanguage:'ZH'}).inputLanguage,'zh');
  site.store.saveKey(primary.id,{name:'renamed'});
  site.store.saveKey(secondary.id,{inputLanguage:'ja'});
  site.reopen();
  assert.equal(site.store.resolveVoice('starter').inputLanguage,'zh');
  assert.equal(site.store.getKey(secondary.id).inputLanguage,'ja');
  assert.equal(site.store.saveKey(primary.id,{inputLanguage:'auto'}).inputLanguage,null);
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('starter, encrypted profiles, pinning, credential rotation and one-use pairing survive restart', t => {
  const site = installation(t);
  const store = site.store;
  const starterToken = readFileSync(join(site.directory,'device-token.txt'),'utf8').trim();
  assert.equal(store.authenticateDevice(starterToken).id,'starter');
  assert.equal(store.resolveVoice('starter').mode,'fixture');
  const secret = 'arbitrary-test-provider-secret-86eecb4f';
  const first = store.saveKey(null,{name:'cloud',provider:'openai',secret});
  const second = store.saveKey(null,compatible('local'));
  assert.equal(store.state().defaultKeyId,first.id);
  assert.equal(store.resolveVoice('starter').key,secret);
  assert.equal(JSON.stringify(store.state()).includes(secret),false);
  assert.throws(() => store.saveKey(first.id,{provider:'compatible',baseUrl:'https://example.org/v1'}), {code:'InvalidInput'});
  assert.throws(() => store.saveKey(null,compatible('misleading host',{baseUrl:'http://127.example.org/v1'})),{code:'InvalidInput'});
  store.saveKey(first.id,{name:'cloud renamed'});
  const {device,token} = store.saveDevice(null,{name:'desk',keyId:second.id});
  assert.equal(store.resolveVoice(device).route,'pinned');
  assert.throws(() => store.deleteKey(second.id), {code:'KeyInUse'});
  store.deviceConnected(device.id); store.deviceConnected(device.id);
  store.deviceDisconnected(device.id);
  assert.equal(store.getDevice(device.id).online,true);
  store.deviceDisconnected(device.id);
  assert.equal(store.getDevice(device.id).online,false);
  assert.ok(store.getDevice(device.id).lastSeen);
  const {code} = store.pair(device.id);
  const claimed = store.claim(code);
  assert.equal(store.authenticateDevice(token),null);
  assert.equal(store.authenticateDevice('Bearer ' + claimed.token).id,device.id);
  assert.throws(() => store.claim(code),{code:'InvalidClaim'});
  const pending = store.pair(device.id);
  const rotated = store.rotate(device.id);
  assert.throws(() => store.claim(pending.code),{code:'InvalidClaim'});
  site.reopen();
  assert.equal(readFileSync(join(site.directory,'management.sqlite3')).includes(secret),false);
  assert.equal(site.store.resolveVoice('starter').key,secret);
  assert.equal(site.store.authenticateDevice(rotated.token).id,device.id);
  site.store.saveDevice(device.id,{enabled:false});
  assert.equal(site.store.authenticateDevice(rotated.token),null);
  site.store.deleteDevice('starter');
  site.reopen();
  assert.equal(site.store.authenticateDevice(starterToken),null);
});

test('opt-in scheduling respects priority, weight, active requests, exclusions, cooldown and restart', t => {
  const site = installation(t);
  const store = site.store;
  const pool = store.savePool(null,{name:'工作组',policy:'weighted',cooldownSeconds:90});
  const a = store.saveKey(null,compatible('A',{poolId:pool.id,priority:10,weight:3}));
  const b = store.saveKey(null,compatible('B',{poolId:pool.id,priority:10,weight:1}));
  const spare = store.saveKey(null,compatible('spare',{poolId:pool.id,priority:30}));
  const device = store.saveDevice(null,{name:'group client',poolId:pool.id}).device;
  assert.equal(store.resolveVoice('starter').route,'default');
  const counts = new Map([[a.id,0],[b.id,0]]);
  for (let i = 0; i < 8; i++) {
    const profile = store.beginVoice(device);
    assert.equal(profile.route,'pool');
    counts.set(profile.keyId,counts.get(profile.keyId)+1);
    store.finishVoice(profile,{outcome:'success'});
    store.finishVoice(profile,{outcome:'success'});
  }
  assert.deepEqual([counts.get(a.id),counts.get(b.id)],[6,2]);
  assert.equal(store.getKey(a.id).successes,6);
  store.savePool(pool.id,{policy:'least-inflight'});
  const one = store.beginVoice(device), two = store.beginVoice(device);
  assert.notEqual(one.keyId,two.keyId);
  assert.equal(store.getKey(one.keyId).inFlight,1);
  store.finishVoice(one,{outcome:'error',code:'RateLimited',httpStatus:429});
  store.finishVoice(two,{outcome:'cancelled'});
  assert.equal(store.getKey(one.keyId).failures,1);
  assert.equal(store.getKey(two.keyId).cancellations,1);
  assert.equal(store.beginVoice(device,[two.keyId]).keyId,spare.id);
  assert.throws(() => store.beginVoice(device,[two.keyId,spare.id]),{code:'PoolUnavailable'});
  store.defaultPool(pool.id);
  assert.equal(store.resolveVoice('starter').route,'pool');
  store.saveDevice(device.id,{keyId:a.id});
  assert.equal(store.getDevice(device.id).poolId,null);
  store.saveKey(a.id,{enabled:false});
  assert.throws(() => store.resolveVoice(device),{code:'ProfileUnavailable'});
  assert.throws(() => store.deletePool(pool.id),{code:'PoolInUse'});
  site.reopen();
  assert.ok(site.store.getKey(one.keyId).cooldownUntil);
  assert.equal(site.store.getKey(spare.id).inFlight,0);
  assert.equal(site.store.state().defaultPoolId,pool.id);
});

test('diagnostic retention, aggregation, filtering and bounded audit omit input and credentials', t => {
  const {store} = installation(t);
  const {device,token} = store.saveDevice(null,{name:'other'});
  for (let i=0;i<501;i++) store.recordTurn({deviceId:'starter',outcome:'success',durationMs:50,firstAudioMs:20,
    transcript:'PRIVATE-AUDIO',secret:token});
  const key = store.saveKey(null,compatible('local'));
  store.recordTurn({deviceId:device.id,outcome:'error',code:token,stage:'asr',durationMs:60,previousKeyId:key.id,retryCode:'RateLimited'});
  const all = store.diagnostics();
  assert.equal(all.turns.length,500);
  assert.equal(all.summary.success,499);
  const filtered = store.diagnostics(device.id);
  assert.deepEqual({...filtered.summary},{total:1,success:0,error:1,cancelled:0,avgDurationMs:60,avgFirstAudioMs:null,p95FirstAudioMs:null,p95DurationMs:60});
  assert.equal(filtered.turns[0].code,'OtherError');
  assert.equal(filtered.turns[0].previousKeyId,key.id);
  assert.equal(filtered.turns[0].retryCode,'RateLimited');
  assert.equal(filtered.turns[0].id,502);
  assert.equal(JSON.stringify(all).includes(token),false);
  assert.equal(JSON.stringify(all).includes('PRIVATE-AUDIO'),false);
  for (let i=0;i<505;i++) store.saveDevice(device.id,{name:'PRIVATE-NAME'});
  assert.equal(store.audit().events.length,500);
  assert.equal(JSON.stringify(store.audit()).includes('PRIVATE-NAME'),false);
});

test('capacity skips saturated pool tiers, pinned requests fail promptly, leases release on cancel and bad input', t => {
  const {store} = installation(t);
  const pool = store.savePool(null,{name:'bounded'});
  const first = store.saveKey(null,compatible('primary',{poolId:pool.id,priority:0,maxConcurrent:1}));
  const standby = store.saveKey(null,compatible('standby',{poolId:pool.id,priority:20,maxConcurrent:1}));
  const d = store.saveDevice(null,{name:'pool device',poolId:pool.id}).device;
  const pin = store.saveDevice(null,{name:'pin',keyId:first.id}).device;
  const firstLease = store.beginVoice(d), spareLease = store.beginVoice(d);
  assert.equal(firstLease.keyId,first.id); assert.equal(spareLease.keyId,standby.id);
  assert.throws(() => store.beginVoice(pin),err => err.code === 'KeyBusy' && err.status === 503 && err.routeProfile.keyId === first.id && err.routeProfile.route === 'pinned');
  assert.throws(() => store.beginVoice('starter'),err => err.code === 'KeyBusy' && err.routeProfile.route === 'default');
  assert.throws(() => store.beginVoice(d),err => err.code === 'PoolUnavailable' && err.routeProfile.poolId === pool.id);
  store.finishVoice(firstLease,{outcome:'cancelled'});
  assert.equal(store.getKey(first.id).inFlight,0);
  const reopened = store.beginVoice(pin);
  store.finishVoice(reopened,{outcome:'error',code:'NoSpeech'});
  assert.equal(store.getKey(first.id).inFlight,0); assert.equal(store.getKey(first.id).failures,0);
  store.finishVoice(spareLease,{outcome:'success'});
  assert.throws(() => store.saveKey(standby.id,{maxConcurrent:257}),{code:'InvalidInput'});
  store.saveKey(first.id,{maxConcurrent:0});
  const unbounded = [store.beginVoice(pin),store.beginVoice(pin),store.beginVoice(pin)];
  assert.equal(store.getKey(first.id).inFlight,3);
  for (const profile of unbounded) store.finishVoice(profile,{outcome:'success'});
});

test('last-seen updates at most once per minute on an active device heartbeat', t => {
  const {store} = installation(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  store.deviceConnected('starter');
  const connected = store.getDevice('starter').lastSeen;
  t.mock.timers.tick(59_999); store.deviceSeen('starter');
  assert.equal(store.getDevice('starter').lastSeen,connected);
  t.mock.timers.tick(1); store.deviceSeen('starter');
  assert.notEqual(store.getDevice('starter').lastSeen,connected);
  store.deviceDisconnected('starter');
  const ended = store.getDevice('starter').lastSeen;
  t.mock.timers.tick(120_000); store.deviceSeen('starter');
  assert.equal(store.getDevice('starter').lastSeen,ended);
});

test('admin endpoints require a session and CSRF, probe compatible service and expose pool diagnostics',async t => {
  const site = installation(t);
  let probeContent = JSON.stringify({data:[]});
  let probeAuthorization;
  const api = await listen(t,(req,res) => {
    assert.equal(req.url,'/v1/models');
    probeAuthorization = req.headers.authorization;
    res.end(probeContent);
  });
  const admin = await listen(t,async (req,res) => {
    if (!await handleAdmin(req,res,site.store)) { res.writeHead(404); res.end(); }
  });
  let headers = {'content-type':'application/json'};
  const call = (path,method='GET',input,extra={}) => fetch(admin+path,{method,headers:{...headers,...extra},body:input===undefined ? undefined : JSON.stringify(input)});
  assert.equal((await call('/api/admin/state')).status,401);
  const password = readFileSync(join(site.directory,'admin-password.txt'),'utf8').trim();
  const logged = await call('/api/admin/login','POST',{password});
  assert.equal(logged.status,200);
  assert.match(logged.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/);
  headers.cookie = logged.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/api/admin/pools','POST',{name:'组'})).status,403);
  headers['x-csrf-token'] = (await logged.json()).csrfToken;
  assert.equal((await call('/api/admin/pools','POST',{name:'组'},{origin:'https://foreign.example'})).status,403);
  const pool = (await (await call('/api/admin/pools','POST',{name:'组'})).json()).pool;
  const secret = 'probe-secret';
  const posted = await call('/api/admin/keys','POST',compatible('test',{baseUrl:api+'/v1',secret,poolId:pool.id,inputLanguage:'zh'}));
  const key = (await posted.json()).key;
  assert.equal(key.hasSecret,true);
  assert.equal(key.inputLanguage,'zh');
  assert.equal((await call('/api/admin/keys/'+key.id,'PATCH',{inputLanguage:'zzz'})).status,400);
  assert.equal((await (await call('/api/admin/keys/'+key.id,'PATCH',{inputLanguage:null})).json()).key.inputLanguage,null);
  const check = () => call('/api/admin/keys/'+key.id+'/test','POST').then(r=>r.json());
  assert.equal((await check()).ok,true);
  assert.equal(probeAuthorization,'Bearer '+secret);
  const lease = site.store.beginVoice('starter');
  site.store.finishVoice(lease,{outcome:'error',code:'QuotaExhausted',httpStatus:429});
  assert.equal((await check()).key.quotaBlocked,true);
  const resume = '/api/admin/keys/'+key.id+'/resume-quota';
  assert.equal((await call(resume,'POST',{}, {'x-csrf-token':'invalid'})).status,403);
  assert.equal((await (await call(resume,'POST',{})).json()).key.quotaBlocked,false);
  probeContent = '<html>Unrelated landing page</html>';
  assert.equal((await check()).ok,false);
  await call('/api/admin/pools/'+pool.id+'/default','POST');
  const state = await (await call('/api/admin/state')).json();
  assert.equal(state.defaultPoolId,pool.id);
  assert.equal(JSON.stringify(state).includes(secret),false);
  const diagnostics = await (await call('/api/admin/diagnostics?deviceId=starter')).json();
  assert.equal(diagnostics.summary.total,0);
  const audit = await (await call('/api/admin/audit')).json();
  assert.deepEqual(audit.events.map(e=>e.action),['default','resume-quota','update','create','create']);
  await call('/api/admin/logout','POST');
  assert.equal((await call('/api/admin/audit')).status,401);
});
