import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js',import.meta.url));

async function freePort() {
  const listener = createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

function launch(dir,port) {
  const child = spawn(process.execPath,[cli,'--state-dir',dir,'--bind','127.0.0.1','--port',String(port)],
    { windowsHide:true,stdio:['ignore','pipe','pipe'] });
  let output = '';
  const exited = once(child,'close').then(([code])=>code);
  const ready = new Promise(resolve => child.stdout.on('data', chunk => {
    output += chunk;
    if (output.includes('管理台 https://')) resolve(true);
  }));
  child.stderr.on('data',chunk=>{ output += chunk; });
  return {result: Promise.race([ready,exited.then(()=>false)]),exited,output:()=>output,
    async kill() { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; }};
}

test('one CLI per state directory, independent port binding and crash-safe lock release',{timeout:60_000},async t=>{
  const tmp = await mkdtemp(join(tmpdir(),'nice-cli-lock-'));
  const directory = join(tmp,'production'), otherDirectory = join(tmp,'independent'), children=[];
  const start = (dir,port) => {const instance=launch(dir,port);children.push(instance);return instance;};
  t.after(async()=>{await Promise.all(children.map(c=>c.kill()));await rm(tmp,{recursive:true,force:true});});
  const portA=await freePort();
  const first=start(directory,portA);
  assert.equal(await first.result,true,first.output());
  const portB=await freePort();
  const conflicting=start(directory,portB);
  assert.equal(await conflicting.exited,1);
  assert.match(conflicting.output(),/另一服务实例正在使用此状态目录/);
  // Independent data directories reach the usual OS bind check even on the same port.
  const occupied=start(otherDirectory,portA);
  assert.equal(await occupied.exited,1);
  assert.match(occupied.output(),/EADDRINUSE/);
  const independent=start(otherDirectory,portB);
  assert.equal(await independent.result,true,independent.output());
  await first.kill();
  const restarted=start(directory,portA);
  assert.equal(await restarted.result,true,restarted.output());
});
