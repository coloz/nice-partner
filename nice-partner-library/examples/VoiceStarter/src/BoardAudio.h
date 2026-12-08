#pragma once
#include <Arduino.h>
#include <driver/i2s_std.h>
#include "../BoardOptions.h"
#include "PlayoutGate.h"

// 5 ms of 16 kHz mono. Stereo slots on the wire carry identical speaker samples.
class BoardAudio {
public:
  static constexpr size_t Block = 80;
  bool begin();
  bool capture(int16_t *mic, int16_t *reference);
  bool enableCapture(bool enable);
  bool writable();
  void enqueue(const int16_t *mono, size_t count);
  void beginReply(uint32_t turn,uint32_t generation);
  void endReplyInput();
  struct OutputState {
    bool enabled;
    uint32_t turn,generation;
  };
  void enableSpeaker(bool enable);
  OutputState outputState();
  struct PlaybackStats {
    PlayoutGate::Stats timing;
    uint32_t missedReference=0,droppedReference=0;
    uint32_t droppedCapture=0,pairedBlocks=0,maxEofSkewUs=0;
  };
  PlaybackStats playbackStats();
  void learnReplyTiming(uint32_t maxRxGapMs);
  void flush();
  uint32_t played();
  bool drained();
  bool buttonPressed(uint16_t buttonAdc,uint16_t idleAdc);

private:
  bool setAmplifier(bool enable);
  int ampState_=-1;
  bool ampFailure_=false;
  static bool IRAM_ATTR onSent(i2s_chan_handle_t, i2s_event_data_t *, void *);
  static bool IRAM_ATTR onReceived(i2s_chan_handle_t, i2s_event_data_t *, void *);
  i2s_chan_handle_t tx_ = nullptr;
  i2s_chan_handle_t rx_ = nullptr;
  bool receiving_=true;
  unsigned discardRx_=0;
  portMUX_TYPE lock_ = portMUX_INITIALIZER_UNLOCKED;
  struct Slot { void *buffer = nullptr; size_t count = 0; bool audible = false; };
  static constexpr size_t DmaBlocks = 3;
  // Keep already received samples while priming or recovering from starvation.
  static constexpr size_t StageBlocks = 100;
  Slot slots_[DmaBlocks]{};
  struct Staged { int16_t pcm[Block]{}; size_t count=0; };
  Staged staged_[StageBlocks]{};
  unsigned head_=0, queued_=0;
  uint32_t played_ = 0;
  uint32_t replyTurn_=0, replyGeneration_=0;
  bool speakerOn_=true, audibleStarted_=false;
  PlayoutGate gate_;
  unsigned nextStartBlocks_=PlayoutGate::NormalStart;
  uint32_t missedReference_=0,droppedReference_=0;
  unsigned flushBlocks_ = 0;
  // The TX and RX hardware share BCLK/WS. Each completed 80-sample descriptor
  // gets its own sequence at EOF, independent of when the audio task runs.
  static constexpr unsigned EofBlocks=16;
  struct TimedBlock {
    int16_t pcm[Block];
    uint32_t endUs=0,sequence=0;bool valid=false;
  };
  TimedBlock refs_[EofBlocks]{},captured_[EofBlocks]{};
  uint32_t txSequence_=0,rxSequence_=0,pairedTx_=0,pairedRx_=0;
  uint32_t droppedCapture_=0,pairedBlocks_=0,maxEofSkewUs_=0;
  unsigned captureHead_=0,captureCount_=0;
  bool paired_=false;
  TaskHandle_t reader_=nullptr;
};
