#pragma once
#ifndef MUSE
#include <WiFi.h>
#endif

namespace voice_starter {

#ifdef MUSE
inline constexpr auto startBoardWifi = nullptr;  // The SDK provisions and maintains Wi-Fi.
#else
inline bool startBoardWifi(const char *ssid, const char *password) {
  if (!WiFi.mode(WIFI_STA)) return false;
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (*ssid) WiFi.begin(ssid, password);
  return true;
}
#endif

}  // namespace voice_starter
