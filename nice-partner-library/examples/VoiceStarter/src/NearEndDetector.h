#pragma once
#include "../BoardOptions.h"
#include <math.h>
#include <stddef.h>
#include <stdint.h>

// Raw microphone and DMA reference share a 16 kHz clock. A decaying
// far-end envelope covers room reflections and short gaps between syllables.
class NearEndDetector {
public:
  void observe(const int16_t *mic,const int16_t *ref,size_t count,uint32_t now) {
    for(size_t i=0;i<count;++i) {
      mic8_+=mic[i]; ref8_+=ref[i];
      if(++down_==8) {
        micHistory_[head_]=mic8_/8; refHistory_[head_]=ref8_/8;
        head_=(head_+1)&255;
        mic8_=ref8_=down_=0;
      }
      micPower_+=float(mic[i])*mic[i];
      refPower_+=float(ref[i])*ref[i];
      if(++samples_!=320) continue;
      const float micRms=sqrtf(micPower_/320);
      const float refRms=sqrtf(refPower_/320);
      samples_=0; micPower_=refPower_=0;
      farEnvelope_=fmaxf(refRms,farEnvelope_*0.82f);
      micLevels_[levelHead_]=micRms; refLevels_[levelHead_]=refRms;
      levelHead_=(levelHead_+1)%6;
      if(levelCount_<6) ++levelCount_;
      quietRefWindows_=refRms<100 ? (quietRefWindows_<3 ? quietRefWindows_+1 : 3) : 0;
      if(refRms>70) { lastOutput_=now; outputSeen_=true; }
      const float floor=1.5f*float(VOICESTARTER_QUERY_RMS);
      bool near=micRms>=floor;
      const bool far=farEnvelope_>=2*floor;
      if(near && far) {
        const float corr=correlation();
        const float residual=corr<0 ? micRms : micRms*sqrtf(fmaxf(0.0f,1.0f-corr*corr));
        // The measured desk path returned up to 0.43 of broadband speech.
        // A weakly correlated *independent* source may interrupt below this
        // level. A coherent speaker copy must also leave enough residual.
        const bool independent=corr>=0 && corr<0.42f && !coherentEnvelope() &&
                               residual>fmaxf(floor,0.25f*farEnvelope_);
        // In a measured between-word gap the soft near-end syllable was
        // present after the actual reference ceased but before its envelope
        // settled. Require 60 ms of quiet DMA, low correlation and repeat votes.
        const bool quietGap=quietRefWindows_>=3 && corr<0.42f &&
                            micRms>fmaxf(2.0f*float(VOICESTARTER_QUERY_RMS),0.10f*farEnvelope_);
        near=independent || quietGap || (micRms>VOICESTARTER_ECHO_RATIO*farEnvelope_ &&
                             residual>fmaxf(floor,0.28f*farEnvelope_));
        if(!near && corr>=0.70f) { nearSeen_=possibleSeen_=false; farOnlyAt_=now; farOnlySeen_=true; }
      }
      if(!near) { nearWindows_=0; continue; }
      lastPossible_=now; possibleSeen_=true; farOnlySeen_=false;
      if(nearWindows_<3) ++nearWindows_;
      if(nearWindows_>=(far ? 3u : 2u)) { lastNear_=now; nearSeen_=true; }
    }
  }
  // AFE output arrives in chunks after the raw evidence that produced it.
  float microphoneRms() const { return levelCount_ ? micLevels_[(levelHead_+5)%6] : 0; }
  bool hasNearEnd(uint32_t now) const { return nearSeen_ && now-lastNear_<=120; }
  bool possibleNearEnd(uint32_t now) const { return possibleSeen_ && now-lastPossible_<=64; }
  bool recentCoherentEcho(uint32_t now) const { return farOnlySeen_ && now-farOnlyAt_<=64; }
  bool outputSettled(uint32_t now) const { return !outputSeen_ || now-lastOutput_>=80; }
  void forgetNearEnd() { nearSeen_=possibleSeen_=farOnlySeen_=false; nearWindows_=samples_=0; micPower_=refPower_=0; }

private:
  bool coherentEnvelope() const {
    if(levelCount_<5) return false;
    float m=0,r=0,mm=0,rr=0,mr=0;
    for(unsigned i=0;i<levelCount_;++i) {
      const float x=micLevels_[i],y=refLevels_[i];
      m+=x;r+=y;mm+=x*x;rr+=y*y;mr+=x*y;
    }
    const float mv=mm-m*m/levelCount_,rv=rr-r*r/levelCount_;
    if(mv<levelCount_*30*30 || rv<levelCount_*75*75) return false;
    return mr-m*r/levelCount_>0.88f*sqrtf(mv*rv);
  }
  float correlation() const {
    // Compare the preceding 40 ms at 2 kHz. Leave 16 ms look-behind so both
    // signs of DMA alignment jitter and room path delays up to 48 ms fit.
    float sum=0,energy=0;
    for(int n=0;n<80;++n) {
      float x=micHistory_[(int(head_)-32-n)&255];sum+=x;energy+=x*x;
    }
    const float micEnergy=energy-sum*sum/80.0f;
    if(micEnergy<80*30*30) return -1;
    float best=-1;
    for(int lag=-30;lag<=96;++lag) {
      float refSum=0,refEnergy=0,dot=0;
      for(int n=0;n<80;++n) {
        const int pos=int(head_)-32-n;
        float y=refHistory_[(pos-lag)&255];
        refSum+=y;refEnergy+=y*y;dot+=float(micHistory_[pos&255])*y;
      }
      refEnergy-=refSum*refSum/80.0f;
      if(refEnergy<80*100*100) continue;
      const float cov=dot-sum*refSum/80.0f;
      best=fmaxf(best,fabsf(cov)/sqrtf(micEnergy*refEnergy));
    }
    return best;
  }
  int16_t micHistory_[256]{},refHistory_[256]{};
  int mic8_=0,ref8_=0,down_=0;
  unsigned head_=0;
  float micPower_=0,refPower_=0,farEnvelope_=0;
  float micLevels_[6]{},refLevels_[6]{};
  unsigned levelHead_=0,levelCount_=0,quietRefWindows_=0;
  unsigned samples_=0,nearWindows_=0;
  uint32_t lastNear_=0,lastOutput_=0;
  uint32_t lastPossible_=0,farOnlyAt_=0;
  bool nearSeen_=false,outputSeen_=false,possibleSeen_=false,farOnlySeen_=false;
};
