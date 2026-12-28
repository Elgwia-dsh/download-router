# download-router

[English](README.md) · **简体中文**

一个下载调度器。你给它一个链接，它自己挑一条最快最稳的路去下——不用你、也不用 AI，一条条试。

零依赖，纯 Node，装个 node 就能跑；谁都能用：agent、脚本、或者你自己敲命令行。

## 它是干嘛的

电脑上下载东西的「路」不止一条：node、python、curl、wget、aria2c、PowerShell、BITS，每条还能走直连或者走代理。

问题是：

- **每台机器能用的路不一样。** 别人机器上能用的，你这台可能根本不通。
- **同一条路，今天和昨天也不一样。** 有时候是能下，但慢得离谱。
- **一条路卡住，不代表网络坏了。** 换一条说不定秒下。

普通下载器只有一条路。这条路不通，就全都下不了，只能一遍遍重试、换工具，白白耗时间。

download-router 干的事很简单：先看清楚这台机器上有哪些路、每条能跑多快，下载的时候把所有路一起试一遍，最后只走最快的那条。

## 为什么做这个

两个真事：

**一、路是坏的，不是网坏了。**
在降权的 Windows 沙箱里，`curl`、`PowerShell`、`git` 都下不了东西，报 `SEC_E_NO_CREDENTIALS`；但同一时刻，`node` 和 `python` 下得好好的。这不是网络问题，是其中几条路在这台机器上本来就废了。

**二、路是通的，但慢得不像话。**
一条路能下，不代表它发挥正常。没有参照，你根本分不清「它今天就是慢」还是「它比平时慢了好几倍」。

这两件事，都能用同一个办法解决：量一下、比一比、挑一条、不行再换。

## 它怎么挑路

```
你给一个链接
   ↓
1. 先看这台机器能用哪些路
   ↓
2. 量一遍：每条路大概能跑多快（取 1 MB 试试）
   ↓
3. 下载时，把所有能用的路一起试（每批 4 条，不一次全上）
   ↓
4. 比一比：够快的留下，太慢的这轮先跳过
   ↓
5. 走最快的那条，真正开始下
   ↓
6. 都不够快？用最快的那条硬下（标个 degraded）
   连硬下都不行？告诉你「下不了」，把链接和建议路径给你
```

### 1. 先看有哪些路

不猜，直接查：

- 这台机器装了哪些工具（python、curl、wget、aria2c、yt-dlp、git……）
- 代理端口通不通
- 系统的 TLS 能不能用（发一个 https 请求试试）

没有写死的路径：先看你配置里怎么写，再看系统里有没有，都没有就当这条路不存在。

### 2. 量一遍

每条能用的路，各拿 1 MB 试一下，记下「多快、多久、成不成」。

结果按模式分开存：

```
~/.download-router/baseline.full.json      正常权限
~/.download-router/baseline.sandbox.json   受限环境
```

为什么要分开？因为受限环境里，系统那套 TLS 根本用不了，能走的路少好几条，快慢也完全是另一回事。

**为什么是「每条路各量各的」？** 同一条路，下国内的东西快、下国外的东西慢，反过来也成立。混在一起量，等于没量。

量好的数据 24 小时后作废；你换了模式或者开关了代理，也会立刻重测。

### 3. 全试一遍，但别一起上

候选是这样凑出来的：

- **路**：这台机器上能用的所有「工具 × 直连/代理」
- **地址**：原地址，加上几个镜像地址（GitHub 加速、HF 镜像、npm 镜像）

然后每条候选都试一下——**但不是八条一起冲**。一次只放 4 条，试完一批再放下一批。

为什么？八条一起下，它们会抢同一个带宽，结果每条都显得很慢，量出来的数据就是废的。4 条一批，数字才有参考价值。

### 4. 比一比：够快还是太慢

每个结果都跟**这条路上次测的基准**比：

| 情况 | 判定 |
| --- | --- |
| 没连上 | 这条不行 |
| 文件太小（比 1 MB 还小） | 直接算通过，不按速度挑 |
| 现在 ≥ 上次的 80% | 通过 |
| 现在 < 上次的 80% | 这轮跳过它 |

有两条例外，都是为了不让规则太死板：

- **小文件不按速度算。** 一个 710 字节的文件，再怎么快也只有 0.5 KB/s。按速度挑，所有路都会被判死。
- **没量过的路不比较。** 允许用，但排在量过的后面。

### 5. 走最快的那条

按「层级」从上往下走：先试第一层，不行再第二层。同一层里，够快的按速度从快到慢挨个试，下失败了换下一条。

### 6. 都不够快怎么办

分两种情况：

- **还是有一两条「虽然慢但没慢到离谱」（≥ 基准的 50%）**：那就用最快的那条硬下，结果里标一个 `degraded`，让你知道这次是凑合下的。
- **连这个都不到**：直接返回 `fallback`，把链接、建议存到哪、试过哪些路都告诉你，让你自己下——不硬撑。

另外，**时间是共享的**。你给一个 `--timeout`，探测和所有重试都算在里面，不会出现「八条路各超时一次，任务拖十分钟」。

## 它能用哪些路

一条「路」= 一种下载工具 + 直连或代理。有没有用，取决于这台机器装没装。

| 第几层 | 路 | 需要什么 | 沙箱里能用吗 |
| --- | --- | --- | --- |
| 1 | node 直连 / 代理 | Node 自带的 https | 能 |
| 2 | python 直连 / 代理 | 任意 Python 3 | 能 |
| 3 | curl 直连 / 代理 | curl | **只在正常权限下能用** |
| 3 | wget 直连 / 代理 | wget | 能（OpenSSL 版） |
| 3 | aria2c 直连 / 代理 | aria2c | 能 |
| 3 | PowerShell 直连 / 代理 | PowerShell | **只在正常权限下能用** |
| 4 | BITS | Windows 自带 | **只在正常权限下能用** |
| 4 | yt-dlp / git | 对应工具 | 要手动指定 |

同一层里，看你要下的是哪里的东西：**国外的走代理优先，国内的走直连优先**。

`yt-dlp` 和 `git` 要手动开，因为它们改变了「下载」的意思：yt-dlp 会自动合成分段的视频，git 拿到的是一整个目录，不是单个文件。

BITS 不支持 Range 探测，不会出现在常规候选里；只有在 Windows 完整权限下、其它路径都失败后，才作为最后兜底再试一次。

**默认公网安全模式**（`allowPrivateHosts: false`）下，目标的全部 A/AAAA 都会解析并逐个做 CIDR 校验；node 直连/代理、python 直连、curl 直连会把连接固定到已验证的 IP（代理 CONNECT 也带已验证 IP）。python/curl 代理路径及 wget、aria2c、PowerShell、BITS 无法保证连接绑定，默认禁用；只有显式设置 `security.allowPrivateHosts: true`（本地/内网用途）时才允许这些栈运行。重定向每一跳都重新解析并校验，不会跟随跳转到 `localhost` / 私网 / 非 http(s) 的 Location。

## 镜像

对几个常见的站点，会顺手试一下镜像地址；镜像挂了不影响原地址。

| 站点 | 镜像 |
| --- | --- |
| GitHub 的 release | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` |
| raw.githubusercontent.com | 同上，再加 `raw.gitmirror.com` |
| huggingface.co | `hf-mirror.com` |
| registry.npmjs.org | `registry.npmmirror.com` |

## 怎么用

```bash
# 下到系统「下载」文件夹
node bin/dl.js https://example.com/file.zip

# 装到全局之后（命令叫 dl-router；npm 包名是 multiroute-dl）
npm i -g multiroute-dl

# 指定存哪、顺便校验
node bin/dl.js <url> --dest ./file.zip --sha256 <hex>

# 目标已存在时默认拒绝覆盖；显式允许替换单文件
node bin/dl.js <url> --dest ./file.zip --overwrite

# 看看当前环境什么情况
node bin/dl.js --status

# 重新量一遍（换网络、开关代理之后用）
node bin/dl.js --baseline

# 只测速，不下载
node bin/dl.js --probe <url>
```

默认输出 JSON（机器好读），加 `--human` 变成一句话。

退出码：`0` 成功，`1` 失败或需要你自己下，`2` 参数写错了。默认不覆盖已有目标：目标已存在返回 `DESTINATION_EXISTS`，不探测也不改写；只有显式 `--overwrite` 才替换单文件（git 已有仓库保持显式 fetch 语义）。`--sha256` 缺失/无法计算时不会再静默判成功；只有实际摘要匹配才返回 `verified: true`。

## 作为 Codex 插件安装

仓库根目录本身就是一个 Codex 插件：`.codex-plugin/plugin.json` 是清单，`skills/download-router/SKILL.md` 教 Codex 调用随包附带的 CLI。在 Codex 的插件归档安装入口（`Customize → Plugins`）选择根目录直接包含 `.codex-plugin/` 和 `skills/` 的 ZIP 即可；这种「插件文件就在归档根目录」的 ZIP 最稳妥。GitHub 源码页的「Download ZIP」会多套一层 `download-router-main/`，有些 Codex 版本不认这种目录作为插件根；如果被拒绝，就重新打包，让 `.codex-plugin/`、`skills/`、`bin/`、`lib/`、`package.json` 等顶层内容直接位于归档根目录。

这个 skill 用 Node 18+ 直接运行随包的 `bin/dl.js`，不需要 npm install。默认只把文件下到当前工作区；要下到工作区之外，会话本身必须有对应权限。启用插件后直接让 Codex 下载文件，它会自己挑能走的路，不用再手工一遍遍试 curl/wget/node。

## 配置

优先级：**默认值 < 配置文件 < 环境变量 < 命令行参数**。

```bash
node bin/dl.js <url> --config ./config.local.json
```

配置默认放 `~/.download-router/config.json`（可以不建），模板见 `config.example.json`。环境变量：`DL_DEST` / `DL_PROXY` / `DL_PYTHON` / `DL_CURL` / `DL_WGET` / `DL_ARIA2C` / `DL_YTDLP` / `DL_GIT` / `DL_COOKIES` / `DL_HOME` / `DL_TIMEOUT`。

所有跟机器有关的路径默认都是空的，运行时自己找。数据目录会先确认落在权限允许的根内，再探能不能写；
只读会话一个字节都不落盘（连「探一下能不能写」的临时文件都不建）。

### 安全闸

下载前先过两道校验（`lib/guard.js`）：

- **目标地址**：只允许 http/https；默认拒绝 `localhost` 及完整特殊用途 CIDR（IPv4 私网/CGNAT/环回/链路本地/文档/基准测试/组播/保留，IPv6 未指定/环回/ULA/链路本地全段 `fe80::/10`/NAT64/6to4/Teredo/文档/组播，含 IPv4 映射地址按内嵌 IPv4 判定）。运行路径解析全部 A/AAAA，任一地址为特殊段或解析失败即拒绝（fail closed）；解析得到的地址用于连接绑定。要下内网资源，把 `security.allowPrivateHosts` 设成 `true`。
- **落盘路径**：路径规范化、解析符号链接后，必须落在允许的根目录内。`../` 穿越、换盘符一律拒绝。
  允许的根由「权限天花板」定（见下），`security.allowedDestRoots` 只能在里面收窄。

校验不通过时**不探测、不落盘**，直接返回 `blocked: true` 和原因。

```json
{
  "security": {
    "allowPrivateHosts": false,
    "allowedDestRoots": ["D:/downloads"]
  }
}
```

### 权限天花板

能写到哪儿由**宿主**决定，不是由参数决定（`lib/permission.js`）：

| 宿主模式 | 下载 | 测速（写基准） |
| --- | --- | --- |
| `read-only` | 拒绝：不探测、不落盘 | 拒绝：基准也是文件 |
| `workspace-write` | 只写工作区 / 宿主额外授予的目录；数据目录搬进去 | 允许，基准同样落在里面 |
| `danger-full-access` | 配置白名单 + 宿主可写根 | 允许 |

- 来源只有两个：显式传入的 `permission`（DSH 适配层从宿主服务取，进程内取值）或环境变量
  `DSH_PERMISSION_MODE` / `DSH_WORKSPACE_ROOT`（也认 `DL_HOST_MODE` / `DL_HOST_ROOTS`）。
  **配置文件里的 `permission` 一律忽略**——写一份 config.json 就能放宽权限的设计不成立。
- 两样都给不出来 → 按只读处理，不会自己判断成完整权限。
- `--mode full` 只在宿主本来就是 `danger-full-access` 时生效；其余情况自动降成 `sandbox`。

## 它会记什么

| 文件 | 里面是什么 |
| --- | --- |
| `baseline.<模式>.json` | 每条路、每类目标：多快、多久、成没成 |
| `history.jsonl` | 每下完一次记一行：链接、走了哪条路、多快、试了哪些 |

都在数据目录下（默认 `~/.download-router`）。

## 为什么这么设计

- **先测，再下一遍。** 让两条路同时下整个文件，它们会平分带宽，还重复写盘；每条测 1 MB 就足够排序了。
- **每条路各记各的。** 同一个 node，下国内快、走代理慢；下国外反过来。
- **模式要分开。** 沙箱里系统 TLS 用不了，这不是「网慢」，测一次直接跳过，能省掉一大堆无用探测。
- **小文件不按速度判。** 不然每次下一份配置文件都像失败。
- **镜像最多两个。** 镜像加得越多，探测成本越高，但选择不会更好。

## 它做不到的

- 沙箱里 curl、PowerShell、BITS 用不了——这是权限模型定的，不是这个工具能修的。
- 内网自签证书：node 只认自己带的证书库，要额外指定 `NODE_EXTRA_CA_CERTS`。
- Cloudflare 验证、需要登录、有 JS 拦截的页面，纯下载工具过不去，得用浏览器或者手动下。
- 多线程分片下载是留了口子没启用（`shards` 这个配置默认是关的）。
- yt-dlp 得你自己装、可能要 cookie；git 得能连上仓库。

## 自检

```bash
npm test               # 全部离线测试（含前置安全修复回归）
node test.mjs          # 只跑逻辑
node test-e2e.mjs      # 本地 HTTP 端到端（不联网）
node test.mjs --live   # 再加一次环境检查和 1 MB 测速
```

## 设计文档

Phase 0 设计冻结稿在 [`docs/`](docs/)：`ARCHITECTURE.md`、`TASK-LIFECYCLE.md`、`API-CONTRACT.md`、`PREDICTION-ENGINE.md`。Phase 0 只新增纯策略模块、TaskStore 接口定义与测试专用 `MemoryTaskStore` 夹具；生产 TaskService、FileTaskStore、Worker 尚未实现。

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT
