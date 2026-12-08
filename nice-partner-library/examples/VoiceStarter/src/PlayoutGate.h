#pragma once
#include <stdint.h>
#include "../BoardOptions.h"

// One decision for each 5 ms hardware descriptor. The signed PCM value is
// irrelevant: a real zero-valued frame consumes time like any other frame.
class PlayoutGate {
public:
  struct Stats {
    uint32_t gaps=0, emptyBlocks=0, refillBlocks=0, longestBlocks=0;
    uint32_t startupBlocks=0, targetBlocks=0;
  };

  static_assert(VOICESTARTER_STARTUP_MS>=45 && VOICESTARTER_STARTUP_MS<=400,
                "VoiceStarter startup reserve must be 45..400 ms");
  static constexpr unsigned NormalStart=(VOICESTARTER_STARTUP_MS+4)/5, MaxReserve=80;
  void begin(unsigned start=NormalStart) { *this=PlayoutGate(); enabled_=true; stats_.targetBlocks=start; }
  void clear() { *this=PlayoutGate(); }
  void endInput() { ended_=true; }
  const Stats &stats() const { return stats_; }

  inline __attribute__((always_inline)) bool take(unsigned queued) {
    if(!enabled_) return queued!=0;
    if(!started_ && !queued) return false;
    if(!queued) {
      if(!ended_) {
        ++empty_;
        if(!holding_) {
          holding_=true;
          stats_.targetBlocks=stats_.targetBlocks+12<MaxReserve ? stats_.targetBlocks+12 : MaxReserve;
        }
      }
      return false;
    }
    // A slow producer must not hold the first word indefinitely. A fast
    // burst reaches the media threshold immediately, even on the first tick.
    const unsigned deadline=stats_.targetBlocks+4>24 ? stats_.targetBlocks+4 : 24;
    const bool startupDeadline=!started_ && stats_.startupBlocks>=deadline && queued>=9;
    if(holding_ && !ended_ && !startupDeadline && queued<stats_.targetBlocks) {
      if(started_) ++refill_;
      else ++stats_.startupBlocks;
      return false;
    }
    // Count an empty hardware slot only after later payload proves it was
    // internal. A stream end/cancel never commits trailing idle descriptors.
    if(empty_) {
      ++stats_.gaps;
      stats_.emptyBlocks+=empty_;
      stats_.refillBlocks+=refill_;
      if(empty_+refill_>stats_.longestBlocks) stats_.longestBlocks=empty_+refill_;
      empty_=refill_=0;
    }
    holding_=false;
    started_=true;
    return true;
  }
  static unsigned nextStart(unsigned prior,const Stats &stats,uint32_t maxRxGapMs) {
    if(!stats.gaps) return prior>NormalStart+4 ? prior-4 : NormalStart;
    uint32_t gap=stats.longestBlocks*5;
    if(maxRxGapMs>gap) gap=maxRxGapMs;
    const uint32_t required=gap/5+5;
    if(required<=prior) return prior;
    return required<MaxReserve ? required : MaxReserve;
  }

private:
  Stats stats_{};
  uint32_t empty_=0,refill_=0;
  bool enabled_=false,holding_=true,started_=false,ended_=false;
};
