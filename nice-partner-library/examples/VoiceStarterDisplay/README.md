# VoiceStarterDisplay · 同频语音工作台

这是将 AI_Dark 和 AI_Light 的 800 × 480 触屏界面接入 NicePartner 的 Arduino 示例。首页可直接开始对话。设备的识别结果、助手回答和扬声器状态来自同一轮语音会话。

| AI_Dark 深色 | AI_Light 浅色 |
| --- | --- |
| ![深色工作台首页](preview/home.png) | ![浅色工作台首页](preview/home-light.png) |

[查看设置页的主题开关](preview/settings-light.png) · [查看带示例字幕的回答页](preview/answer.png)

## 硬件和安装

适用 **ESP32-S31-Korvo-1 V1.1**，搭配 AI_Dark 使用的 ST7262 RGB 屏、GT1151 触控和板载 ES8389 音频。屏幕使用 Korvo 板级预设。触控与音频编解码器共享 GPIO 0/1 上的 I²C 总线。P4 的板级音频示例见 [VoiceStarter](../VoiceStarter/README.md)。

1. 安装 Arduino-ESP32 **4.0.0**、**ArduinoJson 7**、**WebSockets 2.6.1 或以上**和 NicePartner 库。在 Arduino IDE 的「文件 → 示例 → NicePartner」打开 **VoiceStarterDisplay**。示例自带对应版本的 NICE_GFX 运行库和界面资源。
2. 选择 **ESP32-S31**、**16 MB Flash** 和 **Custom** 分区。草图目录里的 `partitions.csv` 提供一个 6 MiB 应用槽，内置屏幕资源和唤醒模型。语音配置沿用 `voice-starter` NVS。由 AI_Dark 的双应用分区迁移时，新应用槽使用原第二应用槽的空间，原 FAT 卷位于 `0x610000`。已有数据的板子应先备份，并保持「上传前擦除全部 Flash」关闭。
3. 在 PC 上启动 Nice Partner 服务。首次配网、设备 ID、令牌、CA 和时间设置使用同一套 115200 串口命令。已经配置好的板子在保留 NVS 时会沿用现有连接信息。[完整接入步骤](../VoiceStarter/README.md#配置局域网连接)
4. 启动后，首页右上角显示连接状态。看到「服务在线」即可点「开始说话」。串口还会输出屏幕尺寸、触控初始化结果、首帧提交和页面切换，方便区分显示、触控、音频及网络问题。

从 NicePartner 库根目录也可使用 Arduino CLI 编译。

```powershell
arduino-cli compile --fqbn esp32:esp32:esp32s31:FlashSize=16M,PartitionScheme=custom,CDCOnBoot=default --library . examples/VoiceStarterDisplay
```

## 屏幕上的一次对话

| 操作 | 屏幕反馈 |
| --- | --- |
| 在首页点「开始说话」，或触发已启用的本地唤醒 | 进入聆听页。识别结果到达时显示本轮文字。 |
| 点「完成并提交」，或等待免按键模式自动判停 | 进入回答页等待服务器，收到文字后显示助手回答。 |
| 设备开始播放回复 | 进入「正在播报」，显示助手字幕。点「打断并追问」开启下一轮，点「停止播报」结束当前播报。 |
| 播放完成 | 回到回答页。可切换「查看问题／查看回答」、翻阅长回答，或点「继续问」。 |
| 在设置中关闭扬声器 | 设备继续显示字幕；重新开启后可在当前轮恢复出声。 |
| 在「设置」切换浅色或深色配色 | 页面、底栏、图形和首页图片一起换色。设备保留当前页面、返回路径和对话，重启后沿用上次选择。首次启动使用深色。 |

日程、任务、专注等页面保留 AI_Dark 提供的示例数据，可作为二次开发入口。模型密钥、角色提示词和音色沿用 Nice Partner 服务端的设备设置。

串口输入 `theme light` 或 `theme dark` 也可切换配色。输入 `theme` 查看当前主题、页面、已提交的帧数和面板扫描计数。这组命令与触屏开关共用同一项偏好，既可在桌面调试，也可在暂未连接触控时使用。

## 修改界面

用 Nice GFX Studio 打开[深色 Designer 工程](data/project.gfx.json)或[浅色 Designer 工程](data/project-light.gfx.json)预览。要同时更新两个配色，在深色源工程中修改共享布局或控件，保留语音页面与设置开关的事件绑定名。运行下面的命令可重新生成浅色工程、页面 HTML/CSS 和 Arduino 使用的双主题 `ui.h`。若 Nice GFX 工作区位于其他磁盘，替换命令中的两个路径。

```powershell
node tools/generate-themes.mjs E:/nice_gfx/nice_gfx_service/packages/html-ui/src/index.js E:/nice_gfx/nice_gfx_studio/public
```

两套主题共用字体、控件和布局。首页使用各自原设计的丝带图片。UI 事件、轮次检查、字幕分页和主题偏好集中在 [DisplayApp.h](DisplayApp.h)。音频任务与无屏示例共享 [VoiceStarterApp.h](../VoiceStarter/VoiceStarterApp.h)。
