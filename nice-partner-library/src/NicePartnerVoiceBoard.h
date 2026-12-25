#pragma once
#include <Arduino.h>
#include <driver/i2s_std.h>

namespace voice_starter {

// VoiceStarter uses 16 kHz, 16-bit Philips I2S with two slots on a shared clock.
struct BoardProfile {
  const char *name;
  int bclk, ws, dout, din;
  int mclk = -1;
  decltype(i2s_chan_config_t::id) port = I2S_NUM_0;
  unsigned micSlot = 0;
  int adcKey = -1;
  int ampGpio = -1;
  bool ampActiveHigh = true;
  bool (*prepareAmp)() = nullptr;
  bool (*setAmp)(bool) = nullptr;
  bool (*startCodec)() = nullptr;
  // Return true when network startup has been accepted, not when DHCP completes.
  bool (*startNetwork)(const char *ssid, const char *password) = nullptr;
};

}  // namespace voice_starter
