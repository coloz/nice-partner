import { readFileSync } from 'node:fs';
import { RealtimeInput } from './voice-realtime.js';

export const RATE = 16000;
export const MAX_INPUT = RATE * 2 * 60;
export const MAX_REPLY = RATE * 2 * 120;

export class VoiceError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const exhaustedCodes = new Set(['credit_balance_exhausted','insufficient_quota']);
const limitedCodes = new Set(['rate_limit_exceeded','rate_limit_reached']);

// Provider error messages may contain account or request details. Only inspect
// exact machine codes, and expose our own fixed messages to devices and logs.
export function providerEventError(detail, stage) {
  const codes = [detail?.code, detail?.type];
  let error;
  if (codes.some(code => exhaustedCodes.has(code))) {
    error = new VoiceError('QuotaExhausted','模型账户可用额度已耗尽。请在供应商处补足额度，再在管理台恢复密钥。');
  } else if (codes.some(code => limitedCodes.has(code))) {
    error = new VoiceError('RateLimited','模型服务暂时限流。');
  }
  if (error) error.stage = stage;
  return error;
}

export function upstreamRejection(status, stage, retryAfter) {
  const codes = {401:'ProviderAuthenticationFailed',403:'ProviderPermissionDenied',429:'RateLimited',503:'ProviderUnavailable'};
  const error = new VoiceError(codes[status] ?? 'UpstreamError', '模型服务返回 HTTP ' + status + '。');
  error.httpStatus = status;
  error.stage = stage;
  if ((status === 429 || status === 503) && typeof retryAfter === 'string') {
    const value = retryAfter.trim();
    let seconds;
    if (/^\d+$/.test(value)) seconds = Number(value);
    // Require a weekday prefix. Date.parse alone accepts non-HTTP numerics.
    else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value))
      seconds = Math.ceil((Date.parse(value) - Date.now()) / 1000);
    if (seconds >= 0) error.retryAfterSeconds = Math.min(86400,seconds);
  }
  return error;
}

// A slow or oversized error body must not delay a failed voice turn.
export async function httpRejection(status, stage, retryAfter, body) {
  const fallback = upstreamRejection(status, stage, retryAfter);
  if (!body) return fallback;
  if (![402,403,429].includes(status)) {
    await body.cancel().catch(() => {});
    return fallback;
  }
  const reader = body.getReader();
  const stop = () => reader.cancel().catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void stop(); }, 500);
  if (status === 429) fallback.replayAllowed = false;
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) return fallback;
      chunks.push(value);
    }
    if (bytes) {
      const detail = JSON.parse(Buffer.concat(chunks,bytes).toString('utf8'))?.error;
      const classified = providerEventError(detail,stage);
      if (classified?.code === 'QuotaExhausted') {
        classified.httpStatus = status;
        return classified;
      }
      if (status === 429 && classified?.code === 'RateLimited' && !timedOut) fallback.replayAllowed = true;
    } else if (status === 429 && !timedOut) {
      // Some compatible APIs send an empty 429 instead of a JSON error.
      fallback.replayAllowed = true;
    }
  } catch { /* A non-JSON or interrupted body still has its HTTP status. */ }
  finally { clearTimeout(timer); await stop(); reader.releaseLock(); }
  return fallback;
}

export function encodeWav(pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

export function decodeWav(wav) {
  const bad = () => new VoiceError('InvalidAudio', '需要 16 kHz 单声道 PCM16 WAV。');
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw bad();
  let valid = false;
  for (let p = 12; p + 8 <= wav.length;) {
    const size = wav.readUInt32LE(p + 4), start = p + 8;
    if (start + size > wav.length) throw bad();
    const id = wav.toString('ascii', p, p + 4);
    if (id === 'fmt ' && size >= 16)
      valid = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1
        && wav.readUInt32LE(start + 4) === RATE && wav.readUInt16LE(start + 14) === 16;
    if (id === 'data' && valid && size % 2 === 0) return wav.subarray(start, start + size);
    p = start + size + (size % 2);
  }
  throw bad();
}

const fixture = decodeWav(readFileSync(new URL('../assets/fixture-zh.wav', import.meta.url)));

export function requireSpeech(pcm) {
  let energy = 0;
  for (let p = 0; p < pcm.length; p += 2) energy += pcm.readInt16LE(p) ** 2;
  if (!pcm.length || energy < (pcm.length / 2) * 144) throw new VoiceError('NoSpeech', '没有检测到有效语音，请重新开口。');
}

// Linear interpolation with an integer timebase shared across all chunks.
export class Resampler {
  constructor(sourceRate, outputRate) {
    this.sourceRate = sourceRate; this.outputRate = outputRate;
    this.index = 0; this.next = 0; this.previous = 0; this.odd = Buffer.alloc(0);
  }
  convert(bytes) {
    let input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (this.odd.length) input = Buffer.concat([this.odd, input]);
    this.odd = input.length % 2 ? Buffer.from(input.subarray(-1)) : Buffer.alloc(0);
    const samples = Math.floor(input.length / 2);
    const out = Buffer.allocUnsafe(2 * (Math.ceil(samples * this.outputRate / this.sourceRate) + 2));
    let used = 0;
    for (let n = 0; n < samples; n++, this.index++) {
      const now = this.index * this.outputRate, current = input.readInt16LE(n * 2);
      while (this.next <= now) {
        const fraction = (now - this.next) / this.outputRate;
        out.writeInt16LE(Math.round(current + (this.previous - current) * fraction), used);
        used += 2; this.next += this.sourceRate;
      }
      this.previous = current;
    }
    return out.subarray(0, used);
  }
}

async function request(profile, path, payload, signal) {
  const stage = path === 'audio/transcriptions' ? 'asr' : path === 'chat/completions' ? 'chat' : 'tts';
  const started = performance.now();
  profile.metrics.stage = stage;
  let recorded = false;
  const mark = () => {
    if (recorded) return;
    recorded = true;
    profile.metrics[stage + 'Ms'] = Math.round((profile.metrics[stage + 'Ms'] ?? 0) + performance.now() - started);
  };
  const form = payload instanceof FormData;
  const headers = form ? {} : { 'Content-Type': 'application/json' };
  if (profile.key) headers.Authorization = 'Bearer ' + profile.key;
  let response;
  try {
    response = await fetch(profile.baseUrl.replace(/\/+$/, '') + '/' + path, {
      method: 'POST', headers, signal, redirect: 'error', body: form ? payload : JSON.stringify(payload),
    });
  } catch (error) { mark(); throw error; }
  if (!response.ok) {
    mark();
    throw await httpRejection(response.status,stage,response.headers.get('retry-after'),response.body);
  }
  return {response, mark};
}

async function* chatPhrases(profile, history, transcript, signal) {
  const {response, mark} = await request(profile, 'chat/completions', { model: profile.chatModel, stream: true,
    messages: [{ role: 'system', content: profile.rolePrompt || '你是语音助手。用对方的语言自然回答。简单问题通常一句就够。追问时结合上下文；句数和格式按当前问题的要求。' },
      ...history, { role: 'user', content: transcript }] }, signal);
  let lines = '', phrase = '', total = 0, done = false;
  const decoder = new TextDecoder();
  for await (const packet of response.body) {
    profile.metrics.stage = 'chat';
    lines += decoder.decode(packet, { stream: true });
    if (lines.length > 128 * 1024) throw new VoiceError('UpstreamError', '模型返回的数据过大。');
    let end;
    while ((end = lines.indexOf('\n')) >= 0) {
      const line = lines.slice(0, end).trim(); lines = lines.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const json = line.slice(5).trim();
      if (json === '[DONE]') { done = true; break; }
      const event = JSON.parse(json);
      if (event.error) throw providerEventError(event.error,'chat') ?? new VoiceError('UpstreamError', '模型中断了回复。');
      const choice = event.choices?.[0];
      if (choice?.finish_reason === 'length') throw new VoiceError('ReplyTooLong','模型达到输出限制，回复已截断。');
      if (choice?.finish_reason && choice.finish_reason !== 'stop')
        throw new VoiceError('UpstreamError','文本模型未正常完成本轮回复。');
      done ||= Boolean(choice?.finish_reason);
      const text = choice?.delta?.content ?? '';
      if (typeof text !== 'string') throw new VoiceError('UpstreamError', '文本模型返回格式不正确。');
      if (text) mark();
      total += Buffer.byteLength(text);
      if (total > 6000) throw new VoiceError('ReplyTooLong', '模型回复过长。');
      phrase += text;
      let boundary;
      while ((boundary = /[。！？!?\n]|\.(?=\s)/u.exec(phrase))) {
        const part = phrase.slice(0, boundary.index + 1);
        phrase = phrase.slice(boundary.index + 1);
        if (part.trim()) { yield part; profile.metrics.stage = 'chat'; }
      }
    }
    if (done) break;
  }
  if (!done) throw new VoiceError('UpstreamError', '文本模型连接提前结束。');
  if (phrase.trim()) yield phrase;
}

// Read the bounded text response while speech is generated. Each TTS request
// can include adjacent completed sentences, but has only one provable PCM end.
async function* speechGroups(sentences,signal) {
  const maxSentences=4,maxCharacters=160,firstWindowMs=80;
  const groups=[];
  let ended=false,failure,wake;
  const changed=ms=>new Promise(resolve=>{
    let timer;
    const finish=()=>{clearTimeout(timer);wake=undefined;resolve();};
    wake=finish;
    if (ms!==undefined) timer=setTimeout(finish,ms);
  });
  const reading=(async()=>{
    try {
      for await (const sentence of sentences) {
        const chars=Array.from(sentence);
        for (let from=0;from<chars.length;) {
          let to=Math.min(chars.length,from+maxCharacters);
          // Split a long sentence at nearby whitespace or a clause boundary when available.
          if (to<chars.length) for (let i=to-1;i>=from+maxCharacters/2;i--) {
            if (/[\s,，、;；:：]/u.test(chars[i])) {to=i+1;break;}
          }
          const text=chars.slice(from,to).join(''),count=to-from;
          from=to;
          if (!text.trim()) continue;
          let group=groups.at(-1);
          if (!group || group.parts===maxSentences || group.chars+count>maxCharacters) {
            group={text:'',parts:0,chars:0};groups.push(group);
          }
          group.text+=text;group.parts++;group.chars+=count;
        }
        wake?.();
      }
    } catch(error){failure=error;}
    finally {ended=true;wake?.();}
  })();
  try {
    let first=true;
    for (;;) {
      while (!groups.length && !ended) await changed();
      signal.throwIfAborted();
      if (failure) throw failure;
      if (!groups.length) return;
      if (first) {
        first=false;
        const until=performance.now()+firstWindowMs;
        while (!ended && groups.length===1 && groups[0].parts<maxSentences && groups[0].chars<maxCharacters) {
          const remaining=until-performance.now();if (remaining<=0) break;
          await changed(remaining);
        }
        signal.throwIfAborted();
        if (failure) throw failure;
      }
      yield groups.shift().text;
    }
  } finally { await reading; }
}

export function startInput(profile, signal) {
  return profile.mode === 'realtime' ? new RealtimeInput(profile, signal) : null;
}

export async function* voiceReply(profile, pcm, history, signal, realtime,agentTurn) {
  requireSpeech(pcm);
  if (profile.mode === 'fixture') {
    yield { user: '诊断录音' }; yield { pcm: fixture }; yield { phrase: '你好，局域网语音测试成功。' };
    return;
  }
  if (realtime) { yield* realtime.results(history,agentTurn); return; }
  const form = new FormData();
  form.set('model', profile.asrModel);
  if (profile.inputLanguage) form.set('language',profile.inputLanguage);
  form.set('file', new Blob([encodeWav(pcm)], { type: 'audio/wav' }), 'speech.wav');
  const asr = await request(profile, 'audio/transcriptions', form, signal);
  const parts = [];
  let size = 0;
  for await (const chunk of asr.response.body) {
    size += chunk.length;
    if (size > 65536) throw new VoiceError('InputTooLong','语音转写结果过大。');
    parts.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(parts,size).toString('utf8'));
  asr.mark();
  if (typeof result?.text !== 'string' || result.error)
    throw new VoiceError('UpstreamError','转写服务未返回有效文本。');
  const transcript = result.text.trim();
  if (!transcript) throw new VoiceError('NoSpeech', '转写为空，请重新开口。');
  if (Buffer.byteLength(transcript) > 6000) throw new VoiceError('InputTooLong', '单轮转写太长。');
  yield { user: transcript };
  const decision=await agentTurn?.run(transcript);
  signal.throwIfAborted();
  if (decision?.reply) {
    yield {caption:decision.reply};
    yield* phraseAudio(profile,decision.reply,signal);
    return;
  }
  const stop = new AbortController();
  const outputSignal = AbortSignal.any([signal,stop.signal]);
  const context=[...(decision?.messages ?? []),...history];
  const phrases = speechGroups(chatPhrases(profile, context, transcript, outputSignal),outputSignal);
  let active, pending;
  async function prepare() {
    let stage = 'chat';
    try {
      const {value:phrase,done} = await phrases.next();
      if (done) return null;
      outputSignal.throwIfAborted();
      stage = 'tts';
      const audio = phraseAudio(profile,phrase,outputSignal);
      const first = await audio.next();
      return {audio,first:first.value};
    } catch (error) {
      if (error instanceof VoiceError) error.stage ??= stage;
      throw error;
    }
  }
  try {
    active = await prepare();
    while (active) {
      // Start one adjacent group only after the current TTS produced valid audio.
      pending = prepare();
      pending.catch(() => {}); // Consume in order even if the next HTTP request fails early.
      yield active.first;
      yield* active.audio;
      active = await pending;
    }
  } catch (error) {
    if (error instanceof VoiceError) profile.metrics.stage = error.stage ?? 'tts';
    throw error;
  } finally {
    stop.abort();
    await phrases.return().catch(() => {});
    await active?.audio.return().catch(() => {});
    const prefetched = await pending?.catch(() => null);
    if (prefetched && prefetched !== active) await prefetched.audio.return().catch(() => {});
  }
}

async function* phraseAudio(profile, phrase, signal) {
  profile.metrics.ttsRequests=(profile.metrics.ttsRequests ?? 0)+1;
  const tts = await request(profile, 'audio/speech', { model: profile.ttsModel, input: phrase.trim(),
    voice: profile.voice, response_format: 'pcm' }, signal);
  const type = (tts.response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type.startsWith('text/') || type.includes('json') ||
      ['audio/mpeg','audio/mp3','audio/wav','audio/x-wav','audio/ogg','audio/flac','audio/aac','audio/mp4'].includes(type)) {
    await tts.response.body?.cancel();
    throw new VoiceError('UpstreamError','合成服务的回复格式与请求的原始 PCM 不一致。');
  }
  if (!tts.response.body) throw new VoiceError('UpstreamError','语音合成没有返回音频。');
  const resampler = new Resampler(24000, RATE);
  const reader = tts.response.body.getReader({mode:'byob'});
  let bytes = 0;
  try {
    for (;;) {
      // Bound each upstream read, including the single chunk held by the lookahead.
      const {value,done} = await reader.read(new Uint8Array(4096));
      if (done) break;
      const pcm16 = resampler.convert(value);
      bytes += pcm16.length;
      if (bytes > MAX_REPLY) throw new VoiceError('ReplyTooLong','语音回复超过时长限制。');
      if (pcm16.length) { tts.mark(); yield { pcm:pcm16 }; }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (!bytes || resampler.odd.length) throw new VoiceError('UpstreamError', '语音合成音频不完整。');
  yield { phrase };
}
