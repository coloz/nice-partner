// #define XIAOZHI  // Connect to the official XiaoZhi service.
// #define MUSE     // Use the on-device Meta Muse Gadget SDK (see extras/muse).
#include "VoiceStarterApp.h"

void setup() {
  voice_starter::begin();
}

void loop() {
  voice_starter::poll();
}
