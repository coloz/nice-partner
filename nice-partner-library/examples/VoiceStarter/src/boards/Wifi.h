#pragma once
#include <WiFi.h>

namespace voice_starter {

inline bool startBoardWifi(const char *ssid, const char *password) {
  if (!WiFi.mode(WIFI_STA)) return false;
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (*ssid) WiFi.begin(ssid, password);
  return true;
}

}  // namespace voice_starter
