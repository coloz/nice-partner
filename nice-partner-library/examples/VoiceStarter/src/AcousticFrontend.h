#pragma once
#include "../BoardOptions.h"
#include <NicePartnerAcoustic.h>

using nicepartner::SpeechFrame;

#if VOICESTARTER_WITH_AFE
class StarterAcousticFrontend : public nicepartner::AcousticFrontend {
public:
  bool begin() {
    return nicepartner::AcousticFrontend::begin(VOICESTARTER_WAKE_MODEL, VOICESTARTER_MODEL_PARTITION);
  }
};
#else
class StarterAcousticFrontend {
public:
  bool begin() { return false; }
  void reset() {}
  void push(const int16_t *, const int16_t *, size_t) {}
  bool fetch(SpeechFrame &) { return false; }
};
#endif
