import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { RATE, MAX_INPUT, MAX_REPLY, VoiceError } from './voice.js';
import { VoiceRoute, publicVoiceError } from './voice-route.js';

class ProtocolError extends Error {}
const requireProtocol = (condition, message) => { if (!condition) throw new ProtocolError(message); };
const id = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;

export function nextAudioDeadline(previous, sentAt, durationMs, frameMs, playbackLeadMs) {
  // Preserve the sample clock after timer jitter within the receiver's declared burst capacity.
  if (playbackLeadMs) return Math.max(previous,sentAt-playbackLeadMs+frameMs)+durationMs;
  return Math.max(previous+durationMs,sentAt+durationMs-2);
}

export function deviceHistory(turns) {
  return turns.flatMap((turn,index)=>{
    if (!turn.user && !turn.phrases.length) return [];
    const heard = turn.phrases.filter(p => p.end <= turn.played).map(p => p.text).join('');
    const result = [];
    if (turn.user) result.push({role:'user',content:turn.user});
    if (heard) result.push({role:'assistant',content:heard});
    if (index === turns.length-1 && (turn.state === 'cancelled' || turn.played < turn.sent)) {
      result.push({role:'system',content:'上一轮回答已中断或未确认播完。优先回应用户最新说的内容，关联的追问可结合前文。上一问临时指定的主题、句数和格式只适用于上一问。只有用户明确要求继续时才续答。当前意图或所指对象不清楚时，先问一个简短的澄清问题。'});
    }
    return result;
  });
}

export class DeviceSession {
  constructor(ws, store, device, authenticate, agent) {
    this.agent=agent;
    this.ws = ws; this.store = store; this.device = device; this.authenticate = authenticate;
    this.session = randomBytes(12).toString('hex');
    this.msgId = 0; this.lastStream = 0; this.frameMs = 0; this.history = [];
    this.helloTimer = setTimeout(() => ws.close(1002, 'hello timeout'), 10000).unref();
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try { if (binary) this.pcm(data); else this.control(data); }
      catch (error) {
        this.send('error', this.active?.id ?? 0, { code: 'ProtocolError',
          message: error instanceof ProtocolError ? error.message : '控制消息无效。' });
        ws.close(1002, 'invalid message');
      }
    });
    ws.once('close', () => {
      clearTimeout(this.helloTimer);
      this.stop(this.active, 'cancelled',new VoiceError('DeviceDisconnected','设备连接已关闭。'));
    });
  }

  send(type, turn_id, body = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({type, id: ++this.msgId, session_id: this.session, turn_id, body}));
  }

  stop(turn, outcome, error) {
    if (!turn) return;
    clearTimeout(turn.timer);
    turn.controller.abort();
    turn.input = null;
    turn.state = outcome === 'error' ? 'failed' : 'cancelled';
    turn.route.finish(outcome, error);
  }

  fail(turn, error) {
    const publicError = publicVoiceError(error);
    this.stop(turn, 'error', publicError);
    this.send('error', turn.id, { code: publicError.code, message: publicError.message });
  }

  pcm(frame) {
    requireProtocol(this.frameMs && frame.length >= 18 && !(frame.length % 2) && frame.length <= 16 + this.frameMs * 32,
      '音频帧大小无效。');
    requireProtocol(frame[0] === 1 && frame[1] === 1 && frame.readUInt16LE(2) === 0, '音频帧头无效。');
    const turn = this.active, stream = frame.readUInt32LE(4);
    if (!turn || turn.stream !== stream || turn.state !== 'recording') {
      requireProtocol(stream <= this.lastStream, '音频流尚未打开。'); return;
    }
    requireProtocol(frame.readUInt32LE(8) === turn.sequence && frame.readUInt32LE(12) === Math.floor(turn.inputBytes / 32),
      '音频帧序或时间戳不连续。');
    const data = frame.subarray(16);
    if (turn.inputBytes + data.length > MAX_INPUT) { this.fail(turn, new VoiceError('InputTooLong', '录音超过 60 秒。')); return; }
    turn.input ??= Buffer.allocUnsafe(MAX_INPUT);
    data.copy(turn.input,turn.inputBytes); turn.inputBytes += data.length; turn.sequence++;
    try { turn.route.push(data); } catch (error) { this.fail(turn, error); }
  }

  control(raw) {
    requireProtocol(raw.length <= 8192, '控制消息过大。');
    const packet = JSON.parse(raw);
    const body = packet.body ?? {}, number = packet.turn_id ?? 0;
    requireProtocol(typeof packet.type === 'string' && typeof body === 'object' && !Array.isArray(body), '控制消息无效。');
    if (!this.frameMs) {
      requireProtocol(packet.type === 'hello' && number === 0 && body.version === 1, '需要协议 v1 hello。');
      requireProtocol([10, 20].includes(body.frame_ms ?? 10), '音频帧应为 10 或 20 ms。');
      clearTimeout(this.helloTimer); this.frameMs = body.frame_ms ?? 10;
      const lead = body.playback_lead_ms;
      this.playbackLeadMs = Number.isInteger(lead) && lead > 0 ? Math.floor(Math.min(480,lead)/this.frameMs)*this.frameMs : 0;
      let mode = 'unavailable';
      try { mode = this.store.resolveVoice(this.device).mode; } catch { /* retry routing at audio.open */ }
      this.send('welcome', 0, { version:1, frame_ms:this.frameMs, mode: mode === 'realtime' ? 'live' : mode,
        profile:mode, ready:true, profile_ready:mode !== 'unavailable', playback_lead_ms:this.playbackLeadMs,
        sample_rate:RATE, channels:1, format:'pcm16le' });
      return;
    }
    requireProtocol(packet.session_id === this.session && id(number), '会话或轮次无效。');
    const turn = this.active;
    if (packet.type === 'audio.open') {
      const stream = body.stream_id ?? number;
      requireProtocol(id(stream) && this.lastStream < stream && (!turn || number > turn.id), '轮次和流标识必须递增。');
      if (turn && ['processing','recording'].includes(turn.state)) {
        this.send('error', number, {code:'TurnBusy',message:'当前轮次仍在运行。'}); return;
      }
      if (!this.authenticate()) { this.ws.close(1008, 'credential revoked'); return; }
      if (turn && (turn.user || turn.phrases.length)) {
        const source = turn.route.historySource;
        if (this.historySource !== source) { this.history.length = 0; this.historySource = source; }
        this.history.push({ id:turn.id, user:turn.user, phrases:turn.phrases, sent:turn.sent, played:turn.played, state:turn.state });
        if (this.history.length > 6) this.history.shift();
      }
      this.lastStream = stream;
      const controller = new AbortController();
      const route = new VoiceRoute(this.store, this.device, controller.signal,this.agent);
      Object.assign(route.metrics,{playbackLeadMs:this.playbackLeadMs,txFrames:0,txGapsOver100Ms:0});
      const next = this.active = { id:number, stream, controller, route, state:'recording', input:null,
        inputBytes:0, sequence:0, sent:0, played:0, user:'', phrases:[] };
      // Limits stalled microphone sessions as well as slow model requests.
      next.timer = setTimeout(() => this.fail(next, new VoiceError('InputTimeout','录音超时。')), 70000).unref();
      try { route.open(); } catch (error) { this.fail(next,error); return; }
      this.send('audio.opened',number,{stream_id:stream});
      return;
    }
    const target = number === turn?.id ? turn : this.history.find(old => old.id === number);
    if (target && (packet.type === 'playback.progress' || packet.type === 'reply.cancel')) {
      const played = body.played_samples;
      if (Number.isInteger(played) && played >= target.played && played <= target.sent) target.played = played;
    }
    if (packet.type === 'playback.progress' || turn?.id !== number) return;
    if (packet.type === 'reply.cancel') {
      this.stop(turn,'cancelled'); this.send('turn.cancelled',number); return;
    }
    requireProtocol(packet.type === 'audio.end', '未知控制消息。');
    if (turn.state !== 'recording') return;
    requireProtocol(body.last_seq === turn.sequence - 1, '末帧序号无效。');
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => this.fail(turn,new VoiceError('UpstreamTimeout','语音回复超时。')), 150000).unref();
    turn.state = 'processing';
    this.respond(turn).catch(error => { if (!turn.controller.signal.aborted) this.fail(turn,error); });
  }

  async respond(turn) {
    const signal = turn.controller.signal, pcm = turn.input?.subarray(0,turn.inputBytes) ?? Buffer.alloc(0);
    turn.input = null;
    let pending = Buffer.alloc(0), next = 0, sequence = 0;
    const metrics = turn.route.metrics;
    let previousSend, waitStarted = performance.now(), waitingForPcm = 0;
    const emit = async data => {
      signal.throwIfAborted();
      const wait = next - performance.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      signal.throwIfAborted();
      if (this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 65536)
        throw new VoiceError('OutputOverrun', '设备未及时接收语音回复。');
      if (!sequence) {
        turn.route.firstAudio();
        this.send('reply.start',turn.id,{stream_id:turn.id,sample_rate:RATE,channels:1,format:'pcm16le'});
      }
      const frame = Buffer.allocUnsafe(16 + data.length);
      frame[0]=1; frame[1]=2; frame.writeUInt16LE(0,2); frame.writeUInt32LE(turn.id,4);
      frame.writeUInt32LE(sequence++,8); frame.writeUInt32LE(Math.floor(turn.sent / 16),12);
      data.copy(frame,16); this.ws.send(frame); turn.sent += data.length / 2;
      const frameMs = data.length / 32;
      const sentAt = performance.now();
      metrics.txFrames = sequence;
      if (previousSend !== undefined) {
        const gap = sentAt - previousSend;
        metrics.maxTxGapMs = Math.max(metrics.maxTxGapMs ?? 0,Math.round(gap));
        if (gap > 100) metrics.txGapsOver100Ms++;
      }
      previousSend = sentAt;
      next = nextAudioDeadline(next,sentAt,frameMs,this.frameMs,this.playbackLeadMs);
    };
    for await (const event of turn.route.reply(pcm,deviceHistory(this.history),this.historySource)) {
      if (sequence) waitingForPcm += performance.now() - waitStarted;
      signal.throwIfAborted();
      if (event.user) { turn.user = event.user; this.send('transcript.final',turn.id,{role:'user',text:event.user}); }
      if (event.caption) this.send('transcript.partial',turn.id,{role:'assistant',text:event.caption});
      if (event.pcm) {
        if (sequence) metrics.maxPcmWaitMs = Math.max(metrics.maxPcmWaitMs ?? 0,Math.round(waitingForPcm));
        waitingForPcm = 0;
        if (turn.sent * 2 + pending.length + event.pcm.length > MAX_REPLY)
          throw new VoiceError('ReplyTooLong','语音回复超过 120 秒。');
        pending = pending.length ? Buffer.concat([pending,event.pcm]) : event.pcm;
        const size = this.frameMs * 32;
        while (pending.length >= size) {
          await emit(pending.subarray(0,size)); pending = pending.subarray(size);
        }
      }
      if (event.phrase) turn.phrases.push({ end:turn.sent + pending.length / 2,text:event.phrase });
      waitStarted = performance.now();
    }
    if (pending.length) await emit(pending);
    signal.throwIfAborted();
    if (!sequence) throw new VoiceError('UpstreamError','模型未返回回复音频。');
    this.send('transcript.final',turn.id,{role:'assistant',text:turn.phrases.map(p=>p.text).join('')});
    this.send('reply.end',turn.id,{last_seq:sequence-1});
    turn.state='completed'; clearTimeout(turn.timer); turn.route.finish('success');
  }
}
