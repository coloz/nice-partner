import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AgentClient} from './agent-client.js';

export function startAgent(directory) {
  const external=process.env.NICE_PARTNER_AGENT_URL;
  if (external) {
    const url=new URL(external);
    const token=process.env.NICE_PARTNER_AGENT_TOKEN;
    if ((url.protocol!=='https:' && !(url.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))) ||
        url.username || url.password || url.search || url.hash || url.pathname!=='/' || !token || token.length<32)
      throw Error('独立 Agent 需要有效的服务地址和至少 32 字符的令牌。');
    return {client:new AgentClient({address:url.origin,token}),close(){}};
  }
  const token=randomBytes(32).toString('hex');
  const client=new AgentClient({address:null,token});
  const entry=fileURLToPath(new URL('../../nice-partner-agent/src/cli.js',import.meta.url));
  let child,timer,stopped=false,backoff=500;
  function launch() {
    child=fork(entry,['--port','0','--state-dir',join(directory,'agent')],{
      env:{...process.env,NICE_PARTNER_AGENT_TOKEN:token},windowsHide:true,execArgv:[],stdio:['ignore','inherit','inherit','ipc']});
    child.on('message',msg=>{
      if (!stopped && msg?.type==='ready' && /^http:\/\/127\.0\.0\.1:\d+$/.test(msg.address)) {
        client.address=msg.address;backoff=500;
      }
    });
    child.on('error',()=>console.error('Agent 进程启动失败。'));
    child.once('close',()=>{
      client.address=null;child=null;
      if (!stopped) {timer=setTimeout(launch,backoff);backoff=Math.min(10000,backoff*2);}
    });
  }
  launch();
  return {client,close(){stopped=true;clearTimeout(timer);client.address=null;if (child?.connected) child.send({type:'shutdown'},()=>{});}};
}
