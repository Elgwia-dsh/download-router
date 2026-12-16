# Changelog

All notable changes to this project are documented here.
项目的重要变更记录在此文件；README 只负责介绍，不写更新说明。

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
