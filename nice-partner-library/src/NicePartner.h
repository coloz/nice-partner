#pragma once
#include <Arduino.h>

namespace nicepartner {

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
  Cancelled, PlaybackReset, PlaybackFinished, Error, TurnAcknowledged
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
};
struct ReadResult {
  size_t count = 0;
  TurnHandle turn;
  uint32_t generation = 0;
};
using EventCallback = void (*)(const Event&, void*);

class NicePartner {
 public:
  NicePartner();
  ~NicePartner();
  NicePartner(const NicePartner&) = delete;
  NicePartner& operator=(const NicePartner&) = delete;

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

 private:
  struct Impl;
  Impl* impl_;
};

}  // namespace nicepartner
