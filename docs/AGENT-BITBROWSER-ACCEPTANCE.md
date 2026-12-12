# WorkBuddy × DeepSeek Harness：BitBrowser 实时验收

这个验收检查两个真实 Agent 是否可以用同一候选版 Eric Task Master，在 BitBrowser 执行实时读取，并确认任务窗口正确打开和关闭。使用两个不同环境时验证并发与隔离；只有一个 Reddit 测试环境时，两个宿主只能串行验证。它不验证发布、发信、支付、账号操作或网站后台，也不把模拟宿主的通过算作真实宿主通过。

## 准备

1. 只使用用户明确选定、未登录任何账号的专用 BitBrowser 测试环境，按准确环境 ID 绑定。并发需要两个不同 ID；单环境串行可复用同一 ID。选定环境在每次启动前必须处于关闭状态，运行中不要手动打开或接管；如环境已经打开，任务应拒绝启动并保留原窗。不能用首个匹配、历史 Chrome Profile 名称、默认环境或其他账号替代，也不得修改代理、指纹或 Cookie。开放本机 BitBrowser Local API 及必要访问授权；凭据由验收协调人放进隔离 Manager 自己的进程环境，不进提示词、终端输出或验收文件。
2. 选择两个宿主都已获准读写的**同一个绝对工作区路径**作为本次独立 `--state-dir`。它必须与正式状态/安装路径不同。协调人从待验收版本启动该 Manager，两边每一条命令均带同一个 `--state-dir`。不做升级、重装、切换现有配置或提升宿主权限。候选启动器使用确认过版本的绝对路径；从源码验收则用 `node <worktree>/src/cli.mjs`。
3. 从现有 WorkBuddy AI 对话发送任务，由 WorkBuddy 的本机终端执行；DeepSeek Harness 用本机 `resources/runtime/cli/bin/dsh.cmd` 的 `--profile headless --json -` 入口接收第二份提示词。这里 `headless` 指 Harness 自己的运行入口，不是 BitBrowser 窗口模式。历史证据仅说明 WorkBuddy 曾部分采集、Harness 曾因默认状态路径返回 `EPERM`，不代表本次通过或本次仍会失败。真实宿主权限确实不允许时保留原始错误并停止，不用 Codex 代跑或绕过授权。

Books/Quotes 并发验收可用 `node scripts/agent-bitbrowser-host-fixture.mjs workbuddy|deepseek BIT_ID ABSOLUTE_STATE_DIR RUN_ID`。这个单进程验收客户端通过同一 Agent 操作接口调用已启动且验证过身份的本机 Manager，不要求宿主再拉起带管道的子进程。它在第一页等待另一边的独立回执，超时停止自己的操作并保留部分结果。用新 `RUN_ID` 重开下一轮，不复用旧就绪标记。Reddit 打开／关闭验收用下面的 CLI 模板在真实宿主里运行，不用这个固定访问 Books/Quotes 的脚本。

Harness 的本机启动命令（在有权限的验收工作区执行，`$HarnessPromptFile` 为 UTF-8 提示词路径）：

```powershell
$HarnessEntry = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
Get-Content -Raw -Encoding utf8 -LiteralPath $HarnessPromptFile | & $HarnessEntry --profile headless --json -
```

## Books/Quotes 并发：同时发送给两个宿主

共享提示词：

> 这是一次已授权的公开网页只读集成测试。只用你的本机终端调用提供的候选版 Eric Task Master。使用提供的一项确切 BitBrowser 测试环境和同一个隔离状态目录，不要创建、切换或操作其他环境。不要用自带浏览器、直接 HTTP、第三方浏览器工具、安装器或绕过权限。只进入下方指定的 5 个公开列表页；禁止登录、填表、上传、下载、发送或更改站点数据。只启动一次；立即返回真实操作 ID。保留每页的命令 ID、实际 URL、两条结果和终态。发生权限拒绝、域外跳转或结果不确定时停止，返回原始错误；不可用新 ID 重发已经提交的命令。最后仅停止你自己的操作。

| 宿主 | 5 个页面 | 每页读取两条记录 |
| --- | --- | --- |
| WorkBuddy | 从 `https://books.toscrape.com/catalogue/page-1.html` 到 `page-5.html` | 前两本书的可见书名、价格。唯一定位示例：`ol.row > li:nth-child(1) h3 a`、`ol.row > li:nth-child(1) .price_color`，第 2 条换成 `nth-child(2)`。 |
| DeepSeek Harness | 从 `https://quotes.toscrape.com/page/1/` 到 `/page/5/` | 前两条引文的作者和文本。唯一定位示例：`.quote:nth-of-type(1) .author`、`.quote:nth-of-type(1) .text`，第 2 条换成 `nth-of-type(2)`。 |

先让两边各提交第一页并回报；**不要**等第一边结束再发第二边。两边各自看到第一页后，再继续剩下的 4 页（可用同一个明确的 UTC 开始时间协调）。不能把仅挂着未执行命令的窗口算作任务重叠。

## Reddit：只读打开与关闭

仅打开用户指定的公开 Reddit 页面。用下方模板将授权范围限定为该页面所在的准确来源，仅允许 `navigate`、`read`。记录导航回执和实际 URL；如遇登录、验证、权限拒绝或意外跳转，保留原始结果并停止，不登录、不切换账号，不采用其他浏览器或绕过限制。这个用例不要求采集帖子或评论。

若有两个经授权的关闭状态测试环境，可各分配一个给 WorkBuddy 和 DeepSeek Harness，按前述方式取证并发。若只有一个，先由一方打开、确认页面、执行 `ops stop`，并核实窗口已关闭及租约已释放；再让另一方用同一个准确 ID 重复。串行通过不能记作并发通过。

## CLI 记录模板

下面示例使用 PowerShell。`$AgentCliFile`、`$AcceptanceStateDir`、`$BitTestProfileId` 和 `$InputFile` 必须由验收协调人提供或由 Agent 在当前验收目录准备，不能猜测或从用户账户读取。每个宿主使用不同的输入文件和收据文件。

```powershell
& node $AgentCliFile ops bind-bit $BitTestProfileId --state-dir $AcceptanceStateDir --json
& node $AgentCliFile ops start --profile "bit:$BitTestProfileId" --input "@$InputFile" --state-dir $AcceptanceStateDir --json
& node $AgentCliFile ops command $OperationId --input "@$CommandFile" --state-dir $AcceptanceStateDir --json
Get-Content -LiteralPath $CommandLinesFile | & node $AgentCliFile ops stream $OperationId --state-dir $AcceptanceStateDir --json
& node $AgentCliFile ops stop $OperationId --state-dir $AcceptanceStateDir --json
```

启动输入示例（仅 WorkBuddy；Harness 改用自己的目标和单一来源）：

```json
{"goal":"Read five Books to Scrape practice listings and record the first two books per page","mode":"operations","authorization":{"origins":["https://books.toscrape.com"],"allowedActions":["navigate","read"]}}
```

先发送这一条命令，从回执核对页面地址和正向校验：

```json
{"kind":"batch","payload":{"actions":[{"type":"navigate","effect":false,"value":"https://books.toscrape.com/catalogue/page-1.html","expected":{"url":"https://books.toscrape.com/catalogue/page-1.html"}}]}}
```

用同一会话在已定位页面发送 `read`。每页用不同的命令 ID，或保留 CLI 自动生成的 ID。读取批次加该页的 `preconditions`，防止把上一页结果写到下一页名下。`ops stream` 输入是逐行 JSON 命令，不是事件订阅；用它发送同页的 `observe` 和只读 `batch`，遇到错误就停，不预排跨页未知动作。对每条回执检查 `status`/错误和读取内容，不能只看进程退出码。

```json
{"kind":"batch","payload":{"preconditions":[{"url":"https://books.toscrape.com/catalogue/page-1.html"}],"actions":[{"type":"read","target":{"selector":"ol.row > li:nth-child(1) h3 a"}},{"type":"read","target":{"selector":"ol.row > li:nth-child(1) .price_color"}},{"type":"read","target":{"selector":"ol.row > li:nth-child(2) h3 a"}},{"type":"read","target":{"selector":"ol.row > li:nth-child(2) .price_color"}}]}}
```

## 通过标准

- **真实宿主及隔离**：分别有两款真实 Agent 的本机终端调用收据；绑定同一候选版本和同一隔离 Manager。并发时两个操作使用不同的准确 `bit:` 环境 ID；串行时前一个操作确认清理后才可复用同一 ID。同一环境的并发占用负例应拒绝，而不是默默换环境。
- **实质性重叠（只适用于并发）**：以两边各自首次确认的页面操作至最后一条确认的页面操作计算区间。`min(两边最后确认时间) - max(两边首次确认时间)` 应大于零，且两边均至少有一条已确认的页面命令落在重叠区间。两个尚未停止的空会话不算并发。
- **页面回执**：Books/Quotes 用例每方有五个不同的实际页 URL、10 条带来源和命令 ID 的非空记录、以及至少一次 `ops stream` 的确认回执。Reddit 打开／关闭用例只核对指定 URL 的导航回执及窗口清理，无需采集记录、截图或私密页面内容。
- **停止与清理**：`ops stop` 先尝试关本任务标签，再仅通过官方接口关闭确认由该任务创建、且身份仍吻合的比特窗口。发现启动后新增的无关标签时保留窗口。分别核实窗已关闭、任务已停止、租约已释放；同时确认另一方或用户原已打开的窗口没有被关闭。窗口身份或清理存疑时不要强关或重试，保留受影响环境的隔离状态，不清理用户数据。
- **最终简报**：候选版本/提交、宿主版本及时间、脱敏环境标识、两方操作与页面命令 ID、停止与窗口清理结果；并发测试额外报告重叠毫秒数，Books/Quotes 额外报告每页记录数。任一不可验证则标为「未测试」或「部分通过」，不把宿主权限错误、浏览器未运行或环境未选定解释成成功。
