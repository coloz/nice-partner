#pragma once
#include "../../BoardOptions.h"
#include <NicePartnerVoiceBoard.h>

#if defined(VOICESTARTER_CUSTOM_BOARD)
// The sketch supplied voice_starter::boardProfile before including the example.
#elif CONFIG_IDF_TARGET_ESP32S31 && VOICESTARTER_BOARD == VOICESTARTER_BOARD_S31_KORVO_1
#include "S31Korvo1.h"
#elif CONFIG_IDF_TARGET_ESP32P4 && (VOICESTARTER_BOARD == VOICESTARTER_BOARD_P4_FUNCTION_EV || \
                                  VOICESTARTER_BOARD == VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV)
#include "P4FunctionEv.h"
#elif CONFIG_IDF_TARGET_ESP32S3 && VOICESTARTER_BOARD == VOICESTARTER_BOARD_S3_KORVO_2
#include "S3Korvo2.h"
#elif CONFIG_IDF_TARGET_ESP32S3 && (VOICESTARTER_BOARD == VOICESTARTER_BOARD_S3_LCD_EV || \
                                  VOICESTARTER_BOARD == VOICESTARTER_BOARD_S3_LCD_EV_R16)
#include "S3LcdEv.h"
#else
#error "Select a matching VOICESTARTER_BOARD in BoardOptions.h, or include your custom board header first."
#endif
