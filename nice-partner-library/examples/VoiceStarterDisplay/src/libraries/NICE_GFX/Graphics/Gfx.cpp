// NICE_GFX graphics implementation. See LICENSE-Bodmer.txt for contributor notices.

#include <algorithm>

#include "Gfx.h"
#include "Clip.h"
#include "Raster.h"

// Portable integer formatting, including LONG_MIN. No core-specific ltoa().
static char *niceGfxLongToString(long value, char *buffer, int base)
{
  if (buffer == nullptr || base < 2 || base > 36) return buffer;

  const bool negative = value < 0 && base == 10;
  unsigned long magnitude = negative
                              ? 0UL - static_cast<unsigned long>(value)
                              : static_cast<unsigned long>(value);
  char *cursor = buffer;
  do {
    const unsigned long digit = magnitude % static_cast<unsigned long>(base);
    *cursor++ = static_cast<char>(digit < 10 ? '0' + digit
                                             : 'a' + (digit - 10));
    magnitude /= static_cast<unsigned long>(base);
  } while (magnitude != 0);
  if (negative) *cursor++ = '-';
  *cursor = '\0';

  for (char *left = buffer, *right = cursor - 1; left < right;
       ++left, --right) {
    const char temp = *left;
    *left = *right;
    *right = temp;
  }
  return buffer;
}

#include "Display.inc.h"
#include "Touch.inc.h"

#include "Transactions.inc.h"
#include "Viewport.inc.h"
#include "Device.inc.h"
#include "Images.inc.h"
#include "Icons.inc.h"
#include "Shapes.inc.h"
#include "Monospace.inc.h"
#include "TextLayout.inc.h"
#include "PixelStream.inc.h"
#include "Antialias.inc.h"
#include "Color.inc.h"
#include "TextRender.inc.h"
#include "Diagnostics.inc.h"
