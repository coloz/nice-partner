#include "NicePartnerAcoustic.h"
#include <Arduino.h>
#include <esp_arduino_version.h>

#if CONFIG_IDF_TARGET_ESP32S31 && ESP_ARDUINO_VERSION == ESP_ARDUINO_VERSION_VAL(4, 0, 0)
#include "esp32s31/sr/esp_afe_sr_models.h"
#define NICEPARTNER_HAS_AFE 1
#elif CONFIG_IDF_TARGET_ESP32P4 && __has_include(<esp_afe_sr_models.h>) && __GNUC__ >= 15
#include <esp_afe_sr_models.h>
#define NICEPARTNER_HAS_AFE 1
#endif

#if NICEPARTNER_HAS_AFE
#include <esp_heap_caps.h>
#include <esp_partition.h>
#include <new>
#include <string.h>

extern "C" const uint8_t nicepartner_hiesp[];

#if CONFIG_LIBC_NEWLIB && ESP_ARDUINO_VERSION == ESP_ARDUINO_VERSION_VAL(4, 0, 0) && \
    (CONFIG_IDF_TARGET_ESP32S31 || CONFIG_ESP32P4_SELECTS_REV_LESS_V3)
#define NICEPARTNER_NEEDS_DIAGNOSTIC_STREAM 1
#include <stdio.h>
#include <sys/reent.h>
// The vendor DSP objects refer to an ELF data symbol. Arduino's newlib
// provides a reentrant macro. Use its process-lifetime diagnostics stream.
FILE *nicePartnerDiagnosticStream asm("stderr") = nullptr;
#endif

namespace {

bool validModelPartition(const char *label) {
  const auto *part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, label);
  struct Header { uint32_t count; char model[32]; uint32_t files; } header;
  struct File { char name[32]; uint32_t offset, size; } file;
  if (!part || esp_partition_read(part, 0, &header, sizeof(header)) != ESP_OK ||
      header.count != 1 || !memchr(header.model, 0, sizeof(header.model)) ||
      strncmp(header.model, "wn9_", 4) || header.files < 3 || header.files > 64) return false;
  const size_t dataStart = sizeof(header) + header.files * sizeof(file);
  bool index = false, data = false, info = false;
  for (uint32_t i = 0; i < header.files; ++i) {
    const size_t offset = sizeof(header) + i * sizeof(file);
    if (esp_partition_read(part, offset, &file, sizeof(file)) != ESP_OK ||
        !memchr(file.name, 0, sizeof(file.name)) || file.offset < dataStart ||
        file.offset >= part->size || !file.size || file.size > part->size - file.offset) return false;
    index |= strcmp(file.name, "wn9_index") == 0;
    data |= strcmp(file.name, "wn9_data") == 0;
    info |= strcmp(file.name, "_MODEL_INFO_") == 0;
  }
  return index && data && info;
}

}  // namespace

namespace nicepartner {

struct AcousticFrontend::State {
  srmodel_list_t *models = nullptr;
  const esp_afe_sr_iface_t *iface = nullptr;
  esp_afe_sr_data_t *afe = nullptr;
  int16_t *feed = nullptr;
  int chunk = 0, held = 0;
  uint32_t discardUntil = 0;
};

bool AcousticFrontend::begin(const char *wakeModel, const char *partitionLabel) {
  if (state_) return true;
  if (!psramFound() || get_static_srmodels()) return false;
#if NICEPARTNER_NEEDS_DIAGNOSTIC_STREAM
  nicePartnerDiagnosticStream = _REENT_STDERR(_GLOBAL_REENT);
  if (!nicePartnerDiagnosticStream) return false;
#endif
  const bool external = partitionLabel && *partitionLabel;
  if (external && !validModelPartition(partitionLabel)) return false;
  state_ = new (std::nothrow) State;
  if (!state_) return false;
  auto &s = *state_;
  s.models = external ? esp_srmodel_init(partitionLabel) : srmodel_load(nicepartner_hiesp);
  char *selected = s.models ? esp_srmodel_filter(s.models, ESP_WN_PREFIX, wakeModel && *wakeModel ? wakeModel : nullptr) : nullptr;
  auto *config = selected ? afe_config_init("MR", s.models, AFE_TYPE_FD, AFE_MODE_HIGH_PERF) : nullptr;
  if (config) {
    config->wakenet_init = true;
    config->wakenet_model_name = selected;
    config->aec_init = true;
    config->vad_init = true;
    config->vad_min_speech_ms = 96;
    config->vad_min_noise_ms = 350;
    config->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;
    s.iface = esp_afe_handle_from_config(config);
    s.afe = s.iface ? s.iface->create_from_config(config) : nullptr;
    afe_config_free(config);
  }
  if (s.afe) {
    s.chunk = s.iface->get_feed_chunksize(s.afe);
    if (s.chunk > 0 && s.iface->get_feed_channel_num(s.afe) == 2)
      s.feed = static_cast<int16_t *>(heap_caps_calloc(s.chunk * 2, sizeof(int16_t), MALLOC_CAP_8BIT));
  }
  if (!s.feed) { end(); return false; }
  return true;
}

void AcousticFrontend::end() {
  if (!state_) return;
  if (state_->afe) state_->iface->destroy(state_->afe);
  heap_caps_free(state_->feed);
  if (state_->models) esp_srmodel_deinit(state_->models);
  delete state_;
  state_ = nullptr;
}

void AcousticFrontend::reset() {
  if (!state_) return;
  state_->held = 0;
  state_->iface->reset_buffer(state_->afe);
  state_->discardUntil = millis() + 400;
}

void AcousticFrontend::push(const int16_t *mic, const int16_t *reference, size_t samples) {
  if (!state_ || !mic || !reference) return;
  auto &s = *state_;
  for (size_t i = 0; i < samples; ++i) {
    s.feed[s.held * 2] = mic[i];
    s.feed[s.held * 2 + 1] = reference[i];
    if (++s.held == s.chunk) { s.iface->feed(s.afe, s.feed); s.held = 0; }
  }
}

bool AcousticFrontend::fetch(SpeechFrame &frame) {
  if (!state_) return false;
  auto &s = *state_;
  auto *result = s.iface->fetch_with_delay(s.afe, 0);
  if (!result || result->ret_value != ESP_OK || result->data_size <= 0 || !result->data) return false;
  if (s.discardUntil && int32_t(millis() - s.discardUntil) < 0) return false;
  s.discardUntil = 0;
  frame.pcm = result->data;
  frame.count = result->data_size / sizeof(int16_t);
  frame.preRoll = result->vad_cache;
  frame.preCount = result->vad_cache_size / sizeof(int16_t);
  frame.wake = result->wakeup_state == WAKENET_DETECTED;
  frame.speech = result->vad_state == VAD_SPEECH;
  return true;
}
#else
namespace nicepartner {
bool AcousticFrontend::begin(const char *, const char *) { return false; }
void AcousticFrontend::end() {}
void AcousticFrontend::reset() {}
void AcousticFrontend::push(const int16_t *, const int16_t *, size_t) {}
bool AcousticFrontend::fetch(SpeechFrame &) { return false; }
#endif
AcousticFrontend::~AcousticFrontend() { end(); }
}  // namespace nicepartner
