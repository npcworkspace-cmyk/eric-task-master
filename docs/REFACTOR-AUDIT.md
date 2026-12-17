# 运行时重构核对表 · 7.1.0 开发工作区

**口径：** 比较本轮开始前工作区的文件快照与验收快照，不是对 Git HEAD 的差异统计。起点是已包含未提交改动的 main（基准提交 8e11f4c）。只统计 `src/**/*.mjs`，按 LF 规范化；不含 PowerShell、Dashboard、安装分发脚本、Skill、测试或文档。文件变更数不等于重写行数。

| 指标 | 起点 | 验收快照 |
| --- | ---: | ---: |
| 运行时 ESM 文件 | 81 | 94 |
| 物理行（去尾部空白） | 26,618 | 26,819 |
| LF 规范化字节 | 1,520,748 | 1,516,691 |
| Manager 静态加载本地模块数（含入口） | 48 | 29 |

原有 80 个文件内容变化，1 个合并移除，新增 14 个。净少 4,057 字节（约 0.27%），多 201 行。**主要收益是减少重复校验、启动加载和浏览器往返，不是大幅压缩总代码。** 已有算法及协议仍有复用，不是逐行白纸重写。两个原生 Windows 辅助脚本继续使用。

## 现在谁负责什么

| 路径 | 改动和边界 |
| --- | --- |
| CLI → Manager | `open / see / do / close` 直达。帮助、动作目录离线可用。客户端、脚本命令、计划命令按需加载。鉴权成功才初始化 Agent 服务，并发首请求共用一次初始化；已有采集队列可在恢复时初始化。 |
| 动作和证据 | 25 个原子动作有一份定义；13 种显式短手势不代表所有写入都可省略确认。HTTP、流、Manager、Worker 共用字节上限。回执和派发解耦，相同已提交 ID 只读回执，未知写入不自动重放。原有状态、变化后读回、业务结果三者分开。 |
| 浏览器 | 本机 Chrome 与比特共用定位器，注册时机不同。网页快照和引用分开，深层节点按组释放临时对象。点击前重验；同标签跨文档且新页面还在解析时才额外等候。弹窗监听随文档释放。比特仍只负责窗口接入与回收，不改代理和指纹配置。 |
| 网站经验 | 探索与学习统一入口资格，公开文本过滤独立于计划执行。地图读取与计划共用候选完整性、隐私和读回判据；普通查看不加载执行器。缺证据、错页、歧义和权限改变时，提示不能替代授权或成功回执。 |
| 批采与调度 | 常规和队列采集共用分页读取，严格身份会话独立复核。脚本仍可导出 `run(ctx)`。调度与 Worker 通道独立；Profile 互斥、未回收窗口保护和结果确认保留。 |
| 长任务与升级 | 诊断和性能记录定长覆盖；磁盘容量扫描最多一份执行、一份排队。迁移一次枚举全部候选 Profile，不跨任务缓存；占用不明即停止。冷启动按 16 个目录分组检查。验证关闭可中断悬挂读取。 |

**数据兼容注意：** 长历史防重放记录达到阈值后，校验日志可写入三字段增量项，旧读取器无法识别。若部署，先保留升级前状态及配套源码；不要让旧版本直接读取已升级的同一状态目录。此次验收使用隔离目录，未迁移共享用户数据。

## 实测数据和边界

下列为 Windows 本机分阶段样本，基线与测量对象各不相同。不能连乘，也不代表部署后的固定速度。耗时为毫秒。

| 样本 | 起点 → 改后 | 说明 |
| --- | --- | --- |
| 单次 CLI 中位耗时 | 334 → 168 | 冻结版 8 个样本；重构中亦测得 175、327，有负载波动 |
| 流式命令中位耗时 | 20 → 24 | 冻结版 30 个样本 |
| Chrome 单条 / 组合 / 流式中位耗时 | 1194 → 1222 / 257 → 273 / 107 → 119 | 冻结版共 18 次点击，每类 6 次；三个样本均略慢，不能推断普遍提速 |
| 3,000 条命令历史后追加 | 中位 17.63 → 15.87；p95 68.67 → 18.58 | 冻结版预热 3 次、采样 21 次，重开验证 |
| 200 个控件紧凑输出 | 中位 36.52 → 2.69 | 与基准提交对照，仅输出处理；不含页面与网络 |
| 600 个控件、6 词探针 | 中位 48.61 → 35.77 | 本地回环 Chrome 样本 |
| 32 个深层控件读取 | 中位 193.17 → 111.52；CDP 138 → 107 次 | 同页交替、预热 1 次、采样 7 轮 |

重构中另做 90 秒本机 Chrome 并发样本：3 个隔离 Profile，各 3 个标签，90 组变化读回通过。观察目录文件数首尾都是 5，所占字节从 309,123 增至 1,142,377。**不能据此宣称 30 分钟无衰减、磁盘零增长或端到端提速十倍。**

复测入口：`node scripts/bench-operations-history.mjs 3000`、`node scripts/bench-agent-stream.mjs 0 --direct`、`node scripts/bench-agent-stream.mjs 90 --direct`。

## 验收范围

- 冻结版运行时指纹（含 package 元数据、src、dashboard）：`6816e00e51915704c549c451eadb5b27f286926be760e594e57dc132a9edb7be`。全套前后再次核对 94 个运行时 ESM 文件，内容未变。
- `node --test --test-concurrency=3 test-v3/*.test.mjs`：984 项，982 通过、0 失败、2 跳过，393.94 秒。跳过 POSIX 独立进程组回收、POSIX 目录权限拒绝删除，两项均不适用于 Windows。上一轮悬停改址用例未触发目标事件；现等待初始稳定帧并确认指针在外，再断言改址、拒绝点击和点击计数为零。
- 源码自检：Windows、Node 22.22.3、Chrome 159.0.8154.59，`node scripts/source-smoke.mjs` 返回实时确认、地图可用、变化读回已验证、采集 2 页、释放 Profile、停止 Manager；本次并发负载下 5,947 ms。
- `node scripts/acceptance.mjs`：15/15。脚本任务、输入输出、失败现场、恢复、回收与停止。
- `node scripts/dashboard-acceptance.mjs`：完成 29 项，页面错误 0。仅验证已有 Tasks / Profiles 面板。
- `node scripts/acceptance-native-profile.mjs`：4 项通过，真实 Chrome 切换与清缓存前后保留模拟 Cookie、localStorage、IndexedDB，退出后 Profile 空闲。
- `node scripts/acceptance-verification.mjs`：加速验证等待，4 张截图，自动暂停、一次人工恢复和关窗成功；生产计时单独用测试时钟核验。
- `scripts/check.mjs` 的静态规则、277 个 ESM 文件语法解析、分发策略检查与 `git diff --check` 通过。测试阶段拆开运行，未执行串行 `npm run check`，未在 macOS / Linux 实机跑过。
- 比特使用本机 API 模拟服务 + 实际 Chrome CDP，不是已登录比特窗口。未调用外部模型、未操作真实社交账号、未发布或部署。

## 运行时变更索引

文件名均省略 `.mjs`。模块被拆分时，单个文件变短不算作净删除。

- 合并移除：`src/runtime/task-service-error` → `src/contracts`，保留原 TaskServiceError 类型与 task-service 导出。
- 新增：`manager-client`、`task-cli`、`cli-help`、`cli-io`、`map-evidence`、`plan-cli`、`public-labels`、`agent-runtime`、`page-snapshot`、`site-evidence`、`task-events`、`task-scheduler`、`worker-channel`、`worker-receipts`。
- `src` 原模块修改（3）：`cli`、`contracts`、`manager`。
- `src/lib` 原模块修改（43）：`agent-approach`、`agent-cli`、`agent-explore`、`agent-intent`、`agent-public-url`、`agent-review-path`、`agent-site-learning`、`agent-site-skills`、`agent-site-warnings`、`agent-structural-lessons`、`agent-transfer`、`desktop-notifications`、`direct-command`、`direct-view`、`doctor`、`http-utils`、`json-store`、`live-workflow`、`manager-lock`、`manager-state`、`map-plan`、`map-runner`、`operational-journal`、`operations-actions`、`operations-contracts`、`operations-diagnostics`、`operations-evidence-store`、`operations-journal-store`、`operations-outcome`、`operations-reply`、`operations-schema`、`operations-store`、`operations-stream`、`output-budget`、`process-tree`、`profile-store`、`redaction`、`runtime-identity`、`site-operation-lessons`、`site-operation-map`、`space-cleanup`、`state-directory`、`state-upgrade`。
- `src/runtime` 原模块修改（34）：`agent-action-events`、`agent-action-proof`、`agent-collection-queue`、`agent-dialogs`、`agent-editor-tools`、`agent-file-drop`、`agent-frame-tools`、`agent-goal`、`agent-network`、`agent-page-tools`、`agent-portal-select`、`agent-probe`、`agent-scroll-container`、`agent-stability`、`agent-verification`、`bitbrowser-agent`、`browse-feedback`、`browse-outcome`、`browser-engine`、`fast-browser`、`fast-cursor`、`fast-reference-selector`、`fast-session`、`map-observer`、`map-service`、`native-chrome`、`operations-service`、`profile-runtime`、`profile-worker`、`runtime-metrics`、`single-send-transport`、`slow-frame-button`、`task-service`、`task-worker`。

详细运行路径见 [ARCHITECTURE.md](../ARCHITECTURE.md)。
