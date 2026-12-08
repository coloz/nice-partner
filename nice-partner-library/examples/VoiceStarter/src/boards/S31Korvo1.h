#pragma once
#include <NicePartnerVoiceBoard.h>
#include "Wifi.h"
#include "../KorvoCodec.h"

namespace voice_starter {

inline bool startS31Codec() {
  return Wire.begin(0, 1, 400000) && configureKorvoCodec(Wire);
}

inline constexpr BoardProfile boardProfile{
  .name = "ESP32-S31-Korvo-1",
  .bclk = 3, .ws = 4, .dout = 5, .din = 6, .mclk = 2,
  .adcKey = 42, .ampGpio = 7, .startCodec = startS31Codec, .startNetwork = startBoardWifi,
};

}  // namespace voice_starter
