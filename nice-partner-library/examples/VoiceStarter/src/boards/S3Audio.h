#pragma once
#include <ESP32ES8311.h>
#include <Wire.h>

namespace voice_starter {

inline bool writeAudioRegister(uint8_t address, uint8_t reg, uint8_t value) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  Wire.write(value);
  const auto error = Wire.endTransmission();
  if (!error) return true;
  Serial.printf("Audio I2C write failed: device=0x%02x reg=0x%02x error=%u\n", address, reg, error);
  return false;
}

inline bool startS3Codecs(uint8_t adcAddress) {
  static ESP32ES8311 dac;
  ESP32ES8311Config config;
  config.initializeWire = false;
  config.format.channels = 2;
  config.outputVolumeDb = -18;
  if (!dac.begin(config)) {
    Serial.println(dac.lastErrorMessage());
    return false;
  }

  // ES7210 slave: external 4.096 MHz MCLK, Philips I2S, MIC1/2, 30 dB PGA.
  constexpr uint8_t registers[][2] = {
    {0x00, 0xff}, {0x00, 0x41}, {0x01, 0x3f},
    {0x09, 0x30}, {0x0a, 0x30}, {0x20, 0x0a}, {0x21, 0x2a},
    {0x22, 0x0a}, {0x23, 0x2a}, {0x02, 0xc1}, {0x07, 0x20},
    {0x11, 0x60}, {0x12, 0x00}, {0x41, 0x70}, {0x42, 0x70},
    {0x06, 0x00}, {0x40, 0x43}, {0x47, 0x08}, {0x48, 0x08},
    {0x4b, 0x00}, {0x4c, 0xff}, {0x43, 0x1a}, {0x44, 0x1a},
    {0x45, 0x00}, {0x46, 0x00}, {0x01, 0x34}, {0x00, 0x71}, {0x00, 0x41},
  };
  for (const auto &reg : registers) {
    if (!writeAudioRegister(adcAddress, reg[0], reg[1])) return false;
  }
  return true;
}

}  // namespace voice_starter
