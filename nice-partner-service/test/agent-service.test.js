import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import http from 'node:http';
import {WebSocketServer} from 'ws';
import {startAgent} from '../src/agent-process.js';
import {voiceReply,startInput} from '../src/voice.js';
import {openStore,handleAdmin} from '../src/management.js';

async function eventually(fn) {
  for(let i=0;i<120;i++) {try {const value=await fn();if(value)return value;}catch {}await delay(50);}
  assert.fail('Agent did not reach expected state');
}
async function setup(t) {
  const dir=await mkdtemp(join(tmpdir(),'nice-gateway-agent-')), runner=startAgent(dir);
  const client=runner.client, signal=new AbortController().signal;
  await eventually(()=>client.address);
  const stop=async()=>{runner.close();await eventually(()=>!client.address);};
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true,maxRetries:15,retryDelay:80});});
  await client.request('alice','memory/settings','PATCH',{enabled:true});
  const owner={userId:'alice',revision:0};
  const turn=(device='desk')=>client.forDevice(device,()=>owner,signal);
  return {client,turn,owner,signal,stop};
}
const pcm=Buffer.alloc(6400);
for(let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(Math.round(Math.sin(i/10)*5000),i);

test('real Agent process: Live speech stores and recalls across devices, ownership and outage isolation, supervised restart',async t=>{
  const {client,turn,owner,signal,stop}=await setup(t);
  const spoken=[],chats=[];
  let input='请记住，我叫小林。';
  const provider=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    if(req.url==='/audio/transcriptions') return res.end(JSON.stringify({text:input}));
    const body=JSON.parse(Buffer.concat(chunks));
    if(req.url==='/audio/speech'){spoken.push(body.input);res.setHeader('content-type','audio/pcm');return res.end(pcm);}
    chats.push(body.messages);res.end('data: '+JSON.stringify({choices:[{delta:{content:'你好。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');t.after(()=>new Promise(r=>provider.close(r)));
  const profile={mode:'live',baseUrl:'http://127.0.0.1:'+provider.address().port,metrics:{},voice:'alloy',asrModel:'asr',chatModel:'chat',ttsModel:'tts'};
  async function speak(text,device='desk'){
    input=text;const events=[];
    for await (const e of voiceReply(profile,pcm,[],signal,null,turn(device))) events.push(e);
    assert.ok(events.some(e=>e.pcm?.length));
    return events.at(-1).phrase;
  }
  assert.match(await speak(input),/小林/);assert.equal(chats.length,0);
  assert.match(await speak('我叫什么名字？','kitchen'),/小林/);
  const related='请按我的称呼和我打个招呼';
  await speak(related);assert.match(JSON.stringify(chats.at(-1)),/小林/);
  await speak('讲个故事');assert.doesNotMatch(JSON.stringify(chats.at(-1)),/savedFacts/);
  const stale=turn();await stale.ready;owner.userId='bob';
  assert.deepEqual(await stale.run('记住，我叫新主人'),{});
  await speak(related);assert.doesNotMatch(JSON.stringify(chats.at(-1)),/小林/);
  owner.userId='alice';
  const address=client.address;
  assert.equal((await fetch(address+'/v1/health')).status,401);
  const health=await client.health();
  assert.ok(Number.isSafeInteger(health.pid) && health.pid!==process.pid);
  process.kill(health.pid);
  await eventually(()=>client.address!==address && client.address);
  assert.match(await speak('我叫什么名字？'),/小林/);
  await stop();await speak(related);
  assert.doesNotMatch(JSON.stringify(chats.at(-1)),/小林/);
  assert.match(await speak('请记住，我叫阿杰。'),/离线/);
});

test('Realtime dispatches only after final ASR, speaks the tool result and recalls stored facts',async t=>{
  const {client,turn,signal}=await setup(t);
  let transcript='我住在成都。';
  const injected=[];
  const wsServer=new WebSocketServer({port:0,host:'127.0.0.1'});await once(wsServer,'listening');
  t.after(()=>new Promise(r=>wsServer.close(r)));
  wsServer.on('connection',ws=>ws.on('message',raw=>{
    const event=JSON.parse(raw);
    const send=(type,fields={})=>ws.send(JSON.stringify({type,...fields}));
    if(event.type==='session.update') send('session.updated');
    if(event.type==='input_audio_buffer.commit') send('conversation.item.input_audio_transcription.completed',{transcript});
    if(event.type==='conversation.item.create') injected.push(event.item);
    if(event.type==='response.create'){
      send('response.output_audio.delta',{delta:pcm.toString('base64')});
      send('response.output_audio_transcript.done',{transcript:'好的。'});
      send('response.done',{response:{status:'completed'}});
    }
  }));
  async function speak(){
    const a=turn();await a.ready;
    const rt=startInput({mode:'realtime',realtimeUrl:'ws://127.0.0.1:'+wsServer.address().port,realtimeModel:'test',voice:'alloy'},signal);
    try {rt.push(pcm);for await(const e of rt.results([],a)){}}
    finally {rt.close();}
  }
  await speak();
  assert.ok(injected.some(i=>i.content[0].text.includes('记住了')));
  assert.equal((await client.request('alice','memory')).items[0].value,'成都');
  injected.length=0;transcript='我常住的城市周末有什么好玩的';await speak();
  assert.ok(injected.some(i=>i.content[0].text.includes('savedFacts') && i.content[0].text.includes('成都')));
  injected.length=0;transcript='三加四等于几';await speak();
  assert.ok(!injected.some(i=>i.content[0].text.includes('savedFacts')));
});

test('personal console proxies memory only for the authenticated account, enforces CSRF and handles an offline Agent',async t=>{
  const {client,stop}=await setup(t);
  const dir=await mkdtemp(join(tmpdir(),'nice-memory-console-')),store=openStore(dir);
  const gateway=http.createServer((req,res)=>handleAdmin(req,res,store,client));
  gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
  t.after(async()=>{await new Promise(r=>gateway.close(r));store.close();await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+gateway.address().port+'/api/user/';
  const call=(path,method='GET',data,headers={})=>fetch(base+path,{method,
    headers:{'content-type':'application/json',...headers},body:data===undefined?undefined:JSON.stringify(data)});
  async function login(username){
    const password='temporary-test-password';
    await store.saveUser(null,{username,password});
    const res=await call('login','POST',{username,password});
    const session=await res.json();return {cookie:res.headers.get('set-cookie').split(';')[0],'x-csrf-token':session.csrfToken};
  }
  const alice=await login('alice'),bob=await login('bob');
  const adminBase=base.replace('/api/user/','/api/admin/');
  assert.equal((await fetch(adminBase+'agent')).status,401);
  const adminLogin=await fetch(adminBase+'login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({password:(await readFile(join(dir,'admin-password.txt'),'utf8')).trim()})});
  const adminHeaders={cookie:adminLogin.headers.get('set-cookie').split(';')[0]};
  assert.equal((await (await fetch(adminBase+'agent',{headers:adminHeaders})).json()).status,'ok');
  assert.equal((await call('memory')).status,401);
  assert.equal((await call('memory/settings','PATCH',{enabled:true},{cookie:alice.cookie})).status,403);
  assert.equal((await call('memory/settings','PATCH',{enabled:true},alice)).status,200);
  const saved=await (await call('memory','POST',{label:'称呼',value:'小林'},alice)).json();
  const id=saved.items[0].id;
  assert.deepEqual((await (await call('memory','GET',undefined,bob)).json()).items,[]);
  assert.equal((await call('memory/'+id,'DELETE',undefined,bob)).status,404);
  assert.equal((await call('memory/'+id,'PATCH',{label:'称呼',value:'阿林'},alice)).status,200);
  assert.equal((await call('memory/'+id,'DELETE',undefined,alice)).status,200);
  await stop();
  assert.equal((await fetch(adminBase+'agent',{headers:adminHeaders})).status,503);
  assert.equal((await call('memory','GET',undefined,alice)).status,503);
  assert.equal((await call('state','GET',undefined,alice)).status,200);
});
