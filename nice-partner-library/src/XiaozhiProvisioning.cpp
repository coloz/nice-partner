#include "XiaozhiProvisioning.h"
#if defined(XIAOZHI) || __has_include(<opus.h>)
#include <Preferences.h>
#include <esp_crt_bundle.h>
#include <esp_efuse.h>
#include <esp_efuse_table.h>
#include <esp_http_client.h>
#include <esp_mac.h>
#include <esp_random.h>
#include <soc/soc_caps.h>
#if SOC_HMAC_SUPPORTED
#include <esp_hmac.h>
#endif

namespace nicepartner {
namespace detail {
namespace {
constexpr char kOta[] = "https://api.tenclass.net/xiaozhi/ota/";
constexpr char kActivate[] = "https://api.tenclass.net/xiaozhi/ota/activate";
constexpr char kVersion[] = "0.2.3";
constexpr size_t kResponseLimit = 16384;

struct ResponseBuffer {
  String& body;
  bool failed = false;
};

esp_err_t collect(esp_http_client_event_t* event) {
  if (event->event_id != HTTP_EVENT_ON_DATA || !event->data_len) return ESP_OK;
  auto& buffer = *static_cast<ResponseBuffer*>(event->user_data);
  if (buffer.failed || event->data_len < 0 || size_t(event->data_len) > kResponseLimit - buffer.body.length() ||
      !buffer.body.concat(static_cast<const char*>(event->data), event->data_len)) {
    buffer.failed = true; return ESP_FAIL;
  }
  return ESP_OK;
}

String hexBytes(const uint8_t* bytes, size_t count) {
  static const char digits[] = "0123456789abcdef";
  String result;
  if (!result.reserve(2 * count)) return result;
  for (size_t i = 0; i < count; ++i) {
    result += digits[bytes[i] >> 4];
    result += digits[bytes[i] & 15];
  }
  return result;
}

bool safeString(JsonString value, size_t limit) {
  if (value.isNull() || value.size() > limit) return false;
  for (size_t i = 0; i < value.size(); ++i) {
    uint8_t ch = value.c_str()[i];
    if (ch < 32 || ch == 127) return false;
  }
  return true;
}
}  // namespace

bool XiaozhiEndpoint::parse(JsonObjectConst ws) {
  JsonString address = ws["url"].as<JsonString>();
  if (!safeString(address, 2048)) return false;
  String url = address.c_str();
  if (!url.startsWith("wss://") || url.indexOf(' ') >= 0 || url.indexOf('#') >= 0 ||
      url.indexOf('\\') >= 0) return false;
  int split = url.indexOf('/', 6);
  int query = url.indexOf('?', 6);
  if (query >= 0 && (split < 0 || query < split)) split = query;
  if (split < 0) split = url.length();
  String authority = url.substring(6, split);
  path = url.substring(split);
  if (!path.startsWith("/")) path = "/" + path;
  int colon = authority.indexOf(':');
  host = authority.substring(0, colon < 0 ? authority.length() : size_t(colon));
  if (!host.length() || host.length() > 253) return false;
  for (size_t i = 0; i < host.length(); ++i) {
    char ch = host[i];
    if (!isalnum(static_cast<unsigned char>(ch)) && ch != '-' && ch != '.') return false;
  }
  port = 443;
  if (colon >= 0) {
    String number = authority.substring(colon + 1);
    if (!number.length() || number.length() > 5) return false;
    for (size_t i = 0; i < number.length(); ++i) if (!isDigit(number[i])) return false;
    long n = number.toInt();
    if (n < 1 || n > 65535) return false;
    port = uint16_t(n);
  }
  if (!ws["version"].isUnbound() && !ws["version"].is<uint8_t>()) return false;
  version = ws["version"] | 1;
  if (version < 1 || version > 3) return false;
  authorization = "";
  if (!ws["token"].isUnbound()) {
    JsonString token = ws["token"].as<JsonString>();
    if (!safeString(token, 4096)) return false;
    if (token.size()) {
      if (!strchr(token.c_str(), ' ')) authorization = "Bearer ";
      if (!authorization.concat(token.c_str(), token.size())) return false;
    }
  }
  return true;
}

bool XiaozhiProvisioning::identify() {
  uint8_t mac[6];
#if CONFIG_IDF_TARGET_ESP32P4
  const auto iface = ESP_MAC_ETH;
#else
  const auto iface = ESP_MAC_WIFI_STA;
#endif
  if (esp_read_mac(mac, iface) != ESP_OK) { error = "Cannot read device MAC"; return false; }
  char macText[18];
  snprintf(macText, sizeof(macText), "%02x:%02x:%02x:%02x:%02x:%02x",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  deviceId = macText;
  Preferences prefs;
  if (!prefs.begin("board", false)) { error = "Cannot open device identity in NVS"; return false; }
  clientId = prefs.getString("uuid");
  if (clientId.isEmpty()) {
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    bytes[6] = (bytes[6] & 15) | 0x40;
    bytes[8] = (bytes[8] & 63) | 0x80;
    String hex = hexBytes(bytes, sizeof(bytes));
    clientId = hex.substring(0, 8) + "-" + hex.substring(8, 12) + "-" + hex.substring(12, 16) +
               "-" + hex.substring(16, 20) + "-" + hex.substring(20);
    if (clientId.length() != 36 || prefs.putString("uuid", clientId) != 36) {
      error = "Cannot persist XiaoZhi Client-Id"; return false;
    }
  }
  if (clientId.length() != 36 || deviceId.length() != 17) { error = "Invalid XiaoZhi identity"; return false; }
  for (size_t i = 0; i < 36; ++i) {
    bool dash = i == 8 || i == 13 || i == 18 || i == 23;
    if (dash ? clientId[i] != '-' : !isxdigit(static_cast<unsigned char>(clientId[i]))) {
      error = "Invalid XiaoZhi Client-Id in NVS"; return false;
    }
  }
#ifdef ESP_EFUSE_BLOCK_USR_DATA
  uint8_t data[32];
  if (esp_efuse_read_field_blob(ESP_EFUSE_USER_DATA, data, sizeof(data) * 8) != ESP_OK) {
    error = "Cannot read activation identity from eFuse"; return false;
  }
  // USER_DATA may instead contain binary board metadata. Only a padded, printable
  // non-blank serial has the meaning assigned by the official firmware.
  size_t end = 0;
  bool nonBlank = false;
  while (end < sizeof(data) && data[end] >= 32 && data[end] <= 126) {
    if (data[end] != ' ') nonBlank = true;
    ++end;
  }
  size_t pad = end;
  while (pad < sizeof(data) && data[pad] == 0) ++pad;
  if (nonBlank && pad == sizeof(data)) serial = String(reinterpret_cast<char*>(data), end);
#endif
  return true;
}

int XiaozhiProvisioning::post(bool activation, const JsonDocument& body, String& response) {
  String payload;
  if (body.overflowed() || !payload.reserve(measureJson(body)) || !serializeJson(body, payload)) {
    error = "Cannot build XiaoZhi request"; return -1;
  }
  esp_http_client_config_t cfg{};
  cfg.url = activation ? kActivate : kOta;
  cfg.method = HTTP_METHOD_POST;
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  cfg.timeout_ms = activation ? 35000 : 10000;
  cfg.disable_auto_redirect = true;
  cfg.event_handler = collect;
  ResponseBuffer buffer{response};
  cfg.user_data = &buffer;
  cfg.user_agent = "nice-partner/0.2.3";
  auto http = esp_http_client_init(&cfg);
  if (!http) { error = "Cannot initialize XiaoZhi HTTPS"; return -1; }
  if (esp_http_client_set_header(http, "Content-Type", "application/json") != ESP_OK ||
      esp_http_client_set_header(http, "Accept-Language", "zh-CN") != ESP_OK ||
      esp_http_client_set_header(http, "Device-Id", deviceId.c_str()) != ESP_OK ||
      esp_http_client_set_header(http, "Client-Id", clientId.c_str()) != ESP_OK ||
      esp_http_client_set_header(http, "Activation-Version", serial.isEmpty() ? "1" : "2") != ESP_OK ||
      (serial.length() && esp_http_client_set_header(http, "Serial-Number", serial.c_str()) != ESP_OK) ||
      esp_http_client_set_post_field(http, payload.c_str(), payload.length()) != ESP_OK) {
    esp_http_client_cleanup(http);
    error = "Cannot configure XiaoZhi HTTPS request"; return -1;
  }
  esp_err_t result = esp_http_client_perform(http);
  if (buffer.failed) result = ESP_ERR_INVALID_SIZE;
  int status = result == ESP_OK ? esp_http_client_get_status_code(http) : -1;
  esp_http_client_cleanup(http);
  if (status != 200 && !(activation && status == 202)) {
    error = activation ? "XiaoZhi activation: " : "XiaoZhi provisioning: ";
    error += result == ESP_OK ? String("HTTP ") + status : String(esp_err_to_name(result));
  }
  return status;
}

bool XiaozhiProvisioning::query() {
  JsonDocument doc;
  doc["version"] = 2;
  doc["language"] = "zh-CN";
  doc["mac_address"] = deviceId;
  doc["uuid"] = clientId;
  doc["chip_model_name"] = CONFIG_IDF_TARGET;
  doc["flash_size"] = ESP.getFlashChipSize();
  doc["application"]["name"] = "nice-partner";
  doc["application"]["version"] = kVersion;
  doc["application"]["idf_version"] = ESP.getSdkVersion();
  doc["board"]["type"] = "nice-partner";
  doc["board"]["name"] = ARDUINO_BOARD;
  String response;
  if (post(false, doc, response) != 200) return false;
  if (deserializeJson(doc, response) || !doc.is<JsonObject>()) {
    error = "Invalid XiaoZhi provisioning response"; return false;
  }
  needsActivation = !doc["activation"].isNull();
  if (needsActivation) {
    auto activation = doc["activation"];
    code = activation["code"] | "";
    challenge = activation["challenge"] | "";
    if (code.isEmpty() && challenge.isEmpty()) { error = "Invalid activation response"; return false; }
  } else if (!endpoint.parse(doc["websocket"].as<JsonObjectConst>())) {
    error = "Missing or invalid XiaoZhi WSS configuration"; return false;
  }
  return true;
}

int XiaozhiProvisioning::activate() {
  JsonDocument doc;
  doc.to<JsonObject>();
  if (serial.length()) {
#if SOC_HMAC_SUPPORTED
    uint8_t digest[32];
    if (esp_hmac_calculate(HMAC_KEY0, reinterpret_cast<const uint8_t*>(challenge.c_str()),
                           challenge.length(), digest) != ESP_OK) {
      error = "Activation proof failed: check the provisioned eFuse HMAC key"; return -1;
    }
    doc["algorithm"] = "hmac-sha256";
    doc["serial_number"] = serial;
    doc["challenge"] = challenge;
    String hmac = hexBytes(digest, sizeof(digest));
    if (hmac.length() != 64) { error = "Cannot encode activation proof"; return -1; }
    doc["hmac"] = hmac;
#else
    error = "Hardware HMAC unavailable for activation v2"; return -1;
#endif
  }
  String response;
  return post(true, doc, response);
}
}  // namespace detail
}  // namespace nicepartner
#endif
