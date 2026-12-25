// The Muse Gadget SDK owns pairing, credential renewal and the authenticated
// connection to the device's VM. Its voice-note API has one active consumer.
#if __has_include(<muse_chat.h>)
#include "NicePartnerSession.h"
#include <muse_chat.h>
#include <atomic>

namespace nicepartner {
namespace detail {
namespace {
std::atomic_flag inUse = ATOMIC_FLAG_INIT;

void deliver(Session& s, uint32_t turn, muse_hatch_ev_t event, const char* text) {
  Guard lock(s.mutex);
  if (s.stopping || s.snapshot.turn.id != turn) return;
  s.lastActivity = millis();
  switch (event) {
    case MUSE_HATCH_EV_SENT:
      s.emit(EventType::TurnAcknowledged);
      break;
    case MUSE_HATCH_EV_HEARD:
      s.emit(EventType::Transcript, text, "user");
      break;
    case MUSE_HATCH_EV_REPLY:
      // The Link voice-note backend sends consecutive caption pages.
      s.emit(EventType::Transcript, text, "assistant");
      break;
    case MUSE_HATCH_EV_DONE:
      if (!*text) {
        s.snapshot.replyEnded = true;
        s.snapshot.state = State::Completed;
        s.emit(EventType::ReplyEnded);
        break;
      }
      // A nonempty DONE reason means an incomplete reply.
      [[fallthrough]];
    case MUSE_HATCH_EV_ERROR:
      s.invalidate(EventType::Error, *text ? text : "Muse voice note failed", true);
      break;
    default: break;
  }
}
}

void runMuse(Session& s) {
  if (inUse.test_and_set()) {
    Guard lock(s.mutex);
    s.invalidate(EventType::Error, "Muse voice session already in use", false);
    return;
  }
  uint32_t active = 0;
  uint32_t lastStatus = millis() - 500;
  for (;;) {
    if (millis() - lastStatus >= 500) {
      lastStatus = millis();
      muse_hatch_status_t status{};
      muse_hatch_status(&status);
      const bool ready = status.state == MUSE_HATCH_REACHABLE && muse_hatch_ready();
      if (!ready) {
        s.disconnected();
        if (active) muse_hatch_turn_cancel();
        active = 0;
      }
      Guard lock(s.mutex);
      if (s.stopping) break;
      if (status.state == MUSE_HATCH_NOT_SET && !s.snapshot.pairingRequired) {
        s.emit(EventType::PairingRequired, status.detail);
      }
      s.snapshot.pairingRequired = status.state == MUSE_HATCH_NOT_SET;
      if (ready && !s.snapshot.ready) {
        s.snapshot.ready = true;
        s.snapshot.state = State::Idle;
        s.snapshot.lastError = "";
        s.emit(EventType::Connected);
      }
    }

    uint32_t desired;
    size_t count = 0;
    int16_t pcm[320];
    bool begin = false, end = false;
    {
      Guard lock(s.mutex);
      if (s.stopping) break;
      if (s.snapshot.state == State::Waiting && millis() - s.lastActivity >= s.replyTimeout)
        s.invalidate(EventType::Error, "Muse reply timeout", true);
      const State state = s.snapshot.state;
      desired = (state == State::Listening || state == State::Waiting) ? s.snapshot.turn.id : 0;
      if (desired) {
        if (desired != active) {
          begin = true;
          s.wireTurn = desired;
          s.sentEnd = false;
        }
        count = s.upload.take(pcm, 320);
        end = !s.sentEnd && state == State::Waiting && !s.upload.size();
        if (end) s.sentEnd = true;
      }
      s.cancelledId = 0;
    }
    if (active && desired != active) muse_hatch_turn_cancel();
    active = desired;
    if (begin) muse_hatch_turn_begin();
    if (count) muse_hatch_turn_audio(pcm, count);
    if (end) muse_hatch_turn_end();
    if (active) {
      char text[256] = {};
      muse_hatch_ev_t event;
      while ((event = muse_hatch_turn_event(text, sizeof(text))) != MUSE_HATCH_EV_NONE) {
        deliver(s, active, event, text);
        if (event == MUSE_HATCH_EV_DONE || event == MUSE_HATCH_EV_ERROR) {
          muse_hatch_turn_cancel();
          active = 0;
          break;
        }
      }
    }
    if (!count) ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(10)));
  }
  if (active) muse_hatch_turn_cancel();
  inUse.clear();
}
}  // namespace detail
}  // namespace nicepartner
#endif
