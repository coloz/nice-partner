// Bind the SDK's voice-note client to the same authenticated Home Link session
// that registered this device. The SDK owns the radios, pairing and credentials.
#include "config_store.h"
#include "identity.h"
#include "muse_chat.h"
#include "muse_link.h"
#include "muse_state.h"
#include "noise_control.h"
#include "wifi_mgr.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"

const char *muse_chat_node_id(void) { return identity_node_id(); }
bool muse_wifi_connected(void) { return wifi_mgr_is_connected(); }
bool muse_link_hatch_linked(void) { return config_setup_complete() && config_is_provisioned(); }
bool muse_link_req_ready(void) { return noise_ctrl_is_connected(); }

int64_t muse_link_req_open(const char *verb, const char *path, const char *const *headers,
                           bool end_body, muse_link_req_cb cb, void *ctx) {
    return noise_ctrl_req_open(verb, path, headers, end_body, cb, ctx);
}
bool muse_link_req_send(int64_t id, const void *data, size_t len, bool end_body, int wait_ms) {
    return noise_ctrl_req_send(id, data, len, end_body, wait_ms);
}
void muse_link_req_cancel(int64_t id) { noise_ctrl_req_cancel(id); }
void muse_state_page(const char *text, int *cols, int *lines) {
    (void)text;
    *cols = 30;
    *lines = 2;
}

extern void nicepartner_sketch_task(void *arg);
extern void __real_noise_ctrl_init(const char *, const char *, noise_ctrl_status_cb);
void __wrap_noise_ctrl_init(const char *node, const char *name, noise_ctrl_status_cb status) {
    __real_noise_ctrl_init(node, name, status);
    // The SDK has initialized NVS, identity and its connection state here.
    muse_hatch_start();
    if (xTaskCreate(nicepartner_sketch_task, "nice-sketch", 8192, NULL, 4, NULL) != pdPASS)
        ESP_LOGE("nicepartner", "Could not start the voice sketch");
}
