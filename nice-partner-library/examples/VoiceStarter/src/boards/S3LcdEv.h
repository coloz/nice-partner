#pragma once
#include <NicePartnerVoiceBoard.h>
#include "Wifi.h"
#include "S3Audio.h"

namespace voice_starter {

inline bool updateAmpBit(uint8_t reg, bool high) {
  constexpr uint8_t address = 0x20;
  Wire.beginTransmission(address);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(address, size_t(1)) != 1) return false;
  const uint8_t current = Wire.read();
  const uint8_t value = (current & 0xfe) | high;
  return value == current || writeAudioRegister(address, reg, value);
}

inline bool setLcdEvAmp(bool enable) {
  return updateAmpBit(0x01, enable);  // TCA9554 output latch, P0 only
}

inline bool prepareLcdEvAmp() {
#if VOICESTARTER_BOARD == VOICESTARTER_BOARD_S3_LCD_EV_R16
  constexpr int sda = 47, scl = 48;
#else
  constexpr int sda = 8, scl = 18;
#endif
  return Wire.begin(sda, scl, 400000) && setLcdEvAmp(false) && updateAmpBit(0x03, false);
}

inline bool startLcdEvCodec() { return startS3Codecs(0x41); }

inline constexpr BoardProfile boardProfile{
#if VOICESTARTER_BOARD == VOICESTARTER_BOARD_S3_LCD_EV_R16
  .name = "ESP32-S3-LCD-EV-Board (N16R16V)",
#else
  .name = "ESP32-S3-LCD-EV-Board",
#endif
  .bclk = 16, .ws = 7, .dout = 6, .din = 15, .mclk = 5,
  .prepareAmp = prepareLcdEvAmp, .setAmp = setLcdEvAmp,
  .startCodec = startLcdEvCodec, .startNetwork = startBoardWifi,
};

}  // namespace voice_starter
