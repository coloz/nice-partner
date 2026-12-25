#include "NicePartner.h"
#include "NicePartnerSession.h"
#ifndef NICEPARTNER_MUSE_SDK_BUILD
#include <ArduinoJson.h>
#include <WebSocketsClient.h>
#endif

namespace nicepartner {
using detail::Guard;
using detail::kEventLimit;

namespace {
#ifndef NICEPARTNER_MUSE_SDK_BUILD
constexpr uint32_t kSampleRate = 16000;
constexpr size_t kHeaderBytes = 16;
constexpr size_t kMaxFrameSamples = 320;

uint32_t readLE32(const uint8_t* src) {
  return uint32_t(src[0]) | (uint32_t(src[1]) << 8) | (uint32_t(src[2]) << 16) |
         (uint32_t(src[3]) << 24);
}
void putLE32(uint8_t* dest, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) dest[i] = uint8_t(value >> (8 * i));
}
#endif
bool validField(const char* value, size_t maximum) {
  return value && *value && strlen(value) <= maximum && !strpbrk(value, "\r\n");
}
}

struct PartnerClient::Impl : detail::Session {
  Impl(detail::VoiceWorker worker, bool opus) : officialWorker(worker), usesOpus(opus) {}
  const detail::VoiceWorker officialWorker;
  const bool usesOpus;
#ifndef NICEPARTNER_MUSE_SDK_BUILD
  bool sendControl(WebSocketsClient& ws, const char* type, uint32_t turn, JsonDocument& doc) {
    doc["type"] = type;
    doc["id"] = ++messageId;
    doc["session_id"] = session;
    doc["turn_id"] = turn;
    String payload;
    if (doc.overflowed() || !payload.reserve(measureJson(doc) + 1)) return false;
    serializeJson(doc, payload);
    return ws.sendTXT(payload);
  }
  void badMessage(const char* detail) {
    snapshot.lastError = detail;
    emit(EventType::Error, detail);
    closeRequested = true;
  }
  void receiveText(const uint8_t* payload, size_t len) {
    JsonDocument doc;
    const bool invalid = len > 16384 || deserializeJson(doc, payload, len) ||
                         !doc["type"].is<const char*>();
    Guard lock(mutex);
    if (invalid) { badMessage("Invalid control message"); return; }
    const String type = doc["type"].as<String>();
    const JsonVariantConst body = doc["body"];
    const uint32_t turn = doc["turn_id"] | 0u;
    if (type == "welcome") {
      const char* sid = doc["session_id"] | "";
      if (!awaitingWelcome || turn || !*sid || !(body["ready"] | false) ||
          (body["version"] | 0) != 1 || (body["frame_ms"] | 0) != frameMs ||
          (body["channels"] | 1) != 1 || (body["sample_rate"] | kSampleRate) != kSampleRate ||
          strcmp(body["format"] | "pcm16le", "pcm16le") != 0) {
        badMessage("Gateway handshake rejected"); return;
      }
      session = sid;
      awaitingWelcome = false;
      snapshot.ready = true; snapshot.state = State::Idle; snapshot.lastError = "";
      emit(EventType::Connected, body["mode"].as<String>());
      return;
    }
    if (type == "error" && !turn) {
      badMessage(body["message"] | "Gateway error"); return;
    }
    if (session != (doc["session_id"] | "")) { badMessage("Session mismatch"); return; }
    if (!snapshot.turn || turn != snapshot.turn.id) return;
    lastActivity = millis();
    if (type == "audio.opened") {
      if ((body["stream_id"] | turn) == turn) emit(EventType::TurnAcknowledged);
    } else if (type == "reply.start") {
      if (snapshot.state != State::Waiting || !body["stream_id"].is<uint32_t>() ||
          !(replyStream = body["stream_id"].as<uint32_t>())) {
        badMessage("Unexpected reply.start"); return;
      }
      replySeq = replySamples = 0;
      snapshot.state = State::Receiving;
    } else if (type == "reply.end") {
      if (snapshot.state != State::Receiving || !body["last_seq"].is<int32_t>() ||
          body["last_seq"].as<int32_t>() != int32_t(replySeq) - 1) {
        badMessage("Invalid reply.end"); return;
      }
      snapshot.replyEnded = true;
      snapshot.state = State::Completed;
      emit(EventType::ReplyEnded);
    } else if (type == "transcript.final" || type == "transcript.partial") {
      emit(EventType::Transcript, body["text"].as<String>(), body["role"].as<String>(),
           type == "transcript.final");
    } else if (type == "turn.cancelled") {
      invalidate(EventType::Cancelled, "Cancelled by gateway", false);
    } else if (type == "error") {
      String detail = body["code"] | "GatewayError";
      detail += ": "; detail += body["message"] | "";
      invalidate(EventType::Error, detail, false);
    }
  }
  void receivePcm(const uint8_t* payload, size_t len) {
    if (len <= kHeaderBytes || (len - kHeaderBytes) % 2 || payload[0] != 1 ||
        payload[1] != 2 || payload[2] || payload[3] || len > kHeaderBytes + size_t(frameMs) * 32) {
      Guard lock(mutex);
      badMessage("Invalid PCM frame"); return;
    }
    const size_t count = (len - kHeaderBytes) / 2;
    const uint32_t stream = readLE32(payload + 4);
    {
      Guard lock(mutex);
      if (!snapshot.turn || snapshot.state != State::Receiving || stream != replyStream) return;
      if (readLE32(payload + 8) != replySeq || readLE32(payload + 12) != replySamples / 16) {
        invalidate(EventType::Error, "Playback sequence gap", true); return;
      }
    }
    receiveSamples(stream, payload + kHeaderBytes, count);
  }
  void handleSocket(WebSocketsClient& ws, WStype_t type, uint8_t* payload, size_t len) {
    handledPacket = true;
    if (type == WStype_CONNECTED) {
      session = "";
      helloSentAt = millis(); awaitingWelcome = true;
      JsonDocument doc;
      doc["body"]["version"] = 1;
      doc["body"]["frame_ms"] = frameMs;
      if (playbackLeadMs) doc["body"]["playback_lead_ms"] = playbackLeadMs;
      doc["body"]["device_id"] = deviceId;
      if (!sendControl(ws, "hello", 0, doc)) closeRequested = true;
    } else if (type == WStype_DISCONNECTED) {
      disconnected();
    } else if (type == WStype_TEXT) {
      receiveText(payload, len);
    } else if (type == WStype_BIN) {
      receivePcm(payload, len);
    } else if (type == WStype_ERROR || type == WStype_FRAGMENT_TEXT_START ||
               type == WStype_FRAGMENT_BIN_START) {
      Guard lock(mutex); badMessage("WebSocket error or fragmented application message");
    }
  }
  // Prepare under lock, release it before transport I/O. Only this task sends.
  bool flushOne(WebSocketsClient& ws) {
    uint8_t bytes[kHeaderBytes + 2 * kMaxFrameSamples] = {1, 1};
    size_t count = 0;
    JsonDocument doc;
    uint32_t turn = 0;
    const char* type = nullptr;
    {
      Guard lock(mutex);
      if (!snapshot.ready || stopping) return false;
      if (cancelledId) {
        turn = cancelledId; cancelledId = 0;
        type = "reply.cancel";
        doc["body"]["played_samples"] = cancelledPlayed;
      } else if (finalProgress.turn || progress.turn) {
        Progress& report = finalProgress.turn ? finalProgress : progress;
        type = "playback.progress"; turn = report.turn;
        doc["body"]["played_samples"] = report.samples;
        doc["body"]["finished"] = report.finished;
        report = {};
      } else if (snapshot.turn) {
        turn = snapshot.turn.id;
        if (wireTurn != turn) {
          type = "audio.open";
          wireTurn = turn; sentEnd = false; uploadSeq = sentSamples = 0;
          doc["body"]["stream_id"] = turn;
        } else if (!sentEnd) {
          const size_t frameSize = size_t(frameMs) * 16;
          const bool ended = snapshot.state == State::Waiting;
          if (upload.size() >= frameSize || (ended && upload.size())) {
            count = upload.take(bytes + kHeaderBytes, frameSize);
            putLE32(bytes + 4, turn);
            putLE32(bytes + 8, uploadSeq++);
            putLE32(bytes + 12, sentSamples / 16);
            sentSamples += count;
          } else if (ended) {
            type = "audio.end"; sentEnd = true;
            doc["body"]["last_seq"] = int32_t(uploadSeq) - 1;
            lastActivity = millis();
          }
        }
      }
    }
    if (!type && !count) return false;
    bool ok = count ? ws.sendBIN(bytes, kHeaderBytes + count * 2) : sendControl(ws, type, turn, doc);
    if (!ok) closeRequested = true;
    return ok;
  }
  void run() {
    WebSocketsClient ws;
#if WEBSOCKETS_VERSION_INT >= 2007002
    ws.beginSslWithClientKey(host.c_str(), port, "/v1/device/connect", ca.c_str(), nullptr, nullptr, "");
#else
    ws.beginSslWithCA(host.c_str(), port, "/v1/device/connect", ca.c_str(), "");
#endif
    ws.setAuthorization((String("Bearer ") + token).c_str());
    ws.setReconnectInterval(1500);
    ws.enableHeartbeat(15000, 5000, 2);
    ws.onEvent([this, &ws](WStype_t t, uint8_t* p, size_t n){ handleSocket(ws, t, p, n); });
    uint32_t lastConnectionCheck = millis();
    for (;;) {
      {
        Guard lock(mutex);
        if (stopping) break;
        if (snapshot.ready) lastConnectionCheck = millis();
        if (!snapshot.ready && !awaitingWelcome && snapshot.lastError.isEmpty() &&
            millis() - lastConnectionCheck > 10000) {
          snapshot.lastError = "Connection unavailable: check LAN address, clock, CA and device token";
          emit(EventType::Error, snapshot.lastError);
        }
        if (awaitingWelcome && millis() - helloSentAt > 8000) badMessage("Handshake timed out");
        if ((snapshot.state == State::Waiting || snapshot.state == State::Receiving) &&
            millis() - lastActivity > replyTimeout) invalidate(EventType::Error, "Reply timeout", true);
      }
      // WebSocketsClient handles at most one inbound frame per call. Drain a
      // bounded burst without adding a sleep between queued TLS records.
      for (unsigned i = 0; i < 8; ++i) {
        handledPacket = false;
        ws.loop();
        if (!handledPacket || closeRequested) break;
      }
      if (!closeRequested) {
        for (unsigned i = 0; i < 4 && flushOne(ws); ++i) {}
      }
      if (closeRequested) {
        closeRequested = false;
        ws.disconnect();
        disconnected();
      }
      ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(2)));
    }
    ws.disconnect();
    ws.onEvent(nullptr);
  }
#endif
  static void entry(void* arg) {
    Impl* self = static_cast<Impl*>(arg);
    if (self->officialWorker) self->officialWorker(*self);
#ifndef NICEPARTNER_MUSE_SDK_BUILD
    else self->run();
#endif
    xSemaphoreGive(self->exited);
    vTaskDelete(nullptr);
  }
};

PartnerClient::PartnerClient(detail::VoiceWorker worker, bool opus) : impl_(new (std::nothrow) Impl(worker, opus)) {}
PartnerClient::~PartnerClient() { stop(); delete impl_; }

bool PartnerClient::begin(const Config& cfg) {
  if (!impl_ || !impl_->mutex || !impl_->exited || !cfg.captureBufferMs || cfg.captureBufferMs > 1600 ||
      cfg.playbackBufferMs < 10 || cfg.playbackBufferMs > 1000 || cfg.replyTimeoutMs < 1000) return false;
  Impl& self = *impl_;
  Guard lock(self.mutex);
  if (self.worker) return false;
  size_t captureMs = cfg.captureBufferMs;
  size_t workerStack = 12288;
  if (self.officialWorker) {
    // One 60 ms packet plus capture during encoding. Fixed-point libopus uses stack scratch.
    captureMs = std::max<size_t>(captureMs, 120);
    if (self.usesOpus) workerStack = 65536;
  } else {
    if ((cfg.frameMs != 10 && cfg.frameMs != 20) || cfg.captureBufferMs < cfg.frameMs ||
        cfg.playbackBufferMs < cfg.frameMs || cfg.playbackLeadMs > cfg.playbackBufferMs ||
        cfg.playbackLeadMs > 480) return false;
    if (!validField(cfg.host, 253) || !validField(cfg.token, 1024) || !validField(cfg.deviceId, 128) ||
        !cfg.port || !cfg.rootCa || strlen(cfg.rootCa) > 16384 || !strstr(cfg.rootCa, "BEGIN CERTIFICATE")) return false;
    self.host = cfg.host; self.ca = cfg.rootCa; self.token = cfg.token; self.deviceId = cfg.deviceId;
    if (self.host.length() != strlen(cfg.host) || self.ca.length() != strlen(cfg.rootCa) ||
        self.token.length() != strlen(cfg.token) || self.deviceId.length() != strlen(cfg.deviceId)) return false;
  }
  if (!self.upload.allocate(captureMs * 16) || !self.download.allocate(cfg.playbackBufferMs * 16)) {
    self.upload.release(); self.download.release(); return false;
  }
  self.port = cfg.port; self.frameMs = cfg.frameMs; self.replyTimeout = cfg.replyTimeoutMs;
  self.playbackLeadMs = cfg.playbackLeadMs;
  self.snapshot.state = State::Connecting; self.snapshot.lastError = "";
  self.snapshot.activationCode = "";
  self.snapshot.pairingRequired = false;
  self.stopping = self.closeRequested = self.awaitingWelcome = false;
  self.eventCount = 0;
  if (xTaskCreate(Impl::entry, "NicePartnerIO", workerStack, &self, 4, &self.worker) != pdPASS) {
    self.worker = nullptr; self.snapshot.state = State::Stopped;
    self.upload.release(); self.download.release(); return false;
  }
  return true;
}

void PartnerClient::stop() {
  if (!impl_ || !impl_->mutex) return;
  Impl& self = *impl_;
  {
    Guard lock(self.mutex);
    if (!self.worker) return;
    self.stopping = true;
    self.snapshot.ready = false;
    self.invalidate(EventType::Disconnected, "Stopped", false);
    xTaskNotifyGive(self.worker);
  }
  xSemaphoreTake(self.exited, portMAX_DELAY);
  Guard lock(self.mutex);
  self.worker = nullptr; self.wireTurn = self.cancelledId = 0;
  self.snapshot.state = State::Stopped;
  self.snapshot.activationCode = "";
  self.snapshot.pairingRequired = false;
  self.upload.release(); self.download.release();
  self.progress = {}; self.finalProgress = {}; self.interrupted = {};
  self.host = ""; self.token = ""; self.ca = ""; self.deviceId = "";
}

TurnHandle PartnerClient::startTurn() {
  if (!impl_ || !impl_->mutex) return {};
  Impl& self = *impl_;
  Guard lock(self.mutex);
  if (!self.snapshot.ready || self.stopping || self.snapshot.inputMuted || self.nextTurn == UINT32_MAX ||
      (self.snapshot.state != State::Idle &&
       !(self.snapshot.state == State::Completed && self.download.size() == 0))) return {};
  ++self.snapshot.generation;
  self.snapshot.turn.id = ++self.nextTurn;
  self.snapshot.state = State::Listening;
  self.snapshot.replyEnded = false;
  self.snapshot.replySamples = self.snapshot.firstPcmMs = self.snapshot.lastPcmMs = self.snapshot.maxPcmGapMs = 0;
  self.snapshot.lastError = "";
  self.played = self.delivered = self.replyStream = 0;
  self.upload.clear(); self.download.clear();
  self.emit(EventType::TurnStarted);
  self.notifyWorker();
  return self.snapshot.turn;
}

bool PartnerClient::endTurn(TurnHandle turn) {
  if (!impl_ || !impl_->mutex || !turn) return false;
  Impl& self = *impl_; Guard lock(self.mutex);
  if (self.snapshot.turn.id != turn.id || self.snapshot.state != State::Listening) return false;
  self.snapshot.state = State::Waiting; self.lastActivity = millis(); self.notifyWorker();
  return true;
}

bool PartnerClient::cancelTurn(TurnHandle turn) {
  if (!impl_ || !impl_->mutex || !turn) return false;
  Impl& self = *impl_; Guard lock(self.mutex);
  if (self.snapshot.turn.id != turn.id) return false;
  self.invalidate(EventType::Cancelled, "Cancelled locally", true);
  return true;
}

void PartnerClient::setInputMuted(bool muted) {
  if (!impl_ || !impl_->mutex) return;
  Impl& self = *impl_; Guard lock(self.mutex);
  self.snapshot.inputMuted = muted;
  if (muted && (self.snapshot.state == State::Listening ||
                (self.snapshot.state == State::Waiting && self.wireTurn != self.snapshot.turn.id) ||
                (self.snapshot.state == State::Waiting && !self.sentEnd))) {
    self.invalidate(EventType::Cancelled, "Input muted", true);
  }
}

size_t PartnerClient::writePcm(TurnHandle turn, const int16_t* samples, size_t count) {
  if (!impl_ || !impl_->mutex || !turn || !samples || !count) return 0;
  Impl& self = *impl_; Guard lock(self.mutex);
  if (self.snapshot.turn.id != turn.id || self.snapshot.state != State::Listening) return 0;
  if (!self.upload.append(samples, count)) {
    self.invalidate(EventType::Error, "InputOverrun", true); return 0;
  }
  self.notifyWorker();
  return count;
}

ReadResult PartnerClient::readPcm(int16_t* out, size_t capacity) {
  ReadResult result;
  if (!impl_ || !impl_->mutex || !out || !capacity) return result;
  Impl& self = *impl_; Guard lock(self.mutex);
  result.turn = self.snapshot.turn; result.generation = self.snapshot.generation;
  result.count = self.download.take(out, capacity);
  self.delivered += result.count;
  if (result.count && self.waitingForPlaybackSpace) self.notifyWorker();
  return result;
}

uint32_t PartnerClient::playbackGeneration() const {
  if (!impl_ || !impl_->mutex) return 0;
  Guard lock(impl_->mutex);
  return impl_->snapshot.generation;
}

bool PartnerClient::reportPlayback(TurnHandle turn, uint32_t generation, uint32_t samples, bool finished) {
  if (!impl_ || !impl_->mutex || !turn) return false;
  Impl& self = *impl_; Guard lock(self.mutex);
  if (!self.snapshot.ready || self.stopping) return false;
  if (self.interrupted.id == turn.id && self.interruptedGeneration == generation) {
    if (samples < self.interruptedPlayed || samples > self.interruptedMax) return false;
    self.interruptedPlayed = samples;
    if (self.cancelledId == turn.id) self.cancelledPlayed = samples;
    else self.finalProgress = {turn.id, samples, finished};
    if (finished) self.interrupted = {};
  } else {
    if (self.snapshot.turn.id != turn.id || self.snapshot.generation != generation ||
        samples < self.played || samples > self.delivered) return false;
    if (finished && (!self.snapshot.replyEnded || self.download.size() || samples != self.delivered)) return false;
    self.played = samples;
    self.progress = {turn.id, samples, finished};
    if (finished) {
      self.emit(EventType::PlaybackFinished);
      self.snapshot.turn = {}; self.snapshot.state = State::Idle; self.snapshot.replyEnded = false;
    }
  }
  self.notifyWorker();
  return true;
}

Snapshot PartnerClient::getSnapshot() const {
  if (!impl_ || !impl_->mutex) return {};
  Guard lock(impl_->mutex);
  return impl_->snapshot;
}

void PartnerClient::onEvent(EventCallback callback, void* context) {
  if (!impl_ || !impl_->mutex) return;
  Guard lock(impl_->mutex);
  impl_->callback = callback; impl_->callbackContext = context;
}

void PartnerClient::poll() {
  if (!impl_ || !impl_->mutex) return;
  for (size_t i = 0; i < kEventLimit; ++i) {
    Event event; EventCallback callback; void* context;
    {
      Guard lock(impl_->mutex);
      if (!impl_->eventCount) break;
      event = std::move(impl_->events[0]);
      for (size_t j = 1; j < impl_->eventCount; ++j) impl_->events[j-1] = std::move(impl_->events[j]);
      --impl_->eventCount;
      if ((event.type == EventType::Transcript || event.type == EventType::AudioReady) &&
          event.generation != impl_->snapshot.generation) continue;
      callback = impl_->callback; context = impl_->callbackContext;
    }
    if (callback) callback(event, context);
  }
}

}  // namespace nicepartner
