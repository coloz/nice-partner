#pragma once

// Replace the pin numbers with your wiring before uploading.
// Example: standard I2S microphone (left slot) and I2S speaker amplifier.
#include <NicePartnerVoiceBoard.h>
#include <WiFi.h>
#define VOICESTARTER_CUSTOM_BOARD

namespace voice_starter {

inline bool startMyNetwork(const char *ssid, const char *password) {
  if (!WiFi.mode(WIFI_STA)) return false;
  WiFi.setAutoReconnect(true);
  if (*ssid) WiFi.begin(ssid, password);
  return true;
}

inline constexpr BoardProfile boardProfile{
  .name = "My I2S board",
  .bclk = 4, .ws = 5, .dout = 6, .din = 7,
  .startNetwork = startMyNetwork,
};

}  // namespace voice_starter
