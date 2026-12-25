#pragma once
#if defined(XIAOZHI) && defined(MUSE)
#error "Select one official service: XIAOZHI or MUSE."
#endif
#ifdef NICEPARTNER_MUSE_NATIVE
#include <cstdint>
#include <string>
#else
#include <Arduino.h>
#endif
#if defined(MUSE) && !__has_include(<muse_chat.h>)
#error "MUSE requires the on-device Meta Muse Gadget SDK. See nice-partner-library/extras/muse/README.md."
#endif
#ifdef XIAOZHI
#include <opus.h>  // Also makes Arduino discover esp32_opus for the library translation units.
#endif

namespace nicepartner {
#ifdef NICEPARTNER_MUSE_NATIVE
using String = std::string;
#endif

struct Config {
  const char* host = nullptr;
  const char* rootCa = nullptr;
  const char* token = nullptr;
  const char* deviceId = "esp32";
  uint16_t port = 8443;
  uint8_t frameMs = 10;
  uint16_t captureBufferMs = 30;
  uint16_t playbackBufferMs = 60;
  uint32_t replyTimeoutMs = 120000;
  uint16_t playbackLeadMs = 0;  // Optional server send-ahead budget, within playbackBufferMs.
};

struct TurnHandle {
  uint32_t id = 0;
  explicit operator bool() const { return id != 0; }
};
enum class State { Stopped, Connecting, Idle, Listening, Waiting, Receiving, Completed };
enum class EventType {
  Connected, Disconnected, TurnStarted, Transcript, AudioReady, ReplyEnded,
  Cancelled, PlaybackReset, PlaybackFinished, Error, TurnAcknowledged, ActivationRequired,
  PairingRequired
};
struct Event {
  EventType type = EventType::Error;
  TurnHandle turn;
  uint32_t generation = 0;
  uint32_t sequence = 0;
  String text;
  String role;
  bool final = true;  // False for replaceable transcript.partial events.
};
struct Snapshot {
  State state = State::Stopped;
  bool ready = false;
  bool inputMuted = false;
  bool replyEnded = false;
  TurnHandle turn;
  uint32_t generation = 0;
  String lastError;
  uint32_t replySamples = 0;
  uint32_t firstPcmMs = 0;
  uint32_t lastPcmMs = 0;
  uint32_t maxPcmGapMs = 0;
  String activationCode;  // Official service binding code, including any leading zeroes.
  bool pairingRequired = false;  // Muse is waiting for setup in the phone app.
};
struct ReadResult {
  size_t count = 0;
  TurnHandle turn;
  uint32_t generation = 0;
};
using EventCallback = void (*)(const Event&, void*);

namespace detail {
struct Session;
using VoiceWorker = void (*)(Session&);
void runXiaozhi(Session&);
void runMuse(Session&);
}

class PartnerClient {
 public:
  ~PartnerClient();
  PartnerClient(const PartnerClient&) = delete;
  PartnerClient& operator=(const PartnerClient&) = delete;

  bool begin(const Config& config);
  void stop();
  TurnHandle startTurn();
  bool endTurn(TurnHandle turn);
  bool cancelTurn(TurnHandle turn);
  void setInputMuted(bool muted);
  size_t writePcm(TurnHandle turn, const int16_t* samples, size_t count);
  ReadResult readPcm(int16_t* out, size_t capacity);
  uint32_t playbackGeneration() const;
  bool reportPlayback(TurnHandle turn, uint32_t generation, uint32_t playedSamples,
                      bool finished = false);
  Snapshot getSnapshot() const;
  void onEvent(EventCallback callback, void* context = nullptr);
  void poll();

 protected:
  explicit PartnerClient(detail::VoiceWorker worker, bool opus = false);

 private:
  struct Impl;
  Impl* impl_;
};

namespace detail {
// Bind the worker in the sketch, where Arduino's sketch-local macros are visible.
template<VoiceWorker worker, bool opus = false>
class Client : public PartnerClient {
 public:
  Client() : PartnerClient(worker, opus) {}
};
}
#ifdef XIAOZHI
using NicePartner = detail::Client<detail::runXiaozhi, true>;
#elif defined(MUSE)
using NicePartner = detail::Client<detail::runMuse>;
#else
using NicePartner = detail::Client<nullptr>;
#endif

}  // namespace nicepartner
