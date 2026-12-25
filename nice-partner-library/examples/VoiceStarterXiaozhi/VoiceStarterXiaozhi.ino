// Uses the VoiceStarter board presets and network settings.
#ifndef XIAOZHI
#define XIAOZHI
#endif
#include <NicePartnerVoiceStarterExample.h>

void setup() { voice_starter::begin(); }
void loop() { voice_starter::poll(); }
