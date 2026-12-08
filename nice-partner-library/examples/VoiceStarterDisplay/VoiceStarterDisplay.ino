#if !defined(CONFIG_IDF_TARGET_ESP32S31)
#error "VoiceStarterDisplay uses the ESP32-S31 Korvo-1 RGB panel and GT1151 touch controller."
#endif
#include <NicePartnerVoiceStarterExample.h>
#include "DisplayApp.h"

void setup() {
#if defined(ARDUINO_USB_CDC_ON_BOOT) && ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);
#endif
  voice_starter::begin(partner_display::onVoiceEvent,nullptr,partner_display::serialCommand);
  partner_display::begin();
}

void loop() {
  voice_starter::poll();
  partner_display::poll();
}
