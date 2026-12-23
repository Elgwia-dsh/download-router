# Changelog

All notable changes to this project are documented here.
项目的重要变更记录在此文件；README 只负责介绍，不写更新说明。

## [Unreleased] — 前置安全修复（2026-12-24）

### Security

- **special 失败不回落**：`--special ytdlp|git` 失败直接返回失败并清理新建产物，不再继续落入通用 HTTP 把网页/错误内容当成功；yt-dlp 校验失败同样直接失败。
- **sha256 缺失不判成功**：仅显式要求且实际摘要计算成功并匹配时返回 `verified: true`；摘要无法计算返回 `VERIFICATION_UNAVAILABLE`、不匹配返回 `CHECKSUM_MISMATCH`，不再静默放行。
- **DNS/IP 绑定与完整 CIDR**：`guard.js` 覆盖完整 IPv4/IPv6 特殊用途段（含 `fe80::/10` 全段、NAT64、6to4、Teredo、NAT64、IPv4 映射内嵌判定）；运行路径解析全部 A/AAAA 并校验，fail closed。node 直连/代理、python 直连、curl 直连把连接绑定到已验证 IP（Node 代理 CONNECT 也固定 IP；curl 使用 `--resolve`；Python 用 pin 后的 getaddrinfo）。Python 改用自建 `opener` 并禁用环境代理，确保逐跳重定向/代理/绑定不被绕过。
- **不可绑定栈 fail-closed**：python/curl 代理路径与 wget、aria2c、PowerShell、BITS 在公网目标（`allowPrivateHosts:false`）下默认禁用；显式 `security.allowPrivateHosts:true` 用于本地/内网时才允许运行。
- **续传资源身份校验**：Node 续传需要同 URL 的元数据与强 ETag 或 Last-Modified，发送 `If-Range`，严格校验 206 的 Content-Range 起始/总数/校验器/长度；资源变化或恶意 206 拒绝追加（返回 200 时从零重下）。无校验器不发 Range；移除 wget 的不安全 `--continue`。
- **覆盖保护与并发锁**：默认拒绝覆盖已存在目标（`DESTINATION_EXISTS`，不探测/不改写）；显式 `--overwrite` 才替换单文件。新增同目标下载锁（`DESTINATION_BUSY`、死 PID 锁可回收），所有 HTTP 栈先写 `.part`，校验通过后独占发布（`link`/`COPYFILE_EXCL`），避免并发写同一临时文件与静默覆盖。
- **进程树终止**：新增 `lib/proc.js`，内层超时（`runToFiles` 与 yt-dlp/git）Windows 用 `taskkill /T /F`、POSIX 用进程组终止整棵进程树，并清理超时路径。

### Changed

- 新增 CLI `--overwrite`；默认 no-clobber。已存在 git 仓库只有显式 `overwrite:true` 时才按原有 fetch 语义执行。
- 新增前置安全回归测试 `test/security-guard.mjs`、`test/security-special.mjs`、`test/security-resume.mjs`、`test/proc-tree.mjs`，并纳入 `npm test`。真实 Python 3 / curl 直连绑定路径已在当前机器单独实测通过；Node 绑定与代理 CONNECT 绑定有自动回归测试。
- 已知仍留给后续更新的安全边界：凭据/敏感 URL 入库与日志脱敏、代理凭据不经 argv、完整 TaskService/Worker/FileTaskStore 的任务级锁租约与跨进程恢复、同源/会话隔离与资源上限。不把这些未完成项宣称为已实现。

## [Unreleased] — Phase 0（2026-12-24）

### Added

- **Phase 0 设计冻结文档**：`docs/ARCHITECTURE.md`、`docs/TASK-LIFECYCLE.md`、`docs/API-CONTRACT.md`、`docs/PREDICTION-ENGINE.md`。
- **五个 Policy 纯函数模块**（零 I/O/网络/真实时钟依赖）：`lib/policy/errors.js`、`lib/policy/conflict.js`、`lib/policy/checksum.js`、`lib/policy/idempotency.js`、`lib/policy/timeouts.js`。
- **TaskStore 七方法接口定义**（仅常量/JSDoc/`assertTaskStoreShape`，不含生产实现）：`lib/task/task-store.js`。
- **Phase 0 测试与夹具**：T01–T06（`test/policy-conflict.mjs`、`test/policy-checksum.mjs`、`test/policy-idempotency.mjs`、`test/policy-timeouts.mjs`、`test/task-store-contract.mjs`、`test/local-fixture.mjs`）及 `test/fixtures/memory-task-store.mjs`、`test/fixtures/local-http-server.mjs`。`task-store-contract.mjs` 导出可复用 `runTaskStoreContract`；Phase 1 生产 FileTaskStore 必须不改断言通过同一套 C01–C14，并另行通过真实并发/跨进程/崩溃恢复专项测试。

### Changed

- **测试地基**：`test.mjs` 的 CLI 调用改用 `--result` 临时文件（help/version 将 stdout 重定向到临时文件），移除受限沙箱 EPERM 管道 skip；`test-e2e.mjs` 复用 `test/fixtures/local-http-server.mjs`。原有断言未削弱。
- `package.json` 的 `test` 脚本串联原有测试与 Phase 0 新测试；依赖、`exports`、`engines` 未变（仍 Node >=18、零依赖）。
- 生产运行时代码（`lib/router.js`、`transport.js`、`special.js`、`guard.js`、`permission.js`、`config.js`、`bin/dl.js`、`lib/index.js`）未修改；未实现 TaskService/Worker/FileTaskStore/EWMA/新 MCP 工具。
### Fixed — D1–D6 修订与验收问题修复（2026-12-24）

- **D1 reverify 与 completed TTL 解耦**：TTL/复用关闭/completedAt 缺失不再阻断或改写 `reverify:true`；`decideReuse` 对 completed+reverify 即使 TTL 过期也返回 `reuse_completed`（reason `reverify_candidate`），`evaluateCompletedReuse` 返回 `eligible:false, requiresReverify:true`；`force`/`refreshBaseline` 与 reverify 冲突返回 `CONFLICTING_PARAMS`，参数不兼容返回 `TASK_PARAMETER_CONFLICT`，绝不转新建/下载。
- **Policy 偏差修复**：`canonicalizeUrl` 从原始输入保留 path/query（点段、重复斜杠、编码不再被 WHATWG URL 改写）；`evaluateCompletedReuse` 在 `verify:'always'` 时仅接受可信且匹配的 `verified` 记录，拒绝 `computed/not_requested/unverified/size_only`（含空 `actual`）。
- **D3 配置 schema 统一**：预测相关配置统一到 `config.prediction.*`（`syncMaxSeconds`/`asyncMinSeconds`/`minConfidenceForSync`/`safetyMarginSeconds`，默认 15/45/0.7/0 秒；`safetyMarginSeconds` 换算毫秒向上取整）；移除旧 `safetyMarginMs` 读取。
- **D6 waitBudgetMs=0 边界**：`sync` 保持 `decision:'wait', effectiveWaitBudgetMs:0`（上层等待 0ms 返回 accepted；不取消任务）；`auto` 在预算 0 时直接 `decision:'background', reason:'zero_wait_budget'`。
- **D2/D4/D5 文档与契约同步**：`recover` 跳过 queued/recovering，执行态缺失 lease 也纳入接管（原子等价于 interrupted→recovering）；终态更新白名单统一为 `artifact/verification/result`；`errors.js` 注册 39 个错误码并在冻结文档补齐 `TASK_NOT_FOUND`/`TASK_NOT_TERMINAL`。
- **测试补强**：T03 增加 URL 原始 path、reverify/TTL/force 冲突、verify always computed 反例；T04 增加零预算与统一配置测试；T05 C09 补 queued/recovering 跳过、缺失 lease 执行态、canceled 释放，C12 补真实并发 heartbeat+recover、delete+cleanup+list，C13 断言 `Error` 实例；T06 夹具 ETag/Last-Modified 可配置并自检。
## [1.0.5] — 2026-12-23

### Fixed

- **进度写盘节流**：`createProgressReporter` 以前每个 patch 都同步写 JSON + 重命名，
  node 栈每个 data chunk 都触发一次进度回调，高速下载时变成每块一次同步写盘。现在
  高频字节/速度更新合并（默认最多每 200ms 写一次），`phase` / `route` / `via` /
  `ok` / `error` / `degraded` / `dest` / `path` 变化立即写；新增 `flush()` 强制写出
  最新状态（CLI 下载结束后调用），`stop()` 取消待写定时器。
- **重定向逐跳校验（防 SSRF 绕过）**：以前只校验初始 URL，node 的 `follow()`、curl 的
  `-L`、python urllib 等会自动跟随 302 到内网地址。现在：
  - node：`follow()` 每一跳重定向都过 `validateTarget`；
  - python：`pyfetch.py` 禁用自动重定向，把 `Location` 交回 Node 侧逐跳校验；
  - curl：去掉 `-L`，用 `-w %{redirect_url}` 自己循环，每跳校验并受预算约束；
  - wget / iwr：先由 `resolveSafeRedirects()` 用 Node 走完并校验整条链，再把最终 URL
    交给它们，并关掉它们自己的自动跟随（`--max-redirect=0` / `-MaximumRedirection 0`）；
  - aria2：没有关闭自动跟随的选项，同样先由 `resolveSafeRedirects()` 解析并校验最终 URL；
  - BITS：兜底前同样经过 `resolveSafeRedirects()`，拿到的是校验过的最终地址。
  新增 `validateRedirect(currentUrl, location, opts)` 纯函数处理相对 Location。
- **`.part` 跨路清理**：换路径 / 换镜像前清掉上一条路留下的 `.part`、`.aria2` 控制文件
  （目标文件在本次运行前不存在时一并删掉），主路径、降级兜底、BITS 兜底、sha256 不匹配、
  yt-dlp 校验失败后都清理；node 传输在失败时先等写流关闭再返回，避免 Windows 上删 `.part`
  报 EBUSY。
- **aria2 不兼容选项**：本机 aria2 1.37 不支持 `--max-redirect`（已实测会报 unknown option），
  不传该选项；重定向防护由上面的 `resolveSafeRedirects()` 承担。

### Added

- **BITS 无探测兜底**：BITS 不支持 Range 探测，永远不进常规候选；Windows 完整权限
  （`env.mode === 'full'`）下所有可探测路径与降级兜底都没成功后，作为最后手段再试一次
  （不要求代理在线），带 sha256 校验，结果带 `lastResort: 'bits'` 与 `note`。
- **`opts.env` 注入**：`download()` 接受环境快照参数供自检 / 诊断使用，跳过 `detectEnv`
  的外部探测；正常调用不传。
- **本地 HTTP 端到端测试 `test-e2e.mjs`**（6 项，不联网）：127.0.0.1 本地服务器 + 注入
  环境，真实跑 `download()`：正常下载、正确 sha256、两跳重定向、sha256 不匹配清理、
  截断清理、预算超时；`npm test` 现在依次跑 `test.mjs && test-e2e.mjs`。

### Changed

- 自检 64 项（新增 validateRedirect、.part 清理、BITS 兜底路由、进度节流等）。

## [1.0.4] — 2026-12-23

### Fixed

- **小文件误判**：探测只收到一小段（超时/中断）但总长超过 1 MB 的大文件，以前因
  `bytes < probeBytes && status === 200` 被判成小文件并排到最前，慢路反而优先。
  现在只有确认总长不超过探测量，或总长未知且 200 返回确实小于探测量，才算小文件
  （`judgeProbe` 纯函数，可单测）。
- **兜底重试补齐 sha256 校验**：降级兜底（`degraded`）下载以前跳过摘要校验；现在校验
  不匹配会删掉坏文件并继续试下一个达到兜底线的路径。主路径与 `--special ytdlp` 的摘要
  不匹配也会删掉落盘的坏文件，不会留给后续环节。
- **`--no-mirrors` 之前不生效**：参数解析改为识别布尔开关，且不再把后面的 URL 当成
  `--no-mirrors` 的值吃掉；`--refresh`、`--status` 等布尔开关放在 URL 前面也正常。
- **PowerShell 栈沙箱排除**：`iwr` 路由现在和 README 一致，只在 `mode === 'full'`
  时可用（以前只要装了 pwsh 就会进沙箱候选）。
- **yt-dlp / git 不再自动进候选**：它们只由 `--special` 显式触发；以前自动加入但没有
  探测/下载实现，只会多出必然失败的候选。
- **PowerShell 命令单引号转义**：IWR / BITS 命令里的 URL、落盘路径、代理地址单引号
  转义后再拼进去。
- **超时预算真正共享**：`deadline` 从权限/安全校验之后立刻开始计，基准测量、探测、
  下载重试、兜底都算同一个 `--timeout`；非法 `--timeout`（NaN / ≤0）退回默认值。
- **安全闸补漏**：拒绝带尾点的 `localhost.`，并识别 IPv4 映射的 IPv6 私网地址
  （`::ffff:127.0.0.1` 等，URL 规范化后的十六进制形式也覆盖）。
- **CLI 可被 import 而不执行**：入口判断改用 canonical path（兼容符号链接），
  `parseArgs` 可单独单测。

### Changed

- **基准测量分批并发**：首次基准测量改用与任务探测相同的 `probeConcurrency`（默认 4）
  分批跑，键顺序保持 `分类 → 路径` 不变，避免首次测基准把时间串行拖长。
- 自检从 50 项扩到 60 项（新增探测判定 / 排序 / 兜底候选 / 布尔开关 / IPv6 私网等）。

## [1.0.3] — 2026-12-16

### Added

- 可选进度上报 `lib/progress.js`：设置环境变量 `DL_PROGRESS_FILE` 后，下载期间把
  `phase / url / dest / route / via / bytes / total / kbps / ok / error / updatedAt` 写成 JSON 快照
  （临时文件 + 重命名，读者不会读到半截）；没设置时不写文件、不改变原行为。
- `download()` 接受 `onProgress(patch)` 回调，覆盖准备、探测、测速基准、择优、下载、校验、完成、失败各阶段。
- 文件大小监视器每 200 ms 采样 `dest` 与 `dest.part`，为 python / curl / wget / aria2 / iwr / bits
  与 yt-dlp 等不回调进度的传输栈计算进度与瞬时速度；node 传输栈在收到响应头与数据块时直接上报。

## [1.0.2] — 2026-12-12

权限以宿主为上限：下载与测速共用一套判定，参数和配置文件都只能收窄。

### Added

- `lib/permission.js`：权限天花板。三种模式（`read-only` / `workspace-write` / `danger-full-access`）
  与 DSH 一致；来源只有两个——显式传入的 `permission`，或环境变量 `DSH_PERMISSION_MODE` /
  `DSH_WORKSPACE_ROOT`（也认 `DL_HOST_MODE` / `DL_HOST_ROOTS`）。
- `lib/paths.js`：`realResolve` / `isUnder` 抽出来，`guard` 与 `permission` 共用。
- `--status` 输出新增 `permission` 段：模式、来源、可写根、`canWrite`。
- 只读会话的拒绝是显式的：`blocked: true` + `code: "permission"`，不探测、不落盘。
- 数据目录必须落在可写根内，越界时自动搬到第一个可写根下的 `.download-router`。

### Changed

- 落盘根的判定：宿主权限是上限，`security.allowedDestRoots` 只能收窄；交集为空即**一个根都不许写**
  （不再退回「工作目录 + 下载目录」的默认值）。
- `validateDest(dest, [])` 现在表示「不许写」，不再回落到默认根。
- `--mode full` 只在宿主本来就是 `danger-full-access` 时生效；其余情况自动降成 `sandbox`。
- 测速（`runBaseline` / `writeBaseline`）走同一套权限判定：写不了就不测、不写，返回 `persisted: false`。
- 历史记录 `history.jsonl` 在不可写时直接跳过。
- 配置文件里的 `permission` 一律忽略：权限不能靠改 config.json 放宽。

### Fixed

- 只读 / 未知权限不再被当成 `workspace-write`：两样来源都拿不到时按只读处理（fail closed）。

## [1.0.1] — 2026-12-11

### Added

- `config.mode`：可由宿主指定 `sandbox` / `full` 强制传输模式，内核不再自己判断成完整权限。

## [1.0.0] — 2026-11-30

首个公开版本：内核与 DSH 封装拆开，通用 CLI 成为一等公民。

### Added

- **通用 CLI**：`bin/dl.js`，零依赖（仅 Node 内置模块），任何 agent / 脚本 / 人都能直接调用。
  `dl <url>`、`--status`、`--baseline`、`--probe <url>`、`--human`、`--result <file>`（供宿主程序做文件交接）。
- **七套传输栈**：node（内置 https）· python（urllib）· curl · wget · aria2c · PowerShell IWR · Windows BITS。
- **两条特殊路径**：yt-dlp（视频站）、git（仓库），按需显式启用。
- **镜像变体**：GitHub 加速（ghfast.top / gh-proxy.com / ghproxy.net）、raw 镜像（gitmirror）、HuggingFace（hf-mirror.com）、npm（npmmirror.com）。
- **按权限模式分区的基准**：`baseline.full.json` / `baseline.sandbox.json`，实测判定模式（curl 能否走 HTTPS），24 小时过期。
- **判定与降级**：实时 < 基准 × 0.8 判假 pass 并降级；全级不达标时用 ≥ 基准 × 0.5 的最快一条（标记 `degraded`）；仍不行返回 `fallback`。
- **自动发现**：Python（`python3` / `python` / `py -3`）、代理内核（`mihomo` / `clash` / `sing-box`，仅看配置与 `PATH`）、代理订阅（`~/.config/clash` / `~/.config/mihomo` 的 `profiles/`）。
- **数据目录可写性自检**：首选目录写不了就退到系统临时目录，不因为写不了基准而中断下载。
- **DSH 插件入口**：`dsh/index.js` 薄封装，注册 `download` / `download_status` / `download_baseline`。
- 中英文 README、`config.example.json`、MIT LICENSE、`test.mjs`（21 项纯逻辑 + 2 项 live）。

### Changed

- 相对内部 0.1.x：入口从 `lib/index.js` 移到 `dsh/index.js`，`cli.js` 由 `bin/dl.js` 取代，`lib/index.js` 保留为兼容转出。
- 配置结构改为「默认值 < 配置文件 < 环境变量 < 命令行」，所有主机路径默认为空并由自动发现填充。
- 探测从「逐级串行」改为「所有候选一起匹配，分批并发（默认 4）」。
- 镜像变体限制为 node 栈 × 最多 2 个镜像，避免探测成本翻倍。

### Fixed

- 代理内核拉起时 `-d` 传入 `undefined`，会在当前目录生成 `undefined/` 缓存目录。
- 子进程在超时后可能不返回结果：现在 kill 后最多再等 1.5 秒强制交付。
- aria2c 探测的 `-o` 传了绝对路径，某些构建会拒绝；改为文件名。
- Python 脚本路径用 `fileURLToPath` 解析，避免 Windows 盘符被 URL 化后读不到。

### Known limits

- 沙箱降权下 curl / IWR / BITS 恒不可用（系统 TLS 栈拿不到凭证），这是权限模型决定的。
- Node 使用内置 Mozilla CA，不认系统证书存储；内网私有 CA 需 `NODE_EXTRA_CA_CERTS`。
- 分片多线程（`shards`）保留配置位，默认关闭。
