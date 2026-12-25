#pragma once

#include "NicePartner.h"
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <algorithm>
#include <memory>
#include <new>
#include <cstring>
#ifdef NICEPARTNER_MUSE_NATIVE
#include <esp_timer.h>
#endif

namespace nicepartner {
#ifdef NICEPARTNER_MUSE_NATIVE
inline uint32_t millis() { return static_cast<uint32_t>(esp_timer_get_time() / 1000); }
#endif
namespace detail {
constexpr size_t kEventLimit = 16;

class Guard {
 public:
  explicit Guard(SemaphoreHandle_t mutex) : mutex_(mutex) {
    xSemaphoreTake(mutex_, portMAX_DELAY);
  }
  ~Guard() { xSemaphoreGive(mutex_); }
 private:
  SemaphoreHandle_t mutex_;
};

// The caller owns the lock. PCM data can wrap at most once in a single copy.
class PcmRing {
 public:
  bool allocate(size_t capacity) {
    data_.reset(new (std::nothrow) int16_t[capacity]);
    capacity_ = data_ ? capacity : 0;
    clear();
    return bool(data_);
  }
  void release() { data_.reset(); capacity_ = 0; clear(); }
  void clear() { head_ = used_ = 0; }
  size_t size() const { return used_; }
  bool append(const void* input, size_t count) {
    if (count > capacity_ - used_) return false;
    const size_t tail = (head_ + used_) % capacity_;
    const size_t first = std::min(count, capacity_ - tail);
    memcpy(data_.get() + tail, input, first * 2);
    memcpy(data_.get(), static_cast<const uint8_t*>(input) + first * 2, (count - first) * 2);
    used_ += count;
    return true;
  }
  size_t take(void* out, size_t limit) {
    const size_t count = std::min(used_, limit);
    if (!count) return 0;
    const size_t first = std::min(count, capacity_ - head_);
    memcpy(out, data_.get() + head_, first * 2);
    memcpy(static_cast<uint8_t*>(out) + first * 2, data_.get(), (count - first) * 2);
    head_ = (head_ + count) % capacity_;
    used_ -= count;
    return count;
  }
 private:
  std::unique_ptr<int16_t[]> data_;
  size_t capacity_ = 0, head_ = 0, used_ = 0;
};

struct Session {
  SemaphoreHandle_t mutex = xSemaphoreCreateMutex();
  SemaphoreHandle_t exited = xSemaphoreCreateBinary();
  TaskHandle_t worker = nullptr;
  bool stopping = false;
  String host, ca, token, deviceId;
  uint16_t port = 0;
  uint16_t playbackLeadMs = 0;
  uint8_t frameMs = 10;
  uint32_t replyTimeout = 120000;
  Snapshot snapshot;
  PcmRing upload, download;
  bool waitingForPlaybackSpace = false;
  Event events[kEventLimit];
  size_t eventCount = 0;
  uint32_t nextEvent = 0, nextTurn = 0;
  EventCallback callback = nullptr;
  void* callbackContext = nullptr;
  uint32_t wireTurn = 0, uploadSeq = 0, sentSamples = 0;
  bool sentEnd = false;
  uint32_t replyStream = 0, replySeq = 0, replySamples = 0;
  uint32_t delivered = 0, played = 0, lastActivity = 0;
  uint32_t cancelledId = 0, cancelledPlayed = 0;
  TurnHandle interrupted;
  uint32_t interruptedGeneration = 0, interruptedMax = 0, interruptedPlayed = 0;
  struct Progress { uint32_t turn = 0, samples = 0; bool finished = false; };
  Progress progress, finalProgress;
  // Session identity and connection operations are owned by the network task.
  String session;
  uint32_t messageId = 0, helloSentAt = 0;
  bool awaitingWelcome = false, closeRequested = false;
  bool handledPacket = false;  // Owned by the network task.

  ~Session() {
    if (mutex) vSemaphoreDelete(mutex);
    if (exited) vSemaphoreDelete(exited);
  }
  void notifyWorker() { if (worker && !stopping) xTaskNotifyGive(worker); }
  void emit(EventType type, const String& text = String(), const String& role = String(),
            bool final = true) {
    if (type == EventType::Transcript && eventCount) {
      Event& tail = events[eventCount - 1];
      if (tail.type == type && !tail.final && tail.turn.id == snapshot.turn.id && tail.role == role) {
        --eventCount;
      }
    }
    if (eventCount == kEventLimit) {
      size_t victim = 0;
      for (size_t i = 0; i < eventCount; ++i) {
        if (events[i].type == EventType::AudioReady || events[i].type == EventType::TurnStarted ||
            (events[i].type == EventType::Transcript && !events[i].final)) { victim = i; break; }
      }
      for (size_t i = victim + 1; i < eventCount; ++i) events[i-1] = std::move(events[i]);
      --eventCount;
    }
    Event& event = events[eventCount++];
    event.type = type;
    event.turn = snapshot.turn;
    event.generation = snapshot.generation;
    event.sequence = ++nextEvent;
    event.text = text;
    event.role = role;
    event.final = final;
  }
  void invalidate(EventType reason, const String& detail, bool sendCancel) {
    if (snapshot.turn) {
      interrupted = snapshot.turn;
      interruptedGeneration = snapshot.generation;
      interruptedMax = delivered;
      interruptedPlayed = played;
      if (sendCancel && wireTurn == snapshot.turn.id) {
        cancelledId = wireTurn;
        cancelledPlayed = played;
      }
      if (progress.turn == snapshot.turn.id) progress = {};
    }
    if (reason == EventType::Error) snapshot.lastError = detail;
    ++snapshot.generation;
    emit(reason, detail);
    emit(EventType::PlaybackReset);
    snapshot.turn = {};
    snapshot.replyEnded = false;
    snapshot.state = snapshot.ready ? State::Idle : State::Connecting;
    upload.clear();
    download.clear();
    delivered = played = 0;
    replyStream = 0;
    notifyWorker();
  }
  void disconnected() {
    Guard lock(mutex);
    const bool wasActive = snapshot.ready || awaitingWelcome || bool(snapshot.turn);
    snapshot.ready = awaitingWelcome = false;
    if (wasActive) invalidate(EventType::Disconnected, "Connection lost", false);
    else snapshot.state = State::Connecting;
    wireTurn = cancelledId = 0;
    progress = {}; finalProgress = {}; interrupted = {};
    session = "";
  }

  void receiveSamples(uint32_t stream, const void* samples, size_t count) {
    const uint32_t began = millis();
    constexpr uint32_t graceMs = 80;
    for (;;) {
      uint32_t remaining;
      {
        Guard lock(mutex);
        waitingForPlaybackSpace = false;
        if (stopping || !snapshot.turn || snapshot.state != State::Receiving || stream != replyStream) return;
        if (download.append(samples, count)) {
          if (!replySeq) {
            emit(EventType::AudioReady);
            snapshot.firstPcmMs = began;
          } else {
            snapshot.maxPcmGapMs = std::max(snapshot.maxPcmGapMs, began - snapshot.lastPcmMs);
          }
          ++replySeq;
          replySamples += count;
          snapshot.replySamples = replySamples;
          snapshot.lastPcmMs = began;
          lastActivity = millis();
          return;
        }
        const uint32_t elapsed = millis() - began;
        if (elapsed >= graceMs) {
          invalidate(EventType::Error, "PlaybackOverrun", true); return;
        }
        waitingForPlaybackSpace = true;
        remaining = graceMs - elapsed;
      }
      // Keep this one WebSocket frame until the reader makes space. The mutex
      // is released, so cancellation can invalidate the stream immediately.
      ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(remaining)));
    }
  }

};

}  // namespace detail
}  // namespace nicepartner
