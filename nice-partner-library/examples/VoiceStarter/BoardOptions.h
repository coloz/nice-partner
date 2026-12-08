#pragma once

#define VOICESTARTER_BOARD_S31_KORVO_1 1
#define VOICESTARTER_BOARD_P4_FUNCTION_EV 2
#define VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV 3
#define VOICESTARTER_BOARD_S3_KORVO_2 4
#define VOICESTARTER_BOARD_S3_LCD_EV 5
#define VOICESTARTER_BOARD_S3_LCD_EV_R16 6

// Select a preset here or in the build flags. For a custom board, include your
// own header before VoiceStarterApp.h (see the VoiceStarterCustom example).
// #define VOICESTARTER_BOARD VOICESTARTER_BOARD_S3_KORVO_2
#ifndef VOICESTARTER_BOARD
#if CONFIG_IDF_TARGET_ESP32S31
#define VOICESTARTER_BOARD VOICESTARTER_BOARD_S31_KORVO_1
#elif CONFIG_IDF_TARGET_ESP32P4
#define VOICESTARTER_BOARD VOICESTARTER_BOARD_P4_FUNCTION_EV
#endif
#endif

// Optional active-low button between a verified free GPIO and GND.
#ifndef VOICESTARTER_PTT_GPIO
#define VOICESTARTER_PTT_GPIO -1
#endif

// S31 Korvo-1 ES8389 playback level in whole dB, relative to unity gain.
#ifndef VOICESTARTER_KORVO_DAC_DB
#define VOICESTARTER_KORVO_DAC_DB -8
#endif

// Empty selects the preset "Hi, ESP", or the model in an external partition.
#ifndef VOICESTARTER_WAKE_MODEL
#define VOICESTARTER_WAKE_MODEL ""
#endif

// For a custom WakeNet9 model uploaded with extras/pack_wake_model.py,
// set this to "model" and use the ESP SR 16M partition scheme.
#ifndef VOICESTARTER_MODEL_PARTITION
#define VOICESTARTER_MODEL_PARTITION ""
#endif

// The bundled acoustic frontend supports P4 and S31 only.
#ifndef VOICESTARTER_WITH_AFE
#define VOICESTARTER_WITH_AFE (CONFIG_IDF_TARGET_ESP32P4 || CONFIG_IDF_TARGET_ESP32S31)
#endif

// RMS floor in cleaned signed PCM16 for post-wake speech onset. The sketch
// also tracks the quiet-room noise floor. Tune only after checking mic gain.
#ifndef VOICESTARTER_QUERY_RMS
#define VOICESTARTER_QUERY_RMS 70
#endif

// Conservative broadband echo budget. On the Korvo desk a 440 Hz tone
// coupled at 0.114 while synthetic speech reached 0.43. Independent speech
// can also qualify through low lagged correlation and sufficient residual.
#ifndef VOICESTARTER_ECHO_RATIO
#define VOICESTARTER_ECHO_RATIO 0.55f
#endif

// Media-time reserve. Already-generated TTS can arrive much faster than
// realtime. Set 90 for lower startup latency on a consistently paced source.
#ifndef VOICESTARTER_STARTUP_MS
#define VOICESTARTER_STARTUP_MS 400
#endif

// Confirm barge-in with the regular AFE and raw near-end gate first. A fitted
// linear echo path can then preserve speech masked by nonlinear AEC.
#ifndef VOICESTARTER_LINEAR_BARGE
#define VOICESTARTER_LINEAR_BARGE 1
#endif
