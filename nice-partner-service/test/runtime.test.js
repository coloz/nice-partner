import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { X509Certificate } from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';
import { createService } from '../src/server.js';
import { loadTLS } from '../src/tls.js';
import { decodeWav, encodeWav, httpRejection, MAX_INPUT, Resampler, upstreamRejection } from '../src/voice.js';
import { VoiceRoute } from '../src/voice-route.js';
import { deviceHistory, nextAudioDeadline } from '../src/voice-session.js';
import { openStore } from '../src/management.js';
import { TalkJobs } from '../src/voice-http.js';

async function listen(server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port;
}
const close = server => new Promise(resolve=>server.close(resolve));
const speech = Buffer.alloc(320,0x22);

function memoryStore(profile = {mode:'fixture',route:'fixture'}) {
  return {
    profile, reports:[], releases:[], online:0, token:'token', sessions:new Map(), failedLogins:new Map(),
    authenticateDevice(bearer) { return bearer === 'Bearer '+this.token ? {id:'dev'} : null; },
    resolveVoice() { return this.profile; },
    beginVoice() { return this.profile; },
    finishVoice(selected,result) { this.releases.push([selected.keyId,result]); },
    recordTurn(turn) { this.reports.push(turn); },
    deviceConnected() { this.online++; }, deviceDisconnected() { this.online--; }, deviceSeen() {},
  };
}

function request(port, ca, path, {method='GET', data, headers={}, keepUploading=false} = {}) {
  return new Promise((resolve,reject)=>{
    const req = https.request({hostname:'127.0.0.1',port,path,method,ca,headers,agent:false},res=>{
      const chunks = []; res.on('data',c=>chunks.push(c));
      res.on('error',reject);
      res.on('end',()=>resolve({code:res.statusCode,body:Buffer.concat(chunks),headers:res.headers}));
    });
    req.on('error',reject);
    if (keepUploading) {
      req.setTimeout(3000,()=>req.destroy(new Error('Upload rejection timed out')));
      req.write(data);
    } else req.end(data);
  });
}

async function device(port,ca,frameMs = 10, token = 'token', extraHello = {}) {
  const ws = new WebSocket('wss://127.0.0.1:'+port+'/v1/device/connect',{ca,headers:{Authorization:'Bearer '+token}});
  const queue = []; let notify;
  ws.on('message',(raw,binary)=>{ queue.push(binary ? raw : JSON.parse(raw)); notify?.(); });
  async function read() {
    if (!queue.length) await new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>{ notify=null; reject(new Error('device response timed out')); },4000);
      notify = ()=>{ clearTimeout(timer); notify=null; resolve(); };
    });
    return queue.shift();
  }
  await once(ws,'open');
  ws.send(JSON.stringify({type:'hello',turn_id:0,body:{version:1,frame_ms:frameMs,...extraHello}}));
  const welcome = await read();
  assert.equal(welcome.type,'welcome'); assert.equal(welcome.body.frame_ms,frameMs);
  const send = (type,n,body={})=>ws.send(JSON.stringify({type,turn_id:n,session_id:welcome.session_id,body}));
  const pcm = (n,data=speech,seq=0,pts=0)=>{
    const h = Buffer.alloc(16); h[0]=1; h[1]=1; h.writeUInt32LE(n,4); h.writeUInt32LE(seq,8); h.writeUInt32LE(pts,12);
    ws.send(Buffer.concat([h,data]));
  };
  return {ws, read, send, pcm, welcome};
}

test('HTTPS CA, talk jobs and native ESP32 frame/cancel lifecycle', {timeout:25000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-runtime-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const tls=loadTLS(dir,['localhost','127.0.0.1','::1']);
  const renewed=loadTLS(dir,['localhost','127.0.0.1','::1','nice.local']);
  assert.equal(tls.ca,renewed.ca); assert.ok(new X509Certificate(renewed.cert).checkHost('nice.local'));
  const store=memoryStore(), server=createService({store,tls:renewed});
  const port=await listen(server); t.after(()=>close(server));
  assert.equal((await request(port,tls.ca,'/ca.pem')).body.toString(),tls.ca);
  assert.equal((await request(port,tls.ca,'/server-key.pem')).code,404);
  assert.equal((await request(port,tls.ca,'/v1/talk')).code,401);
  const headers={authorization:'Bearer token','content-type':'audio/wav'};
  const created=await request(port,tls.ca,'/v1/talk',{method:'POST',headers,data:encodeWav(speech)});
  assert.equal(created.code,202);
  const job=JSON.parse(created.body);
  assert.equal(JSON.parse((await request(port,tls.ca,job.url,{headers})).body).status,'completed');
  assert.ok(decodeWav((await request(port,tls.ca,job.url+'/audio',{headers})).body).length>16000);
  const dev=await device(port,tls.ca);
  dev.send('audio.open',1); assert.equal((await dev.read()).type,'audio.opened');
  dev.pcm(1); dev.send('audio.end',1,{last_seq:0});
  assert.equal((await dev.read()).body.role,'user'); assert.equal((await dev.read()).type,'reply.start');
  const first=await dev.read(); assert.equal(first[1],2); assert.equal(first.length,336);
  assert.equal(first.readUInt32LE(8),0); assert.equal(first.readUInt32LE(12),0);
  dev.send('reply.cancel',1,{played_samples:80});
  let event;
  do { event=await dev.read(); } while (Buffer.isBuffer(event));
  assert.equal(event.type,'turn.cancelled');
  dev.pcm(1); dev.send('audio.open',2); assert.equal((await dev.read()).type,'audio.opened');
  dev.send('audio.end',2,{last_seq:-1}); assert.equal((await dev.read()).body.code,'NoSpeech');
  assert.equal(store.online,1);
  assert.deepEqual(store.reports.map(r=>r.outcome),['success','cancelled','error']);
  assert.equal(store.reports[2].code,'NoSpeech');
  store.token='rotated';
  const revoked=once(dev.ws,'close'); dev.send('audio.open',3); assert.equal((await revoked)[0],1008);
  await wait(10); assert.equal(store.online,0);
});

test('HTTP payload limits return JSON errors for declared and chunked uploads', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-upload-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  const store=memoryStore(), server=createService({store,tls});
  t.after(async()=>{await close(server);await rm(dir,{recursive:true,force:true});});
  const port=await listen(server);
  const audio={authorization:'Bearer token','content-type':'application/octet-stream'};
  const chunked={'transfer-encoding':'chunked'};
  const wav=await request(port,tls.ca,'/v1/talk',{method:'POST',
    headers:{...audio,...chunked,'content-type':'audio/wav'},keepUploading:true,
    data:encodeWav(Buffer.alloc(MAX_INPUT+4096))});
  assert.equal(wav.code,413);
  assert.equal(JSON.parse(wav.body).error,'InputTooLong');
  assert.equal(wav.headers.connection,'close');

  const login=await request(port,tls.ca,'/api/admin/login',{method:'POST',
    headers:{...chunked,'content-type':'application/json'},keepUploading:true,
    data:JSON.stringify({password:'a'.repeat(17000)})});
  assert.equal(login.code,413);
  assert.equal(JSON.parse(login.body).error,'RequestTooLarge');

  const raw=await request(port,tls.ca,'/v1/talk',{method:'POST',
    headers:{...audio,'content-length':MAX_INPUT+2},data:Buffer.alloc(MAX_INPUT+2)});
  assert.equal(raw.code,413);
  assert.equal(JSON.parse(raw.body).error,'InputTooLong');

  const wavWithLongAudio=await request(port,tls.ca,'/v1/talk',{method:'POST',
    headers:{...audio,'content-type':'audio/wav'},data:encodeWav(Buffer.alloc(MAX_INPUT+2))});
  assert.equal(wavWithLongAudio.code,413);
  assert.equal(JSON.parse(wavWithLongAudio.body).error,'InputTooLong');
  assert.equal(store.reports.length,0);

  const maxLengthWav=await request(port,tls.ca,'/v1/talk',{method:'POST',
    headers:{...audio,'content-type':'audio/wav'},data:encodeWav(Buffer.alloc(MAX_INPUT,0x22))});
  assert.equal(maxLengthWav.code,202);
});

test('service shutdown rejects an unfinished audio upload before closing', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-upload-shutdown-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  const store=memoryStore();
  const {promise:started,resolve:markStarted}=Promise.withResolvers();
  const authenticate=store.authenticateDevice.bind(store);
  store.authenticateDevice=bearer=>{markStarted();return authenticate(bearer);};
  const server=createService({store,tls});
  const port=await listen(server);
  let closing;
  t.after(async()=>{await (closing ?? close(server));await rm(dir,{recursive:true,force:true});});
  const upload=request(port,tls.ca,'/v1/talk',{method:'POST',keepUploading:true,
    headers:{authorization:'Bearer token','content-type':'application/octet-stream'},data:speech});
  await started;
  closing=close(server);
  const response=await upload;
  assert.equal(response.code,503);
  assert.equal(JSON.parse(response.body).error,'ServiceUnavailable');
  await closing;
  assert.equal(store.reports.length,0);
});

test('SSE, streaming TTS and pool recovery only on initial explicit ASR rate limit', async t=>{
  const calls=[];
  let chatCode=200, denyAll=false, alternateDestination=false, chatMessages;
  const provider=http.createServer(async(req,res)=>{
    const chunks=[]; for await (const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks);
    calls.push({url:req.url,key:req.headers.authorization});
    if (req.url.endsWith('/transcriptions')) {
      assert.ok(body.includes(Buffer.from('RIFF')));
      const form = await new Response(body,{headers:{'Content-Type':req.headers['content-type']}}).formData();
      assert.equal(form.get('language'),req.headers.authorization==='Bearer a' ? null : 'zh');
      if (req.headers.authorization==='Bearer a' || denyAll) {res.writeHead(429,{'Retry-After':'90'});res.end();return;}
      res.end(JSON.stringify({text:'您好'}));
    } else if (req.url.endsWith('/completions')) {
      if (chatCode!==200) {res.writeHead(chatCode);res.end();return;}
      chatMessages=JSON.parse(body).messages;
      assert.equal(chatMessages[0].content,'你是一位耐心的语言老师。');
      assert.equal(chatMessages.at(-1).content,'您好');
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n');
      res.end('\ndata: {"choices":[{"delta":{"content":"。"},"finish_reason":"stop"}]}\n\n');
    } else if (req.url.endsWith('/speech')) {
      assert.equal(JSON.parse(body).input,'你好。');
      assert.equal(JSON.parse(body).voice,'coral');
      res.write(speech.subarray(0,1));res.end(speech.subarray(1));
    } else {res.writeHead(404);res.end();}
  });
  const port=await listen(provider);t.after(()=>close(provider));
  const profile={mode:'live',route:'pool',poolId:'pool',baseUrl:'http://127.0.0.1:'+port+'/v1',
    asrModel:'asr',chatModel:'chat',ttsModel:'tts',voice:'coral',rolePrompt:'你是一位耐心的语言老师。'};
  const store=memoryStore(profile);
  const tried=[];
  store.beginVoice=(_device,excluded)=>{
    tried.push(excluded);
    const key=excluded.length||chatCode!==200 ? 'b':'a';
    return {...profile,key,keyId:key,inputLanguage:key==='b' ? 'zh' : null,
      baseUrl:alternateDestination && key==='b' ? profile.baseUrl+'/other-service' : profile.baseUrl};
  };
  async function run(history=[]) {
    const route=new VoiceRoute(store,{id:'dev'},new AbortController().signal);
    route.open();
    const events=[];
    try {
      for await(const e of route.reply(speech,history)) {
        if (e.pcm) route.firstAudio(); events.push(e);
      }
      route.finish('success');
    } catch (err) { route.finish('error',err); throw err; }
    return events;
  }
  const response=await run();
  assert.equal(response[0].user,'您好');assert.equal(response.at(-1).phrase,'你好。');
  assert.equal(response.filter(e=>e.pcm).reduce((n,e)=>n+e.pcm.length,0),214);
  assert.deepEqual(tried,[[],['a']]);
  assert.equal(store.releases[0][1].httpStatus,429);
  assert.equal(store.releases[0][1].retryAfterSeconds,90);
  assert.equal(store.reports[0].previousKeyId,'a');assert.equal(store.reports[0].retryCode,'RateLimited');
  assert.equal(store.reports[0].keyId,'b');assert.ok(store.reports[0].firstAudioMs>=0);
  const previous=[{role:'assistant',content:'只有原上游可以看到的历史'}];
  await run(previous);
  assert.deepEqual(chatMessages.slice(1,-1),previous);
  alternateDestination=true;
  await run(previous);
  assert.deepEqual(chatMessages.slice(1,-1),[]);
  alternateDestination=false;
  tried.length=0;chatCode=429;
  await assert.rejects(run(),{code:'RateLimited'});assert.deepEqual(tried,[[]]);assert.equal(store.reports.at(-1).stage,'chat');
  tried.length=0;chatCode=200;denyAll=true;await assert.rejects(run(),{code:'RateLimited'});assert.equal(tried.length,2);
  store.resolveVoice=()=>({route:'fixture',mode:'fixture'});
  tried.length=0;await assert.rejects(run(),{code:'RateLimited'});assert.equal(tried.length,1);
  assert.ok(calls.every(c=>['Bearer a','Bearer b'].includes(c.key)));
});

test('ASR exhausted account is not replayed, survives restart, and routes only the next turn to a healthy pool member', async t => {
  const directory = await mkdtemp(join(tmpdir(),'nice-exhausted-'));
  let store = openStore(directory);
  const calls = [];
  const provider = http.createServer(async (req,res) => {
    for await (const chunk of req) { /* finish reading the request before rejection */ }
    calls.push(req.headers.authorization);
    res.writeHead(429,{'Content-Type':'application/json','Retry-After':'1'});
    res.end(JSON.stringify({error:{code:'insufficient_quota',type:'credit_balance_exhausted',message:'private-provider-details'}}));
  });
  const port = await listen(provider);
  t.after(async () => { await close(provider); store.close(); await rm(directory,{recursive:true,force:true}); });
  const pool = store.savePool(null,{name:'pool',cooldownSeconds:1});
  const config = {provider:'compatible',baseUrl:'http://127.0.0.1:'+port+'/v1',poolId:pool.id};
  const first = store.saveKey(null,{...config,name:'primary',priority:10,secret:'one'});
  const second = store.saveKey(null,{...config,name:'backup',priority:20,secret:'two'});
  const d = store.saveDevice(null,{name:'d',poolId:pool.id}).device;
  const route = new VoiceRoute(store,d,new AbortController().signal);
  route.open();
  const stale = store.beginVoice(d);
  await assert.rejects(async () => {
    try { for await (const _ of route.reply(speech,[])) assert.fail('no output expected'); }
    catch (err) { route.finish('error',err); throw err; }
  }, err => err.code === 'QuotaExhausted' && !err.message.includes('private-provider-details'));
  assert.deepEqual(calls,['Bearer one']);
  assert.equal(store.diagnostics(d.id).turns[0].previousKeyId,null);
  assert.equal(store.getKey(first.id).cooldownUntil,null);
  assert.equal(store.resolveVoice(d).keyId,second.id);
  assert.throws(()=>store.beginVoice('starter'),{code:'QuotaExhausted'});
  store.resumeQuota(first.id);
  store.finishVoice(stale,{outcome:'error',code:'QuotaExhausted',httpStatus:429});
  assert.equal(store.getKey(first.id).quotaBlocked,false);
  const selected = store.beginVoice(d);
  store.finishVoice(selected,{outcome:'error',code:'QuotaExhausted',httpStatus:429});
  store.close(); store=openStore(directory);
  assert.equal(store.getKey(first.id).quotaBlocked,true);
  assert.equal(store.resolveVoice(d).keyId,second.id);
  store.resumeQuota(first.id);
  assert.equal(store.resolveVoice(d).keyId,first.id);
  assert.equal(store.audit().events[0].action,'resume-quota');
});

test('bounded error parsing accepts only machine codes and avoids replaying slow, ambiguous or oversized 429 bodies', async () => {
  const classify = value => httpRejection(429,'asr',null,new Response(value).body);
  const plain = await classify(JSON.stringify({error:{message:'insufficient_quota',code:'unrecognized'}}));
  assert.equal(plain.code,'RateLimited'); assert.equal(plain.replayAllowed,false);
  const oversized = await classify(JSON.stringify({error:{code:'insufficient_quota',message:'x'.repeat(9000)}}));
  assert.equal(oversized.code,'RateLimited'); assert.equal(oversized.replayAllowed,false);
  const transient = await classify(JSON.stringify({error:{code:'rate_limit_exceeded'}}));
  assert.equal(transient.code,'RateLimited'); assert.equal(transient.replayAllowed,true);
  let stopped = false;
  const stream = new ReadableStream({cancel() {stopped=true;}});
  const late = await Promise.race([httpRejection(429,'asr',null,stream),wait(2000,undefined,{ref:false})]);
  assert.equal(late.replayAllowed,false); assert.equal(stopped,true);
});

test('Realtime preserves billing classification from rejected handshakes, error events and failed response.done', async t => {
  let scenario = 'handshake';
  const server = http.createServer(), wss = new WebSocketServer({noServer:true});
  server.on('upgrade',(req,socket,head) => {
    if (scenario === 'handshake') {
      const body = JSON.stringify({error:{type:'credit_balance_exhausted'}});
      socket.end('HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: '+body.length+'\r\nConnection: close\r\n\r\n'+body);
    } else wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws));
  });
  wss.on('connection',ws=>ws.on('message',raw=>{
    const incoming=JSON.parse(raw);
    if (incoming.type === 'session.update') {
      assert.equal(Object.hasOwn(incoming.session.audio.input.transcription,'language'),false);
      ws.send(JSON.stringify({type:'session.updated'}));
    }
    if (incoming.type === 'response.create') {
      const error={code:'insufficient_quota',message:'never forward this'};
      ws.send(JSON.stringify(scenario==='event' ? {type:'error',error}
        : {type:'response.done',response:{status:'failed',status_details:{error}}}));
    }
  }));
  const port = await listen(server);
  t.after(async()=>{for (const ws of wss.clients) ws.terminate(); await close(wss); await close(server);});
  for (scenario of ['handshake','event','response.done']) {
    const profile={mode:'realtime',route:'default',keyId:'key',realtimeUrl:'ws://127.0.0.1:'+port,
      realtimeModel:'rt',asrModel:'asr',voice:'alloy'};
    const store=memoryStore(profile), route=new VoiceRoute(store,{id:'d'},new AbortController().signal);
    route.open(); route.push(speech);
    await assert.rejects(async ()=>{
      try {for await (const _ of route.reply(speech,[])) assert.fail('no output expected');}
      catch (err) {route.finish('error',err); throw err;}
    },err=>err.code==='QuotaExhausted' && !err.message.includes('never forward'));
    assert.equal(store.reports[0].stage,'realtime');
  }
});

test('valid Retry-After controls cooldown up to 24h; pool credentials cool without replay',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-health-'));
  const store=openStore(dir);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const pool=store.savePool(null,{name:'pool',policy:'weighted',cooldownSeconds:90});
  const device=store.saveDevice(null,{name:'test',poolId:pool.id}).device;
  const selected=status=>store.saveKey(null,{name:String(status),provider:'compatible',baseUrl:'http://127.0.0.1/v1',poolId:pool.id});
  for(const [status,code,delay,expected] of [[401,'ProviderAuthenticationFailed','1000',90],[403,'ProviderPermissionDenied',null,90],
    [429,'RateLimited','900',900],[503,'ProviderUnavailable','999999999',86400]]) {
    const key=selected(status), profile=store.beginVoice(device);
    assert.equal(profile.keyId,key.id);
    const err=upstreamRejection(status,'asr',delay);
    store.finishVoice(profile,{outcome:'error',code:err.code,httpStatus:err.httpStatus,retryAfterSeconds:err.retryAfterSeconds});
    const health=store.getKey(key.id); assert.equal(health.lastFailure,code);
    const seconds=(Date.parse(health.cooldownUntil)-Date.now())/1000;
    assert.ok(Math.abs(seconds-expected)<2);
    assert.throws(()=>store.beginVoice(device),{code:'PoolUnavailable'});
  }
  assert.equal(upstreamRejection(429,'asr','oops').retryAfterSeconds,undefined);
  const byDate=upstreamRejection(503,'asr',new Date(Date.now()+120000).toUTCString()).retryAfterSeconds;
  assert.ok(byDate===120 || byDate===119);
});

test('Realtime appends upstream PCM during capture and shuts down upstream after reply',async t=>{
  const provider=http.createServer(), upstream=new WebSocketServer({server:provider});
  const append=[], actions=[], historyItems=[];
  let sawAppend;
  const uploading=new Promise(resolve=>{sawAppend=resolve;});
  upstream.on('connection',(ws,req)=>{
    assert.equal(req.headers.authorization,'Bearer test');assert.match(req.url,/model=rt/);
    const send=(type,fields={})=>ws.send(JSON.stringify({type,...fields}));
    ws.on('message',raw=>{
      const event=JSON.parse(raw); actions.push(event.type);
      if (event.type==='conversation.item.create') historyItems.push(event.item);
      if (event.type==='session.update') {
        assert.equal(event.session.audio.input.turn_detection,null);
        assert.deepEqual(event.session.audio.input.transcription,{model:'asr',language:'zh'});
        assert.equal(event.session.instructions,'你是一位旅行向导。');
        assert.equal(event.session.audio.output.voice,'marin');
        send('session.updated');
      }
      if (event.type==='input_audio_buffer.append') {append.push(Buffer.from(event.audio,'base64'));sawAppend();}
      if (event.type==='response.create') {
        send('conversation.item.input_audio_transcription.completed',{transcript:'请继续上一段。'});
        send('response.output_audio.delta',{delta:speech.toString('base64')});
        send('response.output_audio_transcript.done',{transcript:'您好。'});
        send('response.done',{response:{status:'completed'}});
      }
    });
  });
  const port=await listen(provider);t.after(async()=>{upstream.close();await close(provider);});
  const store=memoryStore({mode:'realtime',keyId:'test',key:'test',route:'default',realtimeUrl:'ws://127.0.0.1:'+port,
    realtimeModel:'rt',asrModel:'asr',inputLanguage:'zh',voice:'marin',rolePrompt:'你是一位旅行向导。'});
  const route=new VoiceRoute(store,{id:'dev'},new AbortController().signal);
  const pcm=Buffer.alloc(3200,0x22);route.open();route.push(pcm);
  await uploading; assert.ok(!actions.includes('input_audio_buffer.commit'));
  const output=[];
  const history=deviceHistory([{user:'请说四句春天。',state:'cancelled',sent:1600,played:800,
    phrases:[{end:800,text:'春天来了。'},{end:1600,text:'还没有播完。'}]}]);
  assert.deepEqual(history.map(m=>m.role),['user','assistant','system']);
  assert.equal(history[1].content,'春天来了。');
  assert.match(history[2].content,/明确要求继续时才续答/);
  for await(const part of route.reply(pcm,history)) output.push(part);
  route.finish('success');
  assert.deepEqual(historyItems,history.map(m=>({type:'message',role:m.role,
    content:[{type:m.role==='assistant' ? 'output_text' : 'input_text',text:m.content}]})));
  assert.equal(output[0].user,'请继续上一段。');assert.equal(output.at(-1).phrase,'您好。');
  assert.ok(Buffer.concat(append).length>=4800);
  assert.ok(actions.indexOf('conversation.item.create')<actions.indexOf('input_audio_buffer.commit'));
});

test('resampling preserves sample clock across odd transport boundaries',()=>{
  const data=Buffer.alloc(4800);
  for(let i=0;i<data.length/2;i++) data.writeInt16LE(Math.round(12000*Math.sin(i/9)),i*2);
  const convert=new Resampler(24000,16000), expected=convert.convert(data), split=new Resampler(24000,16000), chunks=[];
  for(let p=0;p<data.length;p+=13) chunks.push(split.convert(data.subarray(p,p+13)));
  assert.equal(expected.length,3200);assert.deepEqual(Buffer.concat(chunks),expected);
});

test('a completed follow-up retires the earlier interruption instruction and retains the heard context',()=>{
  const interrupted={user:'请说四句春天。',state:'cancelled',sent:1600,played:800,
    phrases:[{text:'春天来了。',end:800},{text:'未播出的句子。',end:1600}]};
  const next={user:'我想自己选颜色。',state:'completed',sent:800,played:800,phrases:[{text:'你想给什么选颜色？',end:800}]};
  assert.deepEqual(deviceHistory([interrupted,next]),[{role:'user',content:interrupted.user},
    {role:'assistant',content:'春天来了。'},{role:'user',content:next.user},{role:'assistant',content:'你想给什么选颜色？'}]);
});

test('malformed ASR, interrupted chat and non-PCM TTS never become completed audio jobs',async t=>{
  let phase,asrCalls=0,firstAccepted;
  const afterFirstTts = new Promise(resolve=>{firstAccepted=resolve;});
  const provider=http.createServer(async(req,res)=>{
    for await(const _ of req) { /* consume the multipart or JSON request */ }
    if (req.url.endsWith('/transcriptions')) {
      asrCalls++;res.end(JSON.stringify(phase==='asr' ? {error:{message:'provider failed'}} : {text:'你好'}));return;
    }
    if (req.url.endsWith('/completions')) {
      res.write('data: {"choices":[{"delta":{"content":"第一句。"}}]}\n\n');
      if (phase==='lateChat') await afterFirstTts;
      const finish_reason=['chat','lateChat'].includes(phase) ? 'length':'stop';
      res.end('data: '+JSON.stringify({choices:[{finish_reason,delta:{}}]})+'\n\n');return;
    }
    if (phase==='tts') {
      res.writeHead(200,{'content-type':'application/json'});res.end('{"error":"no access"} ');return;
    }
    res.end(Buffer.alloc(2400,0x21));firstAccepted();
  });
  const port=await listen(provider); t.after(()=>close(provider));
  const store=memoryStore({mode:'live',route:'pool',keyId:'a',poolId:'p',baseUrl:'http://127.0.0.1:'+port+'/v1'});
  const jobs=new TalkJobs(store);t.after(()=>jobs.close());
  for(const [stage,code] of [['asr','UpstreamError'],['chat','ReplyTooLong'],['lateChat','ReplyTooLong'],['tts','UpstreamError']]) {
    phase=stage;
    const job={status:'pending',transcript:'',reply:''};
    await jobs.execute(job,speech,{id:'dev'});
    assert.equal(job.status,'failed');assert.equal(job.audio,undefined);assert.equal(job.error,code);
    assert.equal(store.reports.at(-1).stage,stage==='lateChat' ? 'chat' : stage);
    assert.equal(store.reports.at(-1).firstAudioMs!==undefined,phase==='lateChat');
    if (stage==='chat') assert.equal(store.reports.at(-1).ttsRequests,0);
  }
  assert.equal(asrCalls,4);
});

test('an HTTP job timeout releases its active Realtime socket and model lease',async t=>{
  const provider=http.createServer(), upstream=new WebSocketServer({server:provider});
  const port=await listen(provider);
  t.after(async()=>{upstream.close();await close(provider);});
  let responded,disconnected;
  const processing=new Promise(resolve=>{responded=resolve;});
  const closed=new Promise(resolve=>{disconnected=resolve;});
  upstream.on('connection',ws=>{
    ws.once('close',disconnected);
    ws.on('message',raw=>{
      const {type}=JSON.parse(raw);
      if(type==='session.update') ws.send(JSON.stringify({type:'session.updated'}));
      if(type==='response.create') responded();
    });
  });
  const store=memoryStore({mode:'realtime',route:'default',keyId:'test',realtimeModel:'mock',
    realtimeUrl:'ws://127.0.0.1:'+port,asrModel:'asr',voice:'voice'});
  const jobs=new TalkJobs(store);t.after(()=>jobs.close());
  const job={status:'pending',transcript:'',reply:''};
  const executing=jobs.execute(job,speech,{id:'dev'});
  await processing; job.abort.abort(new DOMException('timeout','TimeoutError'));
  await Promise.all([executing,closed]);
  assert.equal(job.error,'UpstreamTimeout');assert.equal(job.status,'failed');
  assert.equal(store.releases.length,1);assert.equal(store.releases[0][1].code,'UpstreamTimeout');
});

test('already connected 20ms Arduino client picks up first saved key and later unavailability on the next turn',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-profile-'));
  const tls=loadTLS(dir,['127.0.0.1']),store=openStore(dir);
  const provider=http.createServer(async(req,res)=>{
    const chunks=[];for await (const chunk of req) chunks.push(chunk);
    if (req.url.endsWith('/transcriptions')) {res.end(JSON.stringify({text:'真实路由测试'}));return;}
    if (req.url.endsWith('/completions')) {
      res.end('data: {"choices":[{"delta":{"content":"收到。"},"finish_reason":"stop"}]}\n\n');return;
    }
    if (req.url.endsWith('/speech')) {res.end(Buffer.alloc(2400,0x11));return;}
    res.writeHead(404);res.end();
  });
  const port=await listen(provider);
  const server=createService({store,tls}), servicePort=await listen(server);
  t.after(async()=>{await close(server);await close(provider);store.close();await rm(dir,{recursive:true,force:true});});
  const token=(await readFile(join(dir,'device-token.txt'),'utf8')).trim();
  const dev=await device(servicePort,tls.ca,20,token);
  assert.equal(dev.welcome.body.mode,'fixture');
  dev.send('audio.open',1);assert.equal((await dev.read()).type,'audio.opened');
  dev.send('reply.cancel',1);assert.equal((await dev.read()).type,'turn.cancelled');
  const key=store.saveKey(null,{name:'mock',provider:'compatible',baseUrl:'http://127.0.0.1:'+port+'/v1'});
  dev.send('audio.open',2);assert.equal((await dev.read()).type,'audio.opened');
  await wait(150);
  dev.pcm(2,Buffer.alloc(640,0x21));dev.send('audio.end',2,{last_seq:0});
  assert.equal((await dev.read()).body.text,'真实路由测试');
  assert.equal((await dev.read()).type,'reply.start');
  let samples=0,seq=0,packet;
  while (Buffer.isBuffer(packet=await dev.read())) {
    assert.ok(packet.length<=656);assert.equal(packet.readUInt32LE(8),seq++);assert.equal(packet.readUInt32LE(12),Math.floor(samples/16));
    samples+=(packet.length-16)/2;
  }
  assert.equal(samples,800);assert.equal(packet.body.text,'收到。');
  assert.equal((await dev.read()).body.last_seq,seq-1);
  dev.send('playback.progress',2,{played_samples:samples,finished:true});
  const report=store.diagnostics('starter').turns[0];
  assert.equal(report.keyId,key.id);assert.equal(report.route,'default');assert.equal(report.outcome,'success');
  assert.ok(report.firstAudioMs+100 < report.durationMs);
  const pool=store.savePool(null,{name:'empty pool',policy:'weighted'});
  store.saveDevice('starter',{poolId:pool.id});
  dev.send('audio.open',3);
  assert.equal((await dev.read()).body.code,'PoolUnavailable');
  const failure=store.diagnostics('starter').turns[0];
  assert.equal(failure.poolId,pool.id);assert.equal(failure.route,'pool');assert.equal(failure.stage,'routing');
  dev.ws.close();await once(dev.ws,'close');
});

test('Arduino can connect while pinned credit is exhausted, report the routing error and recover on the same socket',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-quota-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  const store=openStore(dir);
  const server=createService({store,tls});
  const servicePort=await listen(server);
  const key=store.saveKey(null,{name:'offline mock',provider:'compatible',baseUrl:'http://127.0.0.1:1/v1'});
  store.finishVoice(store.beginVoice('starter'),{outcome:'error',code:'QuotaExhausted',httpStatus:429});
  const token=(await readFile(join(dir,'device-token.txt'),'utf8')).trim();
  const dev=await device(servicePort,tls.ca,20,token);
  t.after(async()=>{dev.ws.terminate();await close(server);store.close();await rm(dir,{recursive:true,force:true});});
  assert.equal(dev.welcome.body.ready,true);
  assert.equal(dev.welcome.body.profile_ready,false);
  dev.send('audio.open',1);
  assert.equal((await dev.read()).body.code,'QuotaExhausted');
  store.resumeQuota(key.id);
  dev.send('audio.open',2);
  assert.equal((await dev.read()).type,'audio.opened');
  dev.send('reply.cancel',2);
  assert.equal((await dev.read()).type,'turn.cancelled');
});

test('heard answers carry across pool keys, while other providers and new device connections start fresh',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-history-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  const store=openStore(dir);
  const chats=[];
  let question='三加四等于几？';
  const provider=http.createServer(async(req,res)=>{
    const chunks=[]; for await(const chunk of req) chunks.push(chunk);
    if(req.url.endsWith('/transcriptions')) {res.end(JSON.stringify({text:question}));return;}
    if(req.url.endsWith('/completions')) {
      const {messages}=JSON.parse(Buffer.concat(chunks));
      chats.push({key:req.headers.authorization,messages});
      const answer=question==='三加四等于几？' ? '七。' : messages.some(m=>m.role==='assistant' && m.content==='七。') ? '八。' : '需要前题。';
      res.end('data: '+JSON.stringify({choices:[{delta:{content:answer},finish_reason:'stop'}]})+'\n\n');return;
    }
    if(req.url.endsWith('/speech')) {res.end(speech);return;}
    res.writeHead(404);res.end();
  });
  const port=await listen(provider);
  const pool=store.savePool(null,{name:'same destination',policy:'weighted'});
  const options={provider:'compatible',baseUrl:`http://127.0.0.1:${port}/cloud`,poolId:pool.id};
  store.saveKey(null,{...options,name:'one',secret:'one'});
  store.saveKey(null,{...options,name:'two',secret:'two'});
  const lab=store.saveKey(null,{name:'other provider',provider:'compatible',baseUrl:`http://127.0.0.1:${port}/lab`});
  store.saveDevice('starter',{poolId:pool.id});
  const server=createService({store,tls}), servicePort=await listen(server);
  const token=(await readFile(join(dir,'device-token.txt'),'utf8')).trim();
  let dev=await device(servicePort,tls.ca,10,token);
  t.after(async()=>{dev.ws.terminate();await close(server);await close(provider);store.close();await rm(dir,{recursive:true,force:true});});

  async function turn(id,confirm=true) {
    dev.send('audio.open',id);
    assert.equal((await dev.read()).type,'audio.opened');
    dev.pcm(id); dev.send('audio.end',id,{last_seq:0});
    let samples=0, answer='';
    for (;;) {
      const event=await dev.read();
      if(Buffer.isBuffer(event)) {samples+=(event.length-16)/2;continue;}
      if(event.type==='transcript.final' && event.body.role==='assistant') answer=event.body.text;
      if(event.type==='reply.end') break;
      assert.notEqual(event.type,'error');
    }
    if(confirm) dev.send('playback.progress',id,{played_samples:samples,finished:true});
    return answer;
  }
  assert.equal(await turn(1),'七。');
  question='再加一呢？';
  assert.equal(await turn(2,false),'八。');
  assert.notEqual(chats[0].key,chats[1].key);
  assert.deepEqual(chats[1].messages.slice(1),[{role:'user',content:'三加四等于几？'},
    {role:'assistant',content:'七。'},{role:'user',content:'再加一呢？'}]);
  await turn(3);
  assert.ok(chats[2].messages.some(m=>m.role==='system' && m.content.includes('未确认播完')));
  assert.ok(!chats[2].messages.some(m=>m.role==='assistant' && m.content==='八。'));
  store.saveDevice('starter',{keyId:lab.id,poolId:null});
  const fresh=[{role:'user',content:question}];
  assert.equal(await turn(4),'需要前题。');
  assert.deepEqual(chats[3].messages.slice(1),fresh);
  store.saveDevice('starter',{keyId:null,poolId:pool.id});
  assert.equal(await turn(5),'需要前题。');
  assert.deepEqual(chats[4].messages.slice(1),fresh);
  const closed=once(dev.ws,'close');dev.ws.close();await closed;
  dev=await device(servicePort,tls.ca,10,token);
  assert.equal(await turn(1),'需要前题。');
  assert.deepEqual(chats[5].messages.slice(1),fresh);

  const owner = await store.saveUser(null,{username:'device-owner',displayName:'测试用户',password:'local-fixture-password-21'});
  const transferred = once(dev.ws,'close');
  store.saveDevice('starter',{ownerId:owner.id});
  await transferred;
  dev=await device(servicePort,tls.ca,10,token);
  store.savePersonalDevice(owner.id,'starter',{rolePrompt:'你是算术老师。',voice:'alloy'});
  await turn(1);
  assert.equal(chats.at(-1).messages[0].content,'你是算术老师。');
  store.savePersonalDevice(owner.id,'starter',{rolePrompt:'只回答一个数字。'});
  await turn(2);
  assert.deepEqual(chats.at(-1).messages,[{role:'system',content:'只回答一个数字。'},...fresh]);

  const headers={Authorization:'Bearer '+token,'Content-Type':'application/octet-stream'};
  const created=await request(servicePort,tls.ca,'/v1/talk',{method:'POST',headers,data:speech});
  assert.equal(created.code,202);
  const path='/v1/talk/'+JSON.parse(created.body).id;
  const removed=once(dev.ws,'close');
  store.saveDevice('starter',{ownerId:null});
  await removed;
  assert.equal((await request(servicePort,tls.ca,path,{headers})).code,404);
  assert.equal((await request(servicePort,tls.ca,path+'/audio',{headers})).code,404);

  store.saveDevice('starter',{ownerId:owner.id});
  const firstBytes=new Promise(resolve=>server.once('request',req=>req.once('data',resolve)));
  const upload=https.request({hostname:'127.0.0.1',port:servicePort,path:'/v1/talk',method:'POST',ca:tls.ca,headers,agent:false});
  const response=once(upload,'response');
  upload.write(speech.subarray(0,160)); await firstBytes;
  store.saveDevice('starter',{ownerId:null});
  store.saveDevice('starter',{ownerId:owner.id});
  upload.end(speech.subarray(160));
  const [rejected]=await response; rejected.resume();
  assert.equal(rejected.statusCode,401);
});

test('cascade overlaps the next TTS startup with current playout, preserving wire order and bounded cancellation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-tts-gap-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  // Each piece fills its own TTS group, so this exercises adjacent request prefetch.
  const phrases=['甲','乙','丙'].map(letter=>letter.repeat(100)+'。');
  const requests=[], interrupted=[];
  const latency=180, phraseMs=400;
  let cancelTest=false, answer=phrases.join(''), question='说三句', duration=phraseMs;
  const upstreamChats=[];
  const provider=http.createServer(async(req,res)=>{
    const parts=[];for await(const part of req) parts.push(part);
    if(req.url.endsWith('/transcriptions')) {res.end(JSON.stringify({text:question}));return;}
    if(req.url.endsWith('/completions')) {
      upstreamChats.push(JSON.parse(Buffer.concat(parts)).messages);
      res.end('data: '+JSON.stringify({choices:[{delta:{content:answer},finish_reason:'stop'}]})+'\n\n');return;
    }
    const {input}=JSON.parse(Buffer.concat(parts));
    const index=phrases.indexOf(input);assert.ok(index>=0);
    requests.push({input,at:performance.now()});
    const pcm=Buffer.alloc(duration*48);
    for(let i=0;i<pcm.length;i+=2) pcm.writeInt16LE((index+1)*1000,i);
    if(cancelTest && index===1) {
      res.write(pcm.subarray(0,480));
      res.once('close',()=>interrupted.push(input));return;
    }
    await wait(latency);res.end(pcm);
  });
  const port=await listen(provider);
  const store=memoryStore({mode:'live',route:'default',provider:'compatible',baseUrl:`http://127.0.0.1:${port}/v1`,
    asrModel:'asr',chatModel:'chat',ttsModel:'tts',voice:'voice'});
  const server=createService({store,tls});
  const servicePort=await listen(server);
  let dev=await device(servicePort,tls.ca,10,'token',{playback_lead_ms:120});
  assert.equal(dev.welcome.body.playback_lead_ms,120);
  t.after(async()=>{dev.ws.terminate();provider.closeAllConnections();await close(server);await close(provider);await rm(dir,{recursive:true,force:true});});
  async function begin(id) {
    dev.send('audio.open',id);assert.equal((await dev.read()).type,'audio.opened');
    dev.pcm(id);dev.send('audio.end',id,{last_seq:0});
  }
  const start=performance.now();await begin(1);
  const frames=[];let caption;
  for(;;){
    const event=await dev.read();
    if(Buffer.isBuffer(event)) {frames.push({at:performance.now(),sample:event.readInt16LE(16),seq:event.readUInt32LE(8)});continue;}
    if(event.body.role==='assistant') caption=event.body.text;
    if(event.type==='reply.end') break;
    assert.notEqual(event.type,'error');
  }
  assert.equal(caption,phrases.join(''));
  assert.deepEqual(requests.map(v=>v.input),phrases);
  assert.equal(frames.length,phraseMs/10*phrases.length);
  frames.forEach((f,i)=>{assert.equal(f.seq,i);assert.equal(f.sample,1000*(1+Math.floor(i/(phraseMs/10))));});
  const n=phraseMs/10;
  const gaps=[frames[n].at-frames[n-1].at,frames[2*n].at-frames[2*n-1].at];
  const jitter=frames.slice(1).map((f,i)=>f.at-frames[i].at).sort((a,b)=>a-b);
  t.diagnostic(`source TTS startup ${latency}ms, sentence audio ${phraseMs}ms, first frame ${Math.round(frames[0].at-start)}ms, wire span ${Math.round(frames.at(-1).at-frames[0].at)}ms, boundary intervals ${gaps.map(Math.round)}ms, overall frame p95 ${Math.round(jitter[Math.ceil(.95*jitter.length)-1])}ms`);
  assert.ok(requests[1].at<frames[n-1].at,'second TTS should start before first sentence playout ends');
  assert.ok(requests[2].at-frames[0].at>phraseMs-120-100,'at most one sentence ahead');
  assert.ok(gaps.every(gap=>gap<latency),'the HTTP startup should be hidden by current speech');
  requests.length=0;cancelTest=true;await begin(2);
  while(!Buffer.isBuffer(await dev.read())) {}
  for(let i=0;i<50 && requests.length<2;i++) await wait(5);
  assert.deepEqual(requests.map(v=>v.input),phrases.slice(0,2));
  dev.send('reply.cancel',2,{played_samples:0});
  let event;do {event=await dev.read();} while(Buffer.isBuffer(event));
  assert.equal(event.type,'turn.cancelled');
  for(let i=0;i<50 && !interrupted.length;i++) await wait(5);
  assert.deepEqual(interrupted,[phrases[1]]);
  assert.equal(requests.length,2);

  cancelTest=false;answer=phrases[0];question='想自己選擇顏色';duration=1000;
  async function single(id) {
    requests.length=0;await begin(id);
    const times=[];
    for (;;) {
      const event=await dev.read();
      if (Buffer.isBuffer(event)) {assert.equal(event.readUInt32LE(8),times.length);times.push(performance.now());}
      else if (event.type==='reply.end') break;
      else assert.notEqual(event.type,'error');
    }
    assert.deepEqual(requests.map(r=>r.input),[phrases[0]]);
    assert.equal(times.length,100);
    const span=times.at(-1)-times[0];
    const peakLead=Math.max(...times.map((at,i)=>(i+1)*10-(at-times[0])));
    t.diagnostic(`single sentence, ${dev.welcome.body.playback_lead_ms}ms negotiated, 100 x 10ms frames, span ${Math.round(span)}ms, peak queued media estimate ${Math.round(peakLead)}ms`);
    return {span,peakLead};
  }
  const buffered=await single(3);
  const latest=upstreamChats.at(-1);
  assert.deepEqual(latest.at(-1),{role:'user',content:'想自己選擇顏色'});
  const markers=latest.filter(m=>m.role==='system' && m.content.includes('未确认播完'));
  assert.equal(markers.length,1);assert.equal(latest.at(-2),markers[0]);
  assert.match(markers[0].content,/优先回应用户最新说的内容/);assert.match(markers[0].content,/澄清问题/);
  assert.ok(buffered.peakLead<160,'120ms lead remains bounded with allowance for client-side timestamp jitter');
  const closed=once(dev.ws,'close');dev.ws.close();await closed;
  dev=await device(servicePort,tls.ca);
  assert.equal(dev.welcome.body.playback_lead_ms,0);
  await single(1);
});

function modeledPlayout(arrivals, endAt, startupMs) {
  const frameMs=10;
  const startAt=arrivals[startupMs/frameMs-1] ?? endAt;
  let cursor=startAt,emptyMs=0,largestStarvation=0,starvedAt=null,maxReceiveGap=0;
  for (let i=0;i<arrivals.length;i++) {
    if (i) maxReceiveGap=Math.max(maxReceiveGap,arrivals[i]-arrivals[i-1]);
    const starvation=Math.max(0,arrivals[i]-cursor);
    if (starvation>largestStarvation) {largestStarvation=starvation;starvedAt=i;}
    emptyMs+=starvation;
    cursor=Math.max(cursor,arrivals[i])+frameMs;
  }
  return {startAt,emptyMs,largestStarvation,starvedAt,maxReceiveGap};
}

test('sample-clock pacing strictly covers a 370 ms upstream pause within a 400 ms playout reserve',()=>{
  const epoch=1000,frameMs=10;
  function schedule(frames,lead,available) {
    let deadline=0;
    return Array.from({length:frames},(_,i)=>{
      const sentAt=Math.max(deadline,epoch+available(i));
      deadline=nextAudioDeadline(deadline,sentAt,frameMs,frameMs,lead);
      return sentAt;
    });
  }
  // The provider produces 20 ms chunks on a real-time sample clock. Chunk 30
  // arrives 370 ms after its predecessor and later chunks retain that offset.
  const available=i=>Math.floor(i/2)*20+(i>=60 ? 350 : 0);
  const shallow=schedule(140,120,available),deep=schedule(140,480,available);
  const old=modeledPlayout(shallow,shallow.at(-1),90);
  const better=modeledPlayout(deep,deep.at(-1),400);
  assert.equal(old.emptyMs,270);assert.equal(old.starvedAt,60);
  assert.equal(better.emptyMs,0);assert.equal(better.maxReceiveGap,370);
  assert.equal(better.startAt-epoch,380);
  const warm=schedule(140,480,()=>0);
  assert.equal(warm[47],epoch);assert.equal(warm[48],epoch+10);
  assert.equal(modeledPlayout(warm,warm.at(-1),400).startAt,epoch);
  assert.equal(modeledPlayout(warm,warm.at(-1),400).emptyMs,0);
  const short=schedule(8,480,()=>0);
  assert.equal(modeledPlayout(short,short.at(-1),400).startAt,epoch);
});

test('ready adjacent sentences share slow TTS requests, with honest playback history for partially heard groups',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-tts-group-'));
  const tls=loadTLS(dir,['127.0.0.1']);
  const sentences=['柠檬通常是黄色的。','未成熟时也可能呈绿色。','成熟的柠檬颜色鲜亮。','它的香气清新。','草莓成熟后多是红色。','果实上还有小小的籽。'];
  const startupMs=550,mediaMs=180,requests=[],chats=[];
  let answer=sentences,firstTextAt,cloudStarts=[];
  const model=http.createServer(async(req,res)=>{
    const parts=[];for await(const part of req) parts.push(part);
    if(req.url.endsWith('/transcriptions')) {res.end(JSON.stringify({text:'测试问题'}));return;}
    if(req.url.endsWith('/completions')) {
      chats.push(JSON.parse(Buffer.concat(parts)).messages);
      firstTextAt=performance.now();
      for(const [index,text] of answer.entries()) {
        // The first four sentences are ready in one transport delivery. Later
        // chunks arrive while the deliberately slow first TTS request is pending.
        if(index>=4) await wait(8);
        res.write('data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:index===answer.length-1 ? 'stop' : null}]})+'\n\n');
      }
      res.end();return;
    }
    const {input}=JSON.parse(Buffer.concat(parts));requests.push(input);cloudStarts.push(performance.now());
    const included=sentences.filter(sentence=>input.includes(sentence));assert.equal(included.join(''),input);
    await wait(startupMs);
    const chunks=included.map(sentence=>{const buffer=Buffer.alloc(mediaMs*48);for(let i=0;i<buffer.length;i+=2)buffer.writeInt16LE((sentences.indexOf(sentence)+1)*1000,i);return buffer;});
    res.end(Buffer.concat(chunks));
  });
  const port=await listen(model),store=memoryStore({mode:'live',route:'default',provider:'compatible',baseUrl:`http://127.0.0.1:${port}/v1`,
    asrModel:'asr',chatModel:'chat',ttsModel:'tts',voice:'voice'});
  const server=createService({store,tls}),dev=await device(await listen(server),tls.ca,10,'token',{playback_lead_ms:120});
  t.after(async()=>{dev.ws.terminate();model.closeAllConnections();await close(server);await close(model);await rm(dir,{recursive:true,force:true});});
  async function run(id) {
    requests.length=0;cloudStarts=[];const frames=[];let transcript;
    dev.send('audio.open',id);assert.equal((await dev.read()).type,'audio.opened');dev.pcm(id);dev.send('audio.end',id,{last_seq:0});
    for(;;){const event=await dev.read();if(Buffer.isBuffer(event)){assert.equal(event.readUInt32LE(8),frames.length);frames.push({at:performance.now(),value:event.readInt16LE(16)});continue;}
      if(event.body.role==='assistant')transcript=event.body.text;if(event.type==='reply.end')break;assert.notEqual(event.type,'error');}
    const gaps=frames.slice(1).map((frame,i)=>frame.at-frames[i].at);
    t.diagnostic(`${answer.length} ready sentences, TTS startup ${startupMs}ms, ${requests.length} TTS requests, first TTS dispatch ${Math.round(cloudStarts[0]-firstTextAt)}ms after first sentence, largest WSS frame gap ${Math.round(Math.max(...gaps))}ms`);
    assert.equal(transcript,answer.join(''));assert.equal(frames.length,answer.length*mediaMs/10);
    frames.forEach((frame,i)=>assert.equal(frame.value,(sentences.indexOf(answer[Math.floor(i*10/mediaMs)])+1)*1000));
    return Math.max(...gaps);
  }
  const maxGap=await run(1);
  const sixRequests=[...requests];
  // The first group contains four sentences. A receipt for only the first two cannot confirm its full text.
  dev.send('playback.progress',1,{played_samples:mediaMs*2*16});
  answer=[sentences[0]];await run(2);
  assert.deepEqual(requests,answer);
  assert.equal(store.reports[0].ttsRequests,2);assert.equal(store.reports[1].ttsRequests,1);
  assert.deepEqual(sixRequests,[sentences.slice(0,4).join(''),sentences.slice(4).join('')]);
  assert.ok(maxGap<startupMs/2);assert.ok(!chats[1].some(m=>m.role==='assistant'));
  answer=sentences.slice(0,4);await run(3);
  assert.deepEqual(requests,[answer.join('')]);assert.equal(store.reports[2].ttsRequests,1);
});

test('real WSS preserves frames and reports a controlled in-sentence TTS stall under Windows timer jitter',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-wss-tts-stall-'));
  const tls=loadTLS(dir,['127.0.0.1']),store=openStore(dir);
  const rateBytesPerMs=48,chunkMs=20;
  let testCase='stalled',cloudFirstAt;
  const provider=http.createServer(async(req,res)=>{
    for await(const part of req) { /* drain mock upload */ }
    if(req.url.endsWith('/transcriptions')) {res.end(JSON.stringify({text:'读一句话'}));return;}
    if(req.url.endsWith('/completions')) {
      res.end('data: '+JSON.stringify({choices:[{delta:{content:'一段完整回复。'},finish_reason:'stop'}]})+'\n\n');return;
    }
    cloudFirstAt=performance.now();
    if(testCase==='warm' || testCase==='short') {
      res.end(Buffer.alloc(rateBytesPerMs*(testCase==='short' ? 80 : 1400),1));return;
    }
    for(let i=0;i<70;i++) {
      const due=cloudFirstAt+i*chunkMs+(i>=30 ? 370-chunkMs : 0);
      const delay=due-performance.now();if(delay>0) await wait(delay);
      res.write(Buffer.alloc(rateBytesPerMs*chunkMs,1));
    }
    res.end();
  });
  const upstreamPort=await listen(provider);
  store.saveKey(null,{name:'test',provider:'compatible',baseUrl:`http://127.0.0.1:${upstreamPort}/v1`});
  const server=createService({store,tls}),servicePort=await listen(server);
  const token=(await readFile(join(dir,'device-token.txt'),'utf8')).trim();
  let dev=await device(servicePort,tls.ca,10,token,{playback_lead_ms:120});
  t.after(async()=>{dev.ws.terminate();await close(server);await close(provider);store.close();await rm(dir,{recursive:true,force:true});});

  async function measure(id,startupMs) {
    dev.send('audio.open',id);assert.equal((await dev.read()).type,'audio.opened');
    const committed=performance.now(),cpuStart=process.cpuUsage();
    dev.pcm(id);dev.send('audio.end',id,{last_seq:0});
    const arrivals=[];let endAt;
    for(;;){
      const packet=await dev.read();
      if(Buffer.isBuffer(packet)) {
        assert.equal(packet.readUInt32LE(8),arrivals.length);
        assert.equal(packet.readUInt32LE(12),arrivals.length*10);assert.equal(packet.length,336);
        arrivals.push(performance.now());
      }
      else if(packet.type==='reply.end') {endAt=performance.now();break;}
      else assert.notEqual(packet.type,'error');
    }
    const report=store.diagnostics('starter').turns[0];
    assert.equal(report.playbackLeadMs,dev.welcome.body.playback_lead_ms);
    assert.equal(report.txFrames,arrivals.length);
    const first=arrivals[0];
    const {startAt,emptyMs,starvedAt,largestStarvation,maxReceiveGap}=modeledPlayout(arrivals,endAt,startupMs);
    const cpu=process.cpuUsage(cpuStart),cpuPercent=Math.round((cpu.user+cpu.system)/(endAt-committed)/10);
    t.diagnostic(`${testCase}, send lead ${report.playbackLeadMs}ms, modeled device startup target ${startupMs}ms, first frame from provider ${Math.round(first-cloudFirstAt)}ms, commit to first frame ${Math.round(first-committed)}ms, prefill wall ${Math.round(startAt-first)}ms, modeled missing ${Math.round(emptyMs)}ms, largest starvation ${Math.round(largestStarvation)}ms at frame ${starvedAt??'none'}, max receiver gap ${Math.round(maxReceiveGap)}ms, server tx max ${report.maxTxGapMs}ms, PCM wait max ${report.maxPcmWaitMs}ms, gaps>100ms ${report.txGapsOver100Ms}, test process CPU ${cpuPercent}% of one core`);
    const alternate=modeledPlayout(arrivals,endAt,startupMs===400 ? 90 : 400);
    return {emptyMs,alternateMissing:alternate.emptyMs,maxReceiveGap,report,startup:startAt-first,frames:arrivals.length};
  }
  const shallow=await measure(1,90);
  const closed=once(dev.ws,'close');dev.ws.close();await closed;
  dev=await device(servicePort,tls.ca,10,token,{playback_lead_ms:900});
  assert.equal(dev.welcome.body.playback_lead_ms,480);
  const deep=await measure(1,400);
  for(const result of [shallow,deep]) {
    assert.equal(result.frames,140);assert.ok(result.report.maxTxGapMs>=280);
    assert.ok(result.report.maxPcmWaitMs>=280);assert.ok(result.report.txGapsOver100Ms>=1);assert.ok(result.maxReceiveGap>=280);
  }
  // Compare both reserves on each identical measured arrival trace. The OS
  // can introduce additional stalls besides the single injected provider gap.
  assert.ok(shallow.emptyMs>180);assert.ok(shallow.emptyMs-shallow.alternateMissing>150);
  assert.ok(deep.alternateMissing-deep.emptyMs>150);
  testCase='warm';const warm=await measure(2,400);
  assert.equal(warm.frames,140);assert.ok(warm.startup<140);
  testCase='short';const short=await measure(3,400);
  assert.equal(short.frames,8);assert.ok(short.startup<100);
});
