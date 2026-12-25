# 用 Meta Muse Gadgets 连接 NicePartner

[VoiceStarterMuse](../../examples/VoiceStarterMuse/VoiceStarterMuse.ino) 演示如何按住录音、松开提交，在串口读取识别结果和 Muse 的回复。设备直连自己的 Muse VM，配对后可独立工作。示例使用官方的语音留言接口，回复以字幕分页交付。实时语音通话是 Muse 的另一项实验功能。[官方 ESP32 说明](https://github.com/facebookincubator/muse-gadget-sdk/blob/69256cc992fa80d1f9b7148e7718c1809f9af60f/esp32/README.md)

## 接线

示例预设为 **ESP32-S3-DevKitC-1 v1.1 N8R8**，搭配 INMP441 数字麦克风。两者共地，麦克风接 3.3 V，L/R 接地选择左声道。SCK 接 GPIO4，WS 接 GPIO5，SD 接 GPIO6。另接一个常开按键在 GPIO7 与 GND 之间作为讲话键。板载 BOOT 键用于确认配对。

## 构建

1. 按官方说明安装并激活 **ESP-IDF v6.0.3** 的 ESP32-S3 工具链。取得官方 Gadget SDK，并切换到本工程对接的提交。

   ```sh
   git clone https://github.com/facebookincubator/muse-gadget-sdk.git
   git -C muse-gadget-sdk checkout 69256cc992fa80d1f9b7148e7718c1809f9af60f
   ```

2. 在本目录的 ESP-IDF 终端中，将 SDK 的绝对路径传给构建命令。将 `PORT` 换为板子的串口。

   ```sh
   idf.py -DMUSE_GADGET_SDK=/absolute/path/to/muse-gadget-sdk build
   idf.py -p PORT flash monitor
   ```

   本工程把官方配对、凭证管理、Noise 会话和 NicePartner 草图链接进同一个固件。通用 Arduino 板包需要这套额外的 SDK。若已有与 ESP-IDF v6.0.3 兼容的 Arduino-ESP32 组件，可在独立构建目录使用自己的草图。草图需定义 `setup()` 和 `loop()`。

   ```sh
   idf.py -B build-arduino -DMUSE_GADGET_SDK=/absolute/path/to/muse-gadget-sdk -DNICEPARTNER_ARDUINO_DIR=/absolute/path/to/arduino-esp32 -DNICEPARTNER_SKETCH=/absolute/path/to/sketch.ino build
   ```

   复用 VoiceStarter 时，把 `VOICESTARTER_PTT_GPIO` 设为板上的讲话键引脚，或从界面发送 `Command::Press` 和 `Command::Release`。串口交给 Muse SDK 处理配对。ESP32-S3 的组件构建已使用本项目采用的 Arduino-ESP32 4.0.0 验证。[已验证的 Arduino-ESP32 源码版本](https://github.com/coloz/arduino-esp32/tree/e6f8732638fd647ce9362505d86969fd3bb1d3b7)

   移植到其他板时，通过 `IDF_TARGET` 和 `NICEPARTNER_BOARD_DEFAULTS` 选择对应芯片和 Link 板级配置，用 `NICEPARTNER_SKETCH` 指定匹配该板的采音与按键代码。板型自带独立分区表时，配置中使用该表的绝对路径。此工程由 NicePartner 独占语音输入，SDK 负责配对和联网。

## 首次配对、重连和讲话

1. 登录 Muse Gadgets 获取个人 SDK token。在设备串口单独输入一行 `>sdk_token=mgst_...`，把占位符换为自己的值。设备会回复 `@sdk_token ok`，将 token 存入 NVS 并重启。[官方 SDK token 页面](https://gadgets.muse.ai/settings/sdk-tokens)
2. 在手机 Muse App 的 **Settings → Devices** 打开 **Developer mode**，选择 **Add Device**，按提示选择设备和 Wi-Fi，出现确认提示后短按板载 BOOT。手机在加密配对过程中为这台设备签发凭证。
3. 串口出现 `Muse ready` 后，按住 GPIO7 讲话，松开提交。`user` 是识别字幕，`assistant` 是回复字幕。后续开机时，官方 SDK 会复用设备身份、续期凭证并重连。更换绑定账号或吊销原 SDK token 后，可按官方流程重新配对。[官方设备设置](https://github.com/facebookincubator/muse-gadget-sdk/blob/69256cc992fa80d1f9b7148e7718c1809f9af60f/esp32/README.md)

## 接入自己的应用

```cpp
#define MUSE
#include <NicePartner.h>

nicepartner::NicePartner partner;
```

用 `partner.begin({})` 启动客户端。收到 `PairingRequired` 时提示用户打开 Muse App。`getSnapshot().ready` 为真后调用 `startTurn()`，送入 16 kHz 单声道 PCM16，再用同一个句柄调用 `endTurn()` 或 `cancelTurn()`。主循环调用 `poll()` 交付事件。收到 `ReplyEnded` 时可用该事件的轮次和代次调用 `reportPlayback(turn, generation, 0, true)` 完成文字回复。一个设备会话只允许一个客户端消费语音事件。

设备身份、Wi-Fi 和 VM 选择由官方 SDK 管理。工程启用了设备密钥认证。要求 VM 远程证明的部署还需按官方产品集成接口提供证明验证组件。验证失败时设备会拒绝该会话。[官方设备认证与证明接口](https://github.com/facebookincubator/muse-gadget-sdk/blob/69256cc992fa80d1f9b7148e7718c1809f9af60f/esp32/docs/product-integration.md)
