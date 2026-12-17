# 独立 Agent 接入与验收

当前实现是独立进程、精简 LangGraph `model ⇄ tools` 执行循环和持久化执行日志的服务。断线停止本次运行；相同请求可在重启后取回已记录结果，但未知写入不会自动重放。没有完整图 checkpoint，不能将普通写工具自动重试。

## 启动与兼容性

使用 Node 22。在 `.env` 中配置 `env.example` 的 Agent 设置，模型地址与 Key 仍由现有客户端按原协议提供，不保存到 Agent 数据库。

```bash
npm ci
npm run agent:start
# 另一个终端，使用相同 .env
npm run dev
```

打开原网页即可聊天；客户端无需更新请求结构。旧 `/api/ai/chat`、`ChatEvent` 和 NDJSON 内容保持不变，Web 在服务端将 WebSocket 事件转换成 NDJSON。旧 MCP 客户端也能继续使用原工具参数。

Docker / Compose 仅构建和启动 `mapannai` 一个容器，入口 `scripts/start-services.cjs` 管理 Web 与 Agent 两个独立 Node 进程。Agent 只监听容器内回环地址，不公开端口；内部 WebSocket / MCP 地址由入口按端口生成。任一进程退出会停止另一个并让容器退出，由 restart 策略重启；SIGTERM 同时转发给两者。

所有服务配置统一在项目 `.env`；生产路径为 `/root/docker-services/build/mapannai-public/.env`。不再使用额外的 Agent env 或 Compose override。地图数据库与独立 Agent 执行日志均持久化在原 `/app/data` 挂载内（不同文件）；Agent 仍仅通过 MCP 访问地图业务，不直接操作地图数据库。部署继续使用原服务器 `deploy.sh`，只构建一个镜像、更新一个服务。

## 进程边界

```text
浏览器 -- 原 HTTP/NDJSON --> Web /api/ai/chat
                              |
                              | WebSocket + AGENT_TOKEN
                              v
                         独立 Agent
                         LangGraph / 模型请求
                              |
                              | HTTP MCP + API_TOKEN（如有）
                              v
                         Web /api/mcp
                         业务服务 / 地图 SQLite
```

- Agent 不导入 DB 服务、Next.js API 或内存 MCP transport；通过固定的 `AGENT_MCP_URL` 调用现有工具。
- 每轮模型调用前通过只读 `list_trips` 获取最新旅行上下文，不把数据库逻辑搬到 Agent。
- 原 endpoint URL、DNS、私网与重定向校验继续用于 Agent 的模型请求；私网模型仅由部署端 `AI_ALLOW_PRIVATE_ENDPOINTS` 开启。
- 联网工具仍由现有 MCP 服务提供，复用其官方子进程、校验和输出限制。这轮不迁移联网工具，以保证外部 MCP 能力与旧配置一致。
- `src/lib/ai/planner.ts` 是旧隔离测试的适配入口，不被生产聊天 API 调用。生产路线不回退到进程内执行；Agent 不可用时明确返回错误。

## 当前图与规划流程

工具循环：`model → tools → model → … → END`。模型无工具调用时结束；工具串行执行，整批重复调用 ID 在执行前拒绝。每次请求最多 64 轮模型执行（每轮可调用多个工具），历史最多 1200 条消息，图步数上限随轮数计算为 136。取消信号传播至模型与 MCP，工具可能已部分写入时仍通知前端刷新。模型上下文窗口和请求大小限制仍独立适用；提高轮数不等于自动压缩历史。

业务规划由统一提示词指导，按任务轻重自然推进：明确的小改动或交互选项作答后直接执行，不再设置额外的 `assess` 评估节点、`title`/`skeleton` 前置阶段、`authorizationQuote`/`skipReviewQuote` 授权拦截或 `finish_planning_day` 逐日锁；全新多日旅行仍按收集 → `change_title` → 只读核实与 `preview_itinerary` 草案确认 → 保存 → `submit_trip_review` 展示真实保存概览的顺序推进。程序保留的安全约束仅包括：单轮交互工具独占、重复 `tool_call_id` 拒绝、交互拒选/超时转文字等待、同一工具同类失败二次熔断与轮数/历史上限。

下一阶段可恢复保存子图应按以下边界落地，而不是直接给当前通用图加 checkpoint：

1. 计划结构化，明确日期、每日标题、核实地点与顺序。
2. 服务端记录用户批准的计划版本，修改计划使旧批准失效。
3. 按日核实 → 保存地点 → 创建或复用旅行 → 保存日标题与路线 → 查询核实。
4. 坐标异常或关键缺项暂停，用户补充后继续；失败写入先核实，不盲目重试。
5. 引入 thread/run 归属、稳定操作 ID、SQLite checkpoint 和事件序号，再支持断线续传与重启恢复。API Key 只放单次运行上下文，不进入 checkpoint、事件或日志。

本轮没有承诺后台运行，因此页面关闭/请求取消会结束执行；已写入数据不撤销，后续消息通过现有聊天历史和查询继续。

## 工具补充

- `create_trip.dayTitles`：可选 `{date,title}[]`，日期必须属于旅行且不可重复；校验失败不创建旅行。旧调用省略即可。
- `update_trip_day`：通过 `tripId/dayId/title` 改标题，`title=null` 清除；不改变日期、成员、路线或访问交通安排。
- `create_trip.operationId`、`create_day_chain.operationId`：可选幂等 ID。业务写入和结果记录在同一 SQLite 事务提交；同 ID 同参数重放原结果，不同参数拒绝。已删除的数据不会因重放而重建。
- 当前其他写工具尚未全部覆盖幂等，也未给模型调用自动附加稳定操作 ID；所以没有打开图级写入自动重试或持久化恢复。操作记录不存模型 Key，但会保存相关业务返回值，跟随地图数据库备份与删除策略管理。

## 内部接口

`GET /health` 返回进程存活状态。`POST /chat` 提供受 Bearer 内部凭据保护的 NDJSON 调试接口。

`WS /chat` 是 Web 服务到 Agent 的内部接口，不直接开放给浏览器。带 Origin 的升级请求拒绝，避免绕开现有 Web 认证；认证失败或 5 秒内未认证关闭连接。

```json
{"type":"auth","token":"内部凭据"}
```

认证成功返回 `{"type":"ready"}`；随后发送 `{"type":"chat","request":原ChatRequest}`，接收原 `ChatEvent`。`{"type":"cancel"}` 取消当前执行；连接关闭同样取消。每连接同一时间最多一轮，最多 64 个连接、4 个活动执行，消息和待发送缓冲均有大小限制。当前没有可靠事件投递或自动重连重放。

## 自测与人工验收

```bash
npx tsx scripts/test-agent-service.ts
npx tsx scripts/test-ai-planner.ts
npx tsx scripts/test-route-chain-schedules.ts
npm run type-check
npm run build
git diff --check
```

`test-agent-service.ts` 真正启动独立 Node 子进程，以 HTTP MCP 驱动隔离 SQLite，模型是本地 mock。检查新工具、幂等冲突、标题清除、安排保留、旧 Web NDJSON、内部 WebSocket 及 Agent 不打开地图数据库。它不验证真实模型规划质量、真实 provider 或生产部署。

人工测试请使用独立 `SQLITE_PATH`，避免启动后台地址补全影响生产数据：

1. 用原聊天界面连接自己的模型，先讨论两日草案，确认没有提前建旅行。
2. 明确要求保存，检查每天文艺标题写入日期栏，地点与路线正常出现。
3. 要求仅修改一天标题，检查路线、交通安排未丢失，也没有多创建一天。
4. 点击停止后继续询问保存状态，确认不声称已撤销、不重复建立已有旅行。
5. 停止 Agent 后发送消息，检查错误提示；重新启动后使用原会话继续核实。

本次按用户授权部署至现有 HTTPS 入口，真实模型行为仍需人工验收；不要将 mock 测试当作真实模型质量保证。

## 执行日志与保存概览

`submit_trip_review` 为 Agent 本地辅助工具，不扩展公开地图 MCP。它在多日行程保存或调整后从 MCP 读取真实旅行与地点名称并返回 `savedOverview`，供前端渲染已保存概览卡片（允许空休息日，不锁定后续对话）。

Agent 使用独立 `AGENT_SQLITE_PATH` 记录请求指纹、最终消息、工具结果、数据变更和完成状态。相同请求重复提交只重放结果，不再次执行模型和工具。启动时未完成请求标记 interrupted，重放已记录结果后提示用户查询实际数据并继续，不自动重放未知写入。请求指纹包含凭据的不可逆摘要用于隔离，但凭据本身不保存；换模型或 Key 后不是同一个请求。日志包含私人会话和工具结果，请按私有数据备份、删除，当前不自动清理。

这不是 LangGraph checkpoint：新一轮依旧通过聊天历史与实时查询恢复业务进度，不能保证任意崩溃点的自动续跑；原客户端不变，相同请求可取回已保存结果。仅支持单个 Agent 进程持有该日志库，不支持多副本共同启动。

核心自测：

```bash
npx tsx scripts/test-agent-flow.ts
npx tsx scripts/test-agent-service.ts
npx tsx scripts/test-agent-recovery.ts
npx tsx scripts/test-agent-tool-errors.ts
npx tsx scripts/test-agent-round-limit.ts
npx tsx scripts/test-interaction-suspend.ts
```

## 缓存友好的请求布局

工具列表及顺序固定，system 提示词固定。原始历史不改写，最新旅行上下文（`<mapannai_context>`）与必要时的运行约束（`<agent_instruction>`）仅追加到尾部，存在于当次模型请求中。这样保留静态前缀，但不承诺具体 provider 的缓存命中。

### Private diagnostic transcript

Set `AGENT_TRACE_ENABLED=true` in the same project `.env` to record private traces in `trace_records` in the existing Agent SQLite file. Records are linked by run ID and include incoming conversation/context, graph nodes, outgoing model messages/tools, parsed assistant responses, tool events, bounded upstream HTTP error details and exception stacks. Raw SSE frames and hidden reasoning are not recorded. Known credentials and signed URLs are redacted; the database remains private conversation data and is chmod 600. Retention is seven days, cleaned on startup/write, capped at 20 million characters per run; trace write failure does not replay or stop map operations. Old failures cannot be reconstructed retroactively. Test with `npx tsx scripts/test-agent-trace.ts`.

诊断开关未设置时开发默认开启、生产默认关闭；`AGENT_TRACE_ENABLED=true/false` 显式覆盖。生产镜像设置 `NODE_ENV=production`。

### Chat interaction cards

`ask_datetime`, `ask_choice` and `preview_itinerary` are Agent-only tools. Updated Web requests advertise `supportsInteractions`; an NDJSON `interaction` event renders a chat card and a separate authenticated `/api/ai/interactions` request submits a one-shot capability token to the same Agent process. The server validates options/dates and resolves only one result before the fixed 60-second deadline. Disconnect/cancel rejects the wait; late/duplicate submissions return 409. Legacy clients receive immediate `unsupported` results without waiting. Timeout switches to a text question and waits for user input; no assumptions, further tools or map writes are allowed. Preview is an unsaved textual daily outline, not a saved trip. Interaction prompts are ephemeral, while final tool results remain in normal chat history. No checkpoint or card restoration after refresh is provided in this version. No new environment settings are required.

### Replay identity and conversation isolation

Replay requires both explicit UUID `conversationId` and `requestId`, plus identical request contents/configuration. Web uses its local conversation UUID and generates a fresh request UUID on each send. Legacy clients omitting either ID get a new execution identity on every request; identical text must never retrieve another client's run. The versioned hash excludes old content-only keys. Titles are presentation only, not identity. This is request replay isolation, not cross-device chat sync or an account authorization mechanism. No environment changes are required.

Choice cards always include a built-in “none / explain in text” action, documented in the tool description so models do not add duplicate fallback options. It resolves as `declined`, not a selection or timeout. Remaining tool execution in that turn is blocked and the model is instructed to ask one open question in text and wait for a new user message.

### Draft preview and saved overview

For full multi-day trip planning, the prompt guides the model to preview drafts with `preview_itinerary` before saving, and call `submit_trip_review` after saving so the UI renders an overview read from actual saved days and marker names. Small/clear edits and answered `ask_choice` selections execute directly without redundant text confirmation gates.

## Background execution and result polling

Updated Web uses POST `/api/ai/runs` with the normal ChatRequest, UUID conversationId/requestId and a random per-request `x-run-token` (32–100 alphanumeric/hyphen characters). Response 202 returns `{id}`. GET `/api/ai/runs/{id}?after=0` with the same token returns `{status,events:[{seq,event}],cursor}` (up to 100 events); continue immediately for a full page, otherwise poll. DELETE with the same token explicitly cancels. Existing API_TOKEN authentication remains required where configured. Tokens are not URL parameters and only their hash is stored by Agent. Persist the returned run ID, token, conversation association and cursor locally; never infer identity from titles/text. iOS adoption is not implemented here.

New tasks run independently of subscribers. Web restores pending polling on page startup, preserves final messages and cursor, and resumes unexpired interaction cards. Partial output is journaled as cumulative `partial` events at one-second intervals; final assistant messages replace partial text. Closing a page does not cancel. The Stop button sends DELETE; original `/api/ai/chat` retains legacy streaming/cancel behavior.

Events live in the same Agent SQLite file. Model keys remain in memory. This survives client disconnection, not execution process crashes: completed results remain retrievable after restart; formerly running tasks become `interrupted`. Do not automatically replay uncertain writes. It is not LangGraph checkpoint recovery. Pending interactions still expire after 60 seconds and fall back to waiting for text.

### 图片输入

用户消息可附加 `images: string[]`，最多4个HTTPS图片URL；content仍是文本，旧客户端无需变更。Web复用已有COS上传，支持每张10MB以内JPG/PNG/WebP、预览及发送前移除。模型请求在传输边界转成标准Chat Completions的text/image_url内容块。模型必须支持视觉输入且能够访问该URL；图片会交给用户配置的第三方模型服务，请勿上传敏感证件。

### 工具失败反馈

工具循环将已知流程拦截原因、参数字段路径与校验码作为tool结果加入历史，供模型下一轮修正。结果带code及executed（false或unknown）；调用进入MCP后异常不能保证未写入，必须先查询再操作。未知异常正文不透传，脱敏trace记录工具、错误类型和执行阶段。上游已返回的MCP isError结果仍按原协议送回模型。取消、模型请求失败及执行上限属于终止性错误，只能交由客户端展示并由后续请求继续，不自动重试未知写入。
