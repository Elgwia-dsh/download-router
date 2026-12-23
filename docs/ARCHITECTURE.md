# ARCHITECTURE — dsh-download-router / multiroute-dl 架构设计（Phase 0 冻结稿）

> 版本：Phase 0 设计冻结稿（2026-12-24）  
> 状态：**已冻结并完成 D1–D6 修订（2026-12-24）；Phase 0 已按本稿实现纯策略/接口/测试；生产 TaskService/FileTaskStore/Worker 尚未实现**。
> 口径：本文与 `TASK-LIFECYCLE.md`、`API-CONTRACT.md`、`PREDICTION-ENGINE.md` 配套；已纳入 R1–R8 决策与舰长第 1–8 条补充规则。

## 1. 目标与边界

1. **Host-agnostic 方向（D1）**：项目未来脱离 DSH，成为任何 AI Agent / MCP Host / 自动化系统可复用的下载工具。不再区分“DSH 版 / 普适版”两套实现；DSH 只是当前的一个适配器。核心层不得出现 DSH 类型/服务名/MCP 协议语义。
2. **仓库归属（已确认）**：
   - 内核/核心仓库 `download-router`（npm 包 `multiroute-dl`）：未来 host-agnostic 核心（传输执行、来源适配、调度、任务模型/存储接口、公共 API/CLI）、四份设计文档 `docs/`。
   - DSH 适配仓库 `dsh-download-router`（npm 包 `dsh-multiroute-dl`）：只保留 DSH 适配层（工具注册、sandboxPolicy 权限接入、webServer 端点、client 面板）与 `market/index.json` 市场索引。
   - 本阶段**不新建包、不移动现有文件、不改包名/发布结构/市场索引注册方式**。新增模块先放在核心仓库 `lib/policy/`、`lib/task/`，不提前拆包；未来需要独立发布时再迁移。
3. **职责边界**：

| 层 | 职责 | 不负责 |
| --- | --- | --- |
| AI Agent / Host 适配层（DSH 插件、未来 MCP/CLI 适配器） | 接收调用、传递会话/调用者身份、权限上限来源、等待预算、结果呈现/面板 | 选线路、算速、重试、校验、文件冲突决策 |
| TaskService（Phase 1 实现） | 统一入口、参数校验/规范化、幂等/冲突/校验策略编排、任务生命周期、等待/后台等待编排、取消/状态/结果、会话隔离 | 传输实现、线路测速、哈希计算实现细节 |
| TaskStore（接口；Phase 0 定义） | 任务记录持久化、CAS 状态变更、原子领取/lease、幂等键与目标声明唯一性、恢复/清理 | 网络/下载、调度、用户文件删除 |
| Worker / 执行器（Phase 1 实现；D3 同宿主） | 持 lease 驱动任务，调用内核执行、进度/事件、取消、校验/发布前收尾 | 跨宿主常驻；决定业务目标 |
| 内核 multiroute-dl | 来源识别/适配、线路探测/调度（legacy 默认，smart Phase 2 可选）、传输栈、下载续传/重试、校验、原子发布原语 | 宿主/MCP 语义；AI 选线路 |

4. **进程模型（D3）**：后台 Worker 仅允许同一宿主生命周期内运行，不允许 detached 独立进程跨 DSH 宿主重启继续下载。工具调用返回 accepted 后任务可在宿主仍存活期间继续；宿主退出/插件 dispose 时 Worker 终止并持久化中断状态；下次宿主启动由恢复流程扫描接管（可安全续传则继续，否则明确失败/重来）。不设计跨宿主守护进程/跨宿主锁。

## 2. 目标架构与调用流程

```mermaid
flowchart TB
  subgraph Host[AI Agent / Host 适配层]
    DSH[DSH 插件：tools / panel / sandboxPolicy]
    FUT[未来 MCP / CLI / SDK 适配器]
  end
  subgraph Core[核心：download-router (multiroute-dl)]
    API[统一任务入口 API / CLI]
    TS[TaskService（Phase 1）]
    POL[policy 纯函数（Phase 0）]
    STORE[(TaskStore 接口；Phase 1 FileTaskStore)]
    W[同宿主 Worker（Phase 1）]
    K[内核：router / transport / scheduler / adapters]
  end
  DSH --> API
  FUT --> API
  API --> TS
  TS --> POL
  TS --> STORE
  TS --> W
  W --> STORE
  W --> K
  K --> FS[(允许写入根/暂存/最终文件)]
  STORE --> DATA[(dataDir 任务记录/事件/基线)]
```

**请求流程（目标；Phase 0 不实现运行代码）**：
1. 适配层收集请求与会话/权限上限/等待预算；
2. 参数校验与规范化（URL、dest、冲突参数、校验、超时）；
3. TaskStore 单写者/事务语义下幂等复用检查（active/completed/failed/canceled）、参数兼容性比较、冲突策略（fail/rename/overwrite）与目标声明；必要时创建任务并持久化 `queued`；
4. Worker 领取任务（CAS + lease）→ inspecting（来源/产物类型/资源探测）→ probing → running（所有传输只写任务暂存路径）→ verifying（按策略校验/大小检查）→ 发布（原子、按冲突策略）→ completed；
5. 同步等待者只等待任务状态（`waitBudgetMs` 内），到期返回 accepted + 同一 `task_id`，不重启下载；后台任务由 Worker 继续到终态；结果可后续查询。

## 3. 模块划分（核心仓库）

```text
lib/
  policy/
    conflict.js      # 产物类型/冲突参数归一、文件vs目录策略校验、rename候选、冲突错误（纯函数）
    checksum.js      # 算法注册(SHA-256/MD5)、输入严格校验、校验计划/信任等级、摘要比较、结果格式化（纯函数）
    idempotency.js   # URL/dest规范化、参数指纹/兼容矩阵、复用决策、completed复用评估（纯函数）
    timeouts.js      # 任务执行超时 vs 调用等待预算的规范化/分离（纯函数）
    errors.js        # 错误码常量与元数据（纯函数/常量）
  task/
    task-store.js    # TaskStore 七方法接口定义 + JSDoc typedef + 形状断言（Phase 0 无生产实现）
  router.js / transport.js / routes.js / special.js / guard.js / permission.js / ...
  # Phase 0 不修改这些生产执行文件
```

- **Phase 0 只实现** `lib/policy/*` 纯函数 + `lib/task/task-store.js` 接口定义 + 契约测试（测试专用 MemoryTaskStore）与本地 fixture；**不实现 TaskService/Worker/FileTaskStore/EWMA/新 MCP 工具/生产执行链路改造**。
- 依赖方向：适配器 → 核心公共 API → TaskService → policy/TaskStore/Worker → 内核传输；内核不反向依赖 DSH/TaskService 业务类型。

## 4. 数据与文件布局（目标）

```text
<dataDir>/
  tasks/<task_id>/
    state.json          # TaskRecord（原子替换；唯一权威状态）
    events.jsonl        # 追加式审计事件（脱敏，本地，不默认进模型上下文）
    progress.json       # 节流进度快照（可选）
    request.json        # 原始规范化请求 + 权限/策略快照（可选）
    lease.lock          # 或由 state.owner 表示；见 TaskStore 接口
  baselines/            # baseline.<mode>.json 兼容读取
  stats/                # Phase 2 路由统计（Phase 0/1 不实现）
  locks/                # store/recovery/baseline-refresh 锁（Phase 1）
<destParent>/.dsh-dl-staging/<task_id>/   # 任务专属暂存（与目标同卷、允许根内）
  单文件：暂存文件；目录/多文件：暂存目录
最终目标（用户可见）：由 conflict 策略确定并写入 TaskRecord，不放在 dataDir 清理范围内
```

- **注意**：`dataDir` 可能与目标目录不同卷；暂存目录必须建在目标父目录下（同卷、允许根内），以确保最终发布可用 rename/link 原子完成；Phase 1 实现时验证权限与磁盘空间。Phase 0 只写设计。
- 数据目录、临时目录、暂存目录都必须位于宿主最终允许写入根内（或位于宿主会话私有受控目录并经权限判定）；只读会话不得写。
- `cleanup` **绝不删除用户下载的最终文件**，只清理过期任务记录/事件与任务暂存目录。

## 5. 策略纯函数边界（Phase 0 范围）

| 模块 | 负责 | 不负责 |
| --- | --- | --- |
| conflict.js | 冲突参数归一与矛盾检测、产物类型分类（按实际输出集合，不看工具名）、文件/目录策略合法性、rename 候选名生成、目标冲突错误结构 | 真正读写文件系统、原子发布、目标声明持久化 |
| checksum.js | 算法注册（SHA-256/SHA-512 未来预留，首批仅 SHA-256、MD5）、算法/长度/hex 严格校验、校验计划（是否必须校验、可信预期来源/信任等级）、摘要比较与结果结构、MD5 弱算法标注 | 文件读取/流式哈希实现（Phase 1）、上游元数据抓取（适配器/Phase 2） |
| idempotency.js | URL/路径规范化规则（纯词法部分；symlink realpath 由 Phase 1 注入）、幂等键、参数指纹与 active/completed 兼容矩阵、reuse 决策、completed 复用评估（身份/校验/TTL/force/reverify 输入） | 文件 stat/identity 获取、哈希计算、目标声明、存储锁 |
| timeouts.js | `timeoutMs`（任务执行超时）与 `waitBudgetMs`（调用等待预算）规范化与分离、自动等待策略的纯决策入参 | 计时器、取消真实执行、预测器实现 |
| errors.js | 错误码/分类/retryable/建议映射常量 | 错误抛出/记录实现 |

> 纯函数必须零 I/O、零网络、零真实时钟/随机依赖；存在性、文件身份、时钟、平台 path 行为通过入参/回调注入。详细函数/测试清单见 Phase 0 计划文档（本文件不重复逐条签名）。

## 6. 双状态分离：artifact 身份观测 vs verification 完整性校验

两者是独立事实，不得互相替代、不得用一个 `valid` 概括：

```json
{
  "artifact": {
    "presence": "regular_file | missing | not_regular | symlink | unknown",
    "path": "<finalPath>",
    "identity": {
      "size": 123,
      "mtimeMs": 1700000000000,
      "fileId": "dev:ino 或平台可靠文件标识或缺失",
      "reliable": true,
      "fileIdAvailable": true,
      "changeTimeMs": 1700000000000,
      "changeTimeAvailable": true,
      "changeTimeSource": "ctimeMs | platform-change-time | unavailable",
      "handleMatchesPath": true,
      "source": "posix:dev+ino | win-fileid | unavailable"
    },
    "identityCheck": "match | mismatch | unavailable | not_checked",
    "identityReason": "ok | missing | not_regular | symlink | size_mismatch | mtime_mismatch | fileId_mismatch | fileId_unavailable | ctime_mismatch | change_time_unavailable | path_handle_mismatch | error",
    "checkedAt": "ISO8601"
  },
  "verification": {
    "status": "not_requested | computed | verified | mismatch | size_only | unverified",
    "algo": "sha256 | md5 | null",
    "expected": "hex | null",
    "actual": "hex | null",
    "expectedSource": "request | upstream_official | upstream_unverified | null",
    "trustLevel": "request | upstream_official | upstream_unverified | none",
    "weakAlgo": false,
    "verifiedAt": "ISO8601 | null"
  }
}
```

- `artifact.identityCheck` 仅回答“当前文件是否仍是原任务完成时那个文件的快速身份判断”；通过≠内容完整，不得称为 `valid`；不能替代 SHA-256。
- `verification` 仅回答“是否与可信预期哈希比对通过”；只有 `verification.status="verified"` 且 `expectedSource/trustLevel` 为可信（用户请求或官方可信上游）时才可 `verified:true`。
- `size_only` 仅表示传输字节数一致；永远不算密码学校验通过。
- 历史 `state:"completed"` 仅记录任务执行生命周期；当前文件缺失/被改时，`artifact.presence/identityCheck` 或 `verification` 如实反映当前观测，复用与查询不得被旧 `completed` 误导。
- `reverify:true` 必须在校验前后各检查文件身份（同只读句柄 fstat + 路径 lstat；size/mtimeMs/fileId/`changeTimeMs` 全部可靠且前后一致，另记录平台可靠支持的变更时间如 ctime；同一句柄身份需与路径 lstat 身份一致）。校验期间任一变化返回 `ARTIFACT_CHANGED_DURING_VERIFICATION` 且绝不 `verified:true`；无法可靠确认未变化（含 fileId/changeTime 不可得、句柄与路径不一致）必须 fail closed（`unverified` + `ARTIFACT_IDENTITY_UNAVAILABLE`/相应错误），绝不声称 verified。该检查是 Phase 1 实现要求；Phase 0 不实现文件锁或真实文件校验链路。
- `upstream_official` 的官方信任白名单只能来自可信配置（trustPolicy）：**仅由核心从可信本地配置或代码内置受信默认值加载；不是外部请求参数，不是适配器可以自行提供/覆盖的配置**；下载请求、远端响应/元数据、适配器/下载来源不能自行声明或覆盖官方身份/信任等级；适配器只提供 provenance 事实，由核心 policy 纯函数对照内部可信 trustPolicy 判定；测试覆盖拒绝请求/适配器自证或提供 trustPolicy。

## 7. TaskStore 接口设计（七方法，Phase 0 只定义接口与契约测试）

### 7.1 设计原则

- 接口固定为 D2 的七个方法：`create / get / update / list / delete / recover / cleanup`；不增加/删减方法。并发能力通过各方法的原子语义实现（如需内部辅助方法属实现细节，不进入公共接口）。
- TaskStore 是**唯一权威状态边界**：TaskService/Worker 读取到的 TaskRecord 为副本；所有变更通过 CAS `update` 或原子 `create`；`state.json` 写入采用“临时文件 + rename”原子替换（Phase 1 FileTaskStore 细节）。
- **TaskStore 的原子性/唯一性/CAS/租约语义是生产实现的强制性契约**（所有生产驱动都必须满足，不是 best-effort）：`create` 对非终态幂等键与 destinationClaim 原子唯一、`update` 的 CAS/原子领取/lease owner 唯一、状态迁移合法、`recover` 幂等不双接管、`cleanup` 不删用户文件。
- **Phase 0 的 MemoryTaskStore 仅测试夹具**：用于验证契约测试套件与纯语义（注入时钟、单进程内存），不能证明持久化/并发/崩溃恢复；**Phase 1 生产 FileTaskStore** 必须通过同一套契约测试（不改断言），并另外通过**真实并发、跨进程、崩溃恢复**等存储专项测试（见 7.6）；没有这些真实测试不得宣称生产实现满足契约。Phase 0 不交付生产 TaskStore 实现。

### 7.2 TaskRecord 关键字段（契约）

| 字段 | 说明 |
| --- | --- |
| `taskId` | 全局唯一稳定 id（TaskService 用 `crypto.randomUUID()` 生成；跨重启不变；store 拒绝重复） |
| `sessionId` | 宿主/调用方会话身份；会话隔离过滤 |
| `state` | 生命周期枚举（见 TASK-LIFECYCLE；全小写固定枚举） |
| `version` | 单调递增整数；每次成功 update +1；CAS 依据 |
| `createdAt` / `updatedAt` / `completedAt` | ISO 时间；store 在注入时钟/实现中维护 |
| `idempotencyKey` | `(sessionId, urlCanonical, destCanonical)` 的稳定键（由 policy 纯函数生成；可为 null 仅内部测试） |
| `destinationClaim` | 最终目标规范化路径（用于活跃任务唯一占位）；无目标产物时为 null |
| `request` / `params` | 规范化请求与内容/执行参数指纹/策略快照（含 timeoutMs/onConflict/checksum/mirrors/special/refreshBaseline/verify） |
| `progress` / `prediction` / `attempts` | 运行观测（不参与 CAS 关键契约以外） |
| `verification` / `artifact` | 分离的校验与身份观测（结构见第 6 节） |
| `owner` / `lease` | Worker 归属：`{workerId, pid, host, leaseUntil, heartbeatAt}`；或 null |
| `result` | 终态结果摘要（path/size/verified 等，与 API-CONTRACT 一致；不含用户文件本体） |
| `error` | `{code, message?, retryable?}` |

### 7.3 七方法签名与语义

```ts
create(record, opts?) → Promise<TaskRecord>

// 原子性（对并发调用可见）：一次原子操作内校验并写入；
// 1) taskId 必须唯一，否则 DUPLICATE_TASK_ID；
// 2) 若 record.idempotencyKey != null：不允许存在另一个**非终态**任务拥有相同 idempotencyKey，否则 DUPLICATE_ACTIVE_KEY；非终态包含 queued/inspecting/probing/running/verifying/recovering/interrupted（interrupted 非 active 执行态但仍是 non-terminal，继续占用）；
// 3) 若 record.destinationClaim != null：不允许存在另一个**非终态**任务拥有相同 destinationClaim（按存储规范化键比较；包含 interrupted/recovering），否则 DESTINATION_CLAIM_CONFLICT；
//    已完成/失败/取消（终态）的旧任务不阻止新任务；只有进入终态才原子释放 key/claim 占用；
// 4) 落盘成功后才返回；初始 version=0；返回副本。
get(taskId, opts?) → Promise<TaskRecord | null>
// opts: { sessionId? }；提供 sessionId 时跨会话记录按不存在返回 null（不泄露存在性）；
// 返回深拷贝，外部修改不影响 store。
update(taskId, patch, opts) → Promise<TaskRecord>
// opts: { expectedVersion: number, sessionId?, expectedStates?: string[], leaseOwner?: string, leaseTimeoutMs?: number }
// —— CAS 原子领取/更新语义（必须由 store 原子实现，不得读-改-写分离）：
//   a) 期望版本必须等于当前 version，否则 STALE_VERSION；
//   b) 若提供 expectedStates，当前 state 必须在其中，否则 STATE_CONFLICT；
//   c) state 迁移必须符合状态机合法迁移表，否则 ILLEGAL_TRANSITION；终态不可迁移；
//   d) patch 不得修改 taskId/sessionId/createdAt；version 自动 +1、updatedAt 更新；
//   e) 原子领取：Worker 以 patch {state:"inspecting", owner/lease{workerId,pid,host,leaseUntil,heartbeatAt}}、
//      expectedStates:["queued"]、expectedVersion 调用；并发多个 Worker 只能一个成功，失败者得 STALE_VERSION 或 STATE_CONFLICT；
//   f) 租约续期：patch 更新 lease/heartbeatAt；若 leaseOwner 提供，必须等于当前 owner（否则 LEASE_OWNED_BY_OTHER）；
//      租约过期判定/接管由 recover 或受控 update 在 store 原子操作内完成，不允许两个有效 owner；
//   g) 提供 leaseOwner 时只有当前 owner 可更新运行中任务（除 recover 专用的受控接管路径）；
//   h) 版本检查/状态检查/写入必须原子，保证并发 update 仅一个成功；
//   i) 终态（completed/failed/canceled）仅允许 artifact/verification/result 白名单字段更新（D4 统一）；state/params/lease/progress/error 等不可变。
list(query?) → Promise<{ items: TaskRecord[], nextCursor?: string }>
// query: { sessionId?, states?, idempotencyKey?, destinationClaim?, leaseExpiredBefore?, limit?, cursor? }
// 默认调用必须带 sessionId（跨会话只允许显式授权的内部管理/测试路径）；按 (createdAt, taskId) 稳定排序分页。
delete(taskId, opts?) → Promise<void>
// opts: { sessionId?, expectedVersion? }；仅允许终态任务（非终态 → TASK_NOT_TERMINAL）；版本不符 → STALE_VERSION；
// 只删任务记录/元数据，不删除用户最终文件；不删除仍被活跃任务占用的暂存目录（由 cleanup 负责）。
recover(opts) → Promise<{ interrupted: string[], recoverable: string[], skipped: string[], corrupt: string[] }>
// opts: { now: number, leaseTimeoutMs: number, workerId? }
// 扫描非终态任务：queued（等待调度器重入队）与 recovering（已在恢复中）跳过（skipped）；有效未过期 lease → skipped（不抢占）；
// 执行态（inspecting/probing/running/verifying）lease 过期/缺失 owner 或 interrupted 无有效 lease → 单个原子受控恢复操作转为 recovering（语义等价于 interrupted→recovering；普通 update 不跳过 interrupted）；
// 本次迁移任务同时列入 interrupted 与 recoverable；CAS 保证并发/多次 recover 只迁移一次、幂等；损坏记录进入 corrupt 并隔离，不得静默当成功/完成；
// recover 不释放 interrupted/recovering 的 idempotencyKey/destinationClaim；仅任务进入终态（failed/canceled/completed）才原子释放占用；
// 恢复中/中断任务的新请求不得绕过旧任务创建第二个任务。
cleanup(opts) → Promise<{ removedTasks: string[], removedTempDirs: string[], skippedActive: string[], errors: Array<{taskId?, path?, message}> }>
// opts: { now: number, retentionDays?: number, dryRun?: boolean }
// 只清理超过保留期的终态任务记录与任务暂存目录；活跃任务不清理；**绝不删除用户最终下载文件**；
// dryRun 只报告不修改；幂等。completed 复用 TTL（默认 30 天）只影响快速复用资格，不阻断 reverify，不触发删除用户文件。
```

- `create`/`update` 的原子唯一性/ CAS 是接口契约的一部分，**任何实现（内存/文件/SQLite）都必须满足**；纯函数与契约测试在 Phase 0 验证这些语义，FileTaskStore 在 Phase 1 验证持久化实现满足同一契约。
- `recover` 委托状态机迁移：`queued` 与 `recovering` 跳过；执行态过期/缺失 lease 或 interrupted 无有效 lease 的任务在受控原子恢复操作中转入 `recovering`（语义等价于 interrupted→recovering；普通 update 仍遵守迁移表）；本次迁移任务同时列入 `interrupted` 与 `recoverable`；是否续传由 Worker 在 recovering 阶段检查资源身份/暂存文件决定（见 TASK-LIFECYCLE）。**interrupted/recovering 继续占用 `idempotencyKey` 与 `destinationClaim`**；只有最终进入终态才释放占用（成功 completed 或恢复失败 failed/取消 canceled）。新请求遇到 interrupted（尚未恢复）或 recovering 时不得创建第二任务/第二执行器；恢复失败进入 failed 后才允许创建新任务（受 `onConflict` 约束）。
- 错误码：`DUPLICATE_TASK_ID`、`DUPLICATE_ACTIVE_KEY`、`DESTINATION_CLAIM_CONFLICT`、`STALE_VERSION`、`STATE_CONFLICT`、`ILLEGAL_TRANSITION`、`LEASE_OWNED_BY_OTHER`、`TASK_NOT_TERMINAL`、`TASK_ALREADY_ACTIVE`、`TASK_RECOVERY_PENDING`、`STORE_CORRUPT`、`STORE_IO_ERROR` 等（API-CONTRACT 统一表）。

### 7.4 状态机（存储在 TaskStore 中强制执行合法迁移）

`queued → inspecting → probing → running → verifying → completed`；任意非终态 → `failed / canceled / interrupted`；`interrupted → recovering → running（续传）| queued（安全重来）| failed / canceled`；终态（`completed/failed/canceled`）不可再迁移（新尝试/强制重下创建新任务或由明确 API 处理）；终态仅允许 `artifact`/`verification`/`result` 白名单字段更新。受控 `recover` 对执行态过期/缺失 lease 的接管等价于原子 `执行态→interrupted→recovering`（最终 `recovering`；`queued`/`recovering` 跳过），普通 `update` 不得跳过 `interrupted`。`publishing` 是 verifying 内的终末子步骤，不新增持久状态。详见 `TASK-LIFECYCLE.md`。

### 7.5 存储与并发边界

- **FileTaskStore（Phase 1，默认实现）**：仅 Node>=18 内置模块；`state.json` 写入采用临时文件 + rename（同目录、同卷）；`create`/`update` 在 store 内单写者队列串行执行以保证原子性；跨进程共享 dataDir 需 `locks/store.lock` 独占锁/心跳（同机）；不满足则 fail closed `STORE_BUSY`。仅同宿主/同机承诺；多机共享不在范围。
- **SQLite（可选，后续）**：配置切换；事务 + 唯一约束/部分唯一索引实现同一七方法契约；需 Node 版本满足（D6 允许提升，但默认实现仍保 Node>=18）。Phase 0 不实现。
- **TaskStore 与 TaskService 关系**：TaskService 是唯一业务调用者；TaskService 可直接持有 store 队列语义，但接口层也必须原子（以便未来 SQLite/多进程）。

### 7.6 Phase 0 契约验证 vs Phase 1 生产 FileTaskStore 验证（规则 8）

| 维度 | Phase 0：MemoryTaskStore（测试夹具） | Phase 1：FileTaskStore（生产实现） |
| --- | --- | --- |
| 目的 | 验证七方法契约测试套件与纯语义正确（CAS、唯一键、claim、lease 逻辑、状态合法性、幂等/恢复决策的 store 语义） | 交付生产持久化实现，满足同一契约并保证真实持久化/并发/崩溃恢复 |
| 范围 | 内存 Map、单进程、注入时钟；仅 `test/fixtures/` | dataDir 文件布局、原子临时+rename、fsync/替换、单写者队列、跨进程锁 |
| 必须通过 | `test/task-store-contract.mjs`（14 类契约，见 Phase 0 计划） | **同一套契约测试不改断言** + 存储专项测试 |
| 专项测试/验证 | 无（不代表持久化） | **必须真实执行**：真实并发（多 Worker/多线程/并发请求）下 create 唯一/update CAS 单赢家/claim 单赢家；**跨进程**（多个真实 OS 进程共享同一 dataDir）的独占锁 `STORE_BUSY`、唯一性、lease 心跳/过期接管；**崩溃恢复**（强杀进程/断电式半写 state.json/损坏隔离/孤儿暂存清理/发布后终态前崩溃补齐/重启重入队）；磁盘满/权限拒绝；Windows rename/覆盖/锁行为；不得用 MemoryTaskStore 或单进程测试替代 |
| 不承诺 | 持久化、崩溃安全、多进程并发、性能 | 跨宿主常驻（D3）；多机分布式锁 |

> 若把 MemoryTaskStore 的测试通过当作生产持久化验证属于误用；Phase 0 文档与测试必须显式标注它为测试夹具。生产驱动的原子性约束是必须满足的契约，Phase 1 必须用真实并发、跨进程、崩溃恢复测试验证。

## 8. 版本与兼容

- 插件与内核独立 semver；插件 `engines.dsh` 与内核 `engines.node`（默认 Node>=18，D6 允许未来按需提升）；保留 `market/index.json` 市场索引在插件仓库。
- 对外接口采用“只增不改 + 显式弃用周期”；CLI 旧 `--status/--baseline/--probe/--timeout/--dest/--sha256` 语义保留；新增 `contractVersion` / capability 查询在后续阶段实现并在 API-CONTRACT 冻结。
- 默认安全行为：`onConflict` 默认 `fail`、校验默认 `on-demand`、调度默认 `legacy`（Phase 2 smart 可选）；不提供全局 `compat.legacyDefaults`；显式旧参数（`overwrite:true` 单文件、`verify:"always"` 等）保留。
- 文档/接口在 Phase 0 冻结，但**内部存储技术（FileTaskStore 细节/SQLite）不提前冻结**；只冻结 `TaskStore` 七方法契约与外部行为。

## 9. Phase 0 范围（再次声明）

- 交付：四份设计文档、五 个 policy 纯函数模块（`conflict/checksum/idempotency/timeouts/errors`）、`lib/task/task-store.js` 接口定义（JSDoc/常量/形状断言，无生产实现）、纯函数单测、可执行的 TaskStore 契约测试（MemoryTaskStore 夹具）、本地 fixture 测试环境、修正测试基础设施（缺内核明确失败、移除不必要 skip）。Phase 0 的生产运行文件（`router.js`/`transport.js`/`special.js`/`guard.js`/`dsh/index.js`/`client/client.js`）不改。
- 不做：TaskService/Worker/FileTaskStore/SQLite 生产实现、真实下载链路改造、EWMA/调度/熔断、新 MCP 工具、任何 Phase 1+ 业务功能。
