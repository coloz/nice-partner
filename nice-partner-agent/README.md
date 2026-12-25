# Nice Partner Agent

Agent 是独立的 Node.js 进程，负责个人记忆和已安装工具。它只监听回环 HTTP，使用自己的 SQLite 数据库、加密密钥和服务令牌。语音网关负责验证用户或设备的身份，向 Agent 传递已核实的账号 ID。ESP32 继续使用原有语音协议。

## 启动与部署

两个项目目录并列放置。在 `nice-partner-service` 执行 `npm.cmd start`（Linux 下用 `npm start`），网关会启动 Agent，等待本机端口就绪，意外退出后自动重启。网关退出时一并结束托管的 Agent。托管模式使用动态端口，记忆保存在网关状态目录的 `agent/` 子目录。Agent 离线期间仍可正常使用原有语音问答。

也可以分别部署。Agent 使用 Node.js 22.13 或更高版本和内置模块。在 Agent 目录执行：

```powershell
npm.cmd start -- --port 8450 --state-dir E:/nice-partner-data/agent
```

在启动语音服务的 PowerShell 中指定：

```powershell
$env:NICE_PARTNER_AGENT_URL = 'http://127.0.0.1:8450'
$env:NICE_PARTNER_AGENT_TOKEN = (Get-Content -Raw 'E:/nice-partner-data/agent/agent-token.txt').Trim()
npm.cmd start
```

指定 URL 后，网关使用外部 Agent 的生命周期。若希望沿用托管模式已有的记忆，将独立启动命令的 `--state-dir` 指向同一 Agent 数据目录。异机部署可通过 HTTPS 反向代理提供入口。备份时关闭 Agent 或使用一致的 SQLite 备份，同时保管 `memory.key`。

## 个人记忆

用户在个人控制台的「我的长期记忆」开启功能。绑定到该账号的设备共享记忆，重连、服务重启后仍可使用。共用设备按绑定账号归属处理，并未识别不同说话人。暂停后保留条目，用户仍可查看、修改或删除。

| 说给设备听 | 行为 |
| --- | --- |
| 我叫小林。／我住在成都。 | 记录称呼或常住城市，再次陈述可纠正旧值。 |
| 我喜欢爵士乐。 | 追加一项喜好，同样的喜好只保留一次。 |
| 请记住，我的咖啡口味是无糖。 | 保存自定义名称「咖啡口味」及其内容。 |
| 我叫什么名字？／请忘记我的称呼。 | 读取或删除对应条目。 |

首版采用中文规则识别独立的自述和明确的记忆指令，其他表达进入普通对话。每账号最多 32 条，名称最长 48、内容最长 160 个 UTF-16 单元。普通问答仅向设备配置的上游模型提供与当前转写有文字匹配的记忆，最多 8 条。只保存条目，不归档整段对话或原始音频。条目在本机以 AES-256-GCM 加密。输入转写有误时，可以在控制台纠正。

Live 模式在转写完成后调用 Agent，匹配工具时直接合成工具结果，省去一次聊天模型调用。Realtime 模式继续在录音过程中上传音频；启用 Agent 时，提交后最多等 4 秒取得转写，以便先执行工具再生成回复。转写超时时继续语音回答，本轮跳过工具。Agent 的普通请求有超时，网关不会自动重放可能有副作用的操作。

## 接入工具

在独立的本地 ESM 文件中默认导出工具数组，用 `NICE_PARTNER_AGENT_TOOLS` 指定该文件的绝对路径，或单独启动 Agent 时传 `--tools 文件路径`。每个工具提供唯一的 `name`、同步的 `match(text)` 和可异步的 `run(args, context)`。只有当轮用户转写会触发工具，按注册顺序选择首个匹配项。未匹配时返回 `null`。执行上下文包含网关确认的 `userId`、`deviceId` 和取消信号 `signal`。

```js
// 本地扩展接口示例，可以替换为音乐目录查询、搜索或家庭设备适配器。
export default [{
  name: 'clock.time',
  match: text => /^现在几点[了？?。]*$/.test(text.trim()) ? {} : null,
  run: async () => '现在是' + new Intl.DateTimeFormat('zh-CN', {
    hour: 'numeric', minute: 'numeric', timeZone: 'Asia/Shanghai'
  }).format(new Date())
}];
```

工具返回口播文本，最多 1200 个 Unicode 字符。外部适配器可通过 `context.signal` 取消网络请求，按用户身份查找授权。当前设备协议承载语音回答；直接把整首音乐流投到设备需要另行接入播放器或媒体通道。

## HTTP 协议 v1

所有请求均携带服务端 `Authorization: Bearer <token>`。浏览器与 ESP32 均通过网关访问。Agent 与网关之间不共享数据库或代码模块。

| 方法和路径 | 用途 |
| --- | --- |
| GET `/v1/health` | 查看版本与 Agent 进程 PID。 |
| GET `/v1/users/{id}/capabilities` | 当前用户的 `active` 和记忆配置代次 `epoch`。 |
| POST `/v1/users/{id}/turn` | 提交 `{deviceId, epoch, text}`；返回 `{reply}` 或 `{messages}`。 |
| GET / POST `/v1/users/{id}/memory` | 查看条目；通过 `{label,value}` 新增或按同名更新。 |
| PATCH `/v1/users/{id}/memory/settings` | 用 `{enabled:true/false}` 开启或暂停。 |
| PATCH / DELETE `/v1/users/{id}/memory/{itemId}` | 修改或删除该账号的一条记忆。 |
