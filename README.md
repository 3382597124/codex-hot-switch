# Codex 热切换

## 一键部署与开箱即用（Windows）

- **方式一：PowerShell 一行命令自动部署并启动**
  ```powershell
  irm https://github.com/3382597124/codex-hot-switch/releases/latest/download/install.ps1 | iex
  ```
- **方式二：下载绿色便携包双击运行**
  下载 [`CodexHotSwitch-Portable.zip`](https://github.com/3382597124/codex-hot-switch/releases/latest/download/CodexHotSwitch-Portable.zip)，解压后双击 `双击启动Codex热切换.cmd`：
  1. **自动准备环境**：自动检测本机 Node.js（`>=20.3`），缺失时自动拉取并按 SHA-256 校验官方便携版 Node.js（支持 `x64` / `arm64`）。
  2. **一键导入与接入**：自动识别 `~/.codex`（含多 Profile）已配置的中转站 URL 与 API Key，导入并激活线路、将 Codex 指向本地热切换入口（`http://127.0.0.1:17890/v1`），并自动重启 ChatGPT（`OpenAI.Codex`）桌面窗体。
  3. **实时热切换与测速**：在控制台随时新增、复制、编辑、删除、0 Token 批量测速排序并无感热切换 Codex / Claude 中转线路。

## 核心说明

- 管理页面：`http://127.0.0.1:17890/`
- Codex 固定代理：`http://127.0.0.1:17890/v1`
- Claude 热切换代理：`http://127.0.0.1:17890/claude`。Claude Code 设置 `ANTHROPIC_BASE_URL=http://127.0.0.1:17890/claude`，`ANTHROPIC_AUTH_TOKEN` 填任意占位值（设置了 `HOT_SWITCH_PROXY_TOKEN` 时必须填该令牌）；本地令牌不会转发，上游使用所选线路的 Key。线路单独保存在 `data/claude-routes.json`（包含 Key，请勿分享），不与 Codex 的 `data/configs.json` 混用。管理页 `/#claude` 可从 Cockpit（`~/.antigravity_cockpit`，可用 `CLAUDE_COCKPIT_DIR` 覆盖）导入、切换和删除线路；重复导入按 Cockpit 账号 ID 更新。切换后下一次请求生效，进行中的请求继续完成。线路不支持客户端所选模型时（例如 Claude 桌面版固定的模型列表），在编辑弹窗的「模型映射」里按行填写 `请求模型 => 上游模型`；本地映射单独保存为 `customModelMappings`，优先于 Cockpit 导入的映射，重复导入不会覆盖。详情页的请求记录会显示映射结果和上游返回的错误原因。接口：`GET /api/claude/routes`、`GET /api/claude/cockpit`、`POST /api/claude/import`、`POST /api/claude/routes/:id/activate`、`DELETE /api/claude/routes/:id`。
- 配置数据：`data/configs.json`（包含 Key，请勿分享）；新监督器日志：`data/supervisor.log`
- 配置权限：运行 `powershell -ExecutionPolicy Bypass -File .\protect-config-acl.ps1` 会先备份现有 ACL，再只保留当前用户、SYSTEM 和 Administrators 的 FullControl；`-CheckOnly` 检查，`-RestoreLatest` 或 `-RestoreFrom <备份>` 可回滚。配置写入采用临时文件原子替换，更新后应周期性复查 ACL。
- 若通过隧道公开管理页，必须同时设置环境变量 `HOT_SWITCH_ADMIN_TOKEN` 和 `HOT_SWITCH_PROXY_TOKEN`；前者保护 `/api/*` 管理接口，后者保护 `/v1/*` 数据面。管理页可用 `http://127.0.0.1:17890/?admin_token=你的令牌` 初始化并自动从地址栏移除。仅监听回环地址时保留本机无令牌兼容行为；改为非回环监听时两类令牌都会被强制要求。
- 切换粒度：进行中的请求继续走原线路，下一次请求使用新线路
- Key 级兜底：每条线路可配置主 Key 和可选兜底 Key。只有认证、限流或明确的容量类错误会触发主 Key 兜底；网络错误、EOF、超时和上游 5xx 只在当前请求内重试同一个 Key，不会因为中转链路抖动污染 Key 状态。冷却到期后由下一次可重试请求单飞探测 `GET /models`，探测成功才恢复主 Key。旧配置中的 `apiKey` 会继续作为主 Key 使用。
- 低延迟模式：`npm start`、`node server.js` 和 Windows supervisor 均默认 `STREAM_RESPONSE_MODE=passthrough`，上游 SSE 到达后立即转发，保留背压，不等待整段 Responses 结束。默认流式最多尝试 2 次，不设总时限；收到上游响应头后，连续 5 分钟没有收到任何响应字节才会超时，每次收到字节都会重新计时，持续输出的长 SVG 或推理请求不会因为运行满 3 分钟而被截断。等待上游响应头仍受单次 5 分钟上限约束；非流式最多尝试 3 次、总时限 180 秒。已发出的流式内容不会自动重放；上游中断由客户端处理。
- 上游网络：live supervisor 默认让 Node 直连上游，不再强制经过 `127.0.0.1:7897`。确实需要代理时设置 `HOT_SWITCH_UPSTREAM_PROXY=http://127.0.0.1:7897` 后重启 supervisor。
- 可选整段缓冲：直接启动时设置 `STREAM_RESPONSE_MODE=buffered`，或 supervisor 启动时设置 `HOT_SWITCH_FAST_MODE=0`。该模式等终止事件后才释放输出，因此首字等待包含整段生成时间。默认允许 16 个缓冲流，其余 FIFO 排队，排队最多等待 `STREAM_QUEUE_TIMEOUT_MS`（默认 2 分钟）；supervisor 的慢速模式默认最多重试 3 次、累计 15 分钟，避免“无限重试”占满进程。本地向客户端发送的 keepalive 不会延长上游闲置时限。仅该模式支持解析 SSE 内部错误后切换备用 Key；即时模式在流开始后原样转发，由客户端处理流内错误。
- 余额与官网：每条线路卡片会通过该线路的余额接口查询 `balance`/`remaining`/`total_available` 等字段，支持单条刷新和全部刷新；新增/编辑线路时可填写相对路径或完整 URL（例如 nikoapi 的 `https://nikoapi.xyz/api/usage/token/`），跨源完整 URL 默认拒绝，只有明确勾选 `allowCrossOriginBalance` 才会向该域名发送 Key。不兼容的线路显示“不可用”，不会阻塞中转请求。官网按钮使用填写的地址，留空则自动使用 API 域名（`/v1` 会去掉）。
- 页面：展示本项目选中线路、余额、官网，以及 Codex 主配置的 provider/base URL。支持搜索、余额耗尽/查询异常筛选；Token 余额按整数分组，不与货币余额相加。余额查询最多 3 个页面并发，保留刷新前结果；切换不再触发全量余额查询。关闭页面不影响代理转发。
- API 检测：管理页 `/#detect` 提供与 APICheck 同类的黑盒检测流程。先以临时 API Key 探测 `/models`，再选择模型运行快速 10 项或完整 27 项探针；检测结果通过 SSE 实时显示探针状态、维度评分、综合分和等级。支持 OpenAI Chat Completions、Anthropic Native、Gemini Native（自动识别或手动选择）。Key 仅驻留当前请求内存，不写入线路配置、日志或结果缓存；检测完成、取消、失败或超时后应立即在上游撤销临时 Key。服务端接口为受管理鉴权保护的 `POST /api/credibility-test/models` 和 `POST /api/credibility-test/stream`。
- 线路模型：在线路详情点击“获取当前线路模型”，使用该线路已保存的 Key 调用上游模型接口并预览列表；逐项勾选后，还须开启默认关闭的“将勾选模型导入 Codex 模型选择器”总开关，再点击确认。仅获取或勾选不会写入目录；本地模型目录缺失或损坏时仍可预览，但导入开关禁用并显示原因。接口为受管理鉴权保护的 `GET /api/configs/:id/models` 与 `POST /api/configs/:id/models/import`（JSON 请求体：`{"modelIds":["模型 ID"]}`）。导入前备份原目录；需要时用 `powershell -ExecutionPolicy Bypass -File .\restore-model-catalog.ps1 -BackupPath <备份文件> -CatalogPath <目标目录文件>` 回滚。导入后刷新或重新打开 Codex 模型选择器；上游列出某模型并不等于该模型的推理请求可用。
- 网页接入：当 Codex 配置由 CC Switch 或其他工具指向外部 provider 时，线路卡片显示“接入并切换”。点击后先运行 `autostart-current-project.ps1 -ConfigureOnly`，将当前主配置和 active profile 备份到 `data\codex-config-backups\`，再把入口切到本项目，最后写入线路 `activeId`。失败时不会写入新的 `activeId`。页面上方的“接入本项目”按钮执行相同操作；已有 Codex 进程通常需要重新打开会话/重启后读取配置，网页不会强制结束 Codex。
- 恢复 CC Switch：当 active profile 指向本项目时，页面上方按钮变为“恢复 CC Switch”。它读取主配置中的外部 provider 和 active profile，不猜 provider、不改 `auth.json`，先备份到 `data\codex-config-backups\restore-cc-switch-*`，再恢复 profile 的 provider、模型和服务层。命令行等价操作是 `powershell -ExecutionPolicy Bypass -File .\restore-cc-switch.ps1`。
- 诊断：`GET /api/diagnostics` 返回最近 50 次请求的本地准备、上游响应头、首包、首个文本 delta、总耗时、尝试次数、请求模型/请求智能程度、上游实际模型/上游智能程度，以及模型和智能程度的来源位置。请求智能程度读取 `reasoning.effort` 或兼容字段；上游智能程度只接受上游响应中的 `reasoning.effort`、`reasoning_effort` 或明确的响应头，不会拿请求值冒充上游值。详情页会区分“上游未提供”（请求完成但响应没有该字段）和“未观察到”（失败/中断前没有拿到字段）；上游模型优先取 Responses 的 `response.model`、Chat Completions 的 `model`，其次取上游响应头（例如 `x-routed-model`），并显示具体位置（SSE 事件、JSON 字段或响应头名称）。最近 50 条请求驻留内存；另有元数据白名单持久日志，见下方断流诊断说明。不保存正文或 Key。计时从选定线路开始，包含请求体读取。首包可能只是 SSE 状态事件，不能视为首字；工具调用可能没有文本 delta。配置指向只读取主 TOML，不代表现有会话、CLI/profile 覆盖后的实际连接；流量是否经过本项目以请求记录为准。

### 断流诊断与归因

更新诊断代码后需要重载服务。`validate-and-schedule-restart.ps1` 会先完成语法检查和完整测试，再延迟 45 秒启动安全重载；重载器先调用 drain，等待 `activeProxyRequests=0`、诊断队列清空并连续空闲 2 秒，最多等待 10 分钟，仍繁忙则退出且不强制中断请求。旧服务不支持 drain 时会退回同样的有界空闲等待。执行 `reload-diagnostics-when-idle.ps1 -CheckOnly` 只检查，不停止进程。执行结果写入 `data/restart.log`；以健康接口返回 `diagnosticsVersion=3` 及 verified 记录为实际生效依据。

线路详情中，最近一次请求和每条请求的“断流诊断”可展开查看：内部 `requestId`、处理进程 `processPid` / `processStartedAt`、上游请求 ID、上游字节与 chunk 数量、最后收到字节的时间、最后 SSE 事件、终止事件、底层错误的 `name` / `code` / `message` / `cause`，以及最近最多 5 条尝试记录。绝对时间在日志中为 ISO UTC，页面转为本地时间。旧服务或旧记录缺少这些字段时会明确显示未记录，不由缺失信息推断故障。

- `firstDisconnect` 记录代理**最先观察到**的断开：`upstream` 为上游连接，`downstream` 为本地客户端，`local_timeout` 为本地超时，`local` 为本地处理，`unknown` 为方向未明。观察顺序不等于责任判定：上游连接先断，也可能是中间网络链路问题；本地客户端先断不计为上游故障。
- `upstreamOutcome` 表示上游生成结果，`deliveryOutcome` 表示下游交付结果，`transportOutcome` 保留兼容的传输结果，`severity` 表示诊断严重度。收到 `response.completed` 后客户端才关闭时，页面会明确显示“上游生成已完成 · 客户端随后关闭连接”，不会把代理误报成上游失败。`unknown` 表示观测不完整 / 未知，不是故障实锤。`observationTruncated` 为真时，末次事件信息可能不完整。
- `/api/diagnostics` 的最近 50 条请求仍保留在内存；另将元数据白名单写入 `data/stream-diagnostics.jsonl`，轮转备份为 `data/stream-diagnostics.jsonl.1`，默认每个文件上限 2 MiB。写入使用有界队列且不阻塞请求转发；不保存请求 / 响应正文、Key 或完整 headers。
- 持久记录包含 `process_start`、`request_start`、`attempt_error`、`client_close`、`request_end`，按 PID 和内部 `requestId` 关联。`runtime` 提供进程信息、`diagnosticsVersion: 3`、流槽位/余额并发状态和 `diagnosticLog` 的排队、写入、丢弃、写失败计数；页面会显示丢弃与写失败，防止把没有记录误当作没有异常。`GET /api/status` 提供轻量轮询状态，`GET /api/diagnostics?limit=10&routeId=...` 支持按线路和数量筛选。
- 硬崩溃时队列末尾尚未落盘的记录可能丢失，日志不是零丢失保证。某个 `request_start` 在进程重启前没有对应 `request_end` 只是排查线索，必须结合 supervisor 退出记录、PID 和时间判断，不能单凭缺失结束记录断言崩溃。

复现后先按发生时间在线路详情定位内部请求 ID，再对照持久日志中的相同请求与 PID。应优先看第一断开端、错误 `cause` / `code`、末次上游字节和 SSE 事件，而不是仅凭浏览器显示的 `Transport error` 判定中转责任。

启动：双击 `start-hidden.vbs`。服务只监听本机 `127.0.0.1`。

一键启动窗体：双击桌面的 `Codex 热切换一键启动.lnk`（或直接双击
`gui-start.vbs`）。窗体会显示当前项目的真实监听 PID、当前线路、Codex 配置是否已指向
`http://127.0.0.1:17890/v1` 以及常驻 Monitor 状态；“一键启动 / 修复”只会补齐当前项目的
supervisor/Monitor 和 Codex 配置，不会停止已有服务。首次生成桌面和开始菜单入口可运行：
`powershell -ExecutionPolicy Bypass -File .\install-launcher.ps1`。关闭窗体不会停止项目。
桌面快捷方式启动时会自动执行“切回本项目”：先确保 `17890` 健康，再把主配置和当前 profile 的 `model_provider` 恢复为 `OpenAI`，并将 `base_url` 恢复为 `http://127.0.0.1:17890/v1`；如果发现旧 supervisor 卡住，只重启本项目的 supervisor。
一次性切换还会校正主配置 `[desktop] localeOverride = "zh-CN"`，并启用模型选择器中的 `Ultra`；active profile 只写入可选的模型目录，不再复制桌面语言设置，避免 Cockpit 接管/恢复 profile 时触发语言回退。登录后的 Monitor 只守护主配置的语言键，不会改 provider、模型或 profile。若当前 Codex 版本暴露 app-server control socket，`refresh-codex-locale.ps1` 会通过官方 `config/batchWrite` 通知已运行的 renderer 立即刷新；当前 stdio-only 构建没有该 socket 时会安全记录 `desktop_control_socket_missing`，需要重新打开 Codex 窗口才能让已打开的设置页重新读取中文配置。

登录后自动启动：运行 `powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1`。
启动项以常驻监控模式执行 `autostart-current-project.ps1`，确保 `17890` supervisor 在线。
Cockpit 选择其他 provider 时保留其配置；只有 provider 仍为 `OpenAI`（或未设置）时才修复本地入口。
主动双击桌面切回工具才会重新选择本项目。写入前备份 TOML 到 `data\codex-config-backups\`，
不会修改 `auth.json`。本地 provider 使用 `wire_api = "responses"`、`requires_openai_auth = false`、
`supports_websockets = false`，与本项目实际支持的 HTTP SSE 一致。

如需停用本次已识别的旧混合项目自启动，可运行
`powershell -ExecutionPolicy Bypass -File .\disable-legacy-autostart.ps1`；该脚本只禁用
旧计划任务、移除旧网页控制台 Startup 快捷方式、结束已确认的旧 endpoint-switcher，
并禁用 CC Switch 的登录启动。任务 XML、快捷方式和被修改的设置会先备份到
`data\autostart-backups\`；当前项目的 `17890` 服务不会被停止。

更新代码后不要立即停止服务。运行 `validate-and-schedule-restart.ps1`，它会先在旧服务仍运行时完成检查，然后默认延迟 45 秒重启，避免中断当前 Codex 回复；重启时会同时重载 supervisor、Node 服务和 Monitor，确保语言守护逻辑使用最新脚本。

可通过环境变量调整：`STREAM_MAX_ATTEMPTS`、`STREAM_TOTAL_TIMEOUT_MS`、`STREAM_IDLE_TIMEOUT_MS`、`STREAM_QUEUE_TIMEOUT_MS`、`UPSTREAM_MAX_ATTEMPTS`、`UPSTREAM_RETRY_BASE_DELAY_MS`、`UPSTREAM_ATTEMPT_TIMEOUT_MS`、`UPSTREAM_TOTAL_TIMEOUT_MS`、`STREAM_KEEPALIVE_INTERVAL_MS`、`STREAM_BUFFER_LIMIT_BYTES`、`MAX_BUFFERED_STREAMS`、`MAX_REQUEST_BODY_BYTES`、`MAX_INFLIGHT_BODY_BYTES`、`REQUEST_BODY_IDLE_TIMEOUT_MS`、`STREAM_RESPONSE_MODE`、`BALANCE_PATH`、`BALANCE_TIMEOUT_MS`、`BALANCE_CACHE_TTL_MS`、`BALANCE_ERROR_CACHE_TTL_MS`、`BALANCE_CONCURRENCY`、`BALANCE_RESPONSE_LIMIT_BYTES`、`UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES`、`PRIMARY_KEY_PROBE_INTERVAL_MS`、`PRIMARY_KEY_PROBE_MAX_INTERVAL_MS`、`PRIMARY_KEY_PROBE_PATH` 和 `PRIMARY_KEY_PROBE_TIMEOUT_MS`。重试次数包括首次尝试；流式次数/总时限为 `0` 表示不限制，但即时模式不会重放已输出的内容。`STREAM_IDLE_TIMEOUT_MS` 默认 `300000`，从上游响应头到达起计时，每次收到上游响应字节后续期；`UPSTREAM_ATTEMPT_TIMEOUT_MS` 默认 `300000`，对流式请求只限制等待上游响应头的时间。显式设置非零 `STREAM_TOTAL_TIMEOUT_MS` 仍会限制整个请求及重试的累计时长，不会因收到字节而续期。supervisor 对缓冲模式未显式设置的重试参数使用最多 3 次、累计 15 分钟；排队默认最多 2 分钟。主 Key 探测默认间隔 60 秒、路径 `/models`、超时上限 3 秒，连续失败时探测间隔最多退避到 15 分钟。直接启动可自行设置上述变量。

首次可运行 `powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1` 安装登录后自动启动；脚本优先注册带失败重启策略的任务计划，权限不足时自动写入当前用户 Startup 文件夹；移除则加 `-Remove`。`supervisor.ps1` 负责 Node 单实例和指数退避，`health-watchdog.ps1` 负责发现“端口还在但服务不响应”的卡死状态，最高 60 秒退避可防止重启风暴。

验证：`npm run check`、`npm test`、`npm run test:coverage`；启动器纯配置变换测试：`npm run test:ops`。浏览器冒烟脚本 `npm run test:ui` 需要可用的 Playwright 和 Edge；增删改只操作隔离 fixture，真实 17890 页面只读。项目要求 Node `>=20.3`。

手动同线路测速：`node test/benchmark.cjs <route-id> <base-url> <pair-count>`，使用保存的该线路 Key，在隔离代理上交替比较直连/本地转发；不修改活动线路，不输出 Key。每次会实际调用上游模型，结果写入 `data/benchmark-*.json`。短输出、低推理强度的测速只能反映该时段样本，不能代替长上下文/工具调用的实际会话表现。
