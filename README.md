# MOSS-Live × B站直播弹幕互动（原型）

让模思 **MOSS-Live-1.0**（全双工实时语音模型）当 B 站主播：默认自己找话题吹水，有弹幕、礼物、进场时再接一句，然后回到话题。声音输出给 OBS 推流。

```
B站弹幕 WebSocket ──► 过滤/去重/合并 ──► MOSS-Live（wss://api.mosi.cn/v1/realtime）──► 48kHz 语音 ──► WASAPI ──► CABLE Input ──► CABLE Output ──► OBS
                         │   ▲                     ▲   │ 工具调用
                         │   └─ 知识库主动检索 ─────┘   └─► get_latest_danmaku / get_room_stats / search_kb
麦克风(可选) ──ffmpeg──► 16kHz PCM 持续上行（关麦时上行静音）
```

> 公开仓库说明：这是一个个人原型，**不含** API Key、`config.json`、人设/知识库私有资料、录音和备份。首次使用请看「1. 准备」和「10. 人设与知识库」。非官方项目，与模思/B 站无关；AI 主播请按平台要求标识。

## 为什么「评论触发的语音」会失败，以及本项目的绕法（OpenMOSS/MOSS-Live#4）

`session.commentary.append` 能让模型开口，但它产生的 `audio.delta` 的 `turn_id` / `chunk_id` 常常是**空的**（官方 issue：[OpenMOSS/MOSS-Live#4](https://github.com/OpenMOSS/MOSS-Live/issues/4)）。客户端回报 `playback.chunk.completed` 时没有有效 ID，服务端会拒绝（`invalid_public_request`），随后出现 `playback_timeout`，一轮语音就这样被判超时。

**绕法：语音触发（voice trigger）**——先用 `session.thinking.append` 静默写好这一段该聊什么，再把一小段合成语音（16kHz 单声道 S16LE）当作**麦克风上行**发上去。服务端把它识别成一次真正的用户发言，创建正常的用户轮次，`run_id / turn_id / chunk_id` 都是有效的，回执就能通过。独白、弹幕回应、进场欢迎、手动/定时提示都走这条路（`bridge.monologue.trigger` / `replyTrigger` 默认 `voice`；想对比可改成 `commentary`）。

## 目录

| 文件 | 作用 |
|---|---|
| `config.example.json` → `config.json` | 房间号、音色、人设/指令文件路径、音频、弹幕策略、知识库（`config.json` 不提交） |
| `persona.md`（从 `persona.example.md` 复制） | 人设（`session.persona.prompt`，≤ 8000 字，超出自动截断） |
| `instructions.md`（从 `instructions.example.md` 复制） | 会话指令（`session.instructions`，≤ 16000 字，优先级高于人设） |
| `kb/` | 本地知识库，放 `.md` / `.txt`，启动时自动索引 |
| `.env` | 放 `MOSS_API_KEY`（从 `.env.example` 复制） |
| `src/bili.js` | B 站弹幕客户端（匿名、免登录） |
| `src/bridge.js` | 独白优先、弹幕/礼物/进场欢迎、过滤与注入节奏 |
| `src/moss.js` | MOSS-Live 协议客户端（会话、回执、工具、重连） |
| `src/audio.js` | 麦克风采集与语音播放（WASAPI / ffplay 回退） |
| `tools/wasapi-out.cs` | Windows WASAPI 播放器源码（首次运行会用 csc 编译成 exe） |
| `src/kb.js` | 知识库检索（本地 BM25 / HTTP） |
| `src/tools.js` | 内置工具开关与自定义 webhook 工具 |
| `src/video.js` | 屏幕/摄像头采集（ffmpeg IVF → VP8） |
| `src/ui-server.js` / `ui/` | 本机配置页（仅 127.0.0.1） |
| `test/mock-moss-server.mjs` | 本地假 MOSS 服务器，用来不花钱地测协议流程 |
| `test/monologue-flow.mjs` | 独白节奏、弹幕插队、进场欢迎的本地测试（不连 MOSS） |

## 1. 准备

已具备：Node.js 24、ffmpeg/ffplay 7.1（winget 装的 Gyan.FFmpeg.Shared）。

```powershell
cd moss-live-bili
npm install
copy .env.example .env      # 然后用记事本打开 .env，填 MOSS_API_KEY=你的key
copy config.example.json config.json
copy persona.example.md persona.md
copy instructions.example.md instructions.md
```

- **API Key**：在 [platform.moss.cn](https://platform.moss.cn) 控制台创建。只写在 `.env` 里，不要发给别人。也可以设成 Windows 用户环境变量 `MOSS_API_KEY`（系统环境变量优先于 `.env`）。
- **房间号**：把 `config.json` 里的 `roomId` 改成你的直播间号（`live.bilibili.com/` 后面那串数字，短号也行）。临时可以用 `--room 房间号` 覆盖。

## 2. 运行

| 命令 | 说明 | 花钱吗 |
|---|---|---|
| `npm run danmaku -- --room 房间号` | 只连 B 站，打印弹幕/礼物/SC，验证弹幕能收到 | 不 |
| `npm run dry-run` | 弹幕 + 过滤合并 + 知识库检索全流程，但**不连 MOSS**，只打印"会发送什么" | 不 |
| `npm run kb -- 关键词` | 测试知识库检索 | 不 |
| `npm run devices` | 列出麦克风、摄像头，以及 WASAPI 播放设备（含 CABLE Input） | 不 |
| `npm run smoke` | 连 MOSS 约 45 秒：配置会话、注入一条假弹幕、收语音（存成 `smoke-output.pcm` 并播放） | 约 ¥0.1 |
| `npm start` | 正式运行 | ¥0.15/分钟起 |
| `npm run ui` | 打开本机配置页 http://127.0.0.1:8787/（只绑定本机，不对外） | 不（除非你在页面里启动正式直播） |

运行时可以在终端里直接打字回车，当作一条测试弹幕；`/sc 内容` 模拟醒目留言，`/gift` 模拟礼物，`/enter 昵称` 模拟有人进场（不写昵称就是匿名进场），`/tool search_kb 关键词` 本地测试工具，`/flush` 立刻注入当前弹幕。`Ctrl+C` 退出。

`maxRunMinutes`（默认 120）到点自动退出，防止忘关一直计费。

## 3. 它怎么说话：默认独白，有互动再接

MOSS-Live 没有“发文字消息”的接口。`session.thinking.append` 是静默背景；`session.commentary.append` 能让它开口，但当前服务端给这类语音下发的 `turn_id`/`chunk_id` 经常是空串（官方 issue OpenMOSS/MOSS-Live#4）。原样回传会被拒绝（`invalid_public_request`），随后约 15 秒 `playback_timeout`，只听到一两秒。

**默认改走语音触发**（`bridge.monologue.trigger`，默认 `voice`；弹幕和进场欢迎用 `replyTrigger`，默认同样是 `voice`）：先把话题或弹幕内容写入 thinking，再把一句缓存的 16 kHz 单声道 S16LE 提示音（`assets/prompt-idle.pcm` / `assets/prompt-danmaku.pcm`）当麦克风上行，让服务端当成正常用户一轮，这样会带有效 ID，回执和播完才能走通。提示音用本机中文 SAPI（Huihui）预先合成，可用 `tools/make-prompt-clips.ps1` 重新生成。设为 `commentary` 则回到旧路径。静态图视频上行（`video.source=image`）已实现，但**不能**让 commentary 语音获得有效 ID。

**默认是独白优先**（`bridge.monologue.enabled`，默认开）：没人互动时，程序会按空档（`idleGapMs`，默认 4.5 秒，从前一段**真正说完**开始算）发来「【主播独白】」，让它自己找话题聊，每段约 2–5 句。话题来源 `topicSource` 可以是 `list`（下面的话题列表）、`kb`（录播知识库里随机抽一段摘要当素材，不要照念）或 `mixed`（默认，两者都用）。最近用过的话题不会马上重复（`avoidRepeatN`，默认 4）。可在配置页改话题列表。

**有弹幕时先回弹幕**：过滤后的弹幕仍按 `batchIntervalMs` 静默注入。需要开口时，等当前这段说完再回（优先问句），回完可以回到刚才的话题。两条弹幕回应之间仍受 `respondIntervalMs`（默认 15 秒）限制，但独白刚结束时不必等满这 15 秒。`danmakuMode` 仍可用：`mixed`（默认）会开口回弹幕，`thinking` 只静默注入不打断独白，`commentary` 也会开口。

**优先级（从高到低）**：醒目留言 / 礼物 / 上舰 → 弹幕回应 → 进场欢迎 → 独白。正在说的这一段**不会硬切**：弹幕、礼物、进场都等到这句说完再接。SC 排在队首，说完立刻回，不等独白空档。进场欢迎见下。

**进场欢迎**（`bridge.greetEntry`，默认开）：有人进房时打招呼。匿名连接下昵称常被打成「幻***」，或新版进场事件只有人数。有可用昵称就点名（`useNames`），否则用一句通用欢迎。`mergeWindowMs`（默认 15 秒）内进来的合并成一句；`minIntervalMs`（默认 45 秒）内最多欢迎一次。优先级低于弹幕和礼物，同样不打断当前这段话。

过滤（`bridge.filter`）：空/纯表情/刷屏（重复字、纯数字/666）丢弃；同样内容 30 秒内去重；超长截断到 60 字；`blockWords` 屏蔽词、`blockUsers` 屏蔽昵称。礼物同一人同一礼物在 `giftComboMs` 内合并；免费礼物默认不逐个感谢。

过滤（`bridge.filter`）：空/纯表情/刷屏（重复字、纯数字/666）丢弃；同样内容 30 秒内去重；超长截断到 60 字；`blockWords` 屏蔽词、`blockUsers` 屏蔽昵称。

> 注意：`session.instructions.append` 会累计占用 16000 字的指令额度，所以本程序不用它喂弹幕，只在启动时通过 `session.update` 发送 `instructions.md`。

## 4. 工具（模型可主动调用）

| 工具 | 说明 |
|---|---|
| `get_latest_danmaku(limit)` | 最近的弹幕（已过滤） |
| `get_room_stats()` | 标题、分区、累计观看、在线榜人数、弹幕/礼物/SC 统计 |
| `search_kb(query, top_k)` | 知识库检索（RAG） |

工具列表在连接时一次配置好，中途不改（官方建议保持稳定）。

## 5. 知识库（RAG）

**本地（默认）**：`kb/` 下的 `.md`/`.txt` 按标题和空行切片（`chunkChars`，默认 400 字），中文用单字+双字做 BM25，无需分词库、无需联网。改了文件重启生效。`kb/` 不随仓库提交；`examples/kb/example-faq.md` 是格式示例，复制到 `kb/` 再改成你自己的内容（开播时间、直播间规则、人设背景、商品信息……）。本地检索是毫秒级，所以 `search_kb` 声明为同步工具。

**HTTP 后端**：接你自己的向量库/检索服务：

```json
"kb": { "backend": "http", "http": { "url": "http://127.0.0.1:8000/search", "authEnv": "KB_API_KEY", "timeoutMs": 8000 } }
```

程序会 `POST {"query": "...", "top_k": 3}`，带 `Authorization: Bearer <KB_API_KEY>`（如果 `.env` 里有），接受 `{"results":[{"text":"...","source":"...","score":1.2}]}` 或直接数组。HTTP 后端可能超过 2 秒，所以此时 `search_kb` 自动声明为异步工具（`async_query`）：模型先跟观众说"我查一下"，结果回来再接着说。

**主动检索**（`bridge.proactiveRag.enabled`，默认开）：每批弹幕逐条检索（只用双字匹配，减少误命中），分数 ≥ `minScore` 的片段用 `session.thinking.append` 静默注入（≤ 2000 字），同一片段 `cooldownMs`（5 分钟）内不重复注入。觉得误注入多就调高 `minScore` 或关掉。

## 6. 音频与 OBS

**模型的声音**（默认路径，不必再改音量合成器）：程序把 48kHz 单声道 S16LE 语音按实时节奏，用 WASAPI **直接写到 CABLE Input**（`audio.output: "wasapi"`，`audio.outputDevice` 默认 `CABLE Input`），不会走系统默认扬声器。

1. 安装 [VB-Audio Virtual Cable](https://vb-audio.com/Cable/)（免费，装完重启一次）。
2. 不必去「音量合成器」里改 ffplay 的输出设备。配置页「播放设备」选 **CABLE Input (VB-Audio Virtual Cable)**，或留空自动选它（不会选到 CABLE Output，也不会选到 CABLE In 16ch）。
3. OBS 里添加「音频输入采集」→ 设备选 **CABLE Output**。
4. 想自己也听到：在 Windows「声音控制面板 → 录制 → CABLE Output → 属性 → 侦听」勾选「侦听此设备」，回放到耳机（不要回放到扬声器，以免和 OBS 打架或回授）。

如果找不到 CABLE Input（没装 VB-Cable，或设备名对不上），程序会打明确警告，并回退到原来的 `ffplay`（系统默认扬声器）。也可以在配置页把播放方式改成 `ffplay` 或 `none`。

**麦克风（可选）**：默认关闭，只上行静音（模型只靠弹幕互动）。想让它也听你说话：`npm run devices` 查设备名，填到 `audio.micDevice`，`audio.micEnabled` 改 `true`。务必戴耳机，否则它会听到自己的声音并打断自己。

其他：`audio.outputVolumeDb`（-20~16，服务端调音量）、`audio.playerVolume`（WASAPI / ffplay 音量 0-100）、`audio.saveFile`（同时把语音存成 PCM 文件）、`audio.output: "none"`（不播放）。

**画面**：本原型只做声音。OBS 里可以放立绘/Live2D/VTube Studio 画面，再加一个浏览器源显示弹幕（B 站直播姬或 blivechat 之类）。

## 7. 费用

- 按连接时长计费，文档价 **¥0.15/分钟**（约 ¥9/小时），从 `session_attached` 开始算，静音也计时。官方公告 **12 月 4 日 12:00 起区分语音/视频计费**，以控制台为准。
- 联网搜索每次 ¥0.012（本程序没开）。
- 最多 3 路并发；单连接最长 60 分钟，程序在 58 分钟时自动用同一个 `session_id` 重连（会话记忆保留，重连时短暂静音）。

## 8. 限制与已知问题

- **匿名读弹幕**：不登录时 B 站会把昵称打码（如「用***」）、uid 为 0，所以没法按真实用户限流，模型称呼观众时只能说"这位朋友"。这是平台限制；本程序不读取你的浏览器 Cookie。
- 进场提示（`INTERACT_WORD_V2`）新版是 protobuf，只计数，不解析昵称。
- 用 thinking/commentary 喂弹幕是借用了官方给"任务委派进度"设计的事件，效果需要实测调参（批量间隔、回应间隔、指令写法）。
- 播放回执是按写入播放器（WASAPI 或 ffplay）的进度估算的，有约 0.1–0.3 秒误差，被打断时会多播一点点。
- MOSS-Live 不会主动推流，推流、画面全靠 OBS。
- 直播内容要遵守 B 站规范，AI 主播需要按平台要求标识。

## 9. 开发测试（不花钱）

```powershell
node test\mock-moss-server.mjs        # 另开一个窗口
$env:MOSS_WS_URL="ws://127.0.0.1:18999/v1/realtime"; $env:MOSS_API_KEY="dummy"; npm run smoke
```

假服务器会模拟会话建立、一次 `search_kb` 工具调用和一段语音，验证回执与工具回传流程。

## 10. 人设与知识库（示例，不随仓库发布私有资料）

仓库只带示例：`persona.example.md`、`instructions.example.md`、`config.example.json`、`examples/kb/example-faq.md`。首次使用：

```powershell
copy config.example.json config.json
copy persona.example.md persona.md
copy instructions.example.md instructions.md
```

然后按自己的主播改 `persona.md` / `instructions.md` / `kb/`。这些文件、`config.json` 和 `.env` 都在 `.gitignore` 里，不会被提交。请只放你有权使用的资料（不要放别人的私密信息或有版权的整段内容）。

## 11. 本机配置页

> 页面现在分 A/B/C 三区（启动与环境 / 直播前内容 / 直播中控制），直播中 A、B 只读，见下面第 12 节。以下列表是各功能的说明。

在项目目录运行：

```powershell
cd moss-live-bili
npm run ui
```

浏览器打开 [http://127.0.0.1:8787/](http://127.0.0.1:8787/)。服务**只绑定 127.0.0.1**，局域网里的其他设备访问不到。改端口可以设环境变量 `UI_PORT`。点「保存」才会写文件；改完后如果直播进程已经在跑，需要先停止再启动才会生效。

页面可以改这些内容（都落到 `config.json` / `persona.md` / `instructions.md` / `.env`）：

1. **连接与运行**：房间号、音色（暖暖 / 沐沐或自定义 ID）、最长运行时间、API Key 是否已设置（只显示末四位，完整密钥不会出现在页面或接口里）。可以在页面里启动 / 停止直播进程（正式 / dry-run / 只收弹幕），并看日志。
2. **人设与规则**：直接编辑 `persona.md`（≤8000 字）和 `instructions.md`（≤16000 字），以及助手名称、别名。
3. **可调用工具**：开关内置工具 `get_latest_danmaku`、`get_room_stats`、`search_kb`（关掉就不会注册到 `session.update`，模型也调不到）。知识库路径、HTTP 后端、主动检索和 minScore。还可以添加自定义工具：名称、描述、JSON Schema、webhook 地址；模型调用时程序会把参数 POST 过去，用响应当工具结果。
4. **视频（上行给模型）**：让 MOSS-Live「看见」屏幕、某个窗口、Chrome 标签页、摄像头或本地视频。整桌面和窗口/标签页用 ffmpeg（gdigrab）采集，本地视频按实时速度解码，都编码成 VP8 再按官方包格式发给模型（`tagged-v1`，摄像头前缀 0x05，屏幕/窗口/标签页/本地视频前缀 0x06，首帧关键帧；同时上行音频加 0x00 前缀）。本地视频可选择把声轨一并作为麦克风上行（16 kHz）；独白/弹幕提示音优先，提示音播放期间会暂停传送视频声音。窗口和标签页默认用「桌面裁剪」。摄像头走 DirectShow。页面上有「测试采集 2 秒」，不连接 MOSS。**直播过程中改来源、开关视频，保存后会立刻应用到当前会话，不用重启直播。** 对外直播的画面和推流仍然由 OBS 负责，这里只是模型的输入。
5. **音频、弹幕、独白与进场**：播放方式（wasapi / ffplay / none）和 WASAPI 播放设备（默认高亮 CABLE Input）；麦克风开关和设备；弹幕批量间隔、过滤、屏蔽词；独白开关、空档、话题来源和话题列表；进场欢迎的开关、合并窗口和间隔。
6. **知识库检索测试**：在页面里直接跑 `search_kb`。

写入 API Key 只会更新 `.env`，接口返回里只有「已设置 / 末四位」。如果 Windows 用户或系统环境变量里已经有 `MOSS_API_KEY`，它会优先于 `.env`，页面会提示这一点。

### 视频注意

- 依赖现有的 ffmpeg（Gyan 完整版一般带 `libvpx`），不另外装系统软件。
- 屏幕采集是主路径，相对稳；在没有桌面会话的后台服务里可能抓到黑屏。摄像头因驱动和设备名差异，偶发打不开，到配置页刷新设备后再试。
- 窗口 / Chrome 标签页：配置页可以刷新并选择。默认采集方式是桌面裁剪，窗口被挡住时会采到挡住它的画面；移动窗口后会自动重新裁剪。`按窗口标题` 这一项可以试普通窗口，但对 Chrome 等硬件加速窗口通常是黑的，不要作为默认。
- Chrome 标签页默认来自窗口标题（也就是每个 Chrome 窗口当前正在显示的那一个标签），不需要改启动方式。若要列出后台标签，先完全退出 Chrome（托盘里也要退出），再在配置页点「用调试端口启动 Chrome」，等价于 `chrome.exe --remote-debugging-port=9222`。调试端口只监听本机，但本机其他程序也能控制这个 Chrome，用完可以关掉再以普通方式打开。采集后台标签时会把它切到前台（因为只能抓屏幕上看得见的画面）。不会自动安装浏览器扩展。
- 本地视频：在配置页填写或浏览选择文件，可循环或播完暂停，可选同时上行声轨。声轨和提示音共用麦克风上行，提示音优先。
- 直播中切换：保存视频相关选项会通过本机控制口（`.live.ipc`，仅 127.0.0.1）发给正在运行的直播进程，立刻换来源或开关采集，不会断开 MOSS 连接。为了能中途打开视频，连接时会预先协商视频通道（可用 `video.negotiate=false` 关掉预协商，那样只在启动时已启用视频才会协商）。
- 开启视频后按时长计费不变，但会多上行流量。12 月 4 日起语音和视频可能分开计价，以控制台为准。
- 单连接仍是 60 分钟上限；重连后要重新协商并开启视频。



## 12. 配置页三大分区（服务端强制，不只是界面灰掉）

| 区 | 内容 | 直播中 |
|---|---|---|
| **A 启动与环境** | API Key、房间号、音色、最长运行时间、播放方式与播放设备（→ CABLE Input）、试音、启动模式 | **只读**（界面锁定；`/api/save`、`/api/key`、`/api/audio/test-tone` 返回 409） |
| **B 直播前内容** | 人设、会话指令、工具与知识库、弹幕/进场规则、话题库、提示语音文案及其重新生成 | **只读**（同上；`/api/clips/regenerate` 返回 409） |
| **C 直播中控制** | 视频来源与开关、麦克风开关/设备、系统声音上行、手动语音提示、定时语音提示（开始/停止/间隔/文字）、独白开关与每话题段数 | **随时可改，立即应用**，不断开 MOSS、不重启 |

强制点：
- 配置页后端：直播中 `POST /api/save` 如果 A/B 有任何变化 → `409`（列出被改的字段）；`POST /api/live/apply` 只接受 C 字段，其他一律 `403`。
- 直播进程控制口（`127.0.0.1` 随机端口，信息在 `.live.ipc`）：`/control/apply`、`/control/video`、`/control/push` 只认 C 白名单（`src/zones.js`），任何 A/B 字段 `403`。
- 没有直播时，三个区都能改，点「应用到直播」只是保存。

## 13. 音频上行：让模型「听见」

上行统一是 16kHz 单声道 S16LE，每 20ms 一帧，优先级：**提示语音（注入） > 来源声音 > 麦克风 > 静音**；来源声音和麦克风同时有数据时混音。提示语音播放期间，同期的来源声音帧会被丢弃（相当于暂停），不会和提示叠在一起。

| 来源 | 采集方式 |
|---|---|
| 本地视频 | ffmpeg 同时输出 VP8 画面和 16kHz PCM 声轨（fd 3），勾选「同时上行视频声轨」 |
| 窗口 / Chrome 标签页 / 整桌面 | `tools/wasapi-loopback.cs`（首次用 .NET Framework 的 csc 编译）：WASAPI 共享模式**环回**采集「播放设备」正在播放的声音。默认是系统默认播放设备，可在页面里换。**绝不采集 CABLE**（程序和 exe 都拒绝），模型自己在说话时也会暂停采集，避免把下行回灌。注意：这是整台设备的声音，不是单个窗口的独立声音。 |
| 麦克风 | ffmpeg dshow，开关和设备可直播中切换 |

不要把上行音频路由进 CABLE Input（那是模型下行给直播姬的通道，会形成回环）。

## 14. 手动 / 定时语音提示

配置页 C 区「手动 / 定时语音提示」：

- **现在推送一次**：输入一句话（或点预设），用本机 Windows 语音合成（`System.Speech`）→ ffmpeg → 16kHz PCM，先写一条 thinking，再作为麦克风上行注入，服务端当作一次真实的用户发言（ID 有效）。合成结果按文字缓存在 `assets/tts-cache/`。
- **定时自动推送**：间隔 10–3600 秒，按顺序或随机取文字；可以在直播中随时开始/停止/改间隔。她正在说话时会跳过这一次。
- 默认文字都是「继续说」「你自己怎么看」这类，不是「当前没有弹幕」。
- 接口：`POST /api/live/push {text}`，`POST /api/live/apply {pulse:{enabled,intervalSec,mode,texts}}`。

## 15. 独白不再 4–5 轮就断

原因：话题库太小，且一个话题只聊 2 段（还有 35% 概率更早换），提示语还写着「说完抛一个问题」，模型就把它当作收尾。现在：

- 话题库 = 你的话题 ∪ 内置扩展库（约 60 个），避开最近用过的；`useBuiltinTopics` 可关。
- 每个话题至少 `minSegmentsOnTopic`（默认 4）段，最多 `maxSegmentsOnTopic`（默认 8）段；聊够最少段数后才有小概率自然换题，到最多段一定换。
- 续聊的每一段会换角度：接着上一句、说自己的观点和偏好、举例、吐槽、反过来想……并明确「不要收尾、不要说今天聊到这」。
- 换话题时提示她「先用一两句自然收尾，再找两者的联系过渡」，而不是硬切。
- 语音触发文案默认是「接着往下说，讲讲你自己的想法吧」，不再是「当前没有弹幕」。
- `instructions.example.md` 第 2 条同步改成「聊得久、有观点、不要结束语」。

## 16. 测试（都不连真实 MOSS）

```powershell
npm run test:uplink     # 麦克风/来源声音/提示音优先级
npm run test:video      # 窗口/标签页/本地视频采集
npm run test:switch     # 直播中切换视频（假 MOSS）
npm run test:live       # 直播中控制：音频/独白/手动与定时语音，A/B 在控制口被拒
npm run test:zones      # 配置页分区的服务端强制（dry-run，免费）
node test/monologue-flow.mjs   # 独白续聊、话题库、弹幕插队、欢迎
```
