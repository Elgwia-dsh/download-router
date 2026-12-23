# API-CONTRACT — 对外行为、参数、错误码与内部接口契约（Phase 0 冻结稿）

> 版本：Phase 0 设计冻结稿（2026-12-24）  
> 状态：**已冻结并完成 D1–D6 修订（2026-12-24）；Phase 0 已按本稿实现纯策略/接口/测试；生产 TaskService/FileTaskStore/Worker 尚未实现**。
> 配套：`ARCHITECTURE.md` / `TASK-LIFECYCLE.md` / `PREDICTION-ENGINE.md`。Phase 0 只冻结对外行为/接口契约，不冻结内部存储技术实现细节。

## 1. 接口层次

1. **核心公共入口（未来公共 API/CLI；Phase 1 实现）**：统一接收下载请求与任务查询/取消/校验；host-agnostic，不依赖 DSH/MCP 类型。
2. **DSH 适配层工具（当前已存在）**：`download / download_status / download_baseline / download_probe`，后续新增取消/任务查询/校验操作时保持旧工具/旧字段兼容（不在 Phase 0 实现新工具）。工具参数映射为核心请求（`sessionId` 由宿主会话提供，不作为模型参数）。
3. **插件 ↔ 内核 CLI/JSON**：复用/版本化现有 `bin/dl.js` JSON 契约，后续增加 `contractVersion`/`--capabilities`；Phase 0 只写契约文档，不改 CLI/插件代码。
4. **TaskStore 七方法接口**：内部契约，详细签名/语义见 `ARCHITECTURE.md` 第 7 节；接口定义文件 `lib/task/task-store.js`（Phase 0 新增，不含生产实现）。

## 2. 请求参数、默认值与规范化

| 参数 | 类型/取值 | 默认 | 校验/规范化要点 |
| --- | --- | --- | --- |
| `url` | string，http/https | 必填 | `canonicalizeUrl`：协议/主机小写、默认端口、去 fragment；**保留 path 原样与查询串原始顺序/重复键/编码/签名/过期/token 等所有参数**；不排序、不删参数、不重编码签名；非法 URL → `INVALID_URL` |
| `dest` | string（绝对/相对由策略解析） | 缺省：`destDir` + URL 文件名 | `canonicalizeDest`：跨平台路径规范化；Phase 1 在调用前对最深存在祖先做 `realpath` 解析符号链接/junction/重解析点并拼接不存在尾段；无法解析/权限错误 fail closed；Windows 分隔符/盘符/UNC/长路径/大小写不敏感；POSIX 大小写敏感；不假设 macOS 同 POSIX；最终组件符号链接/非普通文件按冲突策略拒绝 |
| `onConflict` | `"fail" | "rename" | "overwrite"` | 见第 3 节（缺省按配置/内置 fail，来源可区分） | 显式与 `overwrite` 矛盾拒绝 `CONFLICTING_PARAMS`；目录/多文件/unknown 不允许 overwrite |
| `overwrite` | boolean 旧别名 | 未传 | `true` → 显式 overwrite（仅单文件）；`false` → 显式 fail（阻止配置默认 overwrite/rename）；与显式 `onConflict` 矛盾拒绝（一致组合允许） |
| `checksum` | string（默认 algo=sha256）或 `{algo, value}`；algo `sha256`/`md5` | 无 | 严格算法/长度/hex 校验；hex 统一小写；未知算法 `UNSUPPORTED_CHECKSUM_ALGO`；非法值 `INVALID_CHECKSUM`；与 `sha256` 别名冲突拒绝 |
| `sha256` | string（旧字段） | 无 | 等价 `{algo:"sha256", value}`；与 `checksum` 同给须规范化后一致，否则 `CONFLICTING_PARAMS` |
| `verify` | `"on-demand" | "always"` | `"on-demand"` | 默认按需；有 checksum/可信上游 hash 时必校验（不被 on-demand 取消）；always 无预期时计算摘要但 `verified:false` 并说明缺少可信预期；非法值 `INVALID_ARGUMENT` |
| `executionMode` | `"auto" | "sync" | "background"` | `"auto"` | 等待策略，不入任务参数指纹；sync 等待不超过 `waitBudgetMs` |
| `waitBudgetMs` | 非负整数毫秒 | 配置默认建议 30000（可调） | **调用方等待预算**；≤工具上限（超限 `INVALID_ARGUMENT`/`WAIT_BUDGET_TOO_LARGE`）；0 允许；**D6：sync 仍为 decision wait（effectiveWaitBudgetMs=0，上层不等待直接返回 accepted），auto 在 waitBudgetMs=0 时直接 decision background（reason zero_wait_budget）**；不修改任务执行参数 |
| `timeoutMs` | 正整数毫秒 | 配置默认 600000 | **任务执行超时**（Worker 全程预算）；创建时冻结；active 参数不一致冲突；运行中不可改 |
| `special` | `"ytdlp" | "git"` 或 null | null | null/空串归一 null；非法值 `INVALID_ARGUMENT` |
| `mirrors` | boolean | 配置 `mirrors`（默认 true） | 有效值参与兼容判断 |
| `refreshBaseline` | boolean | false | 触发型（见 TASK-LIFECYCLE 第 8 节）；纳入兼容判断；completed 新请求 true 不复用 |
| `force` | boolean | false | 跳过 completed 快速复用并创建新任务（**与 `reverify:true` 同时出现 → `CONFLICTING_PARAMS`，不得转为新建/下载**）；**不绕过默认 `onConflict:"fail"`**（目标存在仍按冲突策略返回 `DESTINATION_EXISTS`/建议或按显式 rename/overwrite 处理）；同键非终态任务不得绕过：queued/inspecting/probing/running/verifying/recovering → `TASK_ALREADY_ACTIVE`；**interrupted（尚未恢复，非 active 但非终态）→ `TASK_RECOVERY_PENDING`**；绝不创建第二个任务 |
| `reverify` | boolean | false | 只重新验证已有 completed 文件，不下载/不建新任务；**D1：复用 TTL 过期/关闭不阻断、绝不转为新建/下载；与 `force:true` 或 `refreshBaseline:true` 同时出现 → `CONFLICTING_PARAMS` 拒绝**；需可信预期（否则 `CHECKSUM_REQUIRED`）；校验前后必须检查文件身份（同只读句柄 fstat + 路径 lstat；presence=regular_file、reliable、size/mtimeMs/fileId/changeTimeMs(如 ctime) 前后可靠一致、handleMatchesPath；保留平台可靠支持的额外变更时间）；期间变化返回 `ARTIFACT_CHANGED_DURING_VERIFICATION` 且绝不 `verified:true`；无法可靠确认未变化/身份或 changeTime 不可得必须 fail closed（`ARTIFACT_IDENTITY_UNAVAILABLE`/`unverified`）；Phase 1 实现要求，Phase 0 不实现文件锁/真实校验链路 |
| `sessionId`（非模型参数） | 宿主/调用方身份 | 由适配器传入 | 会话隔离/幂等键组成部分；核心不依赖 DSH 类型 |
| `parentTaskId`（可选内部） | string | null | 仅追溯（force/重试等），不参与键 |

**通用规则**：未知参数按现有工具 schema 拒绝（additionalProperties:false）；类型错误 → `INVALID_ARGUMENT`；数值必须为正整数（按各自字段定义）；规范化/校验在任务创建前完成，失败不创建任务、不写文件。

## 3. onConflict / overwrite 显式参数优先级（补充规则 1）

```text
effective = resolveConflictRequest({ onConflict?, overwrite?, configDefault? })
→ { policy: "fail"|"rename"|"overwrite", source: "explicit"|"explicit-alias"|"config"|"default", error? }
```

| 显式 `onConflict` | 显式 `overwrite` | 解析结果 | source |
| --- | --- | --- | --- |
| 未传 | 未传 | 配置 `download.conflictPolicy`（若设置）否则内置 `fail` | `"config"` / `"default"` |
| `"fail"` | 未传 | `fail` | `"explicit"` |
| `"rename"` | 未传 | `rename` | `"explicit"` |
| `"overwrite"` | 未传 | `overwrite` | `"explicit"` |
| 未传 | `true` | `overwrite`（后续仍校验仅 file） | `"explicit-alias"` |
| 未传 | `false` | `fail`（显式非覆盖，覆盖配置默认 overwrite/rename） | `"explicit-alias"` |
| `"overwrite"` | `true` | `overwrite`（一致） | `"explicit"` |
| `"fail"` | `false` | `fail`（一致） | `"explicit"` |
| `"rename"` | `false` | `rename`（一致，不覆盖） | `"explicit"` |
| `"fail"` | `true` | **`CONFLICTING_PARAMS`** | — |
| `"rename"` | `true` | **`CONFLICTING_PARAMS`** | — |
| `"overwrite"` | `false` | **`CONFLICTING_PARAMS`** | — |
| 非法值/类型 | 任意 | `INVALID_ARGUMENT` | — |

- **显式 `onConflict` 优先级最高**（不被配置覆盖）；`overwrite` 是显式别名；**用户显式传入 fail 与系统默认 fail 必须可区分**（`source="explicit"`/`"explicit-alias"` vs `"default"`/`"config"`），记录于 TaskRecord/结果/日志；显式 fail 遇到 `overwrite:true` 拒绝，而系统默认 fail 在仅传 `overwrite:true` 时被该显式选择替换为 overwrite（无矛盾）。不提供全局 `compat.legacyDefaults`。

## 4. 产物类型与冲突策略（R1 / R3）

| artifactType | 判定（按实际输出，不按工具名） | 允许策略 | 目标已存在时行为 |
| --- | --- | --- | --- |
| `file` | 单个普通文件输出 | `fail / rename / overwrite` | fail → `DESTINATION_EXISTS`（建议 rename/overwrite）；rename → 新名；overwrite → 原子替换（拒绝符号链接/目录/重解析点） |
| `directory` | 输出含目录（如 git clone 实际目录） | `fail / rename` | fail → `DESTINATION_EXISTS`（只建议 rename）；rename → 不重名新目录；overwrite → `OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY` |
| `multi_file` | 多个独立文件输出（含 yt-dlp 多输出） | `fail / rename` | 同上（目录型规则） |
| `unknown` | 无法确定输出数量/类型 | `fail / rename`；请求 overwrite 在参数校验阶段拒绝（`OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY`） | 同上 |

- `rename` 命名：保留扩展名，stem 追加 ` (n)`（n 从 1 起）：`a.zip → a (1).zip`、无扩展名 `a → a (1)`；遵守平台长度上限（截断 stem、保留扩展名）、Windows 保留设备名/非法字符/尾点空格、NFC 归一；上限（如 9999）后 `RENAME_EXHAUSTED`。
- **rename 目标在任务开始写入前确定**并登记 `destinationClaim`；并发任务经 TaskStore 单写者队列 + 非终态唯一 claim 不会分到同名；重试沿用同一 `finalPath`/暂存目录；发布时被外部抢占 → `DESTINATION_CREATED_CONCURRENTLY`，不静默改名。
- 目录型/多文件显式 overwrite 一律拒绝并返回清晰错误（不静默降级为 fail/rename）。
- 错误信息要求：`DESTINATION_EXISTS` 必须包含目标路径、目标已存在事实、建议（单文件：`rename`/`overwrite`；目录/多文件：仅 `rename`）；不得自动改名/覆盖。

## 5. 校验（R5 + 补充规则 3/4）

### 5.1 算法注册表

| algo | hex 长度 | weak | 说明 |
| --- | --- | --- | --- |
| `sha256` | 64 | false | 默认推荐算法 |
| `md5` | 32 | true | 仅用户显式指定时可用；结果 `weakAlgo:true`、文档标注不推荐安全敏感场景 |

首批仅这两种；`checksum.js` 提供注册接口（未来 SHA-512/BLAKE3 可扩展，不在 Phase 0 实现）。输入严格校验：算法名合法（大小写归一）、hex 长度精确、纯十六进制（允许大小写输入，输出小写）、去首尾空白；非法 → `INVALID_CHECKSUM`/`UNSUPPORTED_CHECKSUM_ALGO`。

### 5.2 信任等级（不能仅凭 HTTPS 认定上游哈希可信）

| trustLevel / expectedSource | 含义 | 可产生 `verified:true` |
| --- | --- | --- |
| `request` | 用户显式提供并严格校验的预期哈希（`checksum`/`sha256`） | 是（比对匹配时） |
| `upstream_official` | **官方信任白名单来自核心内部可信配置（trustPolicy）**：只能由核心从可信本地配置或代码内置受信默认值加载；**不是外部请求参数，不是适配器可以自行提供/覆盖的配置**；下载请求、远端响应头/页面/元数据、适配器或下载来源不能自行声明/覆盖官方身份或信任等级。适配器只提交 provenance 事实（来源 id/主机/API/TLS 校验结果/精确产物绑定/获取时间/字段位置），由核心 policy 对照内部 trustPolicy 判定；须通过正确 TLS 校验（不跳过/不接受降级/非白名单重定向）+ 精确产物绑定 | 是（比对匹配时） |
| `upstream_unverified` | 普通网页/任意 URL/非白名单镜像/仅 HTTPS 但没有官方来源绑定等 | **否**；只可展示/诊断，不当作预期哈希 |
| `none` | 无预期 | 否 |

- **HTTPS 本身不等于可信**；无法确认官方来源/精确产物绑定、来源不在可信配置白名单、或由下载来源/适配器自行声称官方身份/信任等级的 hash 一律 `upstream_unverified`，不用于声明校验成功。**trustPolicy 只由核心内部从可信本地配置或代码内置受信默认值加载**：它不是外部请求参数（工具/API schema 不接受），不是适配器能提供或覆盖的配置；绝不从下载请求参数、远端响应/页面/元数据或适配器配置读取/合并。适配器只能提供 provenance 事实，信任等级由核心 policy 对照内部 trustPolicy 判定，适配器不得自报/写入 `trustLevel`/`official`。
- `verify` 语义：请求/可信上游有预期 → 必校验；默认 `on-demand` 且无可信预期 → 不计算哈希（`status:"not_requested"`、`verified:false`）；`verify:"always"` 且无可信预期 → 计算默认 sha256（`status:"computed"`、`verified:false`，并在消息/字段明确“缺少可信预期哈希，无法完成预期哈希验证”）；`status:"size_only"` 永不 `verified`；不匹配 → 任务 `failed`（`CHECKSUM_MISMATCH`），不发布、不报成功。
- 流式哈希：Phase 1 实现对任务暂存文件用流式读取/写入（例如 `createReadStream/createHash` 或下载时增量 hash），不得把整个文件读入内存；Phase 0 仅纯函数策略（算法规格/计划/比较/格式化），不做文件 IO。
- `reverify:true`：只对已有 completed 任务的当前最终文件重新计算摘要并与可信预期比对，不下载/不重新发布/不创建新任务；**校验前、校验后都必须取得可靠文件身份**：同一只读句柄 `fstat` + 路径 `lstat` 一致（`handleMatchesPath`），presence=regular_file、reliable、fileIdAvailable、changeTimeAvailable（记录平台可靠支持的额外变更时间如 ctime），size/mtimeMs/fileId/changeTimeMs 前后全部一致；期间任一变化 → `ARTIFACT_CHANGED_DURING_VERIFICATION`、`verification.status="unverified"`，绝不 `verified:true`；无法可靠确认未变化/身份或 changeTime 不可得/句柄与路径不一致 → fail closed `ARTIFACT_IDENTITY_UNAVAILABLE`（status unverified，不 verified）；仅 Phase 1 实现要求，Phase 0 不实现文件锁或真实校验链路；**D1：`reverify:true` 不因复用 TTL 过期/`reuseCompleted:false`/`completedAt` 缺失而转为新建/下载，TTL 只限制快速复用、不延长；与 `force:true` 或 `refreshBaseline:true` 同时出现 → `CONFLICTING_PARAMS` 拒绝**；详见 TASK-LIFECYCLE 第 4.2 节。

### 5.3 校验结果结构（与 artifact 身份观测分离）

```json
{
  "verified": false,
  "verification": {
    "status": "not_requested | computed | verified | mismatch | size_only | unverified",
    "algo": "sha256 | md5 | null",
    "expected": "hex | null",
    "actual": "hex | null",
    "expectedSource": "request | upstream_official | upstream_unverified | null",
    "trustLevel": "request | upstream_official | upstream_unverified | none",
    "weakAlgo": false,
    "verifiedAt": "ISO8601 | null"
  },
  "sizeCheck": {
    "status": "ok | mismatch | not_available",
    "expectedBytes": 123,
    "actualBytes": 123
  }
}
```

- 只有 `verification.status="verified"`（且来源可信、比对匹配）时 `verified=true`；`computed/not_requested/unverified/size_only` 永不为 true。
- 结果不得用 `valid` 或类似词暗示文件已通过 SHA-256；文件身份观测见 `artifact`（`TASK-LIFECYCLE` 第 5 节）。

## 6. URL/路径规范化规则（补充规则 6）

- **URL**：`new URL()` 仅用于校验与协议/主机/默认端口/fragment 归一；**保留 pathname 原样、保留查询串原始字节顺序/重复键/编码/签名/过期/token/userinfo**；不排序 query、不删除参数、不重编码签名段、不改变大小写路径；规范化结果与原始 URL 均可在请求记录中对比；签名 URL 查询顺序不同视为不同资源（不合并幂等键）。
- **路径**：Phase 0 纯函数 `canonicalizeDestLexical({dest,destDir,url,platform})` 负责跨平台词法规则（Windows 分隔符/盘符/UNC/长路径前缀/大小写不敏感；POSIX 大小写敏感、分隔符 `/`；不假设 macOS 不敏感）；**符号链接/junction/重解析点解析由 Phase 1 在调用前通过 `realResolve` 完成**并传入规范化结果；不能解析/无权限则 fail closed；路径尾分隔符归一；展示保留 requestedDest；最终组件符号链接/非普通文件由冲突策略拒绝。纯函数不调用 fs，测试通过注入平台/path 实现。

## 7. 幂等复用与参数兼容矩阵（R2/R6）

幂等键 `(sessionId, urlCanonical, destCanonical)`；兼容矩阵完整表见 `TASK-LIFECYCLE.md` 第 3.2 节（scope='active' 的参数比较用于所有非终态任务，包括 interrupted/recovering；completed 比较内容+校验要求+refreshBaseline；`timeoutMs/onConflict` 不参与 completed 复用判定；`executionMode/waitBudgetMs/force/reverify` 为等待/控制参数不入指纹）。**状态分类与占用**：`interrupted` 不是 active 执行态但仍是 `non-terminal`；`non-terminal` 包含 interrupted/recovering，均继续占用 `idempotencyKey` 与 `destinationClaim`；`isActiveState(interrupted)=false`、`isNonTerminalState(interrupted)=true`；只有进入终态（completed/failed/canceled）才原子释放占用。行为摘要：

- 活跃执行态（queued/inspecting/probing/running/verifying）同键兼容 → 复用同一 `taskId`（不创建第二任务/执行器）；参数不一致 → `TASK_PARAMETER_CONFLICT`（返回差异字段与 `taskId`，不静默复用/忽略）。
- **recovering** 同键兼容 → `await_recovery`（返回既有 `taskId`/status recovering，不新建）；不一致 → `TASK_PARAMETER_CONFLICT`；force → `TASK_ALREADY_ACTIVE`。
- **interrupted（尚未恢复）** 同键兼容 → `await_recovery`（返回既有 `taskId`/status interrupted，TaskService 触发/加入恢复，不新建）；不一致 → `TASK_PARAMETER_CONFLICT`；force → `TASK_RECOVERY_PENDING`；不得绕过旧任务直接创建第二个任务。
- completed 同键兼容且文件身份/校验要求/TTL 通过 → 快速复用结果（`reused:true`）；否则不复用 → 新任务（受 `onConflict` 约束）。**`reverify:true` 例外（D1）：只重新校验已有文件，即使 TTL 过期/复用关闭也不得转为新任务/下载；`force:true` 或 `refreshBaseline:true` 与 reverify 冲突 → `CONFLICTING_PARAMS`；参数不兼容 → `TASK_PARAMETER_CONFLICT`，不新建任务。**
- failed/canceled（终态）→ 新任务（终态释放占用）。
- `force:true` → 跳过 completed 复用并创建新任务；**不绕过默认 `onConflict:"fail"` 或显式冲突策略**：目标已存在按 `onConflict` 处理（默认 fail 返回 `DESTINATION_EXISTS`；只有显式 `overwrite:true`/`onConflict:"overwrite"`（仅文件）或 `rename` 才允许对应行为）；同键非终态任务不能绕过：queued/inspecting/probing/running/verifying/recovering → `TASK_ALREADY_ACTIVE`；interrupted → `TASK_RECOVERY_PENDING`。
- `reverify:true` → 只重新验证已有文件，不下载、不建新任务；校验前后身份/changeTime 检查（见 5.2）；**TTL 过期/复用关闭不阻断、不转为 create_new（D1）**；与 `force:true`/`refreshBaseline:true` 冲突返回 `CONFLICTING_PARAMS`（见 4.2/5.3、TASK-LIFECYCLE 4.2）。
- `refreshBaseline:true` → 触发型，纳入兼容；不复用 completed。
- completed 快速身份检查 = `size + mtime + fileId` 三项全部匹配且可靠；fileId 不可得 → 不得快速复用、不得伪造；身份检查≠SHA-256 校验；校验要求不兼容 → 不复用（除非显式 reverify 且预期合法）；TTL 默认 30 天可配/可关闭，过期不删文件且不阻断 reverify；请求要求 `verify:"always"` 时已存 `computed` 不能替代 `verified`。

## 8. 结果 Schema（结构化 + 旧字段兼容）

### 8.1 完成（completed；同步返回或查询/复用结果）

```json
{
  "ok": true,
  "status": "completed",
  "task_id": "uuid",
  "execution_mode": "auto|sync|background",
  "reused": false,
  "reuse": {
    "kind": "active|completed|null",
    "reason": "string",
    "identity_check": "match|mismatch|unavailable|not_checked",
    "reverified": false
  },
  "path": "final absolute path",
  "size": 123,
  "verified": false,
  "verification": { "status": "not_requested", "algo": null, "expected": null, "actual": null, "expectedSource": null, "trustLevel": "none", "weakAlgo": false, "verifiedAt": null },
  "artifact": { "presence": "regular_file", "identityCheck": "match|mismatch|unavailable|not_checked", "checkedAt": "ISO8601" },
  "estimated_seconds": 3.2,
  "duration_ms": 2500,
  "contractVersion": 1
}
```

- 旧字段 `ok, path` 保留；旧 `text` 摘要继续生成（精简；细节不默认进上下文）；旧 `sha256` 仅在计算了 sha256 时出现（`verify:"always"` 或请求 checksum；默认不计算）。`verified` 仅由 `verification.status="verified"` 推出。

### 8.2 受理/进行中/失败（后台与查询）

```json
{ "ok": true, "status": "accepted", "task_id": "uuid", "execution_mode": "background", "estimated_seconds": 120, "confidence": 0.8 }
{ "ok": true, "status": "queued|inspecting|probing|running|verifying|recovering|interrupted", "task_id": "uuid", "progress": { "downloaded": 0, "total": null, "speed_bps": 0 }, "prediction": { "remaining_seconds": null, "confidence": 0 } }
{ "ok": false, "status": "failed", "task_id": "uuid", "error_code": "CHECKSUM_MISMATCH", "retryable": false, "message": "short message", "verification": { "...": "..." } }
```

- 失败不返回 `status:"completed"`；校验不匹配必须 `failed`；`error_code`/`retryable` 见第 9 节；详细 `attempts/tiers` 只存本地事件/诊断，默认不返回。
- `download_status` 旧无参行为保留（系统状态）；后续新增可选 `task_id` 查询单任务/分页列表（Phase 3 实现，不在 Phase 0 代码中）。

## 9. 错误码表（Phase 0 冻结命名；实现按阶段落地）

| 错误码 | 分类 | retryable | 说明 |
| --- | --- | --- | --- |
| `INVALID_ARGUMENT`、`INVALID_URL`、`CONFLICTING_PARAMS`、`WAIT_BUDGET_TOO_LARGE` | 参数 | false | 参数非法/矛盾/等待预算超上限 |
| `INVALID_CHECKSUM`、`UNSUPPORTED_CHECKSUM_ALGO`、`CHECKSUM_REQUIRED` | 校验参数 | false | 格式/长度/hex/算法不支持；reverify 无可信预期 |
| `OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY` | 策略 | false | 目录/多文件/unknown 禁止 overwrite（建议 rename） |
| `DESTINATION_EXISTS`、`DESTINATION_DENIED`、`RENAME_EXHAUSTED` | 目标 | false | 目标已存在（含建议）/路径安全拒绝/改名耗尽 |
| `DESTINATION_BUSY`、`DESTINATION_CREATED_CONCURRENTLY` | 并发 | true | 目标被活跃任务声明/发布时被外部抢占 |
| `TASK_NOT_FOUND`、`TASK_PARAMETER_CONFLICT`、`TASK_ALREADY_ACTIVE`、`TASK_RECOVERY_PENDING`、`TASK_NOT_TERMINAL`、`ARTIFACT_MISSING`、`ARTIFACT_NOT_REGULAR` | 任务/产物 | `TASK_RECOVERY_PENDING` 可重试（true），其余 false | 会话内不存在/参数冲突（含差异字段与 taskId）/活跃冲突/同键任务 interrupted 待恢复不可创建并行新任务/删除非终态/当前文件缺失或非常规 |
| `STALE_VERSION`、`STATE_CONFLICT`、`ILLEGAL_TRANSITION`、`DUPLICATE_TASK_ID`、`DUPLICATE_ACTIVE_KEY`、`DESTINATION_CLAIM_CONFLICT`、`LEASE_OWNED_BY_OTHER`、`LEASE_EXPIRED`、`STORE_BUSY`、`STORE_CORRUPT`、`STORE_IO_ERROR` | TaskStore/并发 | 视情况（`STALE_VERSION`/`STORE_BUSY`/`STORE_IO_ERROR` 可重试；其余 false） | CAS/状态/唯一键/租约/锁/损坏隔离 |
| `REUSE_IDENTITY_MISMATCH`、`REUSE_EXPIRED`、`REUSE_VERIFY_REQUIRED`、`REUSE_VERIFY_FAILED` | 复用 | false | 身份不符或不可用/过期/校验要求不满足（不静默复用） |
| `ARTIFACT_CHANGED_DURING_VERIFICATION`、`ARTIFACT_IDENTITY_UNAVAILABLE` | 产物/校验 | CHANGED 可重试；UNAVAILABLE false | `reverify` 校验期间文件身份变化（含 size/mtime/fileId/changeTime(ctime)/路径句柄不一致；绝不 verified:true）/身份、fileId 或可靠 changeTime 无法获取（fail closed，verification unverified） |
| `NETWORK_UNAVAILABLE`、`SOURCE_CHANGED`、`RANGE_NOT_SUPPORTED`、`SIZE_MISMATCH`、`CHECKSUM_MISMATCH`、`VERIFICATION_UNAVAILABLE` | 传输/校验 | 按错误类型（`NETWORK_UNAVAILABLE`/`SOURCE_CHANGED`/`SIZE_MISMATCH`/`CHECKSUM_MISMATCH` 可重试；`RANGE_NOT_SUPPORTED` false 或以从头重下策略处理；`VERIFICATION_UNAVAILABLE` false） | 失败不得伪报成功/verified；换路策略后续阶段 |
| `TIMEOUT`、`CANCELED`、`RESOURCE_LIMIT`、`ENGINE_UNAVAILABLE`、`UNSUPPORTED_SOURCE` | 任务/执行 | `TIMEOUT`/`RESOURCE_LIMIT` 可重试；`CANCELED` false；引擎/来源按情况 | 任务超时（timeoutMs）/取消/资源限制/引擎/来源不支持 |

- 错误对象：`{code, message?, retryable, details?}`；`message` 简短；路径/URL 脱敏（敏感 query/token 不入默认结果/日志）；详细诊断只在本地/按权限查看。旧版返回的 `reason/error` 文本保留兼容映射。

## 10. 插件 ↔ 内核 CLI/JSON 契约（版本化，后续实现）

- 现有 `bin/dl.js`：`dl <url> [--dest P] [--sha256 H] [--timeout MS] [--mode ...] [--special ...] [--refresh] [--no-mirrors] [--status] [--baseline] [--probe URL] [--result FILE]`；退出码 0/1/2；JSON 输出。**Phase 0 不改其运行代码**；后续版本保留旧参数/字段（只增不改）。
- 新增（Phase 1/2 实施）：`--capabilities` 返回 `{name, version, contractVersion, features[], limits{}}`；结果顶层 `contractVersion`；插件启动/首次调用校验内核 `contractVersion` 支持范围，不兼容返回 `INCOMPATIBLE_KERNEL` 与修复指引（明确错误，不静默）。
- 权限继续通过宿主/环境变量上限传递；核心不把 DSH 字段写入公共契约。`DL_HOST_MODE/DL_HOST_ROOTS/DSH_PERMISSION_MODE/DSH_WORKSPACE_ROOT/DL_ALLOWED_DEST_ROOTS` 兼容保留（后续阶段迁移前不变）。
- 版本兼容矩阵记录于发布说明/README：插件版本 ↔ 内核版本范围；DSH `engines.dsh` 升级时同步更新（既有风险）。
- 统一任务契约（内部）：请求含 `sessionId/url/dest/onConflict/overwrite/checksum/sha256/verify/executionMode/waitBudgetMs/timeoutMs/special/mirrors/refreshBaseline/force/reverify`；响应/事件结构见第 8 节；错误码见第 9 节；TaskStore 见 ARCHITECTURE 第 7 节。

## 11. DSH 适配层边界

- DSH 插件仓库保留工具注册/`sandboxPolicy`/webServer 端点/`client/client.js` 面板/`cordis.patch.yml`/`market/index.json`；市场索引继续随插件仓库发布与维护（D1）。
- 工具侧 `sessionId` 从宿主会话取（现有 `sessionIdOf`）；面板会话隔离与切换收起需先验证宿主 HTTP/客户端会话 API（R7 前置，未验证前不能实现/宣称）。
- 面板数据接口旧字段（`ok/tasks/active/now`）后续保持兼容，新增字段只增不删。
