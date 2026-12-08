#include <stdint.h>

// Arduino-ESP32 4.0.0 uses GCC 15's binary-resource directive. The separate
// object lets the linker discard the preset entirely for transport-only apps.
#if defined(__has_embed)
#if __has_embed("wn9_hiesp.bin")
const uint8_t nicepartner_hiesp[] __attribute__((aligned(16))) = {
#embed "wn9_hiesp.bin"
};
#endif
#endif
