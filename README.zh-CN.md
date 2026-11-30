# download-router

[English](README.md) · **简体中文**

多路径下载调度器。**零依赖**、纯 Node CLI（`node >= 18`），任何 agent、脚本或人都能直接调用；另带一个 DSH 插件入口。

一次下载不再靠试错：先量基准，再让所有可用路径**一起匹配**，选最快且不拖后腿的一条；不行就降级；全挂就回退人工。整个过程在脚本里完成，**不需要模型参与决策**——调用一次，拿结果。

## 快速开始

```bash
# 下载到系统「下载」目录
node bin/dl.js https://example.com/file.zip

# 或全局安装（命令名是 dl-router）
npm i -g .

# 指定落盘 + 校验
node bin/dl.js <url> --dest ./file.zip --sha256 <hex>

# 看环境、后端、基准
node bin/dl.js --status

# 重测基准（换网络 / 开关代理后跑一次）
node bin/dl.js --baseline

# 只测速不下载
node bin/dl.js --probe <url>
```

输出默认是 JSON（机器可读），`--human` 给一行摘要。退出码：`0` 成功，`1` 失败/回退人工，`2` 用法错误。

## 路径清单

一条「路径」= 传输栈 + 直连/代理。可用性由本机探测决定：没有 aria2c 就不会出现 aria2 路径。

| 级别 | 路径 | 依赖 | 沙箱 |
| --- | --- | --- | --- |
| 1 | `node-direct` / `node-proxy` | Node 内置 https | 可用 |
| 2 | `python-direct` / `python-proxy` | 任意 Python 3 | 可用 |
| 3 | `curl-direct/proxy` | curl | **仅全权限**（沙箱里系统 TLS 栈拿不到凭证） |
| 3 | `wget-direct/proxy` | wget | 可用（OpenSSL 构建） |
| 3 | `aria2-direct/proxy` | aria2c | 可用 |
| 3 | `iwr-direct/proxy` | PowerShell | **仅全权限** |
| 4 | `bits` | Windows BITS | **仅全权限** |
| 4 | `yt-dlp` / `git` | 对应工具 | 需显式 `--special` |

同一级内按目标分类排序：**境外站代理优先，境内站直连优先**。

## 镜像变体

对已知站点额外生成候选（与原 URL 一起参与匹配，失败不影响原源）：

| 站点 | 镜像 |
| --- | --- |
| GitHub release | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` |
| raw.githubusercontent.com | 同上 + `raw.gitmirror.com` |
| huggingface.co | `hf-mirror.com` |
| registry.npmjs.org | `registry.npmmirror.com` |

`--no-mirrors` 关闭。

## 基准与判定

部署时（或环境变化后）对每条可用路径 × 每类目标各取样 1 MB，记下速度：

- 实时速度 **< 基准 × 0.8** → 该路径本轮判假 pass，降级到下一级；
- 所有级都假 pass → 用「最快且 **≥ 基准 × 0.5**」的一条硬下，结果标 `degraded`；
- 连兜底线都过不了 → `fallback: true`，给出 URL 与建议落盘路径，交回人工。

小文件（总大小 ≤ 取样量）不按速度判——710 B 的文件天然只有 0.5 KB/s。

基准 24 小时过期；换模式/开关代理也会触发重测。调参：`failRatio` / `floorRatio` / `baselineTtlHours`。

## 两种模式

基准按权限模式分开存：

- `baseline.full.json` —— 全权限，所有路径可用。
- `baseline.sandbox.json` —— 沙箱降权（Windows 上 Low Integrity），系统 TLS 栈不可用，只跑 OpenSSL 系路径。

模式由实测判定（curl 能否走通 HTTPS），不靠猜。

## 配置

优先级：**默认值 < 配置文件 < 环境变量 < 命令行**。

```bash
node bin/dl.js <url> --config ./config.local.json
```

配置文件默认位置 `~/.download-router/config.json`（可选）；`config.example.json` 是模板。环境变量：`DL_DEST` / `DL_PROXY` / `DL_PYTHON` / `DL_CURL` / `DL_WGET` / `DL_ARIA2C` / `DL_YTDLP` / `DL_GIT` / `DL_COOKIES` / `DL_HOME` / `DL_TIMEOUT`。

**所有主机相关路径都留空由自动发现**：`python` 依次试 `python3` / `python` / `py -3`；代理内核只查配置与 `PATH`（`mihomo` / `clash` / `sing-box`），不猜盘符。换台机器不需要改代码。

## DSH 插件

`dsh/index.js` 是薄封装：注册 `download` / `download_status` / `download_baseline` 三个工具，内部 spawn 同一个 CLI，结果走文件交接。装法：

```json
// profile package.json
"dependencies": { "dsh-download-router": "link:/path/to/dsh-download-router" },
"dsh": { "profile": { "bundles": ["...", "dsh-download-router"] } }
```

bundle 自带 `cordis.patch.yml` 只有通用默认值；本机特有的路径（内核 exe、订阅文件）写在 **profile 的 patch** 里覆盖，不随仓库发布。

## 已知限制

- 沙箱模式下 curl / IWR / BITS 恒不可用，这是权限模型决定的，不是本工具能修的。
- 私有 CA：Node 用内置 Mozilla CA，不认系统证书存储；需要 `NODE_EXTRA_CA_CERTS`。
- Cloudflare 盾 / JS 挑战 / 登录态：纯 HTTP 客户端会被挡，需要人工或浏览器。
- `shards` 配置位已留，分片多线程默认关闭。
- yt-dlp 需要本机已装并有可用 cookie；git clone 需要能连仓库。

## 自检

```bash
node test.mjs          # 纯逻辑
node test.mjs --live   # 加一次 status 与 1 MB 探测
```

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT