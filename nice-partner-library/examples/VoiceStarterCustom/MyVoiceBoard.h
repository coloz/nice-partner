#pragma once

// Replace the pin numbers with your wiring before uploading.
// Example: standard I2S microphone (left slot) and I2S speaker amplifier.
#include <NicePartnerVoiceBoard.h>
#ifndef MUSE
#include <WiFi.h>
#endif
#define VOICESTARTER_CUSTOM_BOARD

namespace voice_starter {

#ifdef MUSE
inline constexpr auto startMyNetwork = nullptr;
#else
inline bool startMyNetwork(const char *ssid, const char *password) {
  if (!WiFi.mode(WIFI_STA)) return false;
  WiFi.setAutoReconnect(true);
  if (*ssid) WiFi.begin(ssid, password);
  return true;
}
#endif

inline constexpr BoardProfile boardProfile{
  .name = "My I2S board",
  .bclk = 4, .ws = 5, .dout = 6, .din = 7,
  .startNetwork = startMyNetwork,
};

}  // namespace voice_starter
