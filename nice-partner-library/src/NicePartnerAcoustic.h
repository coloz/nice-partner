#pragma once

#include <stddef.h>
#include <stdint.h>

namespace nicepartner {

struct SpeechFrame {
  const int16_t *pcm = nullptr;
  const int16_t *preRoll = nullptr;
  size_t count = 0;
  size_t preCount = 0;
  bool wake = false;
  bool speech = false;
};

// Use one acoustic frontend from a single audio task. Supply synchronized
// 16 kHz microphone and post-playback reference samples, including silence.
class AcousticFrontend {
public:
  AcousticFrontend() = default;
  ~AcousticFrontend();
  AcousticFrontend(const AcousticFrontend &) = delete;
  AcousticFrontend &operator=(const AcousticFrontend &) = delete;

  // An empty partitionLabel selects the firmware's bundled "Hi, ESP" model.
  bool begin(const char *wakeModel = "", const char *partitionLabel = "");
  void end();
  void reset();
  void push(const int16_t *mic, const int16_t *reference, size_t samples);
  // Pointers in frame are borrowed until the next fetch/reset/end call.
  bool fetch(SpeechFrame &frame);

private:
  struct State;
  State *state_ = nullptr;
};

}  // namespace nicepartner
