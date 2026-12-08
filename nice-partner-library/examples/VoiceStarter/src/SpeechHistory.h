#pragma once
#include <esp_heap_caps.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

// Rolling AEC output before a verified new speaker. The logical sample
// clock identifies a recent sustained quiet boundary even across ring wrap.
class SpeechHistory {
public:
  static constexpr size_t Capacity=20480;  // 1.28 s at 16 kHz
  struct Slice { const int16_t *first,*second; size_t firstCount,secondCount; };

  bool begin() {
    if(pcm_==fallback_) {
      auto *buffer=static_cast<int16_t*>(heap_caps_malloc(Capacity*sizeof(int16_t),MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT));
      if(buffer) { pcm_=buffer; capacity_=Capacity; }
    }
    clear();
    return capacity_==Capacity;
  }
  void clear() {
    if(total_) memset(pcm_,0,(total_<capacity_ ? total_ : capacity_)*sizeof(int16_t));
    total_=head_=quiet_=trim_=0;
  }
  void push(const int16_t *pcm,size_t count,bool quiet,bool echo) {
    if(!count || !pcm) return;
    const size_t original=count;
    if(count>capacity_) { pcm+=count-capacity_;count=capacity_; }
    const size_t first=count<capacity_-head_ ? count : capacity_-head_;
    store(pcm_+head_,pcm,first,echo);
    store(pcm_,pcm+first,count-first,echo);
    head_=(head_+count)%capacity_;
    total_+=original;
    quiet_=quiet ? quiet_+original : 0;
    // The tail of a genuine silence is useful before a soft consonant.
    if(quiet_>=4096) trim_=total_-1536;
  }
  Slice recent(size_t limit) const {
    size_t count=total_-trim_;
    if(count>capacity_) count=capacity_;
    if(count>limit) count=limit;
    size_t start=(head_+capacity_-count)%capacity_;
    size_t first=count<capacity_-start ? count : capacity_-start;
    return {pcm_+start,pcm_,first,count-first};
  }
private:
  static void store(int16_t *dst,const int16_t *src,size_t count,bool echo) {
    if(!echo) memcpy(dst,src,count*sizeof(*dst));
    else for(size_t i=0;i<count;++i) dst[i]=src[i]/4;
  }
  int16_t fallback_[1536]{};
  int16_t *pcm_=fallback_;
  size_t capacity_=1536,total_=0,head_=0,quiet_=0,trim_=0;
};
