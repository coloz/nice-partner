#pragma once

#include "NicePartner.h"
#if defined(XIAOZHI) || __has_include(<opus.h>)
#include <ArduinoJson.h>

namespace nicepartner {
namespace detail {

struct XiaozhiEndpoint {
  String host, path, authorization;
  uint16_t port = 443;
  uint8_t version = 1;
  bool parse(JsonObjectConst websocket);
};

struct XiaozhiProvisioning {
  String deviceId, clientId, serial;
  String code, challenge, error;
  XiaozhiEndpoint endpoint;
  bool needsActivation = false;

  bool identify();
  bool query();
  int activate();  // 200 = bound, 202 = pending. All other outcomes set error.

 private:
  int post(bool activation, const JsonDocument& body, String& response);
};

}  // namespace detail
}  // namespace nicepartner
#endif
