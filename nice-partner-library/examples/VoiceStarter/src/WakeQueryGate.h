#pragma once
#include <stddef.h>
#include <stdint.h>

// Use the physical mic after the wake decision. The AFE can continue to
// emit voiced wake-word samples after the room is already quiet.
class WakeQueryGate {
public:
  void reset() { *this=WakeQueryGate{}; }

  bool observe(size_t n,bool rawQuiet,bool rawVoice,bool cleanVoice) {
    elapsed_+=n;
    quiet_=rawQuiet ? quiet_+n : 0;
    if(quiet_>=1024 && !separated_) {
      separated_=true;
      rawVoiced_=cleanVoiced_=0;
    }
    if(rawVoice) {
      rawVoiced_+=n;
      lastRaw_=elapsed_;
    } else if(!lastRaw_ || elapsed_-lastRaw_>3072) {
      rawVoiced_=0;
    }
    cleanVoiced_=cleanVoice ? cleanVoiced_+n : 0;
    if(!lastRaw_ || elapsed_-lastRaw_>2048 || cleanVoiced_<1024) return false;
    // With a new physical quiet edge two fresh raw frames suffice. In one
    // breath retain the onset while proving sustained speech past the tail.
    return separated_ ? rawVoiced_>=1024 : elapsed_>=8704 && rawVoiced_>=4096;
  }
  size_t prefix() const { return separated_ ? 3200 : 10240; }
  bool separated() const { return separated_; }
  size_t quietSamples() const { return quiet_; }
  size_t rawVoicedSamples() const { return rawVoiced_; }
private:
  size_t elapsed_=0,quiet_=0,rawVoiced_=0,cleanVoiced_=0,lastRaw_=0;
  bool separated_=false;
};
