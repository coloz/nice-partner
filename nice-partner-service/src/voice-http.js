import { randomBytes } from 'node:crypto';
import { decodeWav, encodeWav, MAX_INPUT, MAX_REPLY, VoiceError } from './voice.js';
import { VoiceRoute, publicVoiceError } from './voice-route.js';

const WAV_OVERHEAD_LIMIT = 4096;

export function json(res, status, body) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}

function rejectUpload(res,status,error) {
  if (res.destroyed || res.writableEnded) return;
  res.setHeader('Connection','close');
  json(res,status,{error});
}

export class TalkJobs {
  constructor(store,agent) {
    this.agent=agent;
    this.store = store; this.jobs = new Map(); this.uploads = new Set();
    this.closing = false;
    this.expiry = setInterval(() => this.expire(),60000).unref();
  }
  expire() {
    for (const [id,j] of this.jobs) if (j.status !== 'pending' && j.updated < Date.now()-300000) this.jobs.delete(id);
  }
  revokeDevice(deviceId) {
    for (const upload of this.uploads) {
      if (upload.deviceId === deviceId) upload.revoked = true;
    }
    for (const [id,job] of this.jobs) {
      if (job.owner !== deviceId) continue;
      // Revoke reads synchronously. A pending job stays tracked for shutdown until its abort settles.
      job.owner = null;
      if (job.abort) {
        job.abort.abort();
        job.task.then(() => this.jobs.delete(id), () => this.jobs.delete(id));
      } else this.jobs.delete(id);
    }
  }
  async close() {
    this.closing = true;
    clearInterval(this.expiry);
    for (const {res} of this.uploads) rejectUpload(res,503,'ServiceUnavailable');
    for (const job of this.jobs.values()) job.abort?.abort();
    await Promise.all(Array.from(this.jobs.values(), j => j.task));
  }

  async execute(job,pcm,device) {
    const abort = job.abort = new AbortController();
    const timer = setTimeout(()=>abort.abort(new DOMException('timeout','TimeoutError')),150000).unref();
    const route = new VoiceRoute(this.store,device,abort.signal,this.agent);
    let total = 0;
    const chunks = [];
    try {
      route.open(); route.push(pcm);
      for await (const event of route.reply(pcm,[])) {
        abort.signal.throwIfAborted();
        if (event.user) job.transcript = event.user;
        if (event.phrase) job.reply += event.phrase;
        if (event.pcm) {
          total += event.pcm.length;
          if (total > MAX_REPLY) throw new VoiceError('ReplyTooLong','语音回复超过时长限制。');
          route.firstAudio(); chunks.push(event.pcm);
        }
      }
      if (!total) throw new VoiceError('UpstreamError','模型未返回回复音频。');
      job.audio = encodeWav(Buffer.concat(chunks,total)); job.status = 'completed';
      route.finish('success');
    } catch (error) {
      const failure = publicVoiceError(error);
      job.error = failure.code; job.status = 'failed';
      route.finish(abort.signal.aborted && abort.signal.reason?.name === 'AbortError' ? 'cancelled' : 'error',failure);
    } finally { clearTimeout(timer); job.updated=Date.now(); delete job.abort; }
  }

  async handle(req,res,path) {
    if (this.closing) { rejectUpload(res,503,'ServiceUnavailable'); return; }
    this.expire();
    const device = this.store.authenticateDevice(req.headers.authorization);
    if (!device) { json(res,401,{error:'Unauthorized'}); return; }
    if (req.method === 'POST' && path === '/v1/talk') {
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!['application/octet-stream','audio/wav','audio/x-wav'].includes(type)) { json(res,415,{error:'UnsupportedMediaType'}); return; }
      const wav = type !== 'application/octet-stream';
      const limit = wav ? MAX_INPUT + WAV_OVERHEAD_LIMIT : MAX_INPUT;
      const chunks = []; let size = 0;
      const upload = {deviceId:device.id,revoked:false,res};
      this.uploads.add(upload);
      try {
        // Keep the socket open long enough to return an error before ending the connection.
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          if (this.closing) return;
          if (upload.revoked) { rejectUpload(res,401,'Unauthorized'); return; }
          size += chunk.length;
          if (size > limit) { rejectUpload(res,413,'InputTooLong'); return; }
          chunks.push(chunk);
        }
      } finally { this.uploads.delete(upload); }
      if (this.closing) return;
      let pcm = Buffer.concat(chunks,size);
      if (wav) {
        try { pcm = decodeWav(pcm); } catch { json(res,400,{error:'InvalidAudio'}); return; }
      }
      if (pcm.length > MAX_INPUT) { json(res,413,{error:'InputTooLong'}); return; }
      if (pcm.length % 2) { json(res,400,{error:'InvalidAudio'}); return; }
      const current = this.store.authenticateDevice(req.headers.authorization);
      if (upload.revoked || !current || current.id !== device.id || current.ownerId !== device.ownerId) {
        json(res,401,{error:'Unauthorized'}); return;
      }
      if (Array.from(this.jobs.values()).filter(j=>j.status==='pending').length >= 8) { json(res,429,{error:'TooManyJobs'}); return; }
      if (this.jobs.size >= 16) {
        const oldest = Array.from(this.jobs.entries()).filter(([,j])=>j.status!=='pending').sort((a,b)=>a[1].updated-b[1].updated)[0];
        this.jobs.delete(oldest[0]);
      }
      const id = randomBytes(18).toString('base64url'), job = { owner:device.id,status:'pending',transcript:'',reply:'',error:null };
      this.jobs.set(id,job); job.task = this.execute(job,pcm,device);
      json(res,202,{id,status:'pending',url:'/v1/talk/'+id}); return;
    }
    const match = /^\/v1\/talk\/([A-Za-z0-9_-]+)(\/audio)?$/.exec(path);
    const job = match && this.jobs.get(match[1]);
    if (req.method !== 'GET' || !job || job.owner !== device.id) { json(res,404,{error:'NotFound'}); return; }
    if (match[2]) {
      if (job.status !== 'completed') { json(res,409,{error:'NotReady'}); return; }
      res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store'}); res.end(job.audio); return;
    }
    json(res,200,{id:match[1],status:job.status,transcript:job.transcript,reply:job.reply,error:job.error,
      audio_url:job.status==='completed' ? path+'/audio' : null});
  }
}
