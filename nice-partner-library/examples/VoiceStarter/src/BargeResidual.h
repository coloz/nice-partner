#pragma once
#include <cmath>
#include <cstdint>
#include <cstring>
#include <cstddef>

// The caller owns the two bounded PCM rings. Only the actual DMA reference
// and simultaneous ADC samples train this filter, before a confirmed barge.
class BargeResidual {
public:
  static constexpr unsigned Ring=32768, Prefix=20480, ExtendedPrefix=24576, Taps=128, DmaBlock=80;

  void attach(int16_t *mic,int16_t *ref) { mic_=mic;ref_=ref;reset(); }
  void wipe() {
    if(ready()) {
      std::memset(mic_,0,Ring*sizeof(*mic_));
      std::memset(ref_,0,Ring*sizeof(*ref_));
    }
  }
  void reset() {
    total_=cursor_=0;
    active_=sealed_=false;
    std::memset(r_,0,sizeof(r_)); std::memset(p_,0,sizeof(p_));
    std::memset(input_,0,sizeof(input_));
    micPower_[0]=micPower_[1]=0;
    position_=0;
    confidence_=0;
    primed_=0;
    std::memset(onsetBins_,0,sizeof(onsetBins_));
    modelValid_=false;learnFar_=true;channel_=0;
    frozen_=instant_=0;anchors_=alternateWins_=0;bestFit_=0;
    due_=5120;
    voteMask_=echoMask_=supportMask_=lastNear_=lastEcho_=lastVoiced_=lastSupport_=inside_=0;
    quietRefSamples_=refSamples_=0; rawRefPower_=0;
    voiceWrite_=voiceCount_=0;voiceAccum_=farAccum_=0;
    std::memset(voice_,0,sizeof(voice_));
    std::memset(farVoice_,0,sizeof(farVoice_));
    predEnv_=refEnv_=0;
    sums_=Sums{};
    level=Level{};
  }
  bool ready() const { return mic_ && ref_; }
  bool active() const { return active_; }
  size_t available() const { return active_ ? readableEnd()-cursor_ : 0; }
  // Cancellation has silenced the PA before the new turn ends. Allow its
  // last ADC samples to drain even if no additional DMA callback will arrive.
  void seal() { sealed_=true; }
  float confidence() const { return confidence_; }
  float frozenQuality() const { return frozen_; }
  float instantaneousQuality() const { return instant_; }
  unsigned delaySamples() const { return channel_*DmaBlock; }
  size_t prefix() const { return primed_; }
  struct Level { float residual=0,predicted=0,correlation=0,pitch=0;unsigned votes=0;float farPitch=0; } level;
  bool independent() const { return !active_ && modelValid_ && lastNear_ && total_-lastNear_<=1536; }
  bool independentSpeech() const { return independent() && lastVoiced_ && total_-lastVoiced_<=1536; }
  bool coherentEcho() const { return !active_ && modelValid_ && lastEcho_ && total_-lastEcho_<=960 && !independent(); }
  bool supported() const { return !active_ && modelValid_ && lastSupport_ && total_-lastSupport_<=1536; }
  bool cleanGap() const { return quietRefSamples_>=2240; } // 140 ms of measured quiet reference
  bool canCheckPath() const { return ready() && total_>=5120 && r_[0]>=.25f; }
  void observe(const int16_t *mic,const int16_t *ref,size_t count) {
    if(!ready()) return;
    if(!active_ && total_>=due_) {
      fitPath();
      due_=total_+(modelValid_ && anchors_>=2 ? 12800 : 3840);
    }
    for(size_t i=0;i<count;++i) {
      const size_t ix=total_++ & (Ring-1);
      mic_[ix]=mic[i];
      ref_[ix]=ref[i];
      if(active_) continue;
      const int16_t previous=total_>DmaBlock ? mic_[(ix-DmaBlock)&(Ring-1)] : 0;
      const float r=ref[i]*(1.f/32768), m=mic[i]*(1.f/32768), delayed=previous*(1.f/32768);
      rawRefPower_+=float(ref[i])*ref[i];
      if(++refSamples_==320) {
        quietRefSamples_=rawRefPower_<320*70.f*70.f ? quietRefSamples_+320 : 0;
        rawRefPower_=0;refSamples_=0;
      }
      input_[position_]=input_[position_+Taps]=r;
      const float *history=input_+position_;
      float prediction=0;
      if(!modelValid_ || anchors_<2 || learnFar_) {
        for(unsigned k=0;k<Taps;++k) {
          r_[k]+=r*history[k];
          p_[0][k]+=m*history[k];
          p_[1][k]+=delayed*history[k];
        }
        micPower_[0]+=m*m;micPower_[1]+=delayed*delayed;
      }
      if(modelValid_) {
        for(unsigned k=0;k<Taps;++k) prediction+=model_[k]*history[k];
        observePrediction(channel_ ? previous : mic[i],channel_ ? mic[i] : previous,ref[i],prediction*32768);
      }
      position_=(position_-1)&(Taps-1);
    }
  }
  size_t capturePrefix() const {
    // Cache only observed, weakly correlated near-end evidence near the
    // ordinary boundary. It authorizes more past samples, never a new turn.
    const size_t bin=total_/640;
    for(size_t age=28;age<=38 && age<=bin;++age) {  // 1.12 to 1.52 seconds ago
      const size_t stamp=bin-age;
      if(onsetBins_[stamp&63]==stamp+1) return ExtendedPrefix;
    }
    return Prefix;
  }
  bool confirm(size_t limit=Prefix,float minConfidence=.22f) {
    if(!modelValid_) fitPath();
    confidence_=frozen_;
    // A near speaker can legitimately explain most of the current microphone
    // energy. Validate the path on earlier, independently observed far-only
    // blocks. The irreversible opening still requires the separate DTD gate.
    if(!modelValid_ || anchors_<2 || frozen_<minConfidence) return false;
    std::memcpy(coef_,model_,sizeof(coef_));
    const size_t end=readableEnd();
    primed_=end<limit ? end : limit;
    if(primed_>ExtendedPrefix) primed_=ExtendedPrefix;
    cursor_=end-primed_;
    position_=0;
    std::memset(input_,0,sizeof(input_));
    for(unsigned k=1;k<Taps;++k) {
      const size_t aligned=cursor_+delaySamples();
      if(k<=aligned) input_[k]=input_[k+Taps]=ref_[(aligned-k)&(Ring-1)];
    }
    recentRef_=Taps;
    active_=true;
    return true;
  }
private:
  size_t readableEnd() const { return sealed_ ? total_ : total_>delaySamples() ? total_-delaySamples() : 0; }
  void fitPath() {
    if(modelValid_ && anchors_>=2 && !learnFar_) return;
    float scores[2]={0,0};float candidate[Taps];
    for(unsigned route=0;route<2;++route) if(estimate(route)) {
      scores[route]=confidence_;
      if(route==0) std::memcpy(candidate,coef_,sizeof(candidate));
    }
    const unsigned winner=scores[1]>scores[0]+.025f ? 1u : 0u;
    bestFit_=scores[winner];
    if(bestFit_<.55f) return;
    if(modelValid_ && winner!=channel_ && bestFit_ < scores[channel_]+.10f) return;
    if(!modelValid_ || winner!=channel_) {
      anchors_=0;frozen_=0;inside_=lastNear_=lastEcho_=lastSupport_=lastVoiced_=0;
      voteMask_=echoMask_=supportMask_=0;sums_=Sums{};voiceWrite_=voiceCount_=0;voiceAccum_=farAccum_=0;
      std::memset(voice_,0,sizeof(voice_));
      std::memset(farVoice_,0,sizeof(farVoice_));
    }
    channel_=winner;
    std::memcpy(model_,winner ? coef_ : candidate,sizeof(model_));
    modelValid_=true;
  }
  bool estimate(unsigned route) {
    if(!ready() || active_ || total_<4800 || r_[0]<.25f || micPower_[route]<=0) return false;
    // Symmetric Toeplitz normal equations and ridge regularization. Both
    // autocorrelation and cross-correlation use every measured sample.
    const float scale=1.f/r_[0];
    for(unsigned k=0;k<Taps;++k) { corr_[k]=r_[k]*scale; rhs_[k]=p_[route][k]*scale; }
    corr_[0]+=.002f;
    float beta=corr_[0];
    coef_[0]=rhs_[0]/beta;
    for(unsigned n=1;n<Taps;++n) {
      float lag=corr_[n], predictor=0;
      for(unsigned j=1;j<n;++j) lag+=ar_[j]*corr_[n-j];
      const float reflection=-lag/beta;
      if(!std::isfinite(reflection) || std::fabs(reflection)>=.99995f) return false;
      for(unsigned j=1;j<=(n-1)/2;++j) {
        const float left=ar_[j],right=ar_[n-j];
        ar_[j]=left+reflection*right; ar_[n-j]=right+reflection*left;
      }
      if((n&1)==0) ar_[n/2]*=1.f+reflection;
      ar_[n]=reflection;
      beta*=1.f-reflection*reflection;
      if(beta<.00005f) return false;
      for(unsigned j=0;j<n;++j) predictor+=coef_[j]*corr_[n-j];
      const float innovation=(rhs_[n]-predictor)/beta;
      for(unsigned j=0;j<n;++j) coef_[j]+=innovation*ar_[n-j];
      coef_[n]=innovation;
    }
    float explained=0, pathNorm=0;
    for(unsigned k=0;k<Taps;++k) { explained+=coef_[k]*p_[route][k];pathNorm+=coef_[k]*coef_[k]; }
    confidence_=explained/micPower_[route];
    if(!(confidence_>=.22f && confidence_<=1.05f && pathNorm<4.f)) return false;
    return true;
  }
  struct Sums {
    float mic=0,ref=0,pred=0,mm=0,rr=0,pp=0,mp=0,other=0,oo=0,op=0;
  };
  static unsigned votes(unsigned mask) { return unsigned(__builtin_popcount(mask)); }
  float periodicity(unsigned &bestLag) const {
    // 40 ms of the prediction residual at 4 kHz. A second acoustic cue is
    // needed if the nonlinear AFE has masked the overlapping speaker's VAD.
    float m=0,mm=0;
    for(unsigned j=0;j<160;++j) { const float x=voice_[(voiceWrite_-1-j)&255]; m+=x;mm+=x*x; }
    mm-=m*m/160;
    if(mm<160*75*75) return 0;
    float best=0;
    for(unsigned lag=11;lag<=54;++lag) {
      float z=0,zz=0,xz=0;
      for(unsigned j=0;j<160;++j) {
        const unsigned at=voiceWrite_-1-j;
        const float y=voice_[(at-lag)&255];
        z+=y;zz+=y*y;xz+=voice_[at&255]*y;
      }
      zz-=z*z/160;
      if(zz>160*75*75) {
        float score=(xz-m*z/160)/std::sqrt(mm*zz);
        if(score>best) {best=score;bestLag=lag;}
      }
    }
    return best;
  }
  float farPeriodicity(unsigned lag) const {
    if(!lag) return 0;
    // A reverberant or distorted copy of a voiced speaker can survive a
    // linear FIR while retaining the speaker's changing fundamental.
    float best=0;
    for(unsigned back=0;back<=32;back+=16) for(unsigned k=lag-2;k<=lag+2;++k) {
      float m=0,z=0,mm=0,zz=0,mz=0;
      for(unsigned j=0;j<160;++j) {
        const unsigned at=voiceWrite_-1-back-j;
        const float x=farVoice_[at&255],y=farVoice_[(at-k)&255];
        m+=x;z+=y;mm+=x*x;zz+=y*y;mz+=x*y;
      }
      mm-=m*m/160;zz-=z*z/160;
      if(mm>=160*250.f*250.f && zz>=160*250.f*250.f)
        best=std::fmax(best,(mz-m*z/160)/std::sqrt(mm*zz));
    }
    return best;
  }
  void observePrediction(float mic,float alternative,float ref,float pred) {
    voiceAccum_+=mic-pred;
    farAccum_+=ref;
    if(++voiceCount_==4) {
      voice_[voiceWrite_]=voiceAccum_*.25f;farVoice_[voiceWrite_]=farAccum_*.25f;voiceWrite_=(voiceWrite_+1)&255;
      voiceAccum_=farAccum_=0;voiceCount_=0;
    }
    sums_.mic+=mic;sums_.ref+=ref;sums_.pred+=pred;
    sums_.mm+=mic*mic;sums_.rr+=ref*ref;sums_.pp+=pred*pred;sums_.mp+=mic*pred;
    sums_.other+=alternative;sums_.oo+=alternative*alternative;sums_.op+=alternative*pred;
    if(++inside_!=320) return;
    const auto &s=sums_;
    const float mm=std::fmax(0.f,(s.mm-s.mic*s.mic/320)/320);
    const float pp=std::fmax(0.f,(s.pp-s.pred*s.pred/320)/320);
    const float rr=std::fmax(0.f,(s.rr-s.ref*s.ref/320)/320);
    const float mp=(s.mp-s.mic*s.pred/320)/320;
    const float err=std::sqrt(std::fmax(0.f,mm+pp-2*mp)), p=std::sqrt(pp);
    const float corr=std::fabs(mp)/std::fmax(1.f,std::sqrt(pp*mm));
    instant_=1.f-err*err/std::fmax(1.f,mm);
    const float oo=std::fmax(0.f,(s.oo-s.other*s.other/320)/320);
    const float op=(s.op-s.other*s.pred/320)/320;
    const float alternativeQuality=1.f-std::fmax(0.f,oo+pp-2*op)/std::fmax(1.f,oo);
    const bool shifted=rr>500.f*500.f && alternativeQuality>.72f && alternativeQuality>instant_+.38f;
    alternateWins_=shifted ? alternateWins_+1 : 0;
    if(alternateWins_>=3) {
      channel_^=1u;anchors_=alternateWins_=0;frozen_=0;learnFar_=true;
      voteMask_=echoMask_=supportMask_=0;lastNear_=lastEcho_=lastVoiced_=lastSupport_=0;
      voiceWrite_=voiceCount_=0;voiceAccum_=farAccum_=0;std::memset(voice_,0,sizeof(voice_));
      std::memset(farVoice_,0,sizeof(farVoice_));
      std::memset(r_,0,sizeof(r_));std::memset(p_,0,sizeof(p_));micPower_[0]=micPower_[1]=0;
      due_=total_+5120;sums_=Sums{};inside_=0;level=Level{};return;
    }
    learnFar_=rr>350.f*350.f && corr>.77f && instant_>.55f;
    // These prospective windows have already arrived and were never used to
    // fit the coefficients that predicted them. Hold their quality across
    // independent speech and quiet-reference intervals.
    if(learnFar_) {
      if(anchors_==0) frozen_=instant_;
      else frozen_=.88f*frozen_+.12f*instant_;
      if(anchors_<255) ++anchors_;
    }
    predEnv_=std::fmax(p,predEnv_*.68f);
    refEnv_=std::fmax(std::sqrt(rr),refEnv_*.68f);
    const bool near=err>110 && err>.65f*predEnv_ && err>.035f*refEnv_ && corr<.48f;
    const bool support=err>95 && err>.45f*predEnv_ && err>.030f*refEnv_ && corr<.61f;
    const bool echo=p>70 && corr>.82f && err<std::fmax(105.f,.45f*p);
    voteMask_=((voteMask_<<1)|near)&31;
    supportMask_=((supportMask_<<1)|support)&31;
    echoMask_=((echoMask_<<1)|echo)&31;
    level={err,p,corr,0,votes(voteMask_),0};
    if(near && level.votes>=4) {
      lastNear_=total_;
      unsigned lag=0;
      level.pitch=periodicity(lag);
      if(level.pitch>=.57f) {
        level.farPitch=farPeriodicity(lag);
        if(level.farPitch<.78f) lastVoiced_=total_;
        else if(level.farPitch>.88f) lastVoiced_=0;
      }
    }
    if(echo && votes(echoMask_)>=4) lastEcho_=total_;
    if(support && votes(supportMask_)>=2) {
      lastSupport_=total_;
      const size_t bin=total_/640;
      onsetBins_[bin&63]=bin+1;
    }
    sums_=Sums{};
    inside_=0;
  }
public:
  size_t read(int16_t *out,size_t cap) {
    if(!active_ || available()>Ring-Taps) return 0;
    const size_t count=available()<cap ? available() : cap;
    for(size_t i=0;i<count;++i) {
      const size_t sampleIndex=cursor_++;
      const size_t ix=sampleIndex & (Ring-1);
      const size_t aligned=sampleIndex+delaySamples();
      const float ref=aligned<total_ ? ref_[aligned&(Ring-1)] : 0;
      input_[position_]=input_[position_+Taps]=ref;
      if(ref!=0) recentRef_=Taps;
      float sample=mic_[ix];
      if(recentRef_) {
        const float *history=input_+position_;
        float predicted=0;
        for(unsigned k=0;k<Taps;++k) predicted+=coef_[k]*history[k];
        sample-=predicted;
        --recentRef_;
      }
      position_=(position_-1)&(Taps-1);
      out[i]=int16_t(sample>32767 ? 32767 : sample<-32768 ? -32768 : sample);
    }
    return count;
  }
private:
  int16_t *mic_=nullptr,*ref_=nullptr;
  size_t total_=0,cursor_=0,primed_=0;
  size_t onsetBins_[64]{};
  unsigned position_=0,recentRef_=0;
  bool active_=false,sealed_=false;
  float confidence_=0,micPower_[2]{},frozen_=0,instant_=0,bestFit_=0;
  bool learnFar_=true;
  unsigned channel_=0,anchors_=0,alternateWins_=0;
  float r_[Taps]{},p_[2][Taps]{},corr_[Taps]{},rhs_[Taps]{},ar_[Taps]{},coef_[Taps]{};
  float input_[2*Taps]{};
  float model_[Taps]{},predEnv_=0,refEnv_=0;
  size_t due_=5120,lastNear_=0,lastEcho_=0,lastVoiced_=0,lastSupport_=0,quietRefSamples_=0;
  unsigned voteMask_=0,echoMask_=0,supportMask_=0,inside_=0;
  float rawRefPower_=0;
  unsigned refSamples_=0;
  Sums sums_{};
  bool modelValid_=false;
  unsigned voiceWrite_=0,voiceCount_=0;
  float voice_[256]{},farVoice_[256]{},voiceAccum_=0,farAccum_=0;
};
