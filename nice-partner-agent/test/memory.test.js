import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryStore} from '../src/memory-store.js';
import {VoiceAgent} from '../src/agent.js';
import {createAgentServer} from '../src/server.js';

test('account memory persists encrypted, deduplicates, isolates users and supports correction, deletion and pause',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-agent-memory-'));
  let db=new MemoryStore(dir), agent=new VoiceAgent(db);
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
  const run=(text,userId='alice',deviceId='desk')=>agent.respond({userId,deviceId,
    epoch:db.settings(userId).epoch,text,signal:new AbortController().signal});
  assert.equal(db.settings('alice').enabled,false);
  assert.match((await run('记住，我叫林小鹿。')).reply,/暂停/);
  assert.deepEqual(db.personalMemory('alice').items,[]);
  db.setMemoryEnabled('alice',{enabled:true});
  await run('记住，我叫林小鹿。');await run('我叫林小鹿。');await run('我喜欢爵士乐。');await run('我喜欢无糖咖啡。');
  assert.equal(db.personalMemory('alice').items.length,3);
  await run('我喜欢摇滚吗？');await run('今天同事说他叫老王。');
  assert.equal(db.personalMemory('alice').items.length,3);
  assert.match((await run('我叫什么名字？','alice','kitchen')).reply,/林小鹿/);
  const {messages}=await run('推荐一首爵士乐');
  assert.deepEqual(JSON.parse(messages[1].content).savedFacts,[['喜好 1','爵士乐']]);
  assert.deepEqual((await run('三加四等于几')).messages,[]);
  db.close();
  assert.ok(!(await readFile(join(dir,'agent.sqlite3'))).includes(Buffer.from('林小鹿')));
  db=new MemoryStore(dir);agent=new VoiceAgent(db);
  db.setMemoryEnabled('bob',{enabled:true});
  assert.doesNotMatch((await run('我叫什么名字？','bob')).reply,/林小鹿/);
  const name=db.personalMemory('alice').items.find(i=>i.label==='称呼');
  assert.throws(()=>db.deleteMemory('bob',name.id),{code:'NotFound'});
  db.saveMemory('alice',{label:'称呼',value:'小雨'},name.id);
  assert.match((await run('我叫什么名字？')).reply,/小雨/);
  db.setMemoryEnabled('alice',{enabled:false});
  assert.deepEqual((await run('想听音乐')).messages,[]);
  db.setMemoryEnabled('alice',{enabled:true});
  await run('请忘记我的称呼。');
  assert.ok(!db.personalMemory('alice').items.some(i=>i.label==='称呼'));
});

test('Agent returns a JSON error when a request exceeds the body limit',async t=>{
  const token='test-token'.repeat(4);
  const server=createAgentServer({store:{},token});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const response=await new Promise((resolve,reject)=>{
    const req=request(`http://127.0.0.1:${server.address().port}/v1/users/alice/memory`,{
      method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'}
    },async res=>{
      try {
        const chunks=[];
        for await (const chunk of res) chunks.push(chunk);
        resolve([res.statusCode,JSON.parse(Buffer.concat(chunks)),res.headers.connection]);
      } catch (err) {reject(err);}
      finally {req.destroy();}
    });
    req.on('error',reject);
    req.setTimeout(3000,()=>req.destroy(new Error('Upload rejection timed out')));
    req.write(JSON.stringify({label:'自定义',value:'a'.repeat(17000)}));
  });
  assert.equal(response[0],413);
  assert.equal(response[1].error,'TooLarge');
  assert.equal(response[2],'close');
});

test('tools dispatch only from the latest utterance and receive server-bound identity and cancellation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nice-agent-tool-')), db=new MemoryStore(dir);
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
  const calls=[];
  const tool={name:'test.music',match:text=>text==='播放测试曲' ? {title:'测试曲'} : null,
    run:async(args,ctx)=>{calls.push([args,ctx]);return '正在播放测试曲。';}};
  const agent=new VoiceAgent(db,[tool]), signal=new AbortController().signal;
  assert.throws(()=>agent.register(tool));
  db.setMemoryEnabled('alice',{enabled:true});db.saveMemory('alice',{label:'收藏',value:'播放测试曲'});
  const ctx={userId:'alice',deviceId:'desk',epoch:1,signal};
  assert.ok((await agent.respond({...ctx,text:'我有什么收藏'})).messages.length);
  assert.equal(calls.length,0);
  assert.equal((await agent.respond({...ctx,text:'播放测试曲'})).reply,'正在播放测试曲。');
  assert.deepEqual(calls,[[{title:'测试曲'},{userId:'alice',deviceId:'desk',signal}]]);
  agent.register({name:'test.slow',match:text=>text==='慢查询' ? {} : null,run:()=>new Promise(()=>{})});
  const cancel=new AbortController();
  const pending=agent.respond({...ctx,text:'慢查询',signal:cancel.signal});
  await Promise.resolve();
  cancel.abort();
  await assert.rejects(pending,{name:'AbortError'});
});
