#pragma once
#include <NicePartnerVoiceBoard.h>
#include <ESP32ES8311.h>
#ifndef MUSE
#include <ETH.h>
#endif

namespace voice_starter {

inline bool startP4Codec() {
  static ESP32ES8311 codec;
  ESP32ES8311Config config;
  config.sda = 7;
  config.scl = 8;
  config.mode = ESP32ES8311Mode::Both;
  config.format.channels = 2;
  config.outputVolumeDb = -18;
#if VOICESTARTER_BOARD == VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV
  config.useMclk = false;
#endif
  if (codec.begin(config)) return true;
  Serial.println(codec.lastErrorMessage());
  return false;
}

#ifdef MUSE
inline constexpr auto startP4Ethernet = nullptr;
#else
inline bool startP4Ethernet(const char *, const char *) {
#if VOICESTARTER_BOARD == VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV
  return ETH.begin(ETH_PHY_IP101, 1, 31, 52, 51, EMAC_CLK_EXT_IN);
#else
  return ETH.begin();
#endif
}
#endif

inline constexpr BoardProfile boardProfile{
#if VOICESTARTER_BOARD == VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV
  .name = "ESP32-P4X-C5-Function-EV-Board",
#else
  .name = "ESP32-P4-Function-EV-Board",
#endif
  .bclk = 12, .ws = 10, .dout = 9, .din = 11, .mclk = 13,
  .ampGpio = 53, .startCodec = startP4Codec, .startNetwork = startP4Ethernet,
};

}  // namespace voice_starter
