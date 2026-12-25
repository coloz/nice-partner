import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {VoiceAgent} from './agent.js';
import {AgentError} from './memory-store.js';

const digest=value=>createHash('sha256').update(value).digest();
function json(res,status,body) {
  if (res.destroyed) return;
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(JSON.stringify(body));
}
async function read(req) {
  const chunks=[];let bytes=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes+=chunk.length;
    if (bytes>16_384) throw new AgentError(413,'TooLarge','请求过大。');
    chunks.push(chunk);
  }
  try {const data=JSON.parse(Buffer.concat(chunks).toString());
    if (data && typeof data==='object' && !Array.isArray(data)) return data;
  } catch {}
  throw new AgentError(400,'InvalidInput','请求应为 JSON 对象。');
}
export function createAgentServer({store,token,tools=[]}) {
  if (typeof token!=='string' || token.length<32) throw Error('Agent 服务令牌至少需要 32 个字符。');
  const expected=digest('Bearer '+token), agent=new VoiceAgent(store,tools);
  return createServer({requestTimeout:15000,maxHeaderSize:8192},async(req,res)=>{
    const abort=new AbortController();
    res.once('close',()=>abort.abort());
    try {
      if (!timingSafeEqual(expected,digest(req.headers.authorization ?? ''))) throw new AgentError(401,'Unauthorized','服务身份验证失败。');
      if (req.url==='/v1/health' && req.method==='GET') return json(res,200,{status:'ok',version:1,pid:process.pid});
      const path=/^\/v1\/users\/([a-zA-Z0-9_-]{1,64})\/(capabilities|turn|memory)(?:\/(settings|[\da-f-]{36}))?$/.exec(req.url);
      if (!path) throw new AgentError(404,'NotFound','接口不存在。');
      const [,userId,resource,id]=path, method=req.method;
      if (!id && resource==='capabilities' && method==='GET') return json(res,200,agent.capabilities(userId));
      if (!id && resource==='turn' && method==='POST') {
        const {deviceId,epoch,text}=await read(req);
        if (typeof deviceId!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId) || !Number.isSafeInteger(epoch) || epoch<0 ||
            typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>6000) throw new AgentError(400,'InvalidInput','轮次参数无效。');
        const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(4500)]);
        return json(res,200,await agent.respond({userId,deviceId,epoch,text,signal}));
      }
      if (resource==='memory') {
        if (!id && method==='GET') return json(res,200,store.personalMemory(userId));
        if (!id && method==='POST') store.saveMemory(userId,await read(req));
        else if (id==='settings' && method==='PATCH') store.setMemoryEnabled(userId,await read(req));
        else if (id && id!=='settings' && method==='PATCH') store.saveMemory(userId,await read(req),id);
        else if (id && id!=='settings' && method==='DELETE') store.deleteMemory(userId,id);
        else throw new AgentError(405,'MethodNotAllowed','不支持此操作。');
        return json(res,200,store.personalMemory(userId));
      }
      throw new AgentError(405,'MethodNotAllowed','不支持此操作。');
    } catch (err) {
      if (err?.code==='TooLarge' && !res.destroyed) res.setHeader('Connection','close');
      json(res,err instanceof AgentError ? err.status : 500,err instanceof AgentError ?
        {error:err.code,message:err.message} : {error:'AgentFailed',message:'个人助手暂时无法完成操作。'});
    }
  });
}
