// ESP32-S3 DevKitC-1 + INMP441. Build with extras/muse so the official
// pairing and VM session run on this ESP32 alongside the sketch.
#ifndef MUSE
#define MUSE
#endif
#include <NicePartner.h>
#include <driver/gpio.h>
#include <driver/i2s_std.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <cstdio>

using namespace nicepartner;
static NicePartner partner;
static i2s_chan_handle_t mic;
static TurnHandle turn;
static constexpr gpio_num_t talkButton = GPIO_NUM_7;

static void onVoiceEvent(const Event& event, void*) {
  switch (event.type) {
    case EventType::PairingRequired: printf("Pair this device in the Muse app.\n"); break;
    case EventType::Connected: printf("Muse ready. Hold the talk button to speak.\n"); break;
    case EventType::Disconnected: printf("Muse disconnected.\n"); break;
    case EventType::Transcript: printf("%s: %s\n", event.role.c_str(), event.text.c_str()); break;
    case EventType::ReplyEnded: partner.reportPlayback(event.turn, event.generation, 0, true); break;
    case EventType::Error: printf("Muse error: %s\n", event.text.c_str()); break;
    default: break;
  }
}

void setup() {
  gpio_config_t button{};
  button.pin_bit_mask = 1ULL << talkButton;
  button.mode = GPIO_MODE_INPUT;
  button.pull_up_en = GPIO_PULLUP_ENABLE;
  ESP_ERROR_CHECK(gpio_config(&button));
  i2s_chan_config_t channel = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  ESP_ERROR_CHECK(i2s_new_channel(&channel, nullptr, &mic));
  i2s_std_config_t config{};
  config.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(16000);
  config.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO);
  config.slot_cfg.slot_mask = I2S_STD_SLOT_LEFT;
  config.gpio_cfg.mclk = I2S_GPIO_UNUSED;
  config.gpio_cfg.bclk = GPIO_NUM_4;
  config.gpio_cfg.ws = GPIO_NUM_5;
  config.gpio_cfg.dout = I2S_GPIO_UNUSED;
  config.gpio_cfg.din = GPIO_NUM_6;
  ESP_ERROR_CHECK(i2s_channel_init_std_mode(mic, &config));
  ESP_ERROR_CHECK(i2s_channel_enable(mic));
  partner.onEvent(onVoiceEvent);
  Config cfg;
  cfg.captureBufferMs = 400;
  if (!partner.begin(cfg)) printf("Could not start NicePartner.\n");
}

void loop() {
  static bool held = false;
  static unsigned differing = 0;
  // Drain DMA even while idle, so a press starts with current microphone data.
  int32_t raw[160];
  int16_t pcm[160];
  size_t bytes = 0;
  const esp_err_t result = i2s_channel_read(mic, raw, sizeof(raw), &bytes, 30);
  const bool pressed = gpio_get_level(talkButton) == 0;
  differing = pressed == held ? 0 : differing + 1;
  if (differing >= 2) {
    held = pressed;
    differing = 0;
    if (held) {
      const auto previous = partner.getSnapshot();
      if (previous.state == State::Waiting) partner.cancelTurn(previous.turn);
      turn = partner.startTurn();
    }
    else if (turn) { partner.endTurn(turn); turn = {}; }
  }
  if (result == ESP_OK && turn) {
    const size_t samples = bytes / sizeof(raw[0]);
    for (size_t i = 0; i < samples; ++i) pcm[i] = int16_t(raw[i] >> 16);
    partner.writePcm(turn, pcm, samples);
  }
  partner.poll();
}
