# Nice Partner

Nice Partner 是一套面向 ESP32-S31、ESP32-P4 和 ESP32-S3 的局域网语音助手。ESP32 负责采集和播放，电脑上的语音网关负责设备接入和调用语音模型，Agent 提供可选的个人长期记忆和工具扩展。

## 三个项目

| 项目 | 负责什么 | 怎么用 |
| --- | --- | --- |
| [nice-partner-library](nice-partner-library/README.md) | ESP32 端的 Arduino C++ 库：传输音频、接收字幕和语音回复、管理对话轮次；可选本地唤醒、回声消除和语音活动检测。 | 安装到 Arduino IDE，烧录示例，或在自己的草图中调用库接口。 |
| [nice-partner-service](nice-partner-service/README.md) | 运行在电脑上的 Node.js 网关：验证设备身份、管理用户和 API Key、调用上游模型；同时提供 HTTPS 管理台和用户控制台。 | 在电脑上启动服务，在管理台创建设备、配置语音路由并查看运行记录。 |
| [nice-partner-agent](nice-partner-agent/README.md) | 独立的 Node.js 进程：根据当前转写匹配已安装工具，按账号管理长期记忆，使用独立的 SQLite 数据库。 | 默认随网关启动；用户在控制台开启长期记忆，开发者可配置工具或独立部署 Agent。 |

## 项目如何协作

```mermaid
flowchart LR
    Device["ESP32 / Arduino 语音库"] <-->|"局域网 WSS：音频、字幕和控制消息"| Service["语音网关"]
    Browser["浏览器：管理台 / 用户控制台"] <-->|HTTPS| Service
    Service <-->|"HTTP：转写、记忆和工具结果"| Agent[Agent]
    Service <-->|"语音和模型请求"| Model["上游模型服务"]
```

上图是默认的局域网模式。设备使用自己的访问令牌和网关 CA 建立连接，模型 API Key 保存在网关。网关验证设备或用户身份后，再向 Agent 传递已核实的账号 ID。Agent 离线时，不影响普通语音问答。

设备端也可以直连官方服务。在草图中定义 `XIAOZHI` 使用小智，通过控制台激活设备。定义 `MUSE` 使用 Meta Muse Gadgets，通过 Muse App 配对，按键发送语音留言并接收文字回复。Muse 示例需与官方 Gadget SDK 一起构建。[小智接入](nice-partner-library/README.md#小智官方服务) · [Muse 接入](nice-partner-library/extras/muse/README.md)

## 快速开始

1. **启动网关。** 保留三个项目目录并列。安装 Node.js 22.13 或更新版本，从总目录在 PowerShell 执行：

   ```powershell
   Set-Location .\nice-partner-service
   npm.cmd ci
   npm.cmd start
   ```

   网关默认会启动同级目录中的 Agent，无需另开终端。Linux 下进入服务目录后使用 `npm ci` 和 `npm start`。

2. **创建设备。** 打开 [本机管理台](https://localhost:8443)，按启动日志找到 `admin-password.txt` 并登录。首次访问时，按[服务文档](nice-partner-service/README.md)核对并信任本机 CA。在「设备」中创建设备，保存设备 ID、一次性显示的令牌，以及服务状态目录中的 `ca.pem`。可将设备路由设为「本地试音」，无需 API Key 即可测试。
3. **烧录并连接 ESP32。** 按[库安装说明](nice-partner-library/README.md)安装 NicePartner 和依赖，并在 [VoiceStarter](nice-partner-library/examples/VoiceStarter/README.md) 中选择对应的板包和开发板预设，或添加自定义板级配置。S31 Korvo 触屏板也可用 [VoiceStarterDisplay](nice-partner-library/examples/VoiceStarterDisplay/README.md)。按示例配置网络、网关的局域网地址、端口（默认 `8443`）、设备 ID、令牌和 CA；设备时间须正确才能通过 TLS 校验。串口显示 `Connected and ready` 后，用 `press` 开始讲话，`release` 提交。
4. **启用真实对话和长期记忆。** 在管理台添加有语音模型权限的 API Key，将设备从「本地试音」切换到对应的语音路由。要使用长期记忆，先在管理台创建普通用户并将设备分配给该账号，再登录[用户控制台](https://localhost:8443/console/)开启「我的长期记忆」。开启后，可对设备说「我叫小林」，再问「我叫什么名字？」。

## 其他资料

- [技术设计](index.html)
- [实板验收评分](acceptance.html)
