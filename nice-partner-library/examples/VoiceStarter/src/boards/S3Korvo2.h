#pragma once
#include <NicePartnerVoiceBoard.h>
#include "Wifi.h"
#include "S3Audio.h"

namespace voice_starter {

inline bool startS3KorvoCodec() {
  return Wire.begin(17, 18, 400000) && startS3Codecs(0x40);
}

inline constexpr BoardProfile boardProfile{
  .name = "ESP32-S3-Korvo-2",
  .bclk = 9, .ws = 45, .dout = 8, .din = 10, .mclk = 16,
  .ampGpio = 48, .startCodec = startS3KorvoCodec, .startNetwork = startBoardWifi,
};

}  // namespace voice_starter
