#pragma once
#include "BoardAudio.h"
#include "boards/Selected.h"
#include <esp_timer.h>

using voice_starter::boardProfile;
static_assert(boardProfile.micSlot < 2, "VoiceStarter micSlot must be 0 (left) or 1 (right)");
static_assert(!(boardProfile.ampGpio >= 0 && boardProfile.setAmp),
              "VoiceStarter requires either ampGpio or setAmp, not both");

bool BoardAudio::begin() {
  if (boardProfile.prepareAmp && !boardProfile.prepareAmp()) {
    Serial.println("Amplifier setup failed");
    return false;
  }
  if (boardProfile.ampGpio >= 0) pinMode(boardProfile.ampGpio,OUTPUT);
  if (!setAmplifier(false)) return false;
  if (VOICESTARTER_PTT_GPIO >= 0) pinMode(VOICESTARTER_PTT_GPIO,INPUT_PULLUP);
  i2s_chan_config_t channel=I2S_CHANNEL_DEFAULT_CONFIG(boardProfile.port,I2S_ROLE_MASTER);
  channel.dma_desc_num=DmaBlocks;
  channel.dma_frame_num=Block;
  i2s_std_config_t format{};
  format.clk_cfg=I2S_STD_CLK_DEFAULT_CONFIG(16000);
  format.slot_cfg=I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT,I2S_SLOT_MODE_STEREO);
  format.gpio_cfg.mclk=gpio_num_t(boardProfile.mclk); format.gpio_cfg.bclk=gpio_num_t(boardProfile.bclk);
  format.gpio_cfg.ws=gpio_num_t(boardProfile.ws); format.gpio_cfg.dout=gpio_num_t(boardProfile.dout);
  format.gpio_cfg.din=gpio_num_t(boardProfile.din);
  i2s_event_callbacks_t callbacks{};
  callbacks.on_sent=onSent;
  i2s_event_callbacks_t inputCallbacks{};
  inputCallbacks.on_recv=onReceived;
  bool txEnabled=false, rxEnabled=false;
  if (i2s_new_channel(&channel,&tx_,&rx_)==ESP_OK &&
    i2s_channel_init_std_mode(tx_,&format)==ESP_OK && i2s_channel_init_std_mode(rx_,&format)==ESP_OK &&
    i2s_channel_register_event_callback(tx_,&callbacks,this)==ESP_OK &&
    i2s_channel_register_event_callback(rx_,&inputCallbacks,this)==ESP_OK &&
    (txEnabled=i2s_channel_enable(tx_)==ESP_OK) && (rxEnabled=i2s_channel_enable(rx_)==ESP_OK)) {
    if (!boardProfile.startCodec || boardProfile.startCodec()) return true;
    Serial.println("Codec initialization failed");
  } else {
    Serial.println("I2S duplex initialization failed");
  }
  if (rxEnabled) i2s_channel_disable(rx_);
  if (txEnabled) i2s_channel_disable(tx_);
  if (rx_) { i2s_del_channel(rx_); rx_=nullptr; }
  if (tx_) { i2s_del_channel(tx_); tx_=nullptr; }
  return false;
}

bool BoardAudio::setAmplifier(bool enable) {
  if (ampState_==int(enable)) return true;
  if (boardProfile.setAmp && !boardProfile.setAmp(enable)) {
    ampState_=-1;
    if (!ampFailure_) Serial.println("Amplifier control failed");
    ampFailure_=true;
    return false;
  }
  if (boardProfile.ampGpio >= 0) digitalWrite(boardProfile.ampGpio,enable==boardProfile.ampActiveHigh);
  ampState_=enable;
  ampFailure_=false;
  return true;
}

// DMA owns three descriptors. Each completed descriptor supplies the actual
// playback reference and is refilled here for its next pass around the ring.
bool IRAM_ATTR BoardAudio::onSent(i2s_chan_handle_t, i2s_event_data_t *event, void *ctx) {
  auto &a=*static_cast<BoardAudio*>(ctx);
  auto *stereo=static_cast<int16_t*>(event->dma_buf);
  if (!stereo || event->size != Block*4) return false;
  const uint32_t endUs=uint32_t(esp_timer_get_time());
  portENTER_CRITICAL_ISR(&a.lock_);
  Slot *slot=nullptr;
  for (auto &entry:a.slots_) {
    if (entry.buffer==stereo || !entry.buffer) { slot=&entry; break; }
  }
  if (slot) {
    slot->buffer=stereo;
    a.played_+=slot->count;
    if(slot->audible && a.speakerOn_) a.audibleStarted_=true;
    const bool take=!a.flushBlocks_ && a.gate_.take(a.queued_);
    slot->count=take ? a.staged_[a.head_].count : 0;
    slot->audible=slot->count && a.speakerOn_;
  }
  const uint32_t seq=++a.txSequence_;
  auto &reference=a.refs_[seq&(EofBlocks-1)];
  reference.sequence=seq;reference.endUs=endUs;reference.valid=true;
  for (size_t i=0;i<Block;++i) {
    reference.pcm[i]=!a.speakerOn_ || a.flushBlocks_ ? 0 : stereo[2*i];
    const int16_t sample=slot && slot->audible && i<slot->count ? a.staged_[a.head_].pcm[i] : 0;
    stereo[2*i]=stereo[2*i+1]=sample;
  }
  if (a.flushBlocks_) --a.flushBlocks_;
  if (slot && slot->count) { a.head_=(a.head_+1)%StageBlocks; --a.queued_; }
  TaskHandle_t reader=a.reader_;
  portEXIT_CRITICAL_ISR(&a.lock_);
  BaseType_t ready=pdFALSE;
  if(reader) vTaskNotifyGiveFromISR(reader,&ready);
  return ready==pdTRUE;
}

bool IRAM_ATTR BoardAudio::onReceived(i2s_chan_handle_t,i2s_event_data_t *event,void *ctx) {
  auto &a=*static_cast<BoardAudio*>(ctx);
  const auto *stereo=static_cast<const int16_t*>(event->dma_buf);
  if(!stereo || event->size!=Block*4) return false;
  const uint32_t endUs=uint32_t(esp_timer_get_time());
  portENTER_CRITICAL_ISR(&a.lock_);
  if(a.captureCount_==EofBlocks) {
    a.captureHead_=(a.captureHead_+1)&(EofBlocks-1);
    --a.captureCount_;++a.droppedCapture_;
  }
  auto &input=a.captured_[(a.captureHead_+a.captureCount_)&(EofBlocks-1)];
  input.sequence=++a.rxSequence_;input.endUs=endUs;input.valid=true;
  for(unsigned i=0;i<Block;++i) input.pcm[i]=stereo[2*i+boardProfile.micSlot];
  ++a.captureCount_;
  TaskHandle_t reader=a.reader_;
  portEXIT_CRITICAL_ISR(&a.lock_);
  BaseType_t ready=pdFALSE;
  if(reader) vTaskNotifyGiveFromISR(reader,&ready);
  return ready==pdTRUE;
}

bool BoardAudio::capture(int16_t *mic,int16_t *reference) {
  if (!receiving_) {
    memset(mic,0,Block*sizeof(int16_t));
    memset(reference,0,Block*sizeof(int16_t));
    delay(5);
    return true;
  }
  const uint32_t start=uint32_t(esp_timer_get_time());
  const TaskHandle_t self=xTaskGetCurrentTaskHandle();
  for(;;) {
    const bool expired=uint32_t(esp_timer_get_time())-start>=15000;
    portENTER_CRITICAL(&lock_);
    if(captureCount_) {
      const TimedBlock &input=captured_[captureHead_];
      const TimedBlock *match=nullptr;
      if(paired_) {
        const uint32_t want=pairedTx_+(input.sequence-pairedRx_);
        const TimedBlock &ref=refs_[want&(EofBlocks-1)];
        if(ref.valid && ref.sequence==want) match=&ref;
        else if(int32_t(txSequence_-want)>=int32_t(EofBlocks)) {paired_=false;++droppedReference_;}
      }
      if(!paired_) {
        uint32_t best=2501;
        for(const auto &ref:refs_) if(ref.valid) {
          int32_t d=int32_t(ref.endUs-input.endUs);
          uint32_t delta=d<0 ? uint32_t(-int64_t(d)) : uint32_t(d);
          if(delta<best) {best=delta;match=&ref;}
        }
        if(match) {pairedRx_=input.sequence;pairedTx_=match->sequence;paired_=true;}
      }
      if(match || expired) {
        memcpy(mic,input.pcm,Block*sizeof(*mic));
        if(match) {
          memcpy(reference,match->pcm,Block*sizeof(*reference));++pairedBlocks_;
          const int32_t d=int32_t(match->endUs-input.endUs);
          const uint32_t skew=d<0 ? uint32_t(-int64_t(d)) : uint32_t(d);
          if(skew>maxEofSkewUs_) maxEofSkewUs_=skew;
        } else {memset(reference,0,Block*sizeof(*reference));++missedReference_;}
        captureHead_=(captureHead_+1)&(EofBlocks-1);--captureCount_;reader_=nullptr;
        portEXIT_CRITICAL(&lock_);
        if(discardRx_) {--discardRx_;memset(mic,0,Block*sizeof(*mic));}
        return true;
      }
    }
    if(expired) {reader_=nullptr;portEXIT_CRITICAL(&lock_);return false;}
    reader_=self;
    portEXIT_CRITICAL(&lock_);
    ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(5)+1);
  }
}

bool BoardAudio::enableCapture(bool enable) {
  if (receiving_==enable) return true;
  esp_err_t result=enable ? i2s_channel_enable(rx_) : i2s_channel_disable(rx_);
  if (result!=ESP_OK) return false;
  receiving_=enable;
  portENTER_CRITICAL(&lock_);
  captureHead_=captureCount_=0;paired_=false;
  portEXIT_CRITICAL(&lock_);
  discardRx_=DmaBlocks;
  return true;
}

bool BoardAudio::writable() {
  portENTER_CRITICAL(&lock_);
  bool ok=queued_<StageBlocks && !flushBlocks_;
  portEXIT_CRITICAL(&lock_);
  return ok;
}
void BoardAudio::enqueue(const int16_t *mono,size_t count) {
  if (!count || count>Block) return;
  portENTER_CRITICAL(&lock_);
  auto &block=staged_[(head_+queued_)%StageBlocks];
  memcpy(block.pcm,mono,count*sizeof(int16_t));
  block.count=count;
  ++queued_;
  const bool enablePa=speakerOn_;
  portEXIT_CRITICAL(&lock_);
  if(enablePa) setAmplifier(true);
}
void BoardAudio::enableSpeaker(bool enable) {
  portENTER_CRITICAL(&lock_);
  speakerOn_=enable;
  if(!enable) audibleStarted_=false;
  bool pending=queued_>0;
  for (const auto &slot:slots_) if(slot.count) pending=true;
  portEXIT_CRITICAL(&lock_);
  setAmplifier(enable && pending);
}
BoardAudio::OutputState BoardAudio::outputState() {
  portENTER_CRITICAL(&lock_);
  OutputState state{speakerOn_,audibleStarted_ ? replyTurn_ : 0,audibleStarted_ ? replyGeneration_ : 0};
  portEXIT_CRITICAL(&lock_);
  return state;
}
void BoardAudio::flush() {
  setAmplifier(false);
  portENTER_CRITICAL(&lock_);
  queued_=played_=0; flushBlocks_=DmaBlocks;
  gate_.clear();
  replyTurn_=replyGeneration_=0;
  audibleStarted_=false;
  for (auto &slot:slots_) { slot.count=0; slot.audible=false; }
  portEXIT_CRITICAL(&lock_);
}
void BoardAudio::beginReply(uint32_t turn,uint32_t generation) {
  portENTER_CRITICAL(&lock_);
  replyTurn_=turn;
  replyGeneration_=generation;
  audibleStarted_=false;
  gate_.begin(nextStartBlocks_);
  missedReference_=droppedReference_=droppedCapture_=pairedBlocks_=maxEofSkewUs_=0;
  portEXIT_CRITICAL(&lock_);
}
void BoardAudio::endReplyInput() {
  portENTER_CRITICAL(&lock_);
  gate_.endInput();
  portEXIT_CRITICAL(&lock_);
}
BoardAudio::PlaybackStats BoardAudio::playbackStats() {
  portENTER_CRITICAL(&lock_);
  PlaybackStats stats{gate_.stats(),missedReference_,droppedReference_,droppedCapture_,pairedBlocks_,maxEofSkewUs_};
  portEXIT_CRITICAL(&lock_);
  return stats;
}
void BoardAudio::learnReplyTiming(uint32_t maxRxGapMs) {
  portENTER_CRITICAL(&lock_);
  nextStartBlocks_=PlayoutGate::nextStart(nextStartBlocks_,gate_.stats(),maxRxGapMs);
  portEXIT_CRITICAL(&lock_);
}
uint32_t BoardAudio::played() {
  portENTER_CRITICAL(&lock_);
  uint32_t value=played_;
  portEXIT_CRITICAL(&lock_);
  return value;
}
bool BoardAudio::drained() {
  portENTER_CRITICAL(&lock_);
  bool empty=!queued_ && !flushBlocks_;
  for (auto &slot:slots_) empty=empty && !slot.count;
  portEXIT_CRITICAL(&lock_);
  return empty;
}
bool BoardAudio::buttonPressed(uint16_t buttonAdc,uint16_t idleAdc) {
  if (VOICESTARTER_PTT_GPIO>=0) return !digitalRead(VOICESTARTER_PTT_GPIO);
  if (boardProfile.adcKey<0 || buttonAdc==idleAdc) return false;
  // Calibrate the chosen ADC-ladder key on each board via the serial console.
  int delta=abs(int(buttonAdc)-int(idleAdc));
  return abs(int(analogRead(boardProfile.adcKey))-int(buttonAdc))<max(8,delta/5);
}
