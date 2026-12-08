#pragma once
#ifndef NICE_GFX_UI_HEADER
#define NICE_GFX_UI_HEADER "UiRuntime.h"
#endif
#ifndef NICE_GFX_FONTS_HEADER
#define NICE_GFX_FONTS_HEADER "src/libraries/NICE_GFX/Fonts/Builtin.h"
#endif
#include NICE_GFX_UI_HEADER
#include "src/libraries/NICE_GFX/Display/Presets/All.h"
#include "src/libraries/NICE_GFX/Display/FrameAccess.h"
// Display wiring and board startup use the NICE_GFX board preset.
inline nice_gfx::Esp32S31Korvo1Display &displayInstance() {
  static nice_gfx::Esp32S31Korvo1Display instance;
  return instance;
}
static auto &gfx = displayInstance();
inline nice_gfx::VideoCopyStats &displayCopyStats(){return displayInstance().copyStats();}
inline nice_gfx::VideoScanStats &displayScanStats(){return displayInstance().scanStats();}
inline bool displayedBackground(uint16_t &color) {
  auto *backend = nice_gfx::frameBackend(gfx);
  if (!backend) return false;
  const auto frame = backend->presentedPixels();
  if (!frame.valid() || frame.order != nice_gfx::PixelOrder::Native) return false;
  memcpy(&color,frame.data,sizeof(color));
  return true;
}

constexpr int kBacklightPin = -1;
constexpr int kDisplayTePin = -1;
constexpr uint8_t kRotation = 0;
constexpr uint16_t kUiWidth = 800, kUiHeight = 480;
constexpr size_t kTilePixels = size_t(kUiWidth) * 16;

