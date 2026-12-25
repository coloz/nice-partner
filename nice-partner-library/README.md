# NicePartner Arduino 语音库

NicePartner 将应用采集的 **16 kHz 单声道 PCM16** 流式发送给局域网语音服务，并把回复的 PCM、字幕、轮次状态交回应用。默认路径是带 CA 验证的 `wss://<host>:8443/v1/device/connect`。可选的 `NicePartnerAcoustic.h` 提供本地 WakeNet、回声消除、语音活动检测和语音起点缓存。草图负责按键、I²S、功放以及是否接受插话，界面可使用 nice_gfx 或其他 Arduino 库。

## 安装与连接

### Meta Muse Gadgets 官方服务

在首次包含 `NicePartner.h` 前定义 `MUSE`，即可把 `startTurn()`、`writePcm()` 和 `endTurn()` 接到 Muse 官方语音留言。设备通过 Wi-Fi 直连配对账号的 Muse，识别结果和回复文字通过 `Transcript` 事件交付。首次配对使用个人 Gadget SDK token、Muse 手机 App 和板上按键。小智和 Muse 两个宏只能选一个。

Muse 模式依赖在同一块板上运行的 **Meta Muse Gadget SDK**。请用附带的 ESP-IDF 工程将草图和官方配对、传输组件一起编进固件。[VoiceStarterMuse 草图](examples/VoiceStarterMuse/VoiceStarterMuse.ino) · [接线、构建和配对步骤](extras/muse/README.md)

### 小智官方服务

在 Arduino 库管理器安装 **esp32_opus**（1.0.3 或以上）、**ArduinoJson** 和 **WebSockets**。打开 [VoiceStarterXiaozhi](examples/VoiceStarterXiaozhi/VoiceStarterXiaozhi.ino)，按 [VoiceStarter 板型说明](examples/VoiceStarter/README.md) 选板。Wi-Fi 板在 115200 波特率的串口输入 `ssid 网络名`、`pass 密码`、`reboot`。以太网板接入可访问互联网的网络。示例会通过 NTP 校时。

首次绑定时，串口会打印激活码，VoiceStarterDisplay 也会在连接状态栏显示它。登录[小智控制台](https://xiaozhi.me/)，添加设备并输入完整激活码。设备会自动查询绑定结果、获取 WebSocket 地址和令牌。看到 `Connected and ready` 后即可用 `press` 和 `release` 对话。

在已有草图中，把宏放在第一次包含 NicePartner 头文件之前。多文件工程也可统一传入编译参数 `-DXIAOZHI`。网络和系统时间就绪后，用默认配置启动即可。

```cpp
#define XIAOZHI
#include <NicePartner.h>

nicepartner::NicePartner voice;

bool connectVoice() {
  return voice.begin(nicepartner::Config{});
}
```

`EventType::ActivationRequired` 的 `text` 和 `getSnapshot().activationCode` 提供字符串形式的激活码，保留前导零。设备以 MAC 和保存在 NVS `board/uuid` 的 Client-Id 标识自己。普通开发板使用 v1 绑定流程；具有官方预置序列号的设备使用 v2，以 eFuse Key 0 对服务端 challenge 做 HMAC-SHA256 签名。HTTPS 和 WSS 均使用 ESP32 板包的受信任 CA。断线后会重新获取连接凭据。

应用仍读写 16 kHz 单声道 PCM16。小智模式以 60 ms Opus 帧上传，采集缓冲至少分配 120 ms，提交时给最后一个短帧补零。下行语音直接解码为 16 kHz PCM。激活和 WSS 握手完成后 `ready` 才为真。[官方激活协议](https://github.com/78/xiaozhi-esp32/blob/main/docs/ota.md) · [官方 WebSocket 协议](https://github.com/78/xiaozhi-esp32/blob/main/docs/websocket.md)

### 局域网 NicePartner 服务

在 Arduino IDE 安装 Espressif 的 ESP32 板包（S31 与 P4 的免按键前端使用 **4.0.0**；S3 按键语音可使用 **3.3.12**），以及库管理器中的 **WebSockets**（Markus Sattler，2.6.1 或以上）和 **ArduinoJson**（7 或以上）。从「项目 → 加载库 → 添加 ZIP 库」导入发布包 `NicePartner-0.2.3.zip`。从源码安装时，选用包含 `library.properties`、`src` 和 `examples` 的库目录。Arduino CLI 可直接传入 `--library <本目录>`。

在相邻的 `nice-partner-service` 目录运行 `npm ci` 和 `npm start`，用终端显示的地址打开 Web 管理台。管理员密码在启动日志给出的 `admin-password.txt` 文件（Windows 新安装默认为 `%LOCALAPPDATA%\NicePartner\data`）。新建设备，将独立访问令牌和 状态目录中的 `ca.pem` 配置到草图。在管理台添加 API Key，并为设备选择默认、固定密钥或密钥池。草图完成 Wi-Fi 或以太网连接、同步系统时间，配置与服务端证书 SAN 对应的主机名或 IP。调用 `begin()` 后，库将在后台 FreeRTOS 任务中持续维护连接。首次实际握手成功后 `getSnapshot().ready` 为真。配置中的字符串在 `begin()` 返回前完成复制。

```cpp
#include <NicePartner.h>
using namespace nicepartner;

NicePartner voice;

bool connectVoice(const char* host, const char* token, const char* caPem) {
  Config config;
  config.host = host;
  config.token = token;
  config.rootCa = caPem;
  config.deviceId = "desk-01";
  config.frameMs = 10;
  return voice.begin(config);
}
```

在 Arduino IDE 的示例菜单中，[VoiceStarter](examples/VoiceStarter/README.md) 提供 S31 Korvo-1、P4 Function EV、P4X-C5 Function EV、S3 Korvo-2 和 S3 LCD EV 的语音预设，也可以从模板添加自定义开发板。S3 预设为按键或串口对话；P4 与 S31 可选本地免按键前端。[VoiceStarterDisplay](examples/VoiceStarterDisplay/README.md) 的触屏工作台目前仅适配 S31 Korvo-1，可查看字幕、翻页、打断并继续提问。

## 轮次与音频

1. 控制任务调用 `startTurn()`，返回有效 `TurnHandle` 时即可开始提交本轮的采样，不必等服务器再次确认。
2. 麦克风任务分块调用 `writePcm(handle, samples, count)`。参数和返回值以单声道样本计数。库接收完整块或返回零。未提供足够缓冲空间时终止本轮并报告 `InputOverrun`，以免上传缺失的句子。默认采集缓冲上限为 30 ms，播放缓冲上限为 60 ms。每收到足够一个短帧就发送。免按键模式需按 AFE 前滚缓存加当前帧的样本数设置 `captureBufferMs`，容纳刚触发时的一次性输入。
3. 等麦克风任务交出最后样本，再调用 `endTurn(handle)`。网络任务排空已接收样本并发送实际末帧编号。短尾帧和零样本轮次都支持。
4. 单一播放任务用 `readPcm(out, capacity)` 非阻塞地取样本。每个结果带轮次和播放代次。提交硬件之前检查代次，并使硬件写入与复位命令在同一个音频任务上串行执行。DMA 和功放真正开始或排空后，调用 `reportPlayback(turn, generation, playedSamples, finished)`。计数是本轮从头累计的**实播样本数**，可以合并中间进度。最后一次正常播完报告要求已收到 `reply.end`，且硬件播完全部交付的样本。
5. `cancelTurn(handle)` 立即使旧代次失效，清理输入与输出队列，网络取消异步发送。应用随即唤醒播放任务，清空旧 DMA 并确认停声，再开启下一轮。若停声后仍有新的确切播放进度，可带原代次补交最后回执。断线后旧轮失效，新连接就绪后由用户重新触发。

应用从控制任务串行调用 `begin()`、`stop()`、轮次控制与 `poll()`。采集任务与播放任务可同时调用 PCM API。物理采录停止、输入静音和本地前滚缓存清理归应用协调。库的 `setInputMuted(true)` 阻止新轮和继续上传尚未提交的录音。语音打断用 `cancelTurn()` 并立即关停旧播放。`stop()` 用于退出服务，它会等待后台任务退出，连接无响应时退出耗时取决于 Arduino 网络栈的 TLS 握手超时。销毁库对象前先让各使用者停止调用它。

## 状态与诊断

`onEvent(callback, context)` 注册应用回调，在应用调用 `poll()` 时执行。事件标明轮次、序号和代次。`Transcript` 的 `role` 区分用户与助手，`final` 区分临时与最终字幕。回调保存字符串时自行复制。事件队列有上限，同一轮次、同一角色的连续临时字幕会合并。控制和音频任务可直接读取 `getSnapshot()` 或 `playbackGeneration()`，及时取消独立于界面刷新。

| 状态或错误 | 处理 |
| --- | --- |
| `Connecting` | 核对网关运行模式、地址端口、局域网连通性、设备时钟和 CA，检查令牌。库定时重连。 |
| `Listening` / `Waiting` | 正在采集或已请求提交。取消后等待用户开启下一轮。 |
| `Receiving` / `Completed` | 正在接收或已收齐回复。实际扬声器状态由应用回执说明。 |
| `InputOverrun` / `PlaybackOverrun` | 确认块大小、任务调度间隔和板级 DMA 时钟。播放队列满时，网络任务暂留当前帧，在应用读出 PCM 后继续，最长等待 80 ms。仍没有足够空间时会终止该轮，取消可随时唤醒等待中的任务。 |
| 服务端报告 `NoSpeech` | 重新试音，检查麦克风电平和所选输入声道。 |

网络任务验证会话、媒体类型、帧长、帧序与 PTS。协议 v1 支持 10 / 20 ms 二进制短帧、字幕、可取消的回复、实播进度、心跳和自动重连。板级 AEC 与唤醒模型可作为应用音频前端，检测到说话时复用本库的轮次接口。

若应用设置了足够的播放缓冲并支持提前排队，可在 `Config` 中设置 `playbackLeadMs`。默认值为 0，上限为 480 ms，同时须满足 `playbackLeadMs <= playbackBufferMs`。支持此项的服务端可在声明的预算内提前发包。回复期间 `Snapshot` 的 `replySamples`、`firstPcmMs`、`lastPcmMs`、`maxPcmGapMs` 描述板端实际收到的采样数、首末包时刻和最大包间隔。

需要回溯插话首词的应用可显式增大 `captureBufferMs`，最大 1600 ms。VoiceStarter 使用 1440 ms，以便在确认近端后分 40 ms 小块写入最多 1280 ms 的已清理语音，传输任务按协商的 20 ms 帧取出，实时采样接在同一轮之后。

## 本地免按键前端

P4 和 S31 都可在 Arduino IDE 或 CLI 使用可选的 `nicepartner::AcousticFrontend`。库内置 “Hi, ESP” 唤醒模型，应用只需传递同一时钟下的 16 kHz 单声道麦克风和扬声器参考采样。参考采样使用真正播放的 PCM，没有播放时填零。

```cpp
#include <NicePartnerAcoustic.h>

nicepartner::AcousticFrontend acoustic;

// 在 PSRAM 和音频硬件就绪后，从音频任务调用一次。
bool enableHandsFree() { return acoustic.begin(); }

void receiveAudio(const int16_t* mic, const int16_t* played, size_t samples) {
  acoustic.push(mic, played, samples);
  nicepartner::SpeechFrame frame;
  while (acoustic.fetch(frame)) {
    // frame.wake 和 frame.speech 驱动应用轮次状态。
    // frame.preRoll 是 VAD 起点缓存，frame.pcm 是已经过 AEC 的当前帧。
  }
}
```

每个设备使用一个实例，从同一音频任务串行调用。可在切换模式或静音时调用 `reset()`，停止时调用 `end()`。回调帧中的指针在下一次 fetch、reset 或 end 之前有效。用 `begin("wn9_myword", "model")` 选择烧录在独立分区的已训练自定义模型。完整轮次状态机、实播回执与插话处理见 [VoiceStarter](examples/VoiceStarter/README.md)。
