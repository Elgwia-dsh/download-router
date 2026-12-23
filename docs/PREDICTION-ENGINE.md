# PREDICTION-ENGINE — 下载耗时预测与同步/异步分流设计（Phase 0 冻结稿）

> 版本：Phase 0 设计冻结稿（2026-12-24）  
> 状态：**已冻结并完成 D1–D6 修订（2026-12-24）；仅设计文档，Phase 0 不实现任何预测/EWMA/调度代码**。
> 配套：`ARCHITECTURE.md` / `TASK-LIFECYCLE.md` / `API-CONTRACT.md`。  
> 实施边界（R8）：Phase 0 只冻结模型、接口与配置契约；预测引擎的具体实现（含 EWMA/评分/熔断/动态换线）安排在 Phase 2 性能阶段逐步落地，Phase 1 只使用最保守的占位/基础策略（无足够数据时默认 background 或由等待预算决定），不得提前增加 Phase 0 复杂度。

## 1. 目标与原则

- AI Agent 只调用统一入口，不自行判断同步/异步；系统依据**预计总耗时、置信度、调用等待预算**决定同步等待或后台继续。
- 同步与异步是同一任务的不同等待方式：**同一 `task_id`、同一 Worker、同一暂存文件、同一执行器**；等待预算耗尽返回 accepted，不取消/不重启/不重下。
- 先采用可解释、可维护的统计方法（EWMA/分组历史/简单启发式），不引入机器学习。
- 预测是决策辅助而非安全边界；不确定时保守（后台/短探测/默认值），不得虚报耗时/指标。

## 2. 计时模型与单位

```text
T_download = S_remaining / V_effective
T_total    = T_init + T_download + T_verify + T_retry_expected
```

- `S_remaining`：预计剩余字节数（`total - downloaded`）；total 未知时置信度低，先用已观测字节/时间外推，并在 inspect/响应头补齐 total 后重估。
- `V_effective`：有效速度（内部统一 **bytes/s**；现有内核报告 kbps 为 KiB/s，转换 `bytes_per_sec = kbps * 1024`，契约文档/代码注释明确单位，避免混淆）。
- `T_init`：引擎启动、DNS/TLS/连接建立、首字节等待、本地初始化开销；由探测的初始化延迟 + 分组历史 EWMA/中位数估计。
- `T_verify`：仅当本次需要完整性校验时计入：读取/hash 吞吐历史 + 固定开销；无校验需求（默认 on-demand 且无预期哈希）为 0；不得默认把总是计算 sha256 的旧实现成本混入（默认不计算）。
- `T_retry_expected`：按分组历史可重试错误率 × 典型单次尝试耗时估算，受执行超时上限约束；无数据时保守取 0 或配置默认，并降低置信度。

## 3. 有效速度预测（EWMA）

### 3.1 分组与样本

- 分组键：`(domain 近似 eTLD+1, routeId=stack+proxy, adapter, mode, proxyState)`；不把不同来源/代理状态数据混在一起；域名先不做完整 Public Suffix 解析（记录局限，后续可用可靠库）；未知/新分组用中性先验。
- 样本来源（Phase 2 实装）：
  - 本轮 inspect/probe：每条候选的 kbps/ms/total、连接延迟；
  - 下载过程滑动窗口速度（按字节/时间加权，必要时剔除停顿段）；
  - 任务终态实际 bytes/duration/kbps/route/error；
  - 既有 `baseline.<mode>.json` 可作为冷启动/初始统计输入（legacy 兼容读取）。
- 存储：内存 + `stats/routes.json`（原子写、节流写；写失败不影响下载任务；损坏时降级为空并隔离）。

### 3.2 公式

```text
V_now  = EWMA_bytes_per_sec(current task sliding window, alpha_now)
V_hist = EWMA_bytes_per_sec(grouped historical samples, alpha_hist)
V_effective = clamp(w_now * V_now + w_hist * V_hist, v_min, v_max)
```

- EWMA：`V_t = alpha * v_t + (1 - alpha) * V_(t-1)`；建议初始 `alpha_now≈0.2–0.3`，`alpha_hist≈0.1–0.2`，可配置，需用真实回放校准。
- 冷启动（无历史）：`V_effective` 取本轮 probe kbps（或无则 baseline 该 route/类别的 kbps）；无任何数据时置信度低并倾向后台。
- 权重 `w_now/w_hist` 随样本数、置信度调整（例如样本少时更依赖 probe/基准；下载中样本足够时更依赖 V_now）；给出可解释的输入字段，便于调试。
- 稳定性/变异系数（Phase 2 统计）：历史样本 CV 或中断率影响置信度与保守系数（如 `V_effective` 乘以保守因子）。

## 4. 置信度

```text
confidence = f(sampleCount, speedCV, totalKnown, recentSwitches, sourceType, agent/route availability)
→ 0..1（或 low/medium/high + 数值）
```

- 影响因素：样本量、速度变异系数/中断率、`total` 是否已知、是否刚发生换线/重试、数据来源（本轮实测 > 历史 > 基准 > 中性默认）、预测时间是否接近阈值。
- 缺数据/低置信度（例如 <0.3）：不得以短耗时预测直接 sync；倾向短探测后仍不确定则 background。
- 置信度需校准（validation：预测区间覆盖率），不凭感觉定阈值。

## 5. 同步/异步决策

### 5.1 参数与语义

- `executionMode`：`auto`（默认）/`sync`/`background`；入参校验在 API-CONTRACT。
- `waitBudgetMs`：调用方等待预算（默认建议 30000ms 可配置）；`timeoutMs`：任务执行超时（默认 600000ms）；二者独立（TASK-LIFECYCLE 第 7 节）。工具注册的静态超时必须覆盖 `waitBudgetMs` 最大值+收尾余量；等待预算耗尽不得影响任务继续执行。
- 决策输入还包含“MCP/宿主调用剩余等待预算”（由适配器传入；若未知则用 `waitBudgetMs` 作为上限），不得用任务执行超时代替等待预算。

### 5.2 初始阈值策略（可配置）

| 预计总耗时 T_total（秒） | 初始策略（auto） |
| --- | --- |
| 0–15（`config.prediction.syncMaxSeconds` 默认 15） | 倾向同步：需 `confidence ≥ config.prediction.minConfidenceForSync` 且 `waitBudgetMs` 覆盖 `T_total + config.prediction.safetyMarginSeconds` |
| 15–45（`config.prediction.asyncMinSeconds` 默认 45） | 弹性：置信度高且等待预算覆盖→sync；否则 background |
| >45 | 倾向后台（返回 accepted + task_id） |
| 无法可靠预测（total 未知/样本不足/置信度低） | 先做短探测（在等待预算/任务超时内）；仍不确定 → background |

- 阈值/最小置信度/安全余量全部配置化，不硬编码；**D3 统一配置 schema：全部预测相关配置位于 `config.prediction.*`**（`syncMaxSeconds`、`asyncMinSeconds`、`minConfidenceForSync`、`safetyMarginSeconds` 等），`waitBudgetMs`/`timeoutMs`/`limits`/`clampWaitBudget` 保持在顶层；“预计时间短但置信度低 → 倾向后台”，“预计时间接近阈值 → 结合剩余等待预算”。
- **D6 零等待预算边界**：用户明确 `sync` 时始终为 decision wait，`waitBudgetMs=0` 时 `effectiveWaitBudgetMs=0`（上层不等待，直接返回 `accepted` + 同一 `task_id`，任务继续、不取消/不重启）；`background` 立即 accepted；`auto` 在 `waitBudgetMs=0` 时直接 `decision:background, reason:zero_wait_budget`（立即 accepted，不做估算/置信度判定），其余用上表/接口实现。
- `sync→background` 不变量：不创建新任务/新 `task_id`、不重启 Worker、不丢弃已有进度/暂存文件、不重复下载/启动第二执行器；只是调用方停止等待并收到 accepted（TASK-LIFECYCLE/ARCHITECTURE 约束）。

### 5.3 动态重估

- Worker 在下载过程中按进度事件（如每 1–2s 或进度变化阈值）更新 `V_now` 与 `prediction.remaining_seconds/confidence`，写入任务记录/事件（本地）。
- 当 ETA 明显偏离初始预测（超过配置比例）或置信度显著变化时记录事件；**只影响等待者后续决策/展示，不改变 task_id/执行器/暂存路径**；若等待者预算已到期，任务继续后台执行无需通知调用方；结果通过后续查询/退避获取。
- 预测与实际对比数据落盘用于后续校准（Phase 2）。

## 6. 初始配置项（Phase 0 文档冻结名称/默认参考；实现阶段压测校准）

| 配置 | 初始参考值 | 说明 |
| --- | --- | --- |
| `prediction.enabled` | true（Phase 2 生效；Phase 1 可仅接口） | 关闭时降级为保守策略（或按 executionMode/wait 预算） |
| `prediction.syncMaxSeconds` | 15 | 短耗时同步倾向阈值（可配置，不是硬编码） |
| `prediction.asyncMinSeconds` | 45 | 长耗时后台倾向阈值（可配置） |
| `prediction.minConfidenceForSync` | 建议 0.7（待校准） | 同步所需最低置信度 |
| `waitBudgetMs` | 30000（可配置） | 调用方等待预算默认值（顶层键）；工具上限需 ≥该值 + 余量 |
| `timeoutMs`（任务） | 600000 | 任务执行超时默认值（顶层键，与等待预算分离） |
| `prediction.ewmaAlphaNow` | 0.25（待校准） | 当前任务速度 EWMA |
| `prediction.ewmaAlphaHistory` | 0.15（待校准） | 历史速度 EWMA |
| `prediction.statsHalfLifeDays` | 7 | 分组样本时间衰减（Phase 2） |
| `prediction.verifyBytesPerSecEstimate` | 实测/历史校准，初始保守值 | 校验耗时估算（仅需校验时计入）；不编造性能提升 |
| `prediction.retryOverheadEstimate` | 按历史可重试错误率估算；无数据为 0/保守 | `T_retry_expected` |
| `prediction.safetyMarginSeconds` | 可配置（如 2s），默认 0 | 预测等待预算安全余量（秒；换算毫秒向上取整）；旧 `safetyMarginMs` 不属于 schema |
| `prediction.lowSpeedRatio` / `prediction.lowSpeedSeconds` | 0.5 / 15（Phase 2，动态换线用） | 仅设计预留，Phase 0 不实现 |

- 时长单位在配置/文档/代码中统一：对外工具参数秒 vs 毫秒需明确字段名（`*Ms` 一律毫秒；`*Seconds` 秒）；内部计算统一 bytes/s 与秒。

## 7. 预测器接口（Phase 0 仅文档/后续实现）

- 纯函数式接口草案（Phase 2 实现；Phase 0 不写代码）：
  `estimate({totalBytes, downloadedBytes, probe:{kbps, ms}, history:{ewmaBytesPerSec, samples, cv, successRate, avgInitMs, verifyBytesPerSec}, route, mode, adapter, proxyState, retryStats, config, now}) → {totalSeconds, remainingSeconds, confidence, inputsUsed, model:"ewma-v1"}`
- 不读文件/网络/系统时钟（时间/样本入参），便于单测与回放；结果可解释（字段 inputsUsed）。
- Phase 1 可用同一接口的保守实现（仅 total/probe/历史基准或固定默认，低置信度）；**EWMA/路由评分/熔断/动态换线等统一留到 Phase 2**（按 R8 特别要求，不提前膨胀 Phase 0/1）。

## 8. 验证与指标（不虚报）

- 离线回放历史/仿真样本，按来源、文件大小、网络环境、线路、引擎分组输出：预测误差中位数/P90、置信度校准（预测区间覆盖率）、同步/异步分流混淆矩阵、误超时率、不必要后台化比例、预测与实际线路对比。
- 方案文档的目标（如误差中位数 ≤20%、分流准确率 ≥90%）仅作为验收目标；在拿到真实数据前**不宣称达到任何数值指标**；验收报告须给样本量与分布。
- 故障/边界测试：total 未知、速度骤降/波动、中途换线、重试、校验耗时、等待预算极小/极大、后台任务跨工具调用存活（同宿主 D3）、预算到期后同 task_id 继续、同步→后台不重下/不重复进程。

## 9. 风险与边界

- 速度预测天然不精确：冷启动/流量突发/代理切换/服务器限速；保守策略与置信度、可配置阈值缓解；不确定优先后台，不让调用超时。
- 不能把任务执行 `timeoutMs` 当成调用等待预算；也不能用等待预算取消任务（除非调用方显式 cancel）。
- D3 边界：宿主退出时同宿主 Worker 终止并持久化中断；预测/分流不承诺宿主退出后继续下载；重启后由恢复流程处理（可续传则续，否则失败/重来）。
- Phase 0 只文档，不实现预测/EWMA/调度代码；Phase 1/2 实施顺序按 R8。
