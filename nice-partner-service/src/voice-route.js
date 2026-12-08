import { startInput, voiceReply, VoiceError } from './voice.js';

export function publicVoiceError(error) {
  if (error instanceof VoiceError) return error;
  if (error?.code === 'QuotaExhausted') return new VoiceError('QuotaExhausted', '模型额度耗尽。补足额度后请在管理台恢复密钥。');
  if (error?.code === 'KeyBusy') return new VoiceError('KeyBusy','该密钥已达并发上限，请稍后重试。');
  if (error?.code === 'PoolUnavailable' || error?.code === 'ProfileUnavailable')
    return new VoiceError(error.code, '所选模型配置当前不可用。');
  if (error?.name === 'TimeoutError') return new VoiceError('UpstreamTimeout', '语音服务响应超时。');
  return new VoiceError('UpstreamError', '无法完成模型服务请求，请在管理台检查配置。');
}

export class VoiceRoute {
  constructor(store, device, signal, agent=null) {
    this.agent=agent;
    this.store = store;
    this.device = device;
    this.signal = signal;
    this.started = performance.now();
    this.metrics = { stage: 'routing' };
    this.finished = false;
    this.firstAudioMs = undefined;
  }

  open(exclude = []) {
    this.metrics.stage = 'routing';
    let selected;
    try { selected = this.store.beginVoice(this.device, exclude); }
    catch (error) { this.unavailable = error.routeProfile; throw error; }
    this.profile = { ...selected, metrics: this.metrics };
    const deviceId=typeof this.device==='string' ? this.device : this.device.id;
    this.agentTurn=selected.mode==='fixture' ? null : this.agent?.forDevice(deviceId,()=>this.store.agentOwner(deviceId),this.signal);
    if (selected.mode === 'live') this.metrics.ttsRequests ??= 0;
    this.metrics.stage = selected.mode === 'realtime' ? 'realtime' : 'capture';
    this.realtime = startInput(this.profile, this.signal);
  }

  push(pcm) { this.realtime?.push(pcm); }

  get historySource() {
    const {provider,baseUrl,realtimeUrl,mode,personaRevision} = this.profile;
    return JSON.stringify([provider,baseUrl ?? realtimeUrl ?? mode,personaRevision ?? 0,this.agentTurn?.epoch ?? 0]);
  }

  async *reply(pcm, history, source) {
    this.committed = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        await this.agentTurn?.ready;
        this.signal.throwIfAborted();
        if (attempt===0 && source===undefined) source=this.historySource;
        yield* voiceReply(this.profile, pcm, source===this.historySource ? history : [], this.signal, this.realtime,this.agentTurn);
        return;
      } catch (error) {
        // An explicit initial ASR rate-limit rejection did not accept the
        // recording. Never replay an ambiguous failure or an accepted stage.
        if (attempt || this.signal.aborted || error.code !== 'RateLimited' || error.replayAllowed === false ||
            error.stage !== 'asr' || error.httpStatus !== 429 ||
            this.profile.route !== 'pool') throw error;
        const oldKey = this.profile.keyId;
        this.metrics.previousKeyId = oldKey; this.metrics.retryCode = error.code;
        this.release('error', error);
        this.metrics.stage = 'routing';
        let next;
        try { next = this.store.resolveVoice(this.device); }
        catch (routingError) { this.unavailable = routingError.routeProfile; throw routingError; }
        // An administrator can change a running device's assignment while the
        // ASR request is in flight. Apply that change only on its next turn.
        if (next.route !== 'pool' || next.poolId !== this.profile.poolId) {
          this.metrics.stage = 'asr'; throw error;
        }
        this.open([oldKey]);
        this.push(pcm);
      }
    }
  }

  firstAudio() { this.firstAudioMs ??= Math.max(0, Math.round(performance.now() - this.committed)); }

  release(outcome, error) {
    this.realtime?.close(); this.realtime = null;
    if (!this.profile || this.released === this.profile) return;
    this.store.finishVoice(this.profile, { outcome, code: error?.code, httpStatus: error?.httpStatus,
      retryAfterSeconds: error?.retryAfterSeconds, stage: this.metrics.stage });
    this.released = this.profile;
  }

  finish(outcome, error) {
    if (this.finished) return;
    this.finished = true;
    this.release(outcome, error);
    if (outcome === 'success') this.metrics.stage = 'complete';
    const { keyId, poolId, route, mode } = this.unavailable ?? this.profile ?? {};
    this.store.recordTurn({ deviceId: this.device.id, keyId, poolId, route, mode, outcome,
      code: error?.code, ...this.metrics, durationMs: Math.round(performance.now() - this.started),
      firstAudioMs: this.firstAudioMs });
  }
}
