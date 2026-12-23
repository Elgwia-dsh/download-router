# TASK-LIFECYCLE — 任务生命周期、幂等、冲突与恢复设计（Phase 0 冻结稿）

> 版本：Phase 0 设计冻结稿（2026-12-24）  
> 状态：**已冻结并完成 D1–D6 修订（2026-12-24）；Phase 0 已按本稿实现纯策略/接口/测试；生产 TaskService/FileTaskStore/Worker 尚未实现**。
> 配套：`ARCHITECTURE.md` / `API-CONTRACT.md` / `PREDICTION-ENGINE.md`。本文已纳入 R1–R8 及舰长第 1–8 条补充规则。

## 1. 术语与不变量

- **任务（Task）**：一次下载语义的持久化执行实体，具有唯一稳定 `taskId`。任务生命周期（`state`）与当前文件的观测（`artifact` 身份观测 / `verification` 完整性校验）是**三个独立维度**，互不覆盖：
  - `state`：执行进度（queued…completed/failed/canceled/interrupted/recovering）；
  - `artifact`：当前文件存在性/快速身份检查（`identityCheck: match|mismatch|unavailable|not_checked`；`presence: regular_file|missing|not_regular|symlink|unknown`），不使用 `valid`，不代表完整性；
  - `verification`：是否对可信预期哈希比对通过（`status: not_requested|computed|verified|mismatch|size_only|unverified`），仅 `verified` 时表示密码学校验通过。
- **不变量**：
  1. 同一时刻一个任务最多一个有效执行者（有效 lease 的 owner）；
  2. 非终态任务中，`(sessionId, urlCanonical, destCanonical)` 的 `idempotencyKey` 唯一，且非终态 `destinationClaim` 唯一（由 TaskStore 原子保证）；**非终态包含 interrupted 与 recovering**；只有进入终态（completed/failed/canceled）才释放占用；
  3. 终态不可迁移；重试/强制重下是新任务（保留 `parentTaskId` 可选）或由明确 API 表达；
  4. 用户已有最终文件绝不被静默覆盖、追加、删除；失败/取消只清理任务暂存，不触碰用户目标；
  5. 同步/异步只是同一任务的两种等待方式，不是两个任务/执行器/临时文件；
  6. `state:"completed"` 不代表当前文件仍存在或被改——当前观测写入 `artifact`/`verification`，复用必须重新检查。

## 2. 状态机

| 状态 | 含义 | 允许迁移（目标） |
| --- | --- | --- |
| `queued` | 已受理持久化，等待 Worker | `inspecting`、`canceled`、`failed`（如目标/资源限制前置失败） |
| `inspecting` | 来源识别、产物类型与资源探测（大小/Range/ETag/冲突策略校验） | `probing`、`failed`、`canceled` |
| `probing` | 线路评估/（如需）基准刷新 | `running`、`failed`、`canceled` |
| `running` | 正在下载（所有栈写任务暂存） | `verifying`、`failed`、`canceled`、`interrupted` |
| `verifying` | 大小一致性/按策略校验，随后执行冲突发布（内部子步骤 `publishing`，不新增持久状态） | `completed`、`failed`、`canceled`、`interrupted` |
| `completed` | 执行终态：下载+校验策略+发布完成 | 无（终态不可迁移；`artifact`/`verification` 当前观测可更新） |
| `failed` | 执行失败终态 | 无（重新下载=新任务） |
| `canceled` | 取消终态 | 无 |
| `interrupted` | 意外中断（租约失效/宿主消失/重启后发现） | `recovering`、`failed`、`canceled` |
| `recovering` | 恢复检查中（持锁/租约） | `running`（安全续传）、`queued`（安全重头）、`failed`、`canceled` |

- **状态分类（全案统一）**：`active` 执行/恢复态 = `queued / inspecting / probing / running / verifying / recovering`；`interrupted` **不是 active 执行态，但仍是 `non-terminal`**；`non-terminal` = active ∪ `interrupted`（即所有非终态，除 completed/failed/canceled 外）；`terminal` = completed/failed/canceled。`isActiveState(interrupted)=false`、`isNonTerminalState(interrupted)=true`；占用/唯一性判定一律用 `non-terminal`（`isNonTerminalState`），不要用 `isActiveState` 判断是否占用。
- 非法迁移由 TaskStore `update` 拒绝（`ILLEGAL_TRANSITION`）；并发 `update` 由 `expectedVersion` 保证仅一个成功。
- 发布结果：
  - `completed` 仅在发布成功且校验策略通过（或明确无需校验/仅 computed）时写；`verification.status="mismatch"`/`SIZE_MISMATCH` 时不得 completed，必须 `failed`；
  - 发布冲突（外部抢占/目标出现）按冲突策略处理，`fail` 时 `failed`（`DESTINATION_EXISTS`/`DESTINATION_CREATED_CONCURRENTLY`），不删除用户文件。
- 取消：设置取消标志/调用 `cancel` → Worker 在检查点协作取消并终止传输子进程树 → `canceled`；若租约过期，恢复器/取消请求可在确认无有效 lease 后接管并终止进程树。取消不删除用户最终文件。

## 3. 幂等键与参数兼容矩阵（R2）

### 3.1 幂等键

```text
idempotencyKey = (sessionId, urlCanonical, destCanonical)
```

- `sessionId`：宿主/调用方会话身份；工具侧取会话 id；HTTP/面板隔离所需会话识别是 R7 前置待验证项（见第 9 节）。核心接口的调用方身份由适配器传入，核心不依赖 DSH 类型。
- `urlCanonical`：**只做不改变语义的最小规范化**：
  - 协议/主机大小写归一、默认端口归一、移除 fragment（fragment 不发送到服务器）；
  - **完整保留 path 原样（大小写/编码/尾斜杠）与查询串的原始顺序、重复键、编码、签名/过期/token 等参数**；
  - 不排序查询参数、不删除“跟踪参数”、不解码/重编码签名相关串、不规范化重复斜杠/路径点段；不修改 userinfo；
  - 非法 URL 拒绝 `INVALID_URL`；签名 URL 换序视为不同 key。
- `destCanonical`：
  - 请求 `dest` 缺省时按有效 `destDir` + URL 文件名推导；
  - Phase 0 纯函数只做词法规范化（可注入 platform/path 实现）；**Phase 1 在调用前必须完成真实路径解析**：从最深存在祖先做 `realpath`（解析符号链接/junction/重解析点），拼接不存在尾段，再按平台规范化（Windows 路径分隔符/盘符/UNC/长路径前缀/大小写不敏感；POSIX 大小写敏感；不假设 macOS 一定不区分）；
  - 存在符号链接/无法解析祖先/权限错误 → fail closed（`DESTINATION_DENIED`），不得用未解析路径做幂等键/目标声明；
  - 最终组件本身是符号链接/非普通文件时，按冲突/目标策略拒绝，绝不能跟随符号链接写入；
  - 键比较使用解析后的规范形式；展示字段保留 requestedDest。

### 3.2 参数规范化与矩阵

规范化在比较前完成：`special` null/空串归一 null；`checksum` 统一 `{algo: 小写, value: 小写 hex}`（`sha256` 别名先校验一致性）；`mirrors` 取请求显式值否则配置默认（有效布尔值）；`refreshBaseline` 布尔；`verify` 有效 `on-demand|always`；`timeoutMs` 有效正整数；`onConflict` 按第 3.3 节解析后的策略+来源。

| 字段 | 规范化 | 进 active 复用比较 | 进 completed 复用比较 | 运行中/重复请求 |
| --- | --- | --- | --- | --- |
| `sessionId` | 精确匹配 | 是（键） | 是（键） | 不可跨会话复用/查询 |
| `urlCanonical` | 第 3.1 节 | 是（键） | 是（键） | 不可变 |
| `destCanonical` | 第 3.1 节 | 是（键） | 是（键） | 不可变 |
| `special` | null/空串→null | 是 | 是 | 不一致→冲突/不复用 |
| `checksum`（含 `sha256` 别名） | algo+lowercase hex 严格校验 | 是 | 是；且需与已存 `verification` 兼容（见第 5 节） | 不一致→active `TASK_PARAMETER_CONFLICT`；completed 不复用 |
| `mirrors` | 生效布尔值 | 是 | 是 | 不一致→冲突/不复用 |
| `refreshBaseline` | 布尔 | 是 | 是；新请求 true 时不得复用 completed（见第 8 节） | 不一致→active 冲突；不得修改原任务 |
| `verify` | `on-demand|always` | 是 | 是；新请求的校验要求必须被已完成校验结果满足，不能忽略 | 不一致→冲突/不复用 |
| `timeoutMs` | 有效正整数（默认配置 600000） | 是（执行执行超时是任务语义；不一致→`TASK_PARAMETER_CONFLICT`） | 否（已完成无执行动作；不复用则新任务用新值） | **active 冻结，不允许修改** |
| `onConflict`（归一后） | 策略+来源（第 3.3） | 是（active 发布策略一致；不一致→冲突） | 否（已完成复用无发布；不复用则新任务用新请求策略） | active 冻结 |
| `executionMode` | auto/sync/background | 否（等待偏好） | 否 | 每次调用可不同；同一任务 |
| `waitBudgetMs` | 正整数（≤上限） | 否（本次等待预算） | 否 | 每次调用自己的预算 |
| `force` | 布尔 | 否（控制动作） | 特殊：true 跳过 completed 复用并创建新任务 | 见第 4 节 |
| `reverify` | 布尔 | 不适用 | 特殊：只重新验证已有文件，不重新下载 | 见第 5 节 |

**决策规则**（与 `02` `idempotency.js` 一致；参数比较 scope='active' 覆盖所有非终态，含 interrupted/recovering）：
- queued/inspecting/probing/running/verifying（active 执行态）同键：参数兼容 → 复用同一 `taskId`（按本次 `executionMode/waitBudgetMs` 等待/返回 accepted）；不一致 → `TASK_PARAMETER_CONFLICT`（携带 `taskId` 与差异字段），不新建第二任务、不修改原任务、不忽略新参数；
- **recovering** 同键：兼容 → `await_recovery`（返回既有 `taskId`，status recovering；可等待/查询）；不一致 → `TASK_PARAMETER_CONFLICT`；绝不新建第二任务；force true → `reject` + `TASK_ALREADY_ACTIVE`；
- **interrupted（尚未恢复）** 同键：兼容 → `await_recovery`（返回既有 `taskId`，status interrupted；TaskService 触发/加入恢复流程，不新建任务）；不一致 → `TASK_PARAMETER_CONFLICT`；force true → `reject` + `TASK_RECOVERY_PENDING`；绝不新建第二任务；
- completed 同键：常规快速复用需参数兼容、TTL 内、未 `force`、`refreshBaseline` 兼容（非 true）、复用条件通过 → 复用原 `taskId` 与结果；不满足 → 不复用；若创建新任务受 `onConflict` 约束（默认 fail 提示已存在及建议）。**`reverify:true` 例外（D1）：只重新校验已有文件，不受复用 TTL/复用关闭阻止，绝不得因 TTL 过期变成新任务/重新下载；`force:true` 或 `refreshBaseline:true` 与 `reverify:true` 同时出现 → `CONFLICTING_PARAMS` 拒绝；参数不兼容 → `TASK_PARAMETER_CONFLICT`（param_conflict），不新建任务（详见 `4.2/`5.3）。**
- failed/canceled（终态）：原 key/claim 占用已释放 → 新建任务；
- 并发：TaskStore `create` 对全部 `non-terminal` 做原子唯一约束（含 interrupted/recovering）+ 单写者队列；N 并发相同请求仅一个任务成功创建，其余看到非终态任务后复用/进入恢复/冲突；不可出现两个执行器写同一目标；
- 旧 `tasks.json`（缺 session/key）仅历史展示，不参与复用；旧数据不删除。

### 3.3 interrupted / recovering 的幂等与目标占用语义

| 已有同键任务状态 | 新请求（参数兼容） | 新请求（参数不兼容） | force:true | 占用 key / destinationClaim |
| --- | --- | --- | --- | --- |
| interrupted（尚未恢复） | `await_recovery`：返回既有 `taskId`/status interrupted；触发/加入恢复；不新建任务；可等待或 accepted | `TASK_PARAMETER_CONFLICT`（既有 taskId、差异字段） | `reject` / `TASK_RECOVERY_PENDING`（不得创建并行新任务） | **继续占用**（非终态；`create` 拒绝同 key/claim 新任务） |
| recovering（正在恢复） | `await_recovery`：返回既有 `taskId`/status recovering；不新建任务；可等待或 accepted | `TASK_PARAMETER_CONFLICT` | `reject` / `TASK_ALREADY_ACTIVE` | **继续占用** |
| 恢复失败 → failed（终态） | 允许新建任务（按新请求规则；受 `onConflict` 约束） | 同上（按新请求） | 同左 | 终态原子释放 key/claim |
| 恢复成功 → queued/running（同一 taskId） | 按活跃执行态规则复用同一 taskId | `TASK_PARAMETER_CONFLICT` | `TASK_ALREADY_ACTIVE` | 继续占用 |

- **一致性要求**：`isActiveState(interrupted)=false` 但 `isNonTerminalState(interrupted)=true`；`TaskStore.create` 的唯一性检查必须用 `isNonTerminalState`（包含 interrupted）；`decideReuse` 必须将 interrupted/recovering 映射为 `await_recovery`（不兼容→param_conflict，force→reject），绝不把 interrupted/recovering 当 create_new；`recover` 仅迁移状态/接管 lease，不释放 key/claim 占用；只有终态迁移（failed/canceled/completed）原子释放占用。

## 4. force 与 reverify 的精确语义（补充规则 2）

### 4.1 `force:true`

- 含义：跳过对 **completed** 结果的复用，**创建新任务（新 `taskId`）**。**`force:true` 不绕过冲突策略**：即使未传 `onConflict`（系统默认 `fail`），目标已存在时新任务仍必须返回 `DESTINATION_EXISTS`（含路径与 `rename` 建议；仅文件可另建议 `overwrite`），不得自动改名/覆盖。要重下到同路径必须另行显式 `overwrite:true`（仅单文件）或 `onConflict:"overwrite"`（仅单文件）/`onConflict:"rename"`（文件或目录）；`force:true` + `onConflict:"overwrite"` / `overwrite:true` 对目录/多文件/unknown 仍被拒绝 `OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY`。`force` 与 `onConflict` 的解析相互独立，默认 fail 不因 force 改变。
- 若已有同幂等键的**非终态**任务（含 queued/inspecting/probing/running/verifying/recovering/**interrupted**）：不得创建并行执行器/第二任务；`force` 不能绕过旧任务的 key/claim 占用，也不静默改为复用（`force` 明确要求新任务）。
  - queued/inspecting/probing/running/verifying/recovering：`reject` + 既有 `taskId` + `TASK_ALREADY_ACTIVE`（提示可先取消/查询/等待）；
  - interrupted（尚未恢复，非 active 但非终态）：`reject` + 既有 `taskId` + `TASK_RECOVERY_PENDING`（须先恢复/等待恢复失败进入终态后另提）；
- failed/canceled（终态）本来就允许新任务；`force` 不会改变该语义，也不清理用户文件；失败/取消任务的暂存清理仍由正常策略执行。
- `force` 不在任务参数指纹中；不修改原 completed 记录；新任务可记录 `parentTaskId` 便于追溯（可选）。

### 4.2 `reverify:true`

- 含义：**只对已有完成任务的当前最终文件做重新校验，不下载、不重新发布、不创建新任务**。
- 前置：
  - 按 `sessionId + URL + dest`（内容参数与 completed 兼容；`refreshBaseline:true` 不适用）找到目标 completed 任务；若找不到/活跃任务未完成/文件缺失/非普通文件/符号链接 → 返回明确错误（`TASK_NOT_FOUND` / `TASK_ALREADY_ACTIVE` / `ARTIFACT_MISSING` / `ARTIFACT_NOT_REGULAR`），**不得触发下载**；
  - 可信预期哈希来源：请求提供 `checksum/sha256`（须严格校验），或沿用该任务记录的已可信预期（`verification.expected/algo/expectedSource`）；二者都没有 → `CHECKSUM_REQUIRED`（不计算后自称通过）；若请求提供的预期与该任务原记录的预期不同 → `TASK_PARAMETER_CONFLICT`（不静默改期望）；
- **身份检查（必须，校验前后各一次）**：
  - 打开最终文件（仅只读，不写/不改 mtime）并取得可读句柄；在任何哈希读取前记录 `identityBefore`，在哈希读完/流关闭后记录 `identityAfter`：均须包含 `presence`、`size`、`mtimeMs`、`fileId`、`reliable`、`fileIdAvailable`、`changeTimeMs`、`changeTimeAvailable`、`changeTimeSource`（如 ctime 或平台等价可靠变更时间）；身份须来自同一文件句柄的 `fstat` 与路径 `lstat` 的一致性观测（`handleMatchesPath`），Phase 1 实现、Phase 0 仅冻结语义；
  - `identityBefore`/`identityAfter` 都必须满足 `presence=regular_file`、`reliable=true`、`fileIdAvailable=true`、`changeTimeAvailable=true`、`handleMatchesPath=true`；任一项无法可靠获取（含 Windows fileId/可靠 changeTime 不可得）→ **fail closed**：返回 `ARTIFACT_IDENTITY_UNAVAILABLE`、`verification.status="unverified"`，不得给出 `verified:true`；符号链接/非普通文件 → `ARTIFACT_NOT_REGULAR`；
  - 校验期间文件必须保持不变：`identityAfter` 的 `size + mtimeMs + fileId + changeTimeMs` 必须与 `identityBefore` 完全一致，且路径 `lstat` 身份与文件句柄身份一致（防止路径被替换）。任一变化（尺寸/修改时间/fileId/changeTime(ctime)/路径身份不一致）→ 返回 `ARTIFACT_CHANGED_DURING_VERIFICATION`，`verification.status="unverified"`、`reason="changed_during_verification"`，**绝不返回 `verified:true`**；已计算的部分结果不得写为 verified；
  - 身份与任务完成时记录的 `artifact.identity` 比较结果写入 `artifact.identityCheck`（`match`/`mismatch`/`unavailable`，附原因）；校验前后身份稳定且哈希匹配时，即使与历史完成身份不再一致（如被外部 touch 修改 mtime），`verification` 仍可如实为 `verified`，但 `artifact.identityCheck` 必须如实反映 `mismatch`，不得声称文件身份未变；
  - **无法可靠确认校验期间文件未变化时（包括 changeTime/ctime 不可得或不稳定、fileId 不可得、句柄与路径身份不一致、读取中途异常）必须 fail closed，不得宣称校验成功/`verified:true`**；文件变化后用户可重新提交 `reverify:true` 或新任务；
  - 该身份稳定性/变更时间检查是 **Phase 1 实现要求**；Phase 0 不实现文件锁或真实文件校验链路（不依赖 advisory lock 作为证明；不宣称能阻止校验完成后的外部修改，检测边界仅覆盖校验窗口）。
- 执行：对同一只读句柄/同一文件流式计算摘要（sha256 或请求算法；MD5 显式时标注弱算法），不将整个文件读入内存；与可信预期比对；
- 结果：
  - 匹配且前后身份稳定可靠（含 changeTime/ctime 可靠且一致、路径身份一致）：更新 `verification` 当前观测为 `verified`（记录 actual/verifiedAt/reverifiedAt），`artifact` 更新为当前身份观测与 `identityCheck`；返回 `status:"completed", reused:true, reverified:true`；`taskId` 不变；事件记录 `REUSE_REVERIFY_PASS`；
  - 哈希不匹配：更新 `verification` 当前观测为 `mismatch`（保留 expected/actual），不把 `artifact.identityCheck` 借用来表示哈希结果；返回错误 `CHECKSUM_MISMATCH`（携带 `taskId`），**不得成功、不得删除/覆盖文件、不得下载**；历史 `state:"completed"` 保留但结果查询/复用不得再报告成功；
  - 校验期间文件变化：见上，`ARTIFACT_CHANGED_DURING_VERIFICATION`，不返回 verified，不覆盖文件、不下载；
  - 无法可靠确认未变化/身份不可得：`ARTIFACT_IDENTITY_UNAVAILABLE`（status unverified，fail closed，不 verified）；无法读取/计算失败：`VERIFICATION_UNAVAILABLE`，不成功；
- `reverify` 不改 `timeoutMs`/`onConflict` 等任务参数；只更新观测与事件；复用有效期 TTL 不因 reverify 自动延长（除非另行定义，本阶段不延长）。
- **与 completed 复用 TTL 的关系（D1）**：`reverify:true` 只重新校验已经存在的最终文件，**不因复用 TTL 过期、`reuseCompleted:false` 或 `completedAt` 缺失而转为新任务或重新下载**；TTL 只限制快速复用，绝不阻断或改变 reverify。`reverify` 不删除/覆盖文件，也不延长 TTL。`reverify:true` 与 `force:true` 或 `refreshBaseline:true` 同时出现属于控制参数冲突，返回 `CONFLICTING_PARAMS`，不得转为下载/新任务。

## 5. completed 复用：文件身份、校验结果与 TTL（R5/R6 + 补充规则 3/4/7）

### 5.1 三项分离

1. **文件身份（快速、非完整性）** `artifact`：
   - 观测 `presence`（regular_file/missing/not_regular/symlink/unknown）与 `identity`：
     - `size`（字节）
     - `mtimeMs`（精确到毫秒，比较统一精度/时区）
     - `fileId`：POSIX `dev + ino` 组合字符串（可含平台前缀）；Windows 只有通过可靠平台接口/运行时能稳定取得文件标识（如 volume serial + file index）时才提供；**不能用恒为 0/不可靠字段或 birthtime/其他属性伪造 fileId**；
     - `changeTimeMs/changeTimeAvailable/changeTimeSource`：记录平台可靠支持的额外变更时间（如 ctime 或平台等价可靠 change time）；平台无法可靠提供时 `changeTimeAvailable=false`（不得伪造；reverify 稳定性检查将 fail closed）；
   - `identityCheck`：仅当 `presence=regular_file`、`reliable=true`、`fileIdAvailable=true` 且 `size/mtimeMs/fileId` **三项全部匹配**时为 `match`；任一项不符→`mismatch`（附原因）；fileId 不可得或无法可靠获取→`unavailable`（**不得快速复用**）；若双方 `changeTimeAvailable=true` 且 `changeTimeMs` 不同也判 `mismatch`（`ctime_mismatch`）；未检查→`not_checked`；
   - **reverify 的额外边界**：校验前后必须各自取得可靠的 `size/mtimeMs/fileId/changeTimeMs` 与 `handleMatchesPath`；changeTime（含 ctime）或 fileId 不可得、或任一属性/路径身份前后不一致，必须 fail closed（`unverified`/`ARTIFACT_CHANGED_DURING_VERIFICATION` 或 `ARTIFACT_IDENTITY_UNAVAILABLE`，绝不 `verified:true`）；Phase 0 不实现文件锁/真实校验链路；
   - 身份检查通过仅用于“是否可能是同一文件”的快速判定，**不得称为 valid，不得替代 SHA-256**；文件不存在/符号链接/非常规文件直接不通过/不得复用。
2. **完整性校验** `verification`（密码学）：仅可信预期哈希比对通过时为 `verified`；结果字段 `algo/expected/actual/status/expectedSource/trustLevel/weakAlgo/verifiedAt`；默认 `on-demand` 无预期不计算；`computed`/`size_only`/`not_requested`/`unverified` 均非 verified。
3. **复用有效期（TTL）**：默认 30 天（`idempotency.completedTtlDays` 可配；`<=0` 或 `reuseCompleted:false` 关闭完成后复用）；按 `now - completedAt < ttl`；过期只影响复用（按新任务处理），**不删除实际下载文件**；任务记录清理按独立 retention/`cleanup` 执行，cleanup 也永不删用户最终文件。

### 5.2 可信哈希来源与信任等级（补充规则 4）

- **信任等级**：
  - `request`（可信预期：用户通过 `checksum/sha256` 显式提供经严格校验的摘要；用于本任务的比对）；
  - `upstream_official`（官方可信上游）：**官方身份与信任白名单必须来自核心内部可信配置（trustPolicy）**——只能由核心从可信本地配置或代码内置受信默认值加载；**它不是外部请求参数，不是适配器可以自行提供/覆盖的配置**，**不能来自下载请求、远端响应头/HTML/元数据、适配器或下载来源自行声明**。`trustPolicy` 白名单列出受信来源 id、官方域名/API endpoint 模式、要求绑定的产物字段（repo/revision/asset/version/文件名等）与必需的 TLS 校验事实。适配器只能提交可审计的 `provenance` 事实（来源 id、主机/API、TLS 证书校验结果、精确产物绑定信息、获取时间、摘要字段位置），不得直接写入/设置 `trustLevel`/`official`/`trustPolicy`；由核心 `checksum.js` 用内部可信 `trustPolicy` 判定是否达到 `upstream_official`；**下载来源不能自证官方身份**。除白名单外还须正确 TLS 校验（不跳过、不接受降级/重定向到非白名单主机）+ 精确产物对应；
  - `upstream_unverified`（普通网页/任意 URL 返回的 hash、非官方镜像、HTTPS 但来源不在可信配置白名单/无法绑定精确产物/适配器自报）：**不可用来声明 verified**，只可作元数据展示/诊断；
  - `none`：无预期。
- 规则：**HTTPS 本身不等于可信**；不能仅因连接安全就把上游 hash 当预期。无法判定信任等级的上游 hash 一律按 `upstream_unverified` 处理，不进入 `verified` 比对；本机计算文件自身哈希只能得到 `computed`，不能声称校验成功。
- 本阶段（Phase 0）纯函数接口为：`checksum.js` 接收上游 `digest.provenance` 与 `trustPolicy`（纯函数参数仅为可注入测试；实际由核心内部从可信本地配置/代码内置默认值加载，**绝不接受外部请求/适配器提供或覆盖**）；`checksum.js` 自行判定 `upstream_official`/`upstream_unverified`；只把 `request` 与判定为 `upstream_official` 的预期当作可信预期；测试覆盖“仅 HTTPS/未验证来源/下载来源或适配器自报官方/适配器提供 trustPolicy/请求携带 trustPolicy 参数”均不算可信或应被拒绝。

### 5.3 completed 复用判定顺序（TaskStore 单写者锁内；仅快照输入由上层取）

1. 状态 `completed` 且内容参数（url/dest/special/checksum/mirrors）兼容。**若 `reverify:true`（D1）：TTL/复用开关、已存校验状态与历史身份 mismatch 均不得把请求转为新建/下载；`force:true` 或 `refreshBaseline:true` 同时出现 → `CONFLICTING_PARAMS` 拒绝；参数不兼容 → `TASK_PARAMETER_CONFLICT`；其余直接走第 4.2 节（reverify 候选，`evaluateCompletedReuse` 返回 `requiresReverify:true`）；TTL 不阻断、不延长。以下第 2–6 步仅适用于非 reverify 的快速复用。**
2. 读取当前文件观测：不存在/非常规/符号链接 → 不复用（`ARTIFACT_MISSING`/`ARTIFACT_NOT_REGULAR`；绝不因此把历史 completed 当有效文件返回成功）；
3. TTL 未过期（默认 30 天可配；`<=0` 或 `reuseCompleted:false` 关闭快速复用）、未 `force`、`refreshBaseline` 非 true；否则不复用/按新任务处理（TTL 仅影响快速复用，不删文件）；
4. 快速身份检查：三项全匹配且 reliable → `identityCheck=match`；否则不得复用（mismatch/unavailable 均不通过；不可退化为仅 size/mtime 匹配）；
5. 校验要求兼容（见下）：请求的 `checksum/verify` 要求未被原任务校验记录满足 → 不复用（`REUSE_VERIFY_REQUIRED`；可提示显式 `reverify:true` 或新任务）；
6. 全部通过 → 复用原 `taskId` 与结果（`reused:true`，`reuse` 详情；不重新下载）；否则不复用，按规则新建任务（受冲突策略约束）。

**校验要求兼容判定**：
- 原任务 `verification.status="verified"` 且 algo/expected 与当前请求规范化后一致 → 可满足请求的校验要求（`verify:"on-demand"` 与请求带同 checksum；或请求无 checksum 时原校验记录如实保留，不影响复用）；
- 请求要求 checksum/verify 而原记录 `not_requested/computed/unverified/size_only` 或 algo/expected 不同 → 不满足（不复用，除非 `reverify:true` 显式重验且预期合法一致）；不能因为身份一致就忽略；
- 原任务有校验记录而新请求无校验要求：复用可保留原 `verification` 状态展示，但不得把原 `computed` 当 `verified`；
- 只有可信预期（request/upstream_official）的比对才可为 `verified`。请求要求 `verify:"always"` 且无 checksum 时，已存 `computed`/`not_requested`/`unverified`/`size_only` 均不满足快速复用要求，必须为可信来源且 matched 的 `verified` 记录；否则不复用（需 `reverify:true` 或新任务）。

## 6. 冲突策略流水线（R1/R3/R4 + 补充规则 1）

### 6.1 overwrite 与 onConflict 优先级（显式 vs 默认）

输入可为：`onConflict?` 显式三态（undefined / fail / rename / overwrite）；`overwrite?` 显式布尔（undefined / true / false）；配置默认 `download.conflictPolicy`（可选，默认 fail）。**解析规则（必须按此实现，来源写入 `onConflictSource` 供诊断）**：

| onConflict（显式） | overwrite（显式） | 结果 | 来源 `onConflictSource` |
| --- | --- | --- | --- |
| 未传 | 未传 | 取配置 `download.conflictPolicy`；配置也未设则 `fail` | `"config"` 或 `"default"`（**系统默认 fail ≠ 用户显式 fail**） |
| `"fail"` | 未传 | `fail` | `"explicit"` |
| `"rename"` | 未传 | `rename` | `"explicit"` |
| `"overwrite"` | 未传 | `overwrite` | `"explicit"` |
| 未传 | `true` | `overwrite`（仅单文件；目录/多文件后续校验拒绝） | `"explicit-alias"` |
| 未传 | `false` | `fail`（显式非覆盖，覆盖配置默认 rename/overwrite） | `"explicit-alias"` |
| `"overwrite"` | `true` | `overwrite`（一致） | `"explicit"` |
| `"fail"` | `false` | `fail`（一致） | `"explicit"` |
| `"rename"` | `false` | `rename`（一致：不覆盖） | `"explicit"` |
| `"fail"` | `true` | **拒绝 `CONFLICTING_PARAMS`** | — |
| `"rename"` | `true` | **拒绝 `CONFLICTING_PARAMS`** | — |
| `"overwrite"` | `false` | **拒绝 `CONFLICTING_PARAMS`** | — |
| 任意 | 任意非法类型/枚举 | `INVALID_ARGUMENT` | — |

- 关键点：**显式 `onConflict` 拥有最高优先级（配置不可覆盖它）；`overwrite` 只是显式旧别名；显式传入 `fail` 与未传（系统默认 fail）必须可区分**（`onConflictSource` 记录；显式 fail 会与 `overwrite:true` 冲突拒绝，而默认 fail 不会——因为此时只有 `overwrite:true` 一个显式选择）。不提供全局 `compat.legacyDefaults`。
- 解析后的策略（含来源）写入规范化的 TaskRecord/结果，幂等 active 比较比较解析后的有效策略；`onConflict` 解析失败在参数校验阶段直接拒绝，不创建任务、不碰文件。

### 6.2 产物类型与策略校验（按实际输出，不按工具名）

- 产物类型枚举：`file`（单个普通文件）、`directory`（整目录，如 git clone）、`multi_file`（多个独立输出文件）、`unknown`（尚不能确定）；由适配器 inspect/实际输出集合判定（输出含任何目录→directory；多个文件→multi_file；单文件→file；空/不可判断→unknown）；**不能仅根据工具名（git/yt-dlp）判断**（yt-dlp 可能产出单文件或多文件/目录）。
- 允许策略：
  - `file`：`fail | rename | overwrite`；
  - `directory` / `multi_file`：`fail | rename`；`overwrite` **一律拒绝**（`OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY`），即使用户显式 `overwrite:true` 或 `onConflict:"overwrite"` 也不执行、不静默降级；
  - `unknown`：只允许 `fail | rename`；若请求 `overwrite`，在参数校验阶段即拒绝（除非适配器明确保证单文件；否则错误明确说明无法确认产物类型不允许 overwrite）。运行后发现实际为目录/多文件而请求 overwrite → 在写入前/发布前失败，绝不覆盖目标。
- 目录 `rename`：**必须在任务开始写入之前确定最终目标路径**并登记 `destinationClaim`（见 6.3）；并发任务不得分到同名（单写者队列 + 唯一 claim）；重试沿用同一 `finalPath`/暂存目录，不生成新名。

### 6.3 目标预确定、声明与并发（R3 + R1 第 5 点）

1. **先幂等检查，后冲突检查**（顺序）：
   - 参数校验/规范化 → TaskStore 队列内查同 `idempotencyKey` 任务：活跃兼容→复用；活跃不兼容→`TASK_PARAMETER_CONFLICT`；completed 可复用→复用（不把重复提交误报成文件冲突）；否则进入冲突处理；
   - 新建任务时：解析策略 → 校验产物类型/策略 → 检查目标存在性：
     - `fail` + 目标已存在 → `DESTINATION_EXISTS`（错误信息：目标路径、已存在、建议 `rename`；仅单文件可另建议 `overwrite`；目录只建议 `rename`）；
     - `rename` → 选第一个空闲候选名（规则见 API-CONTRACT）作为 `finalPath`，任务开始写入前写入 TaskRecord（`requestedDest`、`finalPath`、`renamed:true`）；
     - `overwrite`（仅 file）→ `finalPath`=目标；已有其他活跃任务的 `destinationClaim` → `DESTINATION_BUSY`；
   - 登记 `destinationClaim`（规范化最终路径；非终态唯一）；TaskStore `create` 原子校验唯一性，并发请求第二个得到 `DESTINATION_CLAIM_CONFLICT`/`DESTINATION_BUSY`（同会话可返回已有 `taskId` 便于排查；不泄露其他会话细节）。
2. **暂存与重试**：任务暂存目录固定为 `<destParent>/.dsh-dl-staging/<task_id>/`（同卷、允许根内；目录/多文件产物在此目录内构建）；重试复用同一暂存目录/`finalPath`/`destinationClaim`，不重新分配 rename 名；失败/取消/终态清理暂存并释放 claim（终态释放后路径可被后续任务使用），绝不删除用户原目标。
3. **发布**：
   - `fail`：独占发布（同卷硬链接/独占创建等原子原语；目标存在即失败 `DESTINATION_EXISTS`，绝不覆盖）；
   - `rename`：向已预确定的 `finalPath` 发布；若该路径被外部进程在下载期间抢占 → `DESTINATION_CREATED_CONCURRENTLY`（不静默改用新名字；任务失败、释放 claim；用户可重新提交）；
   - `overwrite`（仅单文件）：再次 lstat 拒绝符号链接/目录/重解析点；原子替换（同卷 rename/等效）；不触碰目录产物；
   - 目录/多文件：从暂存目录发布到不存在的 `finalPath`（rename）；目标存在时按 `fail`/外部抢占失败；无法原子发布则失败，不降级覆盖。
4. 符号链接/TOCTOU：解析最终父目录真实路径，拒绝最终组件为符号链接/junction/重解析点；发布前再次校验；残余外部竞争按平台能力加固并记录为已知风险（不宣称零风险）。

## 7. 超时与等待（R2 第 5 点）

- `timeoutMs`：**任务执行超时**（Worker 从开始执行到下载+校验+发布的总预算，默认 600000ms，可配置）；创建时冻结进 TaskRecord；后续重复请求不同值：active → `TASK_PARAMETER_CONFLICT`；completed 不参与内容复用比较（复用无需执行）；不复用则新任务使用新值。运行中任务任何参数不得修改。
- `waitBudgetMs`：**调用方等待结果的预算**（默认建议 30000ms 可配置；仅本次调用）；`sync` 等待不超过该预算；到期返回 `accepted` + 同一 `task_id`，Worker 继续，不取消/不重启/不改任务参数；不同调用可各有预算。
- `executionMode`：`auto|sync|background`；`sync` 等（受等待预算/工具上限）；`background` 立即返回 accepted；`auto` 由预测/置信度/预算决定（PREDICTION-ENGINE.md；Phase 0 只设计）。
- 工具静态超时/宿主调用超时上限必须 ≥ 最大允许 `waitBudgetMs` + 收尾余量，不再与任务执行超时混用；工具侧不接受超过上限的 `waitBudgetMs`（`INVALID_ARGUMENT`/`WAIT_BUDGET_TOO_LARGE`）；任务执行可长于等待预算（D3：宿主存活期间 Worker 继续）。
- 现有代码的 `timeoutMs` 混用（插件工具静态 15min + budget+90s + 内核共享截止）为待修复的前置/后续阶段内容；Phase 0 仅冻结契约，不改生产代码。

## 8. refreshBaseline：触发型操作分析（R2）

- 性质：对基准测量动作的触发（当前内核在 `download()` 内触发 `runBaseline`），不改变下载内容但改变基线/调度；属于任务语义，不能静默忽略。
- 规则：纳入参数兼容比较（规范化布尔）；active 同键不一致 → `TASK_PARAMETER_CONFLICT`；completed 同键且新请求 `refreshBaseline:true` → **不复用 completed**，按新任务执行刷新+下载（若目标已存在按 `onConflict` 处理；用户可显式 `rename`/`overwrite`（单文件）等）；原任务 completed 且 `refreshBaseline:false`/匹配时可正常复用；不得静默跳过触发。
- 并发：多个任务同时要求刷新基准时，Phase 1 设计“基准刷新单飞/锁”：同一时刻一次全量测量，其余等待/复用本次结果（`locks/baseline-refresh.lock`），避免并发写 `baseline.*.json` 损坏；Phase 0 只写契约，不实现。
- `refreshBaseline` 不改变幂等键本身，但影响复用/冲突决策。

## 9. 会话隔离与面板（D4 / R7 前置）

- 工具/核心 API：所有 `get/list/cancel/status/reverify` 等按调用方 `sessionId` 过滤；跨会话访问按不存在/拒绝（不泄露存在性）；幂等复用仅同会话。
- 面板：需按当前会话过滤任务，并在切换会话时自动收起；当前 `/api/download-router/tasks` 仅同源无会话身份（审计发现）；实现前必须先核对 DSH HTTP 请求与 client 槽位的会话身份/切换事件 API（R7 前置未验证）。若宿主无法提供请求级会话身份，面板方案需改为宿主授权通道或明确受限；在验证前不宣称面板隔离/自动收起已完成。不进入 Phase 0 代码。
- 核心 TaskService 的 `sessionId` 由适配器传入（DSH 工具用 `exec.agent.session.id`；未来 MCP/其他宿主用其等价身份），核心不依赖 DSH 类型。

## 10. Worker / lease / 恢复（D2/D3/R8）

- Worker 仅同宿主（D3）；TaskStore `update` 以 CAS 原子领取：`expectedVersion` + `expectedStates:["queued"]`，patch 写入 `state:"inspecting"` 与 `owner/lease`；只有成功者执行。lease 包含 `workerId/pid/host/leaseUntil/heartbeatAt`；心跳定期用 `update` 续期（`leaseOwner` 必须匹配，否则 `LEASE_OWNED_BY_OTHER`）。
- 心跳间隔/租约 TTL 可配置（初始建议如 TTL 15s/心跳 5s，需压测校准；Phase 1 实现）；过期判定基于注入时钟/ISO 时间，不依赖墙钟漂移假设。
- 恢复扫描（启动/定期）：
  1. 扫描 `tasks/*/state.json` 非终态；**`queued`（从未持有 Worker/无部分工作，由调度器重新入队）与 `recovering`（已在恢复中，重复 recover 幂等）直接跳过（skipped）**；有有效未过期 lease 且 Worker 可确认存活 → 不接管（skipped）；
  2. `inspecting/probing/running/verifying` 中 lease 过期/缺失 owner，以及 `interrupted` 且无有效 lease 的任务 → 在单个原子受控恢复操作中转入 `recovering`（语义等价于 interrupted→recovering；普通 update 仍须遵守迁移表，不得跳过 interrupted）；先取得任务所有权、单恢复者；本次迁移任务同时列入 `interrupted` 与 `recoverable` 返回；
  3. 校验暂存文件/最终路径/资源身份（ETag/Last-Modified/Content-Length/Content-Range 一致性）；可安全续传 → `running` 续跑同一 `taskId`（不重下、不改路径/claim）；不可安全续传 → `queued` 安全重头（同 taskId，新 attempt，记录原因）或 `failed`；绝不把不一致字节拼接；恢复失败明确 `failed`，不得假报 running/completed；
  4. 已完成发布但未写终态 → 依据 `finalPath`/暂存/结果校验补齐 `completed`（幂等，不重复下载）；外部文件已存在/身份不符 → 不覆盖，按状态处理；
  5. 并发恢复/重复 `recover` 幂等（CAS）；损坏状态文件隔离 `corrupt` 并保留副本，不静默成功；
  6. D3 边界：宿主重启后由新宿主/恢复器扫描；旧 Worker 已终止；不设计跨宿主常驻。
  7. **占用语义**：interrupted 尚未恢复、recovering 正在恢复期间，旧任务的 `idempotencyKey` 与 `destinationClaim` 继续占用，不得释放或被新请求绕过；相同幂等键的新请求不得创建第二个任务（兼容→`await_recovery`/返回既有 taskId；不兼容→`TASK_PARAMETER_CONFLICT`；force→`TASK_RECOVERY_PENDING`(interrupted) / `TASK_ALREADY_ACTIVE`(recovering)）；恢复成功→queued/running 同一 taskId 继续占用；恢复失败→failed（或 canceled）终态时才原子释放占用，之后新请求才可创建新任务。
- Phase 0 仅定义契约（MemoryTaskStore 验证 CAS/claim/lease 语义）；Phase 1 FileTaskStore 需额外验证持久化/崩溃/跨进程（见 ARCHITECTURE 7.6）。
- 进程树终止/取消通道、BITS/子进程清理等属后续阶段（Phase 1）；Phase 0 不实现。

## 11. 清理、保留期与数据

- `cleanup` 只清理超过 retention 的终态任务记录/事件/任务暂存目录；不清理活跃任务；**不删除用户下载的最终文件**；completed 复用 TTL（默认 30 天）与任务记录 retention 独立配置（默认均 30 天）。
- TTL 过期仅使 completed 不可**快速复用**（普通新请求按新任务处理），**绝不阻断或改写 `reverify:true`**（reverify 只重验现有文件，不下载/不新建）；不删文件、不自动改用户文件；记录清理后同 key 请求变为新任务；旧 `tasks.json`/`history.jsonl`/`baseline.*.json` 只读兼容，不删除；`shards` 等无效键保留 deprecated（D7）。
- 发布后崩溃一致性、暂存目录归属、`finalPath` 固定、重试路径一致性等详见第 6、10 节。

## 12. Phase 0 验证 vs Phase 1 生产验证（补充规则 8 + 冻结规则 4）

- **TaskStore 的原子性/唯一性/CAS/租约/占用语义是生产实现必须满足的规范契约（normative contract），不是最佳努力**：任何生产实现（FileTaskStore、SQLite 或未来驱动）必须对并发调用方保持 `create` 非终态幂等键/目标声明原子唯一（含 interrupted/recovering）、`update` CAS/原子领取/租约只一个 owner、状态合法迁移、`recover` 幂等不双接管、`cleanup` 不删用户文件；占用仅在终态原子释放。
- Phase 0 仅用 **MemoryTaskStore 测试夹具** 跑 `test/task-store-contract.mjs` 14 类契约（CAS、create 原子唯一性、原子 claim、lease/心跳/过期、并发去重、recover、cleanup 等；含 interrupted/recovering 占用不释放、终态才释放断言）与纯函数单测；Memory 实现单进程、注入时钟，**不能证明持久化/崩溃恢复/跨进程并发**。Memory 测试通过只是进入 Phase 1 的前置条件，不构成生产验收。
- Phase 1 才实现生产 **FileTaskStore**（Node>=18 内置模块、临时文件+rename、单写者队列/跨进程锁、错误处理），必须不改断言通过同一套契约测试，并**新增并真实执行**持久化/并发/崩溃恢复专项测试：**真实并发**（多 Worker/多线程/并发请求）与**跨进程**（多个真实 OS 进程同 dataDir：独占锁 `STORE_BUSY`、claim 仅一个成功、update CAS 仅一个成功、租约心跳/过期接管）、**崩溃恢复**（强制杀 Worker/进程、模拟断电式截断/写一半的 state.json、启动扫描恢复、损坏隔离、孤儿暂存清理、发布后终态前崩溃补齐、重启 queued 重入队）、磁盘满/权限错误、Windows rename/锁行为；并验证 interrupted/recovering 占用语义在重启/崩溃/并发下的表现（仅终态释放）。SQLite 可选实现同样通过契约 + 自身事务/并发/崩溃测试。不得用 MemoryTaskStore 结果代替这些验证，也不得在缺少真实并发/跨进程/崩溃测试时宣称生产 TaskStore 已满足契约。
