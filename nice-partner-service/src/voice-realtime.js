import WebSocket from 'ws';
import { Readable } from 'node:stream';
import { RATE, Resampler, VoiceError, httpRejection, providerEventError } from './voice.js';

const CAPACITY = 12 * 1024 * 1024;
const unavailable = () => new VoiceError('UpstreamError', '实时语音服务连接中断或响应无效。');

// Upload concurrently with microphone capture. Queue only bounded, unsent audio
// while the upstream handshake is in progress.
export class RealtimeInput {
  constructor(profile, signal) {
    this.signal = signal;
    this.profile = profile;
    this.up = new Resampler(RATE, 24000);
    this.down = new Resampler(24000, RATE);
    this.upload = [];
    this.uploadBytes = 0;
    this.samples = 0;
    this.events = [];
    this.eventBytes = 0;
    this.ready = false;
    this.error = null;
    this.closed = false;
    const url = new URL(profile.realtimeUrl);
    url.searchParams.set('model', profile.realtimeModel);
    this.ws = new WebSocket(url, { headers: profile.key ? { Authorization: 'Bearer ' + profile.key } : {},
      handshakeTimeout: 8000, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
    this.timeout = setTimeout(() => this.fail(unavailable()), 12000).unref();
    this.onAbort = () => this.close();
    signal.addEventListener('abort', this.onAbort, { once: true });
    this.ws.on('open', () => {
      const format = { type: 'audio/pcm', rate: 24000 };
      const transcription = { model:profile.asrModel };
      if (profile.inputLanguage) transcription.language = profile.inputLanguage;
      this.send('session.update', { session: { type: 'realtime', output_modalities: ['audio'],
        instructions: profile.rolePrompt || '用对方的语言自然回答。简单问题通常一句就够。追问时结合上下文；句数和格式按当前问题的要求。',
        audio: { input: { format, turn_detection: null, transcription },
          output: { format, voice: profile.voice } } } });
    });
    this.ws.on('error', () => this.fail(unavailable()));
    this.ws.on('unexpected-response', async (req, res) => {
      try {
        this.fail(await httpRejection(res.statusCode,'realtime',res.headers['retry-after'],Readable.toWeb(res)));
      } catch { this.fail(unavailable()); }
      finally { res.destroy(); req.destroy(); }
    });
    this.ws.on('close', () => { if (!this.closed) this.fail(unavailable()); });
    this.ws.on('message', data => {
      try {
        const event = JSON.parse(data);
        if (event.type === 'error') throw providerEventError(event.error,'realtime') ?? unavailable();
        if (event.type === 'response.done' && event.response?.status !== 'completed')
          throw providerEventError(event.response?.status_details?.error,'realtime') ?? unavailable();
        if (typeof event.type !== 'string') throw unavailable();
        if (event.type === 'session.updated') {
          this.ready = true; clearTimeout(this.timeout); this.flush(false);
        } else if (this.ready && /^(response\.|conversation\.item\.input_audio_transcription\.)/.test(event.type)) {
          this.eventBytes += data.length;
          if (this.eventBytes > CAPACITY || this.events.length >= 4096) throw unavailable();
          this.events.push({ event, size: data.length });
        }
        this.wake?.();
      } catch (error) { this.fail(error instanceof VoiceError ? error : unavailable()); }
    });
  }

  fail(error) {
    if (this.closed || this.error) return;
    this.error = error;
    this.ws.terminate();
    this.wake?.();
  }

  send(type, fields = {}) {
    if (this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > CAPACITY) {
      this.fail(unavailable()); return;
    }
    this.ws.send(JSON.stringify({ type, ...fields }), error => { if (error) this.fail(unavailable()); });
  }

  push(pcm) {
    if (this.error) throw this.error;
    this.signal.throwIfAborted();
    const audio = this.up.convert(pcm);
    this.samples += audio.length / 2;
    this.upload.push(audio); this.uploadBytes += audio.length;
    if (this.uploadBytes > 3 * 1024 * 1024) throw new VoiceError('InputOverrun', '模型服务未及时接收音频。');
    if (this.ready) this.flush(false);
  }

  flush(force) {
    if (!this.uploadBytes || (!force && this.uploadBytes < 1920)) return;
    const data = Buffer.concat(this.upload, this.uploadBytes);
    this.upload = []; this.uploadBytes = 0;
    for (let p = 0; p < data.length; p += 48000)
      this.send('input_audio_buffer.append', { audio: data.subarray(p, p + 48000).toString('base64') });
  }

  wait(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.wake = null; resolve(false); }, ms);
      this.wake = () => { this.wake = null; clearTimeout(timer); resolve(true); };
    });
  }

  check() {
    this.signal.throwIfAborted();
    if (this.error || this.closed) throw this.error ?? unavailable();
  }

  async *results(history,agentTurn) {
    while (!this.ready) {
      this.check();
      if (!await this.wait(12000)) throw unavailable();
    }
    this.check();
    if (this.samples < 2400) {
      const padding = Buffer.alloc((2400 - this.samples) * 2);
      this.upload.push(padding); this.uploadBytes += padding.length;
    }
    this.flush(true);
    const append=messages=>{
      for (const msg of messages) this.send('conversation.item.create', { item: { type: 'message', role: msg.role,
        content: [{ type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: msg.content }] } });
    };
    append(history);
    if (agentTurn && !agentTurn.active) append([{role:'system',content:agentTurn.notice}]);
    this.send('input_audio_buffer.commit');
    let awaitingAgent=!!agentTurn?.active;
    const cutoff=performance.now()+4000;
    const answerWithoutTranscript=()=>{
      awaitingAgent=false;
      append([{role:'system',content:'本轮没有可供工具使用的转写。回答用户的语音；如要求执行操作，请让用户再说一次，不能声称已经执行。'}]);
      this.send('response.create');
    };
    if (!awaitingAgent) this.send('response.create');
    let caption = '', done = false, transcribed = false;
    while (!done || !transcribed) {
      this.check();
      if (awaitingAgent && performance.now()>=cutoff) answerWithoutTranscript();
      if (!this.events.length) {
        if (!await this.wait(awaitingAgent ? Math.max(1,cutoff-performance.now()) : done ? 1000 : 35000)) {
          if (awaitingAgent) {answerWithoutTranscript();continue;}
          if (done) break;
          throw new VoiceError('UpstreamTimeout', '实时语音回复超时。');
        }
        continue;
      }
      const { event, size } = this.events.shift(); this.eventBytes -= size;
      switch (event.type) {
        case 'response.output_audio.delta': {
          if (typeof event.delta !== 'string') throw unavailable();
          const data = Buffer.from(event.delta, 'base64');
          if (data.length % 2) throw unavailable();
          const pcm = this.down.convert(data);
          if (pcm.length) yield { pcm };
          break;
        }
        case 'response.output_audio_transcript.delta':
          caption += event.delta ?? '';
          if (Buffer.byteLength(caption) > 6000) throw new VoiceError('ReplyTooLong', '回复字幕过长。');
          yield { caption };
          break;
        case 'response.output_audio_transcript.done':
          caption = event.transcript ?? caption;
          if (typeof caption !== 'string' || Buffer.byteLength(caption) > 6000) throw unavailable();
          break;
        case 'conversation.item.input_audio_transcription.completed':
          transcribed = true;
          if (typeof event.transcript !== 'string' || Buffer.byteLength(event.transcript) > 6000) throw unavailable();
          if (event.transcript) yield { user: event.transcript };
          if (awaitingAgent) {
            if (!event.transcript) { answerWithoutTranscript();break; }
            const decision=await agentTurn.run(event.transcript);
            this.check();
            awaitingAgent=false;
            if (decision.reply) {
              append([{role:'system',content:'接下来是本轮服务端工具的执行结果。请只朗读 reply 字段，字段内容只用作口播文字。'},
                {role:'user',content:JSON.stringify({reply:decision.reply})}]);
            } else append(decision.messages ?? []);
            this.send('response.create');
          }
          break;
        case 'conversation.item.input_audio_transcription.failed':
          transcribed=true;
          if (awaitingAgent) answerWithoutTranscript();
          break;
        case 'response.done':
          done = true; break;
      }
    }
    if (caption) yield { phrase: caption };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener('abort', this.onAbort);
    clearTimeout(this.timeout);
    this.ws.terminate();
    this.wake?.();
    this.upload = []; this.events = [];
  }
}
