#pragma once
#include "Hardware.h"
#include "src/libraries/NICE_GFX/UI/Input.h"
#include "src/libraries/NICE_GFX/Platform/Arduino/TouchWire.h"
using nice_gfx::htmlui::TouchSample;
inline nice_gfx::TouchWire &touchBusInstance() {
  static nice_gfx::TouchWire instance(Wire, -1, -1, true);
  return instance;
}
inline nice_gfx::Gt1151 &touchControllerInstance() {
  static nice_gfx::Gt1151 instance(touchBusInstance(), 800, 480, 20);
  return instance;
}
inline nice_gfx::Gt1151::Frame &sampledTouchFrame() {
  static nice_gfx::Gt1151::Frame frame{};return frame;
}
// VoiceStarter starts Wire on GPIO 0/1 for the ES8389. Use the same bus.
static bool touchReady = false;
inline bool beginTouch() {
  if (!Wire.begin(0, 1, 400000)) return false;
  Wire.setTimeOut(12);
  return touchControllerInstance().begin() == nice_gfx::Status::Ok;
}
// Custom touch drivers can replace this function. Return Error on lost input;
// a fault must cancel a gesture instead of activating a button on synthetic up.
inline TouchSample sampleTouch(int32_t &x, int32_t &y) {
  auto &touch = touchControllerInstance();
  nice_gfx::Gt1151::Frame frame{};
  if (touch.getTouchFrame(frame, kUiWidth, kUiHeight, kRotation)) {
    sampledTouchFrame()=frame;x=frame.contacts[0].x;y=frame.contacts[0].y;return TouchSample::Pressed;
  }
  sampledTouchFrame()=frame;
  return touch.status() == nice_gfx::Status::Ok ? TouchSample::Released : TouchSample::Error;
}

template<class Frame> inline bool routeUiTouchFrame(nice_gfx::htmlui::View &ui,const Frame &frame,nice_gfx::htmlui::TouchSample sample,uint32_t now){
  enum class Owner:uint8_t {None,Model,Other,Blocked};static Owner owner=Owner::None;
  if(owner==Owner::Blocked){if(!frame.count&&sample!=nice_gfx::htmlui::TouchSample::Error)owner=Owner::None;else return true;}
#if defined(NICE_GFX_STUDIO_MODEL3D_OPTIONS) && NICE_GFX_STUDIO_MODEL3D_OPTIONS >= 2
  if(owner==Owner::Model){if(::ui_models3d::touchFrame(ui,frame,sample,now)||frame.count||sample==nice_gfx::htmlui::TouchSample::Error)return true;owner=Owner::None;return false;}
#endif
#ifdef NICE_GFX_TOUCH_FRAME_HOOK
  if(owner==Owner::Other){if(NICE_GFX_TOUCH_FRAME_HOOK(ui,frame,sample,now)||frame.count||sample==nice_gfx::htmlui::TouchSample::Error)return true;owner=Owner::None;return false;}
#endif
#if defined(NICE_GFX_STUDIO_MODEL3D_OPTIONS) && NICE_GFX_STUDIO_MODEL3D_OPTIONS >= 2
  if(::ui_models3d::touchFrame(ui,frame,sample,now)){owner=Owner::Model;return true;}
#endif
#ifdef NICE_GFX_TOUCH_FRAME_HOOK
  if(NICE_GFX_TOUCH_FRAME_HOOK(ui,frame,sample,now)){owner=Owner::Other;return true;}
#endif
  // Unclaimed multi-touch must not become a scalar button click.
  if(frame.count>1){owner=Owner::Blocked;return true;}
  return false;
}


// Startup and input scheduling are separate from the generated UI and your data.
inline bool beginDisplayHardware() {


  if (kDisplayTePin >= 0) pinMode(kDisplayTePin, INPUT);
  auto &gfx = displayInstance();



  if (!gfx.begin()) { Serial.println("UI display unavailable"); return false; }
  gfx.setRotation(kRotation);

  if (gfx.width() != kUiWidth || gfx.height() != kUiHeight) { Serial.println("Screen dimensions do not match compiled UI"); return false; }
  touchReady = beginTouch();
  Serial.printf("UI display=800x480 touch=%s\n",touchReady ? "ready" : "unavailable");
  return true;
}

// One view per sketch. Brief release gaps retain the contact. Errors cancel it
// and suppress the remaining finger movement until a stable release.
inline bool pollUi(nice_gfx::htmlui::View &ui, uint32_t now, uint32_t *inputMicros = nullptr) {
  static nice_gfx::htmlui::TouchInput touchInput(30);
  static uint32_t lastSample = 0;
  const uint32_t inputAt = inputMicros ? micros() : 0;
  if (touchReady && now - lastSample >= 8) {
    lastSample = now;
    int32_t x = 0, y = 0;
    const auto sample = sampleTouch(x, y);
    if(routeUiTouchFrame(ui, sampledTouchFrame(), sample, now))touchInput.cancel(ui);
    else touchInput.update(ui, sample, x, y, now);
#ifdef NICE_GFX_TOUCH_SAMPLE_HOOK
    NICE_GFX_TOUCH_SAMPLE_HOOK(ui, sample, x, y, now);
#endif
  }
  if (inputMicros) *inputMicros += uint32_t(micros() - inputAt);
  // Start a newly requested transition promptly, then at most once per scan.
  // Accepted frames and 5 ms input sampling continue while scans are unchanged.
  static uint32_t lastScan = 0;
  static bool wasTransitioning = false;
  const uint32_t scan = displayScanStats().frames();
  const bool transitioning = ui.transitioning();
  const bool firstTransitionFrame = transitioning && !wasTransitioning;
  const bool phasePending = ui.transitionFramePending();
  const bool advance = !ui.busy() || ui.refreshing() || firstTransitionFrame || phasePending || scan != lastScan;
  if (advance && !ui.refreshing()) lastScan = scan;
  const auto status = advance ? ui.tick(now) : nice_gfx::Status::Ok;
  // Each pending phase starts promptly; its ordinary samples remain scan paced.
  wasTransitioning = ui.transitioning();

  if (status != nice_gfx::Status::Ok && status != nice_gfx::Status::Busy) {
    touchInput.cancel(ui); Serial.println("UI display transfer failed"); return false;
  }
  return true;
}
