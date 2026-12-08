import {ManagementError} from './management-store.js';

const offline=()=>new ManagementError(503,'AgentUnavailable','个人助手暂时离线，请稍后重试。');
const memoryCommand=text=>/^(?:请)?(?:帮我)?(?:记住|忘记|删除)/u.test(text.trim());

export class AgentClient {
  constructor({address,token}) {
    this.address=address;this.token=token;
  }
  health() {
    return this.fetchJson('/v1/health','GET',undefined,undefined,700);
  }
  request(userId,path,method='GET',body,signal,timeout=5000) {
    return this.fetchJson('/v1/users/'+encodeURIComponent(userId)+'/'+path,method,body,signal,timeout);
  }
  async fetchJson(path,method,body,signal,timeout) {
    if (!this.address) throw offline();
    const limit=AbortSignal.timeout(timeout);
    try {
      const res=await fetch(this.address+path,{
        method,headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},
        redirect:'error',signal:signal ? AbortSignal.any([signal,limit]) : limit,
        body:body===undefined ? undefined : JSON.stringify(body)
      });
      const result=await res.json();
      if (!res.ok) {
        if ([400,404,409,413].includes(res.status)) throw new ManagementError(res.status,result.error,result.message);
        throw offline();
      }
      return result;
    } catch (err) {
      signal?.throwIfAborted();
      if (err instanceof ManagementError) throw err;
      throw offline();
    }
  }
  forDevice(deviceId,lookup,signal) {
    const owner=lookup();
    if (!owner) return null;
    const {userId,revision}=owner;
    const valid=()=>{
      signal.throwIfAborted();
      const now=lookup();
      return now?.userId===userId && now.revision===revision;
    };
    const turn={epoch:'offline',active:false,notice:'本轮未启用个人助手，不能声称已读写长期记忆或执行外部操作。'};
    // Capture/ASR proceed while the independent Agent reports availability.
    turn.ready=this.request(userId,'capabilities','GET',undefined,signal,600).then(info=>{
      if (valid() && Number.isSafeInteger(info.epoch) && typeof info.active==='boolean') {
        turn.epoch=info.epoch;turn.active=info.active;
      }
    }).catch(()=>{});
    turn.run=async text=>{
      await turn.ready;
      if (!valid()) return {};
      if (!turn.active) return memoryCommand(text) ? {reply:turn.epoch==='offline' ?
        '个人助手暂时离线，本次没有写入长期记忆。' : '长期记忆已暂停，可在个人控制台开启。'} : {};
      try {
        const result=await this.request(userId,'turn','POST',{deviceId,epoch:turn.epoch,text},signal);
        return valid() ? result : {};
      } catch {
        signal.throwIfAborted();
        return memoryCommand(text) ? {reply:'暂时无法确认操作结果，请在个人控制台查看。'} :
          {messages:[{role:'system',content:'本轮个人助手不可用，不能声称已经执行工具操作。'}]};
      }
    };
    return turn;
  }
}
