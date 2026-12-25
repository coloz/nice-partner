# VoiceStarter

连接 Meta Muse Gadgets 时，在草图中定义 `MUSE`，用带官方 SDK 的工程构建。Muse 的串口和 Wi-Fi 由配对服务管理，按键和字幕示例见 [VoiceStarterMuse](../VoiceStarterMuse/VoiceStarterMuse.ino)。[Muse 构建和配对说明](../../extras/muse/README.md)

同一份 Arduino 草图连接局域网内的 Nice Partner 服务，支持按住说话、松开提交、播报中按键打断和回连。启用 ESP-SR 后可用本地唤醒、语音自动判停、插话和短时追问。板级初始化和音频前端均在示例目录。

带屏幕或其他交互部件的草图可在主 `.ino` 中包含一次 `<NicePartnerVoiceStarterExample.h>`，复用本示例的音频任务、配网、串口命令与 NVS 配置。在 `setup()` 调用 `voice_starter::begin(callback, context)`，在 `loop()` 调用 `voice_starter::poll()` 分发事件。`voice_starter::post(Command)` 将按钮操作送入音频任务。队列满时返回 `false`，界面可以提示重试。

字幕事件提供角色、当前轮次、代次和 `final` 标志。界面应以同一角色的新文字替换临时字幕。`status().playingTurn` 在首个扬声器 DMA 块完成后标明实际开始播报的轮次，`PlaybackFinished` 表示本地已消费完该轮全部音频。`SpeakerOff` 关闭功放，设备继续收取字幕并按媒体时钟消费回复，`SpeakerOn` 可在当前轮恢复声音。麦克风隐私开关使用 `Mute` 和 `Unmute`。

## 准备

接入小智官方服务时，可打开 [VoiceStarterXiaozhi](../VoiceStarterXiaozhi/VoiceStarterXiaozhi.ino)，或在当前草图首行定义 `XIAOZHI`。按下表选板，联网后在小智控制台输入串口显示的激活码。[官方服务配置与认证](../../README.md#小智官方服务)

安装 NicePartner Arduino 库及其依赖，接 USB 数据线和板卡支持的扬声器。在 Arduino IDE 选择对应芯片的 **Dev Module**，并在 `BoardOptions.h` 取消注释 `VOICESTARTER_BOARD`，将值改为下表常量。Arduino 板型决定芯片、Flash 和 PSRAM，`VOICESTARTER_BOARD` 决定实际板级接线，两者必须匹配。启动时串口会打印所选板名。原有 S31 和 P4 草图未设置该选项时，继续使用原有板型。S3 不自动猜测板型。

| 开发板 | `VOICESTARTER_BOARD` | 音频与联网 |
| --- | --- | --- |
| ESP32-S31-Korvo-1 V1.1 | `VOICESTARTER_BOARD_S31_KORVO_1`（S31 默认） | ES8389、Wi-Fi，支持 GPIO42 板载分压键 |
| ESP32-P4-Function-EV-Board v1.5.2 | `VOICESTARTER_BOARD_P4_FUNCTION_EV`（P4 默认） | ES8311、RJ45 DHCP |
| ESP32-P4X-C5-Function-EV-Board | `VOICESTARTER_BOARD_P4X_C5_FUNCTION_EV` | ES8311、RJ45 DHCP；未启用 C5 无线协处理器 |
| ESP32-S3-Korvo-2 | `VOICESTARTER_BOARD_S3_KORVO_2` | ES7210 收音、ES8311 播放，Wi-Fi |
| ESP32-S3-LCD-EV-Board | `VOICESTARTER_BOARD_S3_LCD_EV`（其他模块）或 `VOICESTARTER_BOARD_S3_LCD_EV_R16`（N16R16V） | ES7210 收音、ES8311 播放，Wi-Fi；两个预设的 I²C 接线不同 |

Flash 和 PSRAM 按实板模组选择。P4X-C5 选择 v3.00 或更新硅修订、16 MB Flash、启用 PSRAM；S31 及 P4 的免按键前端使用项目对应的 Arduino-ESP32 4.0.0 构建。两款 S3 的示例使用按键或串口对话，不包含唤醒、AEC 或自动判停。这里的板级支持指语音与联网；`VoiceStarterDisplay` 的屏幕与触控仍只适配 S31 Korvo-1。

## 配置局域网连接

使用 P4 或上述 S3 预设时，还需安装 [ESP32 ES8311 源码 ZIP](https://github.com/coloz/esp32_es8311/archive/86e186ab011bdcfee9153679c8fbc210334ddb2d.zip)（Arduino IDE「添加 ZIP 库」）。S31 不需要该驱动。

1. 在相邻的 `nice-partner-service` 目录执行 `npm ci` 和 `npm start`。打开终端显示的管理台，使用状态目录中的 `admin-password.txt` 登录，新建设备并保存设备 ID 和一次性显示的访问令牌。初次试音可选择诊断模式。添加供应商 API Key 后，在设备设置中选择该密钥或密钥池，即可进行真实语音对话。
2. 烧录草图并打开 115200 波特率的串口监视器，结束符选换行。逐行输入下列命令。把地址、设备凭证和证书内容换成部署生成的值，证书要包含完整的首尾行，`id` 必须与管理台的设备 ID 完全一致。

   ```text
   host 192.168.1.20
   port 8443
   id starter
   token <管理台为本设备生成的令牌>
   ca
   -----BEGIN CERTIFICATE-----
   <服务端状态目录中 ca.pem 的完整 Base64 内容>
   -----END CERTIFICATE-----
   END
   ```

3. Wi-Fi 板型另输入 `ssid 网络名称` 和 `pass 网络密码`，以太网板型插入网线。有本地时间服务器时输入 `ntp 时间服务器地址`。设备配置保存在 NVS 中。草图串口不会回显凭证，PC 串口软件可能保留自己发送的历史。
4. 输入 `reboot`。看到 `Connected and ready` 后输入 `status` 查看状态。完全离线且没有 NTP 的局域网，在重启后输入 `time Unix秒数` 设置当前时间，设备将自动重试 TLS。

## 第一次对话

- `tone` 播放半秒测试音，`loopback` 在 RAM 录半秒后播放并清除录音。两项都可以在配置服务器之前使用。
- S31 Korvo-1 左右声道的 DAC 默认设为 −8 dB，比原先的 −18 dB 提高 10 dB。可在 `BoardOptions.h` 用 `VOICESTARTER_KORVO_DAC_DB` 设定 −95 至 0 的整数 dB 值，重新编译后用 `tone` 试听。
- 输入 `press` 开始讲话，`release` 提交。Fixture 返回固定的诊断语音。换到 Live 服务后用相同步骤问一个真实的问题。播报中再次 `press` 会撤销旧轮并开启新录音。
- S31 板载按键需要先学习 ADC。放开时输入 `keyidle`，按住所选按键时输入 `keyheld`，然后 `reboot`。串口会打印两次读数，读数应有明显差异。外接按键可在 BoardOptions.h 设置为低电平有效。
- `cancel` 取消当前轮次，`mute` 关闭待唤醒检测与语音上传并终止当前对话，`unmute` 重新允许用户触发。断网后自动重连，当前轮次会一并取消。

## 免按键对话

1. `BoardOptions.h` 默认只在 P4、S31 启用 `VOICESTARTER_WITH_AFE`。P4 使用 Arduino 板包内的前端，S31 使用 NicePartner 针对 Arduino-ESP32 4.0.0 打包的 ESP-SR 2.6.2 前端。默认模型随程序上传。需要精简按键固件时把此选项改为 0。
2. 首次配置并重启后，默认进入连续对话模式。说 “Hi, ESP”，接着提问，说完后自动提交。播报或等待时可直接插话，播放结束后 8 秒内可直接追问。输入 `wake` 改为每轮唤醒，输入 `ptt` 改为按键，输入 `continuous` 恢复连续对话。草图在 NVS 保存模式并在下次启动时恢复。
3. 麦克风和扬声器使用相同 I²S 时钟。连续模式下，草图对齐曾经播放的参考采样与麦克风信号，检查两者的相关性、未被回声解释的能量及 AEC 后的连续语音，再用缓存的起始音节开启插话。播完后要检测到回声衰减和静音，才接受新的追问。Korvo-1 桌面测试的 440 Hz 耦合比约为 0.114，宽频人声回声的线性增益达到 0.43。默认宽频回声预算 `VOICESTARTER_ECHO_RATIO=0.55f`，低相关的独立语音可以在较低能量下通过。换外壳、摆位或音量后需重新验证。自动判停在 AFE 标记静音后再保留 192 ms，期间重新识别到语音会继续同一轮。手动松开按键仍直接提交。

连续模式在云端思考期间先确认 128 ms 的新静音。之后有持续 192 ms 的近端人声时，用户可以更正上一句。扬声器开始实际播放后，插话恢复较短的两帧确认。等待回复或播完后追问时，设备从 AFE 后单声道缓存中回溯最多 544 ms。按最近一段连续静音裁剪，并保留 96 ms 的软起音余量。选用原有 AFE 播报插话路径时，可回溯最多 1.28 秒。近端尚未确认且与播放参考高度相关的强残余回声先衰减 12 dB。取消、静音或完成回溯会清空缓存。参考已连续近静音 60 ms 时，在衰减尾部也可识别独立人声。

连续播报时，`VOICESTARTER_LINEAR_BARGE=1` 另用 128 KiB PSRAM 保留板麦与实际 DMA 播放参考。收发 DMA 每完成一块都记录帧序号和时间。设备用最接近的完成时间锁定共同采样轴，此后按硬件帧序号匹配板麦与真实扬声器参考。设备会对比两种 DMA 相位，并自动选用 0 或 5 ms 的对齐延迟。软件用已到达的采样估计 128 抽头的回声路径，再用此后的远端单声道播放片段检验预测质量。说话人重叠时保留此前可信的路径，每 20 ms 检查剩余近端能量和语音周期，并与实际扬声器语音的基频进行对照。最近五窗至少四窗支持独立声源且有语音证据时，可以保护被 AFE 抑制的插话。设备在取消旧回复前复核此前远端检验的质量。对实际播放参考持续近静音 140 ms 的时段，保留原始麦和 AFE 同时确认 192 ms 人声的复核路径。

一旦确认插话，设备立即取消旧回复，通常回溯 1.28 秒的板麦输入。若 1.12–1.52 秒前已观测到与扬声器相关性较弱的近端起音，则使用同一物理环形缓冲向前扩至 1.536 秒。确认时的回声路径用于消除前滚中的扬声器声音。每次最多处理 320 个采样，随后实时采样接续上传。实际输出停止后，若物理麦克风仍有独立语音，设备继续收音。如果 AFE 的语音标志滞留，只有在实播参考已静音、原始麦和 AFE 输出持续同时近静音 640 ms 时才自动收尾。正常的 AFE 收尾继续使用 192 ms。8 秒追问窗口先取得 128 ms 新静音，若语音标志尚未复位，使用 256 ms 物理双静音重新布防。后续要求约 160 ms 连续近端语音并回放前滚，以保留短追问的首词。输入 `residualstats` 可查看确认时拟合程度、前滚采样数、设备最长计算耗时和复核拒绝次数。将 `VOICESTARTER_LINEAR_BARGE` 设为 `0` 可选用原有 AFE 处理路径。首次唤醒、手动按键和云端等待期间的采样沿用各自的处理规则。
示例传输 20 ms 的媒体帧，设备接收环容量为 640 ms，通过握手允许服务器提前发送最多 480 ms 的回复。扬声器默认积累 400 ms 采样，媒体已生成时可突发接收并立即交给 DMA。收到回复结尾的短句可立即起播。如果已有首包但上游生成很慢，默认等待约 420 ms 后可用至少 45 ms 的采样起播。仍不足 45 ms 时等待更多数据或结束帧。可在 `BoardOptions.h` 把 `VOICESTARTER_STARTUP_MS` 改为 90，优先较短的首音等待。发生确切 DMA 欠载后，下轮依据实测最长包间隔和缺音时长提高目标，并在稳定后逐步恢复设定值。播放中恢复的目标储量上限为 400 ms。取消会清空软件队列和 DMA 计数并关闭功放，无需等待缓冲播完。

完整播完后，串口输出一行 `Playback metrics`。用 `audio_ms` 与首末媒体包间的 `rx_span_ms` 比较实际到达速率，`rx_max_gap_ms` 给出最长包间隔。`underruns` 只统计恢复了后续音频的 DMA 欠载。`empty_ms` 统计无采样可用的时长，`refill_ms` 统计重新积累储量的时长，`longest_gap_ms` 包含两者。原始 PCM 的静音内容正常计为已播放采样。`ref_miss` 和 `ref_drop` 是采集侧扬声器参考的缺块和覆盖次数，供回声消除排查。

### 用 Arduino CLI 编译和上传

在 NicePartner 库根目录运行，端口按实板替换。P4 的 ES8311 库已安装在 Arduino 库目录时可以省去对应的 `--library` 参数。早期 P4 芯片在板型参数末尾增加 `,ChipVariant=prev3`。

```powershell
$s31 = "esp32:esp32:esp32s31:FlashSize=16M,PartitionScheme=huge_app"
arduino-cli compile -b $s31 --library . --build-path build-s31 examples/VoiceStarter
arduino-cli upload -p COM5 -b $s31 --build-path build-s31 examples/VoiceStarter

$p4 = "esp32:esp32:esp32p4:FlashSize=16M,PSRAM=enabled,PartitionScheme=huge_app"
arduino-cli compile -b $p4 --library . --library E:\esp32_es8311 --build-path build-p4 examples/VoiceStarter
arduino-cli upload -p COM6 -b $p4 --build-path build-p4 examples/VoiceStarter
```

如已在 IDE 安装 ES8311，CLI 可省略 `--library` 的驱动路径。下例使用编译参数选板，无需改源文件；更换板型时替换 `VOICESTARTER_BOARD` 的值和 FQBN（P4X-C5 用上例 `$p4`，指定 `ChipVariant=postv3`）。S3 可使用 Arduino-ESP32 3.3.12。Flash、PSRAM 按实板调整。

```powershell
$s3 = "esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,PartitionScheme=huge_app"
arduino-cli compile -b $s3 --library . --library E:\esp32_es8311 `
  --build-property "compiler.cpp.extra_flags=-DVOICESTARTER_BOARD=VOICESTARTER_BOARD_S3_KORVO_2" `
  --build-path build-s3 .\examples\VoiceStarter
arduino-cli upload -p COM7 -b $s3 --build-path build-s3 .\examples\VoiceStarter
```

### 接入自定义开发板

1. 在 Arduino IDE 打开 [VoiceStarterCustom](../VoiceStarterCustom/VoiceStarterCustom.ino) 并另存一份。模板以带原生 Wi-Fi 的 ESP32-S3 为例；按原理图修改 [MyVoiceBoard.h](../VoiceStarterCustom/MyVoiceBoard.h) 的 I²S 引脚后再上传。`micSlot` 为左槽 `0` 或右槽 `1`。可用 `ampGpio`、`ampActiveHigh` 设置功放引脚和极性；没有功放使能引脚就留为 `-1`。
2. 如接入已有草图，复制 `MyVoiceBoard.h` 到草图目录，在 `.ino` 中先包含它，再包含 `<NicePartnerVoiceStarterExample.h>`。自定义配置优先，不必修改库内部代码。
3. 若需要配置 codec，在 `startCodec` 中初始化 I²C 和 codec；此时 I²S 时钟已经运行。若功放接扩展器，填写 `prepareAmp` 和 `setAmp`，不要同时设 `ampGpio`。`startNetwork` 可用示例 Wi-Fi 实现或换成自己的联网函数；如果草图在外部负责联网，可以不填。
4. 编译、烧录，先检查串口板名和初始化日志，依次运行 `tone` 和 `loopback` 验证播放与收音，再连接网关，用 `press` / `release` 验证完整对话。

板级接口见 [NicePartnerVoiceBoard.h](../../src/NicePartnerVoiceBoard.h)。引脚和回调都在板级配置中，公用音频任务要求 **16 kHz / 16-bit / 双槽 Philips I²S**，麦克风和扬声器必须共享 BCLK、WS。PDM、TDM 或独立收发时钟不能只通过换引脚接入；这类硬件可以自行采集、播放并直接调用 NicePartner PCM API。

### 换成自己的唤醒词

提供兼容的已训练 WakeNet9 目录（例如 `wn9_myword`），包含 `_MODEL_INFO_`、`wn9_data` 和 `wn9_index`。在 `BoardOptions.h` 将 `VOICESTARTER_MODEL_PARTITION` 改为 `"model"`，将 `VOICESTARTER_WAKE_MODEL` 改为 `"wn9_myword"`。将目标板的分区改成 `esp_sr_16`，编译、打包并上传。下例为 S31，P4 使用前一节的 P4 板型及驱动库参数。

```powershell
$s31 = "esp32:esp32:esp32s31:FlashSize=16M,PartitionScheme=esp_sr_16"
arduino-cli compile -b $s31 --library . --build-path build-custom examples/VoiceStarter
python extras/pack_wake_model.py build-custom/srmodels.bin --model-dir E:\models\wn9_myword
arduino-cli upload -p COM5 -b $s31 --build-path build-custom examples/VoiceStarter
```

打包器校验上游 ESP-SR 2.6.2 打包工具，离线时可传 `--source 乐鑫ESP-SR源码目录`。Arduino 上传命令根据所选板型将镜像写入偏移 `0xC10000`、容量 `0x3E0000` 的模型分区。

## 参考资料

- S31 音频引脚、时钟和双工槽位取自乐鑫的板级资料。[S31 BSP](https://github.com/espressif/esp-bsp/tree/master/bsp/esp32_s31_korvo_1)
- S31 的固定采样率 ES8389 寄存器取自乐鑫的 codec 驱动，许可见本目录 ES8389-LICENSE.txt。[ES8389 驱动](https://github.com/espressif/esp-audio-dev/tree/main/esp_codec_dev/device/es8389)
- P4 的 ES8311、以太网和扬声器接口见开发板文档。[P4 Function EV](https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32p4/esp32-p4-function-ev-board/user_guide.html)
- 新板型引脚参考：[P4X-C5 板级配置](https://github.com/espressif/esp-board-manager/tree/main/esp_boards/esp32_p4x_c5_function_ev) · [S3 Korvo-2 BSP](https://github.com/espressif/esp-bsp/tree/master/bsp/esp32_s3_korvo_2) · [S3 LCD EV BSP](https://github.com/espressif/esp-bsp/tree/master/bsp/esp32_s3_lcd_ev_board)
- AFE 通道约定及模型打包见官方开发手册。[ESP-SR AFE](https://docs.espressif.com/projects/esp-sr/en/latest/esp32p4/audio_front_end/README.html) · [模型分区](https://docs.espressif.com/projects/esp-sr/en/latest/esp32p4/flash_model/README.html)

唤醒后的提问同时参考当前物理麦克风与 AFE。用户先唤醒再说时，设备辨认新的静音至人声转换。连续说出唤醒词和问题时，设备缓存起音并确认持续人声。只说唤醒词后保持安静，设备在五秒后结束本次等待。
