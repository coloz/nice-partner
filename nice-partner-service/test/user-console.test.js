import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, handleAdmin } from '../src/management.js';

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'nice-personal-'));
  const instance={dir,store:openStore(dir)};
  t.after(()=>{instance.store.close();rmSync(dir,{recursive:true,force:true});});
  return instance;
}
const password='long test passphrase 123';

test('upgrading unassigned devices keeps their original credentials and inherits existing voice settings',t=>{
  const site=setup(t),store=site.store;
  const token=readFileSync(join(site.dir,'device-token.txt'),'utf8').trim();
  const key=store.saveKey(null,{name:'before upgrade',provider:'compatible',baseUrl:'http://127.0.0.1/v1',voice:'customVoice'});
  store.db.exec(`DROP INDEX devices_by_owner;
    ALTER TABLE managed_devices DROP COLUMN owner_id;
    ALTER TABLE managed_devices DROP COLUMN role_prompt;
    ALTER TABLE managed_devices DROP COLUMN voice_override;
    ALTER TABLE managed_devices DROP COLUMN persona_revision;
    DROP TABLE user_accounts;`);
  store.close();site.store=openStore(site.dir);
  const device=site.store.authenticateDevice(token);
  assert.equal(device.id,'starter');assert.equal(device.ownerId,null);
  assert.deepEqual({...site.store.devicePreferences('starter')},{ownerId:null,rolePrompt:'',voice:null,personaRevision:0});
  const route=site.store.resolveVoice('starter');assert.equal(route.keyId,key.id);assert.equal(route.voice,'customVoice');
});

test('personal console isolates sessions and ownership, enforces CSRF, persists preferences and revokes old logins',async t=>{
  const site=setup(t),store=site.store;
  const server=createServer(async(req,res)=>{if(!await handleAdmin(req,res,store)) {res.writeHead(404);res.end();}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const request=(path,method='GET',data,session={},extra={})=>fetch(origin+path,{method,headers:{'content-type':'application/json',...session,...extra},
    body:data===undefined ? undefined : JSON.stringify(data)});
  async function login(scope,input) {
    const res=await request('/api/'+scope+'/login','POST',input);assert.equal(res.status,200);
    const cookie=res.headers.get('set-cookie');const data=await res.json();
    assert.ok(cookie.includes('HttpOnly; Secure; SameSite=Strict; Path=/api/'+scope));
    return {cookie:cookie.split(';')[0],'x-csrf-token':data.csrfToken};
  }
  const admin=await login('admin',{password:readFileSync(join(site.dir,'admin-password.txt'),'utf8').trim()});
  const addUser=(username,pw=password)=>request('/api/admin/users','POST',{username,displayName:username,password:pw},admin);
  assert.equal((await addUser('bad','short')).status,400);
  const alice=(await (await addUser('ALICE')).json()).user;
  const bob=(await (await addUser('bob')).json()).user;
  assert.equal(alice.username,'alice');assert.deepEqual(Object.keys(alice).sort(),['id','username','displayName','enabled','createdAt'].sort());
  assert.equal((await addUser('Alice')).status,409);
  const hashes=store.db.prepare('SELECT password_hash,password_salt FROM user_accounts').all();
  assert.notDeepEqual(hashes[0].password_salt,hashes[1].password_salt);assert.notDeepEqual(hashes[0].password_hash,hashes[1].password_hash);
  const key=store.saveKey(null,{name:'private provider name',provider:'openai',secret:'unit-only-provider-private'});
  const device=(await (await request('/api/admin/devices','POST',{name:'My desk',ownerId:alice.id,keyId:key.id},admin)).json()).device;
  assert.equal(store.getDevice('starter').ownerId,null);
  const a=await login('user',{username:'Alice',password});const b=await login('user',{username:'bob',password});
  assert.equal((await request('/api/admin/state','GET',undefined,a)).status,401);
  assert.equal((await request('/api/user/state','GET',undefined,admin)).status,401);
  assert.deepEqual((await (await request('/api/user/session')).json()),{authenticated:false});
  const personal=await (await request('/api/user/state','GET',undefined,a)).json();
  assert.deepEqual(personal.user,{id:alice.id,username:'alice',displayName:'ALICE'});
  assert.deepEqual(personal.devices.map(d=>d.id),[device.id]);
  assert.deepEqual(Object.keys(personal.devices[0]).sort(),['id','name','online','enabled','lastSeen','voice','rolePrompt','voiceOptions'].sort());
  for(const value of [key.id,key.name,'unit-only-provider-private',bob.id]) assert.ok(!JSON.stringify(personal).includes(value));
  const endpoint='/api/user/devices/'+device.id;
  const edit=(input,session=a,extra)=>request(endpoint,'PATCH',input,session,extra);
  assert.equal((await edit({rolePrompt:'家里的阅读伙伴'},a,{'x-csrf-token':'wrong'})).status,403);
  assert.equal((await edit({rolePrompt:'wrong'},a,{origin:'https://different.example'})).status,403);
  assert.equal((await edit({rolePrompt:'wrong'},b)).status,404);
  assert.equal((await edit({ownerId:bob.id})).status,400);
  assert.equal((await edit({voice:'unavailable'})).status,400);
  assert.equal((await edit({rolePrompt:'甲'.repeat(1201)})).status,400);
  assert.equal((await edit({rolePrompt:'  家里的阅读伙伴\r\n读一段诗。  ',voice:'marin'})).status,200);
  const first=store.resolveVoice(device.id);
  assert.equal(first.rolePrompt,'家里的阅读伙伴\n读一段诗。');assert.equal(first.voice,'marin');
  assert.equal((await edit({voice:'cedar'})).status,200);
  assert.equal(store.resolveVoice(device.id).personaRevision,first.personaRevision);
  let changes=[];store.on('device-owner-changed',id=>changes.push([id,store.devicePreferences(id).ownerId]));
  const claim=store.pair(device.id).code;
  assert.equal((await request('/api/admin/devices/'+device.id,'PATCH',{ownerId:bob.id},admin)).status,200);
  assert.deepEqual(changes,[[device.id,bob.id]]);
  assert.equal((await request('/api/admin/devices/'+device.id,'PATCH',{ownerId:bob.id},admin)).status,200);
  assert.equal(changes.length,1);assert.throws(()=>store.claim(claim),{code:'InvalidClaim'});
  const after=store.resolveVoice(device.id);assert.ok(after.personaRevision>first.personaRevision);assert.equal(after.rolePrompt,'');assert.equal(after.voice,'alloy');
  assert.equal((await edit({rolePrompt:'previous owner'})).status,404);
  assert.deepEqual((await (await request('/api/user/state','GET',undefined,a)).json()).devices,[]);
  assert.equal((await edit({rolePrompt:'second owner'},b)).status,200);
  assert.equal((await request('/api/admin/users/'+bob.id,'PATCH',{password:'changed password for account'},admin)).status,200);
  assert.equal((await request('/api/user/state','GET',undefined,b)).status,401);
  assert.equal((await request('/api/user/login','POST',{username:'bob',password})).status,401);
  const replacement=await login('user',{username:'bob',password:'changed password for account'});
  assert.equal((await request('/api/admin/users/'+bob.id,'PATCH',{enabled:false},admin)).status,200);
  assert.equal((await request('/api/user/state','GET',undefined,replacement)).status,401);
  assert.equal((await request('/api/admin/users/'+bob.id,'PATCH',{enabled:true},admin)).status,200);
  assert.equal((await request('/api/user/state','GET',undefined,replacement)).status,401);
  const adminState=await (await request('/api/admin/state','GET',undefined,admin)).json();
  assert.equal(adminState.users.length,2);assert.ok(!JSON.stringify(adminState).includes('second owner'));
  assert.equal((await request('/api/user/logout','POST',{},a)).status,200);assert.equal((await request('/api/user/state','GET',undefined,a)).status,401);
  for(let i=0;i<10;i++) assert.equal((await request('/api/user/login','POST',{username:'other',password})).status,401);
  assert.equal((await request('/api/user/login','POST',{username:'other',password})).status,429);
});

test('voice overrides follow supported models and pool intersection, and survive reopening',async t=>{
  const site=setup(t);let store=site.store;
  const u=await store.saveUser(null,{username:'listener',displayName:'Listener',password});
  const pool=store.savePool(null,{name:'voices'});
  const first=store.saveKey(null,{name:'tts mini',provider:'openai',secret:'test',poolId:pool.id});
  const device=store.saveDevice(null,{name:'voice',poolId:pool.id,ownerId:u.id}).device;
  const voices=()=>store.userState(store.sessionUser(u.id,1)).devices[0];
  assert.equal(voices().voiceOptions.length,13);
  const rt=store.saveKey(null,{name:'rt',provider:'openai',secret:'test',mode:'realtime',poolId:pool.id});
  assert.equal(voices().voiceOptions.length,10);assert.ok(!voices().voiceOptions.includes('nova'));
  store.saveKey(first.id,{ttsModel:'tts-1-hd'});assert.equal(voices().voiceOptions.length,6);
  const compatible=store.saveKey(null,{name:'local',provider:'compatible',baseUrl:'http://127.0.0.1/v1',voice:'echo',poolId:pool.id});
  assert.deepEqual(voices().voiceOptions,['echo']);
  store.savePersonalDevice(u.id,device.id,{rolePrompt:'Best context',voice:'echo'});
  store.close();store=site.store=openStore(site.dir);
  assert.equal(store.resolveVoice(device.id).voice,'echo');assert.equal(voices().rolePrompt,'Best context');
  store.saveKey(compatible.id,{voice:'customVoice'});assert.deepEqual(voices().voiceOptions,[]);assert.equal(voices().voice,null);
  store.saveDevice(device.id,{keyId:compatible.id});assert.deepEqual(voices().voiceOptions,['customVoice']);
  store.saveDevice(device.id,{mode:'fixture'});assert.equal(voices().voiceOptions.length,0);
  store.saveDevice(device.id,{ownerId:null});assert.deepEqual(store.userState(store.sessionUser(u.id,1)).devices,[]);
});
