#include "MyVoiceBoard.h"
#include <NicePartnerVoiceStarterExample.h>

void setup() { voice_starter::begin(); }
void loop() { voice_starter::poll(); }
