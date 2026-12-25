#pragma once
#include "Hardware.h"
#include "ui.h"
#include "TouchAdapter.h"
#include <Preferences.h>

// All View calls and event handling occur on the Arduino loop task.
namespace partner_display {
using nice_gfx::htmlui::View;
using UiEvent = nice_gfx::htmlui::Event;
using nicepartner::EventType;
using nicepartner::State;
using voice_starter::Command;
using voice_starter::Status;

alignas(64) static uint16_t tile[kTilePixels];
static View ui(gfx, tile, nullptr, kTilePixels);
static bool ready = false, dirty = true;
static Status device{};
static uint32_t turn = 0, generation = 0;
static String question, answer;
static const char *outcome = "";
static const char *targetRoute = nullptr;
static bool showQuestion = false;
static unsigned page = 0;
static State previousState = State::Stopped;
static bool previouslyPlaying = false, previouslyReady = false;
static Preferences themePreferences;
static bool themeStorageReady = false;
static bool lightTheme = false, requestedLightTheme = false;
enum class ThemeFeedback { Ready, Unsaved, Failed };
static ThemeFeedback themeFeedback = ThemeFeedback::Ready;

static bool isPath(const char *a, const char *b) { return a && !strcmp(a,b); }
static void label(const char *id, const char *value) { ui.setText(ui_config::id(id),value); }
static void enabled(const char *id, bool value) { ui.setEnabled(ui_config::id(id),value); }

static void newTurn(uint32_t id, uint32_t nextGeneration) {
  if (id == turn && nextGeneration == generation) return;
  turn = id; generation = nextGeneration;
  question = ""; answer = ""; outcome = "";
  page = 0; showQuestion = false; dirty = true;
}

static void onVoiceEvent(const nicepartner::Event &event, void *) {
  switch (event.type) {
    case EventType::TurnStarted:
      if (voice_starter::status().session.generation != event.generation) break;
      newTurn(event.turn.id, event.generation);
      targetRoute = "/voice/listen";
      break;
    case EventType::Transcript:
      if (turn != event.turn.id || generation != event.generation) {
        // TurnStarted is a lower-priority notification under queue pressure.
        // A just-finished turn can already be idle with the same generation.
        const auto latest = voice_starter::status().session;
        if (!event.turn.id || latest.generation != event.generation ||
            (latest.turn && latest.turn.id != event.turn.id)) break;
        newTurn(event.turn.id,event.generation);
      }
      if (event.role == "user") question = event.text;
      else if (event.role == "assistant") answer = event.text;
      dirty = true;
      break;
    case EventType::PlaybackFinished:
      if (event.turn.id > turn && voice_starter::status().session.generation == event.generation)
        newTurn(event.turn.id,event.generation);
      if (event.turn.id != turn || event.generation != generation) break;
      outcome = "已完成"; targetRoute = "/voice/answer"; dirty = true;
      break;
    case EventType::Cancelled:
      if (event.turn.id > turn) newTurn(event.turn.id,event.generation - 1);
      if (!event.turn.id || event.turn.id != turn) break;
      outcome = "已取消";
      targetRoute = question.length() || answer.length() ? "/voice/answer" : "/voice";
      dirty = true;
      break;
    case EventType::Disconnected:
    case EventType::Error:
      if (event.turn.id && event.turn.id == turn) {
        outcome = event.type == EventType::Error ? "回复中断" : "连接断开";
        targetRoute = "/voice/answer";
      }
      dirty = true;
      break;
    case EventType::ActivationRequired:
    case EventType::PairingRequired:
    case EventType::Connected: dirty = true; break;
    default: break;
  }
}

// The original UnifontCN16 descriptor uses fixed 16-pixel cells. Wrap explicitly
// before handing a page to the fixed-size exported label, including newlines.
struct TextPage { String text; unsigned count = 1; };
static TextPage paginate(const String &text, unsigned selected) {
  constexpr unsigned columns = 22, lines = 4;
  TextPage result;
  unsigned column = 0, row = 0, current = 0;
  auto newline = [&]() {
    column = 0;
    if (++row == lines) { row = 0; ++current; }
    else if (current == selected) result.text += '\n';
  };
  for (size_t i=0; i<text.length();) {
    const uint8_t ch = uint8_t(text[i]);
    if (ch == '\n') { ++i; newline(); continue; }
    if (ch == '\r') { ++i; continue; }
    size_t end = i+1;
    while (end < text.length() && (uint8_t(text[end]) & 0xc0) == 0x80) ++end;
    if (column == columns) newline();
    if (current == selected) result.text.concat(text.c_str()+i, end-i);
    ++column;
    i = end;
  }
  result.count = current + 1;
  return result;
}

static const char *connection() {
  if (!device.audioOk) return "音频故障";
  if (!device.configured) return "待配置";
  if (device.session.pairingRequired) return "等待 Muse 配对";
  if (device.session.activationCode.length()) return device.session.activationCode.c_str();
  if (!device.session.ready) return device.session.lastError.length() ? "连接失败" : "连接中";
  return device.session.inputMuted ? "麦克风静音" : "服务在线";
}
static bool canTalk() {
  return device.audioOk && device.configured && device.session.ready && !device.session.inputMuted;
}
static bool physicallyPlaying(const Status &s) {
  return s.speakerOn && s.playingTurn && s.playingTurn == s.session.turn.id &&
         s.playingGeneration == s.session.generation;
}

static void updateView() {
  const char *route = ui.path();
  struct Header { const char *route, *label; };
  static const Header headers[] = {
    {"/","tp-home-connection"}, {"/voice","tp-voice-connection"},
    {"/voice/listen","tp-listen-connection"}, {"/voice/answer","tp-answer-connection"},
    {"/voice/speaking","tp-speaking-connection"}, {"/tools/settings","tp-settings-connection"},
    {"/tools/settings/desktop","tp-tools-desktop-connection"}
  };
  for (const auto &header:headers)
    if (isPath(route,header.route)) { label(header.label,connection()); break; }
  if (isPath(route,"/")) enabled("tp-home-listen",canTalk());
  else if (isPath(route,"/voice")) {
    enabled("tp-voice-start",canTalk());
    enabled("tp-voice-sample",turn != 0);
  } else if (isPath(route,"/voice/listen")) {
    label("tp-listen-transcript", question.length() ? paginate(question,0).text.c_str() : "等待识别结果");
    enabled("tp-listen-done",device.session.state == State::Listening);
  } else if (isPath(route,"/voice/speaking")) {
    label("tp-speak-text",paginate(answer,0).text.c_str());
    enabled("tp-speak-interrupt",canTalk());
  } else if (isPath(route,"/voice/answer")) {
    const String &content = showQuestion ? question : answer;
    auto display = paginate(content,page);
    if (page >= display.count) { page=display.count-1; display=paginate(content,page); }
    const char *title = *outcome ? outcome : (turn ? "正在回复" : "最近回答");
    label("tp-answer-title",title);
    label("tp-answer-kind",showQuestion ? "你的问题" : "助手回复");
    const char *placeholder = !turn ? "未开始对话" : (*outcome ? "没有文字回复" : "等待识别结果");
    label("tp-answer-body",content.length() ? display.text.c_str() : placeholder);
    char footer[56];
    snprintf(footer,sizeof(footer),"%u/%u   %s",page+1,display.count,
             device.speakerOn ? "扬声器开启" : "扬声器关闭");
    label("tp-answer-sources",footer);
    enabled("tp-answer-prev",page > 0);
    enabled("tp-answer-next",page+1 < display.count);
    enabled("tp-answer-toggle",showQuestion || question.length() > 0);
    label("tp-answer-toggle",showQuestion ? "查看回答" : "查看问题");
    enabled("tp-answer-restart",canTalk());
  } else if (isPath(route,"/tools/settings")) {
    label("tp-settings-link",connection());
    ui.setValue(ui_config::id("tp-settings-audio"),device.speakerOn,false);
    label("tp-settings-audio-state",device.speakerOn ? "已开启" : "已关闭");
    enabled("tp-settings-audio",device.audioOk);
    ui.setValue(ui_config::id("tp-settings-light"),requestedLightTheme,false);
    const char *themeLabel = requestedLightTheme != lightTheme ? "切换中" :
        themeFeedback == ThemeFeedback::Unsaved ? "未保存" :
        themeFeedback == ThemeFeedback::Failed ? "切换失败" : lightTheme ? "浅色" : "深色";
    label("tp-settings-theme-state",themeLabel);
  } else if (isPath(route,"/tools/settings/desktop")) {
    label("tools-desktop-state",connection());
    const char *connectionDetail = "正在连接语音服务器。";
    if (!device.audioOk) connectionDetail = "音频硬件未就绪";
    else if (!device.configured) connectionDetail = "请检查串口配置";
    else if (device.session.ready) connectionDetail = "与服务器已连接";
    else if (device.session.activationCode.length()) connectionDetail = "在 xiaozhi.me 输入激活码";
    else if (device.session.pairingRequired) connectionDetail = "请在 Muse App 中添加设备";
#ifdef MUSE
    else connectionDetail = device.session.lastError.length() ? "请查看 Muse 串口日志" : "等待 Muse 建立连接";
#else
    else if (WiFi.status() != WL_CONNECTED) connectionDetail = "等待无线网络";
    else if (device.session.lastError.length()) connectionDetail = "请检查地址、时间、证书和令牌。";
#endif
    label("tools-desktop-check-detail",connectionDetail);
    label("tools-desktop-agenda-hint",device.session.inputMuted ? "已关闭" : "已开启");
    label("tools-desktop-tasks-hint",device.speakerOn ? "已开启" : "已关闭");
  }
}

static void onAction(void *, UiEvent &event) {
  const auto id = event.currentTarget;
  if (id == ui_config::id("tp-settings-light")) requestedLightTheme = event.value != 0;
  else if (id == ui_config::id("tp-answer-next")) ++page;
  else if (id == ui_config::id("tp-answer-prev")) { if (page) --page; }
  else if (id == ui_config::id("tp-answer-toggle")) { showQuestion = !showQuestion; page = 0; }
  else {
    Command cmd = Command::Press;
    if (id == ui_config::id("tp-settings-audio")) cmd = event.value ? Command::SpeakerOn : Command::SpeakerOff;
    else if (id == ui_config::id("tp-listen-done")) cmd = Command::Submit;
    else if (id == ui_config::id("tp-listen-cancel") || id == ui_config::id("tp-speak-done")) cmd = Command::Cancel;
    if (!voice_starter::post(cmd)) Serial.println("UI voice command unavailable");
  }
  dirty = true;
}

static void onRoute(void *, UiEvent &event) {
  dirty = true;
  Serial.printf("UI route=%s\n",event.to ? event.to : "/");
}

static bool serialCommand(const String &line) {
  if (line != "theme" && line != "theme light" && line != "theme dark") return false;
  if (!ready) { Serial.println("UI display unavailable"); return true; }
  if (line != "theme") {
    requestedLightTheme = line == "theme light";
    dirty = true;
  }
  char background[8] = "n/a";
  uint16_t color;
  if (displayedBackground(color)) snprintf(background,sizeof(background),"0x%04X",(unsigned)color);
  Serial.printf("UI theme=%s requested=%s route=%s frames=%lu scans=%lu presented_bg=%s\n",
                lightTheme ? "light" : "dark",requestedLightTheme ? "light" : "dark",ui.path(),
                (unsigned long)displayCopyStats().frameCommits,(unsigned long)displayScanStats().frames(),background);
  return true;
}

static void begin() {
  if (!beginDisplayHardware()) return;
  themeStorageReady = themePreferences.begin("nice-display",false);
  lightTheme = themeStorageReady && themePreferences.getBool("light",false);
  requestedLightTheme = lightTheme;
  ui.configureResourceCache(32*1024,96*1024);
  ui.configureRenderBudget({kTilePixels*2,3000});
  if (!nice_gfx::fonts::prepareUnifontCN16() || ui_config::load(ui,lightTheme) != nice_gfx::Status::Ok) {
    Serial.println("UI mount failed; voice continues");
    return;
  }
  ready = ui.on(0,nice_gfx::htmlui::EventType::RouteChange,onRoute)
      && ui_config::bind_voiceStart(ui,onAction) && ui_config::bind_voiceFinish(ui,onAction)
      && ui_config::bind_voiceCancel(ui,onAction) && ui_config::bind_voiceInterrupt(ui,onAction)
      && ui_config::bind_voicePlaybackStop(ui,onAction) && ui_config::bind_voiceOutputChanged(ui,onAction)
      && ui_config::bind_themeChanged(ui,onAction)
      && ui_config::bind_answerNext(ui,onAction) && ui_config::bind_answerPrevious(ui,onAction)
      && ui_config::bind_answerToggle(ui,onAction);
  if (ready) Serial.printf("UI mounted route=%s theme=%s\n",ui.path(),lightTheme ? "light" : "dark");
  else Serial.println("UI binding failed; voice continues");
}

static void poll() {
  if (!ready) return;
  // A touch callback only requests a theme. Change the mounted view between
  // frames after gestures and transitions settle, keeping the audio task running.
  if (requestedLightTheme != lightTheme) {
    const auto result = ui.applyProjectTheme(ui_config::project(requestedLightTheme),
                                             ui_config::navigationConfig(requestedLightTheme));
    if (result == nice_gfx::Status::Ok) {
      lightTheme = requestedLightTheme;
      const bool saved = themeStorageReady && themePreferences.putBool("light",lightTheme) == 1;
      themeFeedback = saved ? ThemeFeedback::Ready : ThemeFeedback::Unsaved;
      dirty = true;
      Serial.printf("UI theme=%s saved=%d\n",lightTheme ? "light" : "dark",saved);
    } else if (result != nice_gfx::Status::Busy) {
      requestedLightTheme = lightTheme;
      themeFeedback = ThemeFeedback::Failed;
      dirty = true;
      Serial.println("UI theme switch failed");
    }
  }
  const uint32_t now = millis();
  static uint32_t lastUpdate = 0;
  // Coalesce partial captions and status changes. Touch and rendering advance
  // on every loop, independently of this UI text refresh interval.
  if (now-lastUpdate >= 80) {
    lastUpdate = now;
    auto next = voice_starter::status();
    const State state = next.session.state;
    const bool playing = physicallyPlaying(next);
    dirty |= device.speakerOn != next.speakerOn || device.session.inputMuted != next.session.inputMuted ||
             device.audioOk != next.audioOk || device.configured != next.configured ||
             device.session.activationCode != next.session.activationCode ||
             device.session.pairingRequired != next.session.pairingRequired ||
             previouslyReady != next.session.ready || state != previousState;
    if (next.session.turn) {
      const bool turnChanged = next.session.turn.id != device.session.turn.id ||
                               next.session.generation != device.session.generation;
      newTurn(next.session.turn.id,next.session.generation);
      if (state == State::Listening && (turnChanged || state != previousState)) targetRoute = "/voice/listen";
      if (state == State::Waiting && (turnChanged || state != previousState)) targetRoute = "/voice/answer";
      if (playing && (turnChanged || !previouslyPlaying)) targetRoute = "/voice/speaking";
      if (!turnChanged && !playing && previouslyPlaying && isPath(ui.path(),"/voice/speaking")) targetRoute = "/voice/answer";
      if ((state == State::Receiving || state == State::Completed) && !playing && state != previousState &&
          isPath(ui.path(),"/voice/listen")) targetRoute = "/voice/answer";
    } else if (!next.session.ready && (isPath(ui.path(),"/voice/listen") || isPath(ui.path(),"/voice/speaking"))) {
      outcome = "连接断开"; targetRoute = "/voice/answer"; dirty = true;
    }
    previouslyPlaying = playing; previousState = state; previouslyReady = next.session.ready;
    device = next;
    if (targetRoute && !ui.transitioning()) {
      if (isPath(ui.path(),targetRoute) || ui.replace(targetRoute)) targetRoute = nullptr;
    }
    if (dirty) { updateView(); dirty=false; }
  }
  ready = pollUi(ui,now);
  static bool firstFrame = false;
  if (!firstFrame && displayCopyStats().frameCommits && displayScanStats().frames()) {
    firstFrame = true;
    Serial.printf("UI first frame committed scans=%lu\n",(unsigned long)displayScanStats().frames());
  }
}
} // namespace partner_display
