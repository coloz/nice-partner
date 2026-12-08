import {parseArgs} from 'node:util';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {MemoryStore,localSecret} from './memory-store.js';
import {createAgentServer} from './server.js';

const {values}=parseArgs({options:{port:{type:'string',default:'8450'},'state-dir':{type:'string',default:'data'},tools:{type:'string'}}});
const port=Number(values.port);
if (!Number.isInteger(port) || port<0 || port>65535) throw Error('Agent 端口无效。');
const directory=resolve(values['state-dir']);
const toolFile=values.tools || process.env.NICE_PARTNER_AGENT_TOOLS;
const tools=toolFile ? (await import(pathToFileURL(resolve(toolFile)).href)).default : [];
if (!Array.isArray(tools)) throw Error('工具模块需要默认导出一个数组。');
const store=new MemoryStore(directory);
const token=process.env.NICE_PARTNER_AGENT_TOKEN || localSecret(join(directory,'agent-token.txt'));
const server=createAgentServer({store,token,tools});
let closing=false;
function stop() {
  if (closing) return;
  closing=true;
  server.close(()=>{store.close();if (process.connected) process.disconnect();});
  server.closeAllConnections();
}
process.on('SIGTERM',stop);process.on('SIGINT',stop);
if (process.send) {
  process.on('disconnect',stop);
  process.on('message',msg=>{if (msg?.type==='shutdown') stop();});
}
server.on('error',()=>{console.error('Agent 监听失败。');store.close();process.exit(1);});
server.listen(port,'127.0.0.1',()=>{
  const address='http://127.0.0.1:'+server.address().port;
  console.log('Nice Partner Agent '+address);
  if (process.connected) process.send({type:'ready',address});
});
