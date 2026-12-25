#include "NicePartner.h"
#if defined(XIAOZHI) || __has_include(<opus.h>)
#include "NicePartnerSession.h"
#include "XiaozhiProvisioning.h"
#include <WebSocketsClient.h>
#include <opus.h>
#include <lwip/def.h>

namespace nicepartner {
namespace detail {
namespace {
extern "C" const uint8_t caStart[] asm("_binary_x509_crt_bundle_start");
extern "C" const uint8_t caEnd[] asm("_binary_x509_crt_bundle_end");
constexpr size_t frameSamples = 960;  // 60 ms at the application's 16 kHz.
constexpr size_t maxOpusBytes = 1275;

// libopus converts the server's encoded bandwidth directly to our PCM rate.
struct Audio {
  OpusEncoder* encoder = nullptr;
  OpusDecoder* decoder = nullptr;
  int16_t pcm[1920];  // Opus allows packets containing up to 120 ms.
  uint8_t packet[16 + maxOpusBytes];
  bool begin() {
    int error;
    encoder = opus_encoder_create(16000, 1, OPUS_APPLICATION_VOIP, &error);
    decoder = opus_decoder_create(16000, 1, &error);
    return encoder && decoder && opus_encoder_ctl(encoder, OPUS_SET_COMPLEXITY(1)) == OPUS_OK &&
           opus_encoder_ctl(encoder, OPUS_SET_BITRATE(24000)) == OPUS_OK;
  }
  ~Audio() {
    if (encoder) opus_encoder_destroy(encoder);
    if (decoder) opus_decoder_destroy(decoder);
  }
};

size_t headerSize(uint8_t version) { return version == 2 ? 16 : version == 3 ? 4 : 0; }
void put32(uint8_t* p, uint32_t n) { n = lwip_htonl(n); memcpy(p, &n, sizeof(n)); }
uint32_t get32(const uint8_t* p) { uint32_t n; memcpy(&n, p, sizeof(n)); return lwip_ntohl(n); }

class VoiceSocket {
 public:
  VoiceSocket(Session& state, const XiaozhiProvisioning& config, Audio& audio)
      : s(state), config(config), audio(audio) {}

  // A local abort starts a fresh WebSocket using the current credentials. XiaoZhi
  // has no per-turn tag on binary audio. This keeps late audio out of the next turn.
  bool serve() {
    const auto& ep = config.endpoint;
    ws.beginSslWithBundle(ep.host.c_str(), ep.port, ep.path.c_str(), caStart,
                          uintptr_t(caEnd) - uintptr_t(caStart), "");
    String headers = "Device-Id: " + config.deviceId + "\r\nClient-Id: " + config.clientId +
                     "\r\nProtocol-Version: " + String(ep.version);
    ws.setExtraHeaders(headers.c_str());
    if (ep.authorization.length()) ws.setAuthorization(ep.authorization.c_str());
    ws.setReconnectInterval(0);  // The outer loop refreshes OTA on a failed connection.
    ws.enableHeartbeat(15000, 5000, 2);
    ws.onEvent([this](WStype_t type, uint8_t* p, size_t n) { onSocket(type, p, n); });
    const uint32_t started = millis();
    while (!closed && !rotate) {
      {
        Guard lock(s.mutex);
        if (s.stopping) break;
        if (!established && millis() - started > 15000) fail("XiaoZhi handshake timed out");
        if ((s.snapshot.state == State::Waiting || s.snapshot.state == State::Receiving) &&
            millis() - s.lastActivity > s.replyTimeout) s.invalidate(EventType::Error, "Reply timeout", true);
      }
      for (unsigned i = 0; i < 8 && !closed; ++i) {
        received = false;
        ws.loop();
        if (!received) break;
      }
      for (unsigned i = 0; i < 4 && established && !closed && !rotate && flushOne(); ++i) {}
      if (!closed && !rotate) ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(2)));
    }
    ws.onEvent(nullptr);
    ws.disconnect();
    return rotate && !closed;
  }

 private:
  Session& s;
  const XiaozhiProvisioning& config;
  Audio& audio;
  WebSocketsClient ws;
  bool established = false, closed = false, rotate = false, received = false;
  String sid, subtitle;

  // Caller holds the session mutex.
  void fail(const char* detail) {
    s.snapshot.lastError = detail;
    s.emit(EventType::Error, detail);
    closed = true;
  }

  bool send(JsonDocument& doc) {
    if (sid.length()) doc["session_id"] = sid;
    String payload;
    return !doc.overflowed() && payload.reserve(measureJson(doc)) &&
           serializeJson(doc, payload) && ws.sendTXT(payload);
  }

  void onSocket(WStype_t type, uint8_t* p, size_t n) {
    received = true;
    if (type == WStype_CONNECTED) {
      JsonDocument doc;
      doc["type"] = "hello";
      doc["version"] = config.endpoint.version;
      doc["transport"] = "websocket";
      auto params = doc["audio_params"].to<JsonObject>();
      params["format"] = "opus";
      params["sample_rate"] = 16000;
      params["channels"] = 1;
      params["frame_duration"] = 60;
      if (!send(doc)) closed = true;
    } else if (type == WStype_TEXT) {
      text(p, n);
    } else if (type == WStype_BIN) {
      receiveAudio(p, n);
    } else if (type == WStype_DISCONNECTED || type == WStype_ERROR ||
               type == WStype_FRAGMENT_BIN_START || type == WStype_FRAGMENT_TEXT_START) {
      Guard lock(s.mutex);
      if (!established) fail("XiaoZhi WSS connection failed");
      closed = true;
    }
  }

  void text(const uint8_t* p, size_t n) {
    JsonDocument doc;
    Guard lock(s.mutex);
    if (n > 16384 || deserializeJson(doc, p, n) || !doc["type"].is<const char*>()) {
      fail("Invalid XiaoZhi control message"); return;
    }
    String type = doc["type"].as<String>();
    if (type == "hello") {
      auto params = doc["audio_params"];
      if (established || strcmp(doc["transport"] | "", "websocket") ||
          strcmp(params["format"] | "opus", "opus") || (params["channels"] | 1) != 1) {
        fail("XiaoZhi rejected audio handshake"); return;
      }
      sid = doc["session_id"] | "";
      established = true;
      if (!s.snapshot.ready) {
        s.snapshot.ready = true; s.snapshot.state = State::Idle;
        s.snapshot.lastError = "";
        s.emit(EventType::Connected, "XiaoZhi");
      }
      return;
    }
    if (!established || (sid.length() && doc["session_id"].is<const char*>() &&
                         sid != doc["session_id"].as<const char*>())) return;
    if (type == "goodbye") { closed = true; return; }
    if (type == "error") { fail(doc["message"] | "XiaoZhi server error"); return; }
    if (!s.snapshot.turn || s.snapshot.turn.id != s.wireTurn || !s.sentEnd) return;
    s.lastActivity = millis();
    if (type == "stt" && doc["text"].is<const char*>()) {
      s.emit(EventType::Transcript, doc["text"].as<String>(), "user");
    } else if (type == "tts") {
      String phase = doc["state"] | "";
      if (phase == "start" && s.snapshot.state == State::Waiting) {
        s.replySeq = s.replySamples = 0;
        s.replyStream = s.wireTurn;
        s.snapshot.state = State::Receiving;
        opus_decoder_ctl(audio.decoder, OPUS_RESET_STATE);
      } else if (phase == "sentence_start" && doc["text"].is<const char*>()) {
        String sentence = doc["text"].as<String>();
        if (subtitle.length() + sentence.length() <= 16384) subtitle += sentence;
        s.emit(EventType::Transcript, subtitle, "assistant", false);
      } else if (phase == "stop" && (s.snapshot.state == State::Receiving || s.snapshot.state == State::Waiting)) {
        s.snapshot.replyEnded = true;
        s.snapshot.state = State::Completed;
        if (subtitle.length()) s.emit(EventType::Transcript, subtitle, "assistant");
        s.emit(EventType::ReplyEnded);
      }
    }
  }

  void receiveAudio(const uint8_t* p, size_t n) {
    uint32_t stream;
    {
      Guard lock(s.mutex);
      if (!established || s.snapshot.state != State::Receiving) return;
      stream = s.replyStream;
    }
    const uint8_t version = config.endpoint.version;
    const size_t header = headerSize(version);
    if (n <= header || n - header > maxOpusBytes ||
        (version == 2 && (p[0] || p[1] != 2 || p[2] || p[3] || get32(p + 12) != n - header)) ||
        (version == 3 && (p[0] || (size_t(p[2]) << 8 | p[3]) != n - header))) {
      Guard lock(s.mutex); fail("Invalid XiaoZhi audio frame"); return;
    }
    int count = opus_decode(audio.decoder, p + header, n - header, audio.pcm, 1920, 0);
    if (count <= 0) { Guard lock(s.mutex); fail("Invalid XiaoZhi Opus packet"); return; }
    // A single server packet can exceed the application's entire playback ring.
    for (int i = 0; i < count; i += 160) s.receiveSamples(stream, audio.pcm + i, std::min(160, count - i));
  }

  bool flushOne() {
    JsonDocument doc;
    size_t count = 0;
    uint32_t timestamp = 0;
    {
      Guard lock(s.mutex);
      if (s.stopping) return false;
      if (s.cancelledId) {
        s.cancelledId = s.wireTurn = 0;
        doc["type"] = "abort";
        rotate = true;
      } else if (!s.snapshot.turn) {
        return false;
      } else if (s.wireTurn != s.snapshot.turn.id) {
        s.wireTurn = s.snapshot.turn.id;
        s.sentEnd = false; s.sentSamples = 0;
        subtitle = "";
        opus_encoder_ctl(audio.encoder, OPUS_RESET_STATE);
        doc["type"] = "listen"; doc["state"] = "start"; doc["mode"] = "manual";
      } else if (!s.sentEnd) {
        const bool ended = s.snapshot.state == State::Waiting;
        if (s.upload.size() >= frameSamples || (ended && s.upload.size())) {
          count = s.upload.take(audio.pcm, frameSamples);
          timestamp = s.sentSamples / 16;
          s.sentSamples += count;
        } else if (ended) {
          s.sentEnd = true; s.lastActivity = millis();
          doc["type"] = "listen"; doc["state"] = "stop";
        } else return false;
      } else return false;
    }
    if (count) {
      std::fill(audio.pcm + count, audio.pcm + frameSamples, 0);
      const uint8_t version = config.endpoint.version;
      const size_t header = headerSize(version);
      uint8_t* packet = audio.packet;
      int n = opus_encode(audio.encoder, audio.pcm, frameSamples, packet + header, maxOpusBytes);
      if (n < 1) { Guard lock(s.mutex); fail("XiaoZhi Opus encoding failed"); return false; }
      memset(packet, 0, header);
      if (version == 2) {
        packet[1] = 2; put32(packet + 8, timestamp); put32(packet + 12, n);
      } else if (version == 3) {
        packet[2] = n >> 8; packet[3] = n & 255;
      }
      closed = !ws.sendBIN(packet, header + n);
    } else {
      closed = !send(doc);
    }
    return !closed;
  }
};

bool running(Session& s) { Guard lock(s.mutex); return !s.stopping; }

bool waitRetry(Session& s, uint32_t ms) {
  uint32_t start = millis();
  while (running(s)) {
    uint32_t elapsed = millis() - start;
    if (elapsed >= ms) return true;
    ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(ms - elapsed)));
  }
  return false;
}

void reportError(Session& s, const String& message) {
  Guard lock(s.mutex);
  if (s.snapshot.lastError != message) {
    s.snapshot.lastError = message; s.emit(EventType::Error, message);
  }
}
}  // namespace

void runXiaozhi(Session& s) {
  XiaozhiProvisioning cfg;
  while (running(s) && !cfg.identify()) {
    reportError(s, cfg.error);
    if (!waitRetry(s, 5000)) return;
  }
  while (running(s)) {
    if (!cfg.query()) {
      reportError(s, cfg.error);
    } else if (cfg.needsActivation) {
      {
        Guard lock(s.mutex);
        if (s.snapshot.activationCode != cfg.code || s.snapshot.lastError.length()) {
          s.snapshot.activationCode = cfg.code;
          s.snapshot.lastError = "";
          s.emit(EventType::ActivationRequired, cfg.code);
        }
      }
      // Code-only responses are polled via OTA. Challenges are polled at /activate.
      if (cfg.challenge.length()) {
        for (unsigned attempt = 0; attempt < 10 && running(s); ++attempt) {
          int status = cfg.activate();
          if (status == 200) break;
          if (status != 202) { reportError(s, cfg.error); break; }
          if (!waitRetry(s, 3000)) return;
        }
      }
    } else {
      { Guard lock(s.mutex); s.snapshot.activationCode = ""; }
      std::unique_ptr<Audio> audio(new (std::nothrow) Audio);
      if (!audio || !audio->begin()) {
        reportError(s, "Insufficient memory for XiaoZhi Opus");
      } else {
        while (running(s) && VoiceSocket(s, cfg, *audio).serve()) {}
        s.disconnected();
      }
    }
    if (!waitRetry(s, 3000)) break;
  }
}
}  // namespace detail
}  // namespace nicepartner
#endif
