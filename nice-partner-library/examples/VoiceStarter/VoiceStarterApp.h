#pragma once
#include <Arduino.h>
#include <NicePartner.h>
#include <Preferences.h>
#include <time.h>
#include <sys/time.h>
#include "BoardOptions.h"
#include "src/BoardAudioImpl.h"
#include "src/AcousticFrontend.h"
#include "src/NearEndDetector.h"
#include "src/SpeechHistory.h"
#include "src/BargeResidual.h"
#include "src/WakeQueryGate.h"

namespace voice_starter {
using namespace nicepartner;
NicePartner partner;
BoardAudio board;
StarterAcousticFrontend frontend;
Preferences prefs;
String host, token, deviceId, certificate, ntpServer;
uint16_t buttonAdc=0, idleAdc=0;

enum class Command {
  Press, Release, Submit, Cancel, Mute, Unmute, SpeakerOff, SpeakerOn,
  Tone, Loopback, Ptt, Wake, Continuous, ResidualReport
};
enum class InputMode { Ptt, Wake, Continuous };
QueueHandle_t commands;
struct PlaybackReport {
  uint32_t turn,samples,rxSpanMs,rxMaxGapMs;
  BoardAudio::PlaybackStats board;
};
QueueHandle_t playbackReports;
bool audioOk=false, started=false;
EventCallback observer=nullptr;
void *observerContext=nullptr;
using SerialCommandHandler = bool (*)(const String &line);
SerialCommandHandler extraSerialCommand=nullptr;

struct Status {
  Snapshot session;
  bool audioOk, configured, speakerOn;
  uint32_t playingTurn, playingGeneration;
};

Status status() {
  Status value{partner.getSnapshot(),audioOk,started,false,0,0};
  const auto output=board.outputState();
  value.speakerOn=output.enabled;
  if(output.turn && value.session.turn.id==output.turn && value.session.generation==output.generation) {
    value.playingTurn=output.turn;
    value.playingGeneration=output.generation;
  }
  return value;
}

// Touch, serial and physical buttons all feed the same audio state machine.
// Called from the Arduino loop. A full queue rejects the action immediately.
bool post(Command command) {
  return audioOk && commands && xQueueSend(commands,&command,0)==pdTRUE;
}
InputMode mode=InputMode::Ptt;
TurnHandle active{};
bool listening=false, heardSpeech=false, muted=false, lastReady=false;
bool manualTurn=false, releasePending=false;
uint32_t releasedAt=0;
uint32_t generation=0, openedAt=0, followUntil=0, lastReceipt=0;
// Retain only samples captured after the wake decision. A VAD hangover on the
// wake word is common and must not submit an empty question.
int16_t onsetCache[3200];  // First-wake capture starts after the wake event.
SpeechHistory history;
BargeResidual residual;
WakeQueryGate wakeGate;
bool wakePending=false;
bool playbackCorrection=false;
size_t independentQuietSamples=0;
uint32_t learningTurn=0,lastRawVoice=0;
bool pendingResidualCommit=false;
float rawNoise=20.f;
struct ResidualStats {
  uint32_t observeMax,fitTime,filterMax,blocks,overBudget,prefix,applied,confidence,fitRejected,delaySamples;
} residualStats{}, lastResidualStats{};
QueueHandle_t residualReports;
void clearResidual(bool wipe=false) {
  residual.reset();
  learningTurn=lastRawVoice=0;
  pendingResidualCommit=false;
  if(wipe) residual.wipe();
}
void initResidual() {
  if(!VOICESTARTER_LINEAR_BARGE || residual.ready()) return;
  auto *ring=static_cast<int16_t*>(heap_caps_malloc(BargeResidual::Ring*2*sizeof(int16_t),MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT));
  if(ring) residual.attach(ring,ring+BargeResidual::Ring);
}
bool selectResidual(size_t count,float minConfidence) {
  const uint32_t t=micros();
  const bool result=residual.confirm(count,minConfidence);
  residualStats.fitTime=micros()-t;
  residualStats.confidence=uint32_t(1000.f*max(0.f,residual.confidence()));
  residualStats.delaySamples=residual.delaySamples();
  residualStats.applied=result;
  residualStats.prefix=residual.prefix();
  lastResidualStats=residualStats;
  return result;
}
float rawAcRms(const int16_t *pcm,size_t count) {
  float sum=0,power=0;
  for(size_t i=0;i<count;++i) { const float v=pcm[i];sum+=v;power+=v*v; }
  return sqrtf(max(0.f,power/count-(sum/count)*(sum/count)));
}
size_t waitQuietSamples=0;
uint32_t candidateAt=0;
size_t onsetCount=0, voicedSamples=0;
float quietRms=25;
bool bargeArmed=true;
size_t trailingQuietSamples=0;
unsigned candidateFrames=0;
NearEndDetector nearEnd;
int16_t clip[8000];  // local 0.5 second mic test, never submitted to the service
size_t recording=0, playback=0;
bool testingMic=false, testingPlay=false;

void clearTest() {
  testingMic=testingPlay=false;
  recording=playback=0;
  memset(clip,0,sizeof(clip));
}

void clearOnset() {
  if(onsetCount) memset(onsetCache,0,onsetCount*sizeof(int16_t));
  onsetCount=voicedSamples=0;
  candidateFrames=0;
  candidateAt=0;
}

void appendRecent(int16_t *buffer,size_t capacity,size_t &used,const int16_t *pcm,size_t count) {
  if(!pcm || !count) return;
  const size_t add=min(count,capacity);
  const size_t tail=min(used,capacity-add);
  memmove(buffer,buffer+used-tail,tail*sizeof(int16_t));
  memcpy(buffer+tail,pcm+count-add,add*sizeof(int16_t));
  used=tail+add;
}

void cancelActive(bool carryOnset) {
  wakePending=false;
  playbackCorrection=false;independentQuietSamples=0;
  if(!carryOnset) clearResidual(true);
  if (active) {
    partner.reportPlayback(active,generation,board.played());
    partner.cancelTurn(active);
  }
  board.flush();
  active={};
  listening=heardSpeech=false;
  manualTurn=releasePending=false;
  if(!carryOnset) clearOnset();
  if(!carryOnset) history.clear();
  nearEnd.forgetNearEnd();
  followUntil=lastReceipt=0;
}

void interruptTurn() { cancelActive(false); }

void openTurn(bool carryOnset) {
  if (muted || !partner.getSnapshot().ready) return;
  if (active) cancelActive(carryOnset);
  clearTest();
  board.flush();
  active=partner.startTurn();
  generation=partner.playbackGeneration();
  listening=bool(active);
  manualTurn=releasePending=false;
  heardSpeech=false;
  wakePending=false;
  trailingQuietSamples=0;
  playbackCorrection=false;independentQuietSamples=0;
  if(!carryOnset) clearOnset();
  if(!carryOnset) history.clear();
  nearEnd.forgetNearEnd();
  bargeArmed=true;
  openedAt=millis();
  followUntil=lastReceipt=0;
}

void submitTurn() {
  if (!listening) return;
  if(residual.active()) residual.seal();
  if(residual.active() && residual.available()) { pendingResidualCommit=true; return; }
  if(residual.active()) lastResidualStats=residualStats;
  clearResidual();
  listening=false;
  playbackCorrection=false;independentQuietSamples=0;
  manualTurn=releasePending=false;
  bargeArmed=false;
  waitQuietSamples=0;
  history.clear();
  nearEnd.forgetNearEnd();
  clearOnset();
  if (partner.endTurn(active)) board.beginReply(active.id,generation);
  else interruptTurn();
}

void upload(const int16_t *data,size_t count) {
  if (!listening || !data) return;
  size_t done=0;
  while(done<count) {
    size_t n=partner.writePcm(active,data+done,min(size_t(640),count-done));
    if (!n) { interruptTurn(); return; }
    done+=n;
  }
}

void handleCommand(Command command) {
  switch(command) {
    case Command::ResidualReport: {
      const auto &stats=(residualStats.applied || residualStats.fitRejected || !lastResidualStats.applied)
                         ? residualStats : lastResidualStats;
      if(residualReports) xQueueOverwrite(residualReports,&stats);
      break;
    }
    case Command::Press: openTurn(false); manualTurn=listening; break;
    case Command::Submit:
    case Command::Release:
      if(listening && (manualTurn || command==Command::Submit) && !releasePending) {
        releasePending=true; releasedAt=millis(); bargeArmed=false;
      }
      break;
    case Command::Cancel: interruptTurn(); clearTest(); break;
    case Command::SpeakerOff:
    case Command::SpeakerOn:
      board.enableSpeaker(command==Command::SpeakerOn);
      break;
    case Command::Mute:
    case Command::Unmute:
      interruptTurn(); clearTest(); frontend.reset();
      muted=command==Command::Mute;
      if(!board.enableCapture(!muted)) {
        muted=true;
        Serial.println("I2S RX switch failed; input remains logically muted");
      }
      partner.setInputMuted(muted);
      break;
    case Command::Tone:
    case Command::Loopback:
      interruptTurn(); clearTest(); frontend.reset();
      if (command==Command::Loopback) testingMic=!muted;
      else {
        for(size_t i=0;i<8000;++i) clip[i]=int16_t(3500.0f*sinf(2.0f*PI*440.0f*i/16000.0f));
        testingPlay=true;
      }
      break;
    case Command::Ptt:
    case Command::Wake:
    case Command::Continuous:
      interruptTurn(); clearTest(); frontend.reset();
      mode=InputMode::Ptt;
      if(command!=Command::Ptt) {
        if(command==Command::Continuous) initResidual();
        if (frontend.begin()) {
          mode=command==Command::Wake ? InputMode::Wake : InputMode::Continuous;
          if(!history.begin()) Serial.println("Speech history uses its 96 ms fallback buffer");
        }
        else Serial.println("Hands-free unavailable: check Arduino core, PSRAM and selected wake model. PTT is ready.");
      }
      Serial.printf("Input mode: %s\n",mode==InputMode::Ptt ? "ptt" : mode==InputMode::Wake ? "wake" : "continuous");
      break;
  }
}

void processSpeech(const SpeechFrame &frame) {
  uint32_t now=millis();
  bool follow=followUntil && int32_t(followUntil-now)>0;
  if (!follow) followUntil=0;
  double sum=0;
  for (size_t i=0;i<frame.count;++i) sum+=double(frame.pcm[i])*frame.pcm[i];
  float rms=frame.count ? sqrt(sum/frame.count) : 0;
  const bool responding=!listening && active && mode==InputMode::Continuous;
  const bool audible=responding && board.outputState().turn==active.id;
  const bool waiting=responding && !audible;
  const float floor=max(1.6f*float(VOICESTARTER_QUERY_RMS),2.8f*quietRms);
  const float quietMic=max(.85f*float(VOICESTARTER_QUERY_RMS),min(2.f*rawNoise,1.15f*float(VOICESTARTER_QUERY_RMS)));
  const float quietClean=max(.85f*float(VOICESTARTER_QUERY_RMS),min(2.f*quietRms,1.15f*float(VOICESTARTER_QUERY_RMS)));
  const float micRms=nearEnd.microphoneRms();
  const bool physicallyQuiet=nearEnd.outputSettled(now) && !nearEnd.possibleNearEnd(now) && micRms<quietMic && rms<quietClean;
  if((waiting || follow) && !bargeArmed) {
    const bool idle=waiting ? !frame.speech && rms<floor : physicallyQuiet;
    waitQuietSamples=idle ? waitQuietSamples+frame.count : 0;
    const size_t armAfter=follow && frame.speech ? 4096 : 2048;
    if(waitQuietSamples>=armAfter) bargeArmed=true;
  }
  if (!frame.speech) {
    if(!waiting && !follow) bargeArmed=true;
    if (!active && !follow) quietRms=0.95f*quietRms+0.05f*rms;
  }
  if (!active && !follow && frame.wake) {
    openTurn(false);
    wakePending=listening;
    wakeGate.reset();
    // Never replay the detector's pre-wake cache into a newly woken turn.
    return;
  }
  if (!listening && ((mode==InputMode::Continuous && active) || follow)) {
    const bool playbackGate=audible && !follow;
    const bool linearNear=playbackGate && residual.independent();
    const bool linearEcho=playbackGate && residual.coherentEcho();
    const bool rawNear=nearEnd.hasNearEnd(now) && (!(waiting || follow) || nearEnd.possibleNearEnd(now));
    const bool independentVoice=linearNear && residual.independentSpeech();
    const bool supportedLinear=independentVoice || (linearNear && rawNear && frame.speech && rms>=floor);
    const bool checkPath=playbackGate && residual.canCheckPath();
    const bool support=residual.supported();
    const bool clearGap=residual.cleanGap();
    const bool quietSpeech=checkPath && clearGap && rawNear && frame.speech && rms>=floor;
    const bool near=supportedLinear || (!linearEcho && rawNear && (!checkPath || support || quietSpeech));
    if(!bargeArmed) { clearOnset();history.clear();return; }
    const bool quiet=!frame.speech && rms<0.65f*floor && nearEnd.outputSettled(now) && !nearEnd.possibleNearEnd(now);
    const bool echo=!near && rms>=floor && !nearEnd.possibleNearEnd(now) && nearEnd.recentCoherentEcho(now);
    history.push(frame.pcm,frame.count,quiet,echo);
    const bool voiced=frame.speech || independentVoice;
    if(!voiced || (!supportedLinear && rms<floor) || !near) { clearOnset();return; }
    if(!candidateFrames) candidateAt=now;
    ++candidateFrames; voicedSamples+=frame.count;
    const bool confirmed=waiting ? (voicedSamples>=3072 && now-candidateAt>=128)
                         : follow ? (voicedSamples>=2560 && now-candidateAt>=96)
                                  : (candidateFrames>=2 && voicedSamples>=768);
    if(confirmed) {
      const auto prefix=history.recent(waiting || follow ? 8704 : SpeechHistory::Capacity);
      // A poorly fitted path can leave the device's own voiced syllables in
      // its residual. Require a fresh fit at the irreversible cancellation.
      // Only simultaneous quiet-reference, two voice cues and raw near-end
      // evidence may relax it, without accepting an active far-end copy.
      const bool verifiedGap=quietSpeech && voicedSamples>=3072;
      const bool hasResidual=playbackGate && selectResidual(residual.capturePrefix(),verifiedGap ? .50f : .58f);
      if(checkPath && !hasResidual && !verifiedGap) {
        ++residualStats.fitRejected;
        if(!quietSpeech) clearOnset();
        return;
      }
      openTurn(true);
      if(listening) {
        playbackCorrection=playbackGate;
        heardSpeech=true;
        if(!hasResidual) {
          upload(prefix.first,prefix.firstCount);
          upload(prefix.second,prefix.secondCount);
        }
      } else if(hasResidual) {
        clearResidual();
      }
      history.clear();
      clearOnset();
    }
    return;
  }
  if (!listening) return;
  if(wakePending) {
    const bool rawVoice=micRms>=max(1.4f*float(VOICESTARTER_QUERY_RMS),2.8f*rawNoise);
    const bool rawQuiet=micRms<quietMic;
    const bool cleanVoice=frame.speech && rms>=max(float(VOICESTARTER_QUERY_RMS),2.f*quietRms);
    history.push(frame.pcm,frame.count,rawQuiet && rms<quietClean,false);
    const bool ready=wakeGate.observe(frame.count,rawQuiet,rawVoice,cleanVoice);
    if(ready) {
      const auto onset=history.recent(wakeGate.prefix());
      wakePending=false; heardSpeech=true;
      upload(onset.first,onset.firstCount);
      upload(onset.second,onset.secondCount);
      history.clear();
    } else if(now-openedAt>=5000) interruptTurn();
    return;
  }
  if (!heardSpeech) {
    appendRecent(onsetCache,3200,onsetCount,frame.pcm,frame.count);
    if (frame.speech && rms>=max(float(VOICESTARTER_QUERY_RMS),2.0f*quietRms)) voicedSamples+=frame.count;
    else voicedSamples=0;
    if (voicedSamples>=1024) {
      heardSpeech=true;
      upload(onsetCache,onsetCount);
      clearOnset();
    }
  } else {
    if(!residual.active()) upload(frame.pcm,frame.count);
    if(listening) {
      trailingQuietSamples=frame.speech ? 0 : trailingQuietSamples+frame.count;
      const bool rawVoice=residual.active() && lastRawVoice && now-lastRawVoice<400;
      if(playbackCorrection) {
        independentQuietSamples=physicallyQuiet && now-openedAt>=80 ? independentQuietSamples+frame.count : 0;
      }
      // If VAD sticks high, both physical mic and cleaned audio must stay
      // quiet after PA stop for 640 ms. A 490 ms natural pause stays in-turn.
      if((trailingQuietSamples>=3072 && !rawVoice) || (playbackCorrection && independentQuietSamples>=10240)) submitTurn();
    }
  }
  if (!heardSpeech && now-openedAt>=5000) interruptTurn();
}

// Service DMA before the next microphone read and acoustic inference. Neither
// a stalled capture read nor an AFE frame should defer eligible reply audio.
void fillPlayback(int16_t *speaker) {
  if (!active || listening || !board.writable()) return;
  const Snapshot s=partner.getSnapshot();
  if(!s.ready || s.turn.id!=active.id || s.generation!=generation) { interruptTurn(); return; }
  bool noMore=false;
  while (board.writable()) {
    auto result=partner.readPcm(speaker,BoardAudio::Block);
    if (!result.count) { noMore=true; break; }
    if (result.generation!=generation || result.turn.id!=active.id || partner.playbackGeneration()!=generation) break;
    board.enqueue(speaker,result.count);
  }
  if (millis()-lastReceipt>=100) {
    partner.reportPlayback(active,generation,board.played());
    lastReceipt=millis();
  }
  if (noMore && s.replyEnded) board.endReplyInput();
  if (noMore && s.replyEnded && board.drained()) {
    const bool played=board.played()>0;
    if(playbackReports) {
      PlaybackReport report{active.id,s.replySamples,s.lastPcmMs-s.firstPcmMs,s.maxPcmGapMs,board.playbackStats()};
      xQueueOverwrite(playbackReports,&report);
    }
    board.learnReplyTiming(s.maxPcmGapMs);
    partner.reportPlayback(active,generation,board.played(),true);
    active={};
    board.flush();
    if (mode==InputMode::Continuous && played && !muted) {
      followUntil=millis()+8000;
      bargeArmed=false;
      waitQuietSamples=0;
      nearEnd.forgetNearEnd();
      clearOnset();
      history.clear();
    }
  }
}

void audioTask(void*) {
  int16_t mic[BoardAudio::Block],ref[BoardAudio::Block],speaker[BoardAudio::Block];
  bool raw=false,stable=false;
  uint32_t changed=0;
  for (;;) {
    Command cmd;
    while (xQueueReceive(commands,&cmd,0)==pdTRUE) handleCommand(cmd);
    const bool key=board.buttonPressed(buttonAdc,idleAdc);
    if(key!=raw) { raw=key; changed=millis(); }
    if(key!=stable && millis()-changed>=20) {
      stable=key;
      handleCommand(key ? Command::Press : Command::Release);
    }
    fillPlayback(speaker);
    if (!board.capture(mic,ref)) {
      if (releasePending && millis()-releasedAt>=(manualTurn ? 20u : 128u)) {
        if(manualTurn || heardSpeech) submitTurn();
        else interruptTurn();
      }
      delay(1);
      continue;
    }
    if (testingMic) {
      memcpy(clip+recording,mic,sizeof(mic)); recording+=BoardAudio::Block;
      if (recording==8000) { testingMic=false; testingPlay=true; }
      continue;
    }
    if (testingPlay) {
      if (playback<8000 && board.writable()) {
        board.enqueue(clip+playback,BoardAudio::Block); playback+=BoardAudio::Block;
      } else if (playback==8000 && board.drained()) { board.flush(); clearTest(); frontend.reset(); }
      continue;
    }
    Snapshot s=partner.getSnapshot();
    if (!s.ready) {
      if (lastReady || active) { interruptTurn(); frontend.reset(); }
      lastReady=false;
      continue;
    }
    lastReady=true;
    if (active && (s.generation!=generation || s.turn.id!=active.id)) interruptTurn();
    if (!muted) {
      if (manualTurn && listening) {
        upload(mic,BoardAudio::Block);
        if(releasePending) submitTurn();
      }
      if (mode!=InputMode::Ptt) {
        if(mode==InputMode::Continuous && residual.ready()) {
          if(!active && !followUntil) {
            const float rms=rawAcRms(mic,BoardAudio::Block);
            if(rms<max(90.f,rawNoise*2.f)) rawNoise=rawNoise*.996f+rms*.004f;
          }
          const bool learn=!listening && active && board.outputState().turn==active.id;
          if(learn && learningTurn!=active.id) {
            clearResidual();
            learningTurn=active.id;
            residualStats=ResidualStats{};
          }
          if((learn || residual.active()) && !pendingResidualCommit) {
            const uint32_t t=micros();
            residual.observe(mic,ref,BoardAudio::Block);
            const uint32_t us=micros()-t;
            residualStats.observeMax=max(us,residualStats.observeMax);
            ++residualStats.blocks;
            if(us>5000) ++residualStats.overBudget;
          }
          if(residual.active() && listening) {
            // After hard PA stop, physically measured independent activity
            // protects a word that the nonlinear AFE continues to mask.
            const uint32_t now=millis();
            if(!pendingResidualCommit && now-openedAt>=80 &&
               rawAcRms(ref,BoardAudio::Block)<30.f &&
               rawAcRms(mic,BoardAudio::Block)>=max(70.f,rawNoise*3.f)) lastRawVoice=now;
            int16_t next[320];
            const uint32_t t=micros();
            const size_t n=residual.read(next,320);
            const uint32_t us=micros()-t;
            residualStats.filterMax=max(us,residualStats.filterMax);
            if(us>5000) ++residualStats.overBudget;
            if(!n && residual.available()) interruptTurn();
            if(n) upload(next,n);
            if(pendingResidualCommit && !residual.available()) submitTurn();
          }
        }
        nearEnd.observe(mic,ref,BoardAudio::Block,millis());
        frontend.push(mic,ref,BoardAudio::Block);
        SpeechFrame frame;
        if (frontend.fetch(frame) && !manualTurn) processSpeech(frame);
        // Give the acoustic frontend time to deliver the last syllable after
        // a screen submit, including on a wake-word or follow-up turn.
        if(releasePending && !manualTurn && millis()-releasedAt>=128) {
          if(heardSpeech) submitTurn();
          else interruptTurn();
        }
      }
    }
    if (listening && millis()-openedAt>=29000) { submitTurn(); bargeArmed=false; }
  }
}

void printEvent(const Event &event,void*) {
  if(observer) observer(event,observerContext);
#ifdef MUSE
#define VOICESTARTER_EVENT_LOG(...) printf(__VA_ARGS__)
#else
#define VOICESTARTER_EVENT_LOG(...) Serial.printf(__VA_ARGS__)
#endif
  switch(event.type) {
    case EventType::PairingRequired:
      VOICESTARTER_EVENT_LOG("Pair this device in the Muse app\n"); break;
    case EventType::ActivationRequired:
      VOICESTARTER_EVENT_LOG("XiaoZhi: enter %s at https://xiaozhi.me/\n", event.text.c_str()); break;
    case EventType::Connected: VOICESTARTER_EVENT_LOG("Connected and ready\n"); break;
    case EventType::Disconnected: VOICESTARTER_EVENT_LOG("Disconnected; reconnecting\n"); break;
    case EventType::TurnStarted: VOICESTARTER_EVENT_LOG("Listening\n"); break;
    case EventType::Transcript: VOICESTARTER_EVENT_LOG("%s: %s\n",event.role.c_str(),event.text.c_str()); break;
    case EventType::Error: VOICESTARTER_EVENT_LOG("Error: %s\n",event.text.c_str()); break;
    case EventType::PlaybackFinished: VOICESTARTER_EVENT_LOG("Playback finished\n"); break;
    default: break;
  }
#undef VOICESTARTER_EVENT_LOG
}

void serialCommand(const String &line) {
  static bool readingCert=false;
  static String pem;
  if (readingCert) {
    if(line=="END") {
      if (pem.startsWith("-----BEGIN CERTIFICATE-----\n") && pem.indexOf("-----END CERTIFICATE-----")>0)
        Serial.println(prefs.putString("ca",pem) ? "CA saved" : "CA write failed");
      else Serial.println("Invalid PEM");
      readingCert=false; pem="";
    } else if (pem.length()+line.length()+1<=8192) pem+=line+"\n";
    else { pem=""; readingCert=false; Serial.println("Certificate too long"); }
    return;
  }
  if (line=="ca") { readingCert=true; pem=""; Serial.println("Paste PEM lines then END"); return; }
  int split=line.indexOf(' ');
  String cmd=split<0 ? line : line.substring(0,split);
  String value=split<0 ? "" : line.substring(split+1);
  if (cmd=="host" || cmd=="token" || cmd=="id" || cmd=="ssid" || cmd=="pass" || cmd=="ntp") {
    if (!value.length() && cmd!="pass") { Serial.println("Missing value"); return; }
    prefs.putString(cmd.c_str(),value);
    Serial.println("Setting stored");
    return;
  }
  if (cmd=="port") {
    long port=value.toInt();
    if(port>0 && port<=65535) { prefs.putUShort("port",port); Serial.println("Port stored"); }
    return;
  }
  if(cmd=="residualstats") {
    const Command report=Command::ResidualReport;
    if(!audioOk || !residualReports || xQueueSend(commands,&report,0)!=pdTRUE) Serial.println("Audio report unavailable");
    return;
  }
  if(cmd=="time") {
    timeval tv{time_t(strtoll(value.c_str(),nullptr,10)),0};
    if(tv.tv_sec>1704067200 && settimeofday(&tv,nullptr)==0) Serial.println("Clock set");
    return;
  }
  if (cmd=="keyidle" || cmd=="keyheld") {
    if (boardProfile.adcKey<0) { Serial.println("Board profile has no ADC key"); return; }
    uint16_t sample=analogRead(boardProfile.adcKey);
    prefs.putUShort(cmd.c_str(),sample);
    Serial.printf("GPIO%d raw ADC=%u stored. Reboot after both samples.\n",boardProfile.adcKey,sample);
    return;
  }
  if(line=="reboot") { ESP.restart(); return; }
  if(line=="status") {
    auto s=partner.getSnapshot();
    if (s.activationCode.length()) Serial.printf("XiaoZhi activation code: %s\n",s.activationCode.c_str());
    Serial.printf("audio=%d configured=%d ready=%d turn=%lu muted=%d error=%s\n",audioOk,started,s.ready,
      (unsigned long)s.turn.id,s.inputMuted,s.lastError.c_str()); return;
  }
  struct Binding { const char *name; Command command; };
  static const Binding actions[]={
    {"press",Command::Press},{"release",Command::Release},{"cancel",Command::Cancel},
    {"mute",Command::Mute},{"unmute",Command::Unmute},{"tone",Command::Tone},
    {"loopback",Command::Loopback},{"ptt",Command::Ptt},{"wake",Command::Wake},{"continuous",Command::Continuous}
  };
  for(auto &action:actions) if(line==action.name) {
    if(!post(action.command)) Serial.println("Audio command unavailable");
    else if(action.command==Command::Ptt || action.command==Command::Wake || action.command==Command::Continuous)
      prefs.putString("inputMode",action.name);
    return;
  }
  if (extraSerialCommand && extraSerialCommand(line)) return;
  Serial.println("host | port | id | token | ca | ssid | pass | ntp | time | reboot | status");
  Serial.println("press | release | cancel | mute | unmute | tone | loopback | ptt | wake | continuous");
}

void begin(EventCallback callback=nullptr,void *context=nullptr,SerialCommandHandler extraCommand=nullptr) {
  observer=callback;
  observerContext=context;
  extraSerialCommand=extraCommand;
#ifndef MUSE
  Serial.begin(115200);
#endif
  Serial.printf("VoiceStarter board: %s\n",boardProfile.name);
  prefs.begin("voice-starter",false);
  buttonAdc=prefs.getUShort("keyheld",0); idleAdc=prefs.getUShort("keyidle",0);
#if !defined(XIAOZHI) && !defined(MUSE)
  host=prefs.getString("host"); certificate=prefs.getString("ca");
  token=prefs.getString("token"); deviceId=prefs.getString("id","starter");
#endif
#ifndef MUSE
  if (boardProfile.startNetwork) {
    const String ssid=prefs.getString("ssid"), password=prefs.getString("pass");
    if (!boardProfile.startNetwork(ssid.c_str(),password.c_str()))
      Serial.println("Network initialization failed; check board profile and network settings");
  }
  ntpServer=prefs.getString("ntp","pool.ntp.org");
  configTime(0,0,ntpServer.c_str());
#endif
  audioOk=board.begin();
  if (!audioOk) Serial.println("Audio initialization failed; check board, codec and build options");
  commands=xQueueCreate(12,sizeof(Command));
  playbackReports=xQueueCreate(1,sizeof(PlaybackReport));
  residualReports=xQueueCreate(1,sizeof(ResidualStats));
  Config config;
  config.frameMs=20;
  config.playbackBufferMs=640;
  config.playbackLeadMs=480;
#if VOICESTARTER_WITH_AFE
  // Retain a confirmed waiting-phase correction and two subsequent AFE frames
  // even if the transport worker has not yet drained the onset.
  config.captureBufferMs=1440;
#endif
#if defined(XIAOZHI) || defined(MUSE)
  if (audioOk) {
#else
  config.host=host.c_str(); config.rootCa=certificate.c_str();
  config.token=token.c_str(); config.deviceId=deviceId.c_str(); config.port=prefs.getUShort("port",8443);
  if (audioOk && host.length() && certificate.length() && token.length()) {
#endif
    partner.onEvent(printEvent);
    started=partner.begin(config);
  }
  if (audioOk && (!commands || xTaskCreate(audioTask,"voice-audio",8192,nullptr,4,nullptr)!=pdPASS)) audioOk=false;
#if VOICESTARTER_WITH_AFE
  if (audioOk && started) {
    String savedMode=prefs.getString("inputMode","continuous");
    Command restored=savedMode=="wake" ? Command::Wake : savedMode=="ptt" ? Command::Ptt : Command::Continuous;
    xQueueSend(commands,&restored,0);
  }
#endif
#ifdef MUSE
  printf("VoiceStarter audio=%d client=%d. Use the Muse app for pairing and the talk button for input.\n",
         audioOk, started);
#else
  Serial.println("VoiceStarter ready for setup. Type help or status.");
#endif
}

void poll() {
#ifndef MUSE
  static String line;
  static bool overflow=false;
  while (Serial.available()) {
    char c=char(Serial.read());
    if(c=='\r') continue;
    if(c=='\n') {
      if (!overflow) serialCommand(line);
      line=""; overflow=false;
    } else if(line.length()<2048) line+=c;
    else overflow=true;
  }
#endif
  partner.poll();
  ResidualStats rs;
  if(residualReports && xQueueReceive(residualReports,&rs,0)==pdTRUE) {
    Serial.printf("RESIDUAL selected=%lu confidence_milli=%lu aligned_adc_delay_samples=%lu prefix_samples=%lu "
                  "observed_blocks=%lu observe_max_us=%lu fit_us=%lu filter_max_us=%lu blocks_over_5ms=%lu fit_rejected=%lu\n",
                  (unsigned long)rs.applied,(unsigned long)rs.confidence,(unsigned long)rs.delaySamples,(unsigned long)rs.prefix,
                  (unsigned long)rs.blocks,(unsigned long)rs.observeMax,(unsigned long)rs.fitTime,
                  (unsigned long)rs.filterMax,(unsigned long)rs.overBudget,(unsigned long)rs.fitRejected);
  }
  PlaybackReport report;
  if(playbackReports && xQueueReceive(playbackReports,&report,0)==pdTRUE) {
    const auto &timing=report.board.timing;
    Serial.printf("Playback metrics turn=%lu audio_ms=%lu rx_span_ms=%lu rx_max_gap_ms=%lu "
                  "underruns=%lu empty_ms=%lu refill_ms=%lu longest_gap_ms=%lu startup_wait_ms=%lu "
                  "reserve_ms=%lu ref_miss=%lu ref_drop=%lu rx_drop=%lu dma_pairs=%lu eof_skew_us=%lu\n",
                  (unsigned long)report.turn,(unsigned long)(report.samples/16),(unsigned long)report.rxSpanMs,
                  (unsigned long)report.rxMaxGapMs,(unsigned long)timing.gaps,(unsigned long)(timing.emptyBlocks*5),
                  (unsigned long)(timing.refillBlocks*5),(unsigned long)(timing.longestBlocks*5),
                  (unsigned long)(timing.startupBlocks*5),(unsigned long)(timing.targetBlocks*5),
                  (unsigned long)report.board.missedReference,(unsigned long)report.board.droppedReference,
                  (unsigned long)report.board.droppedCapture,(unsigned long)report.board.pairedBlocks,
                  (unsigned long)report.board.maxEofSkewUs);
  }
  delay(2);
}

}  // namespace voice_starter
