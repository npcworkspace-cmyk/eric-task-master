# Changelog

## 7.3.0 - 2026-12-24

- **遇到真人验证时，原窗口无缝递给你接手**：新增可选的人工验证交接模式（`windowMode: "handoff"`）。平时浏览器继续在后台安静干活；一旦遇到登录或人机验证，任务自动停在当前标签页——Windows 直接显示原窗口且不抢你的打字焦点，macOS 可从 Dock 恢复窗口。你点完告诉助手「好了」，它会核对页面结果、重新收起窗口并原地继续，绝不盲目重复点击。
- **Seamless human handoff when a website needs you**: Optional manual verification handoff pauses a live task right on its original Chrome tab. Windows surfaces the window without stealing keyboard focus, while macOS keeps it ready in the Dock until you restore it. Once you confirm, Task Master verifies the page state, tucks the window back away, and continues without ever blindly replaying uncertain actions.

## 7.2.0 - 2026-12-24

- **多行列表一键直存文件，告别长文截断**：用日常的 `do` 命令就能先预览一页列表样本（核对字段和条数），确认无误后一次把最多 60 页同源列表直接抽成干净的本地数据文件。既不往聊天框塞大段文字，也不会因为字段太长被截断；中途哪页出问题还能保留已采好的部分接着跑。
- **Multi-row page lists straight to a local file**: Preview a sample page's rows and fields first, then collect up to 60 same-origin pages straight into a verified local file through `do` — no custom script needed, no chat-window clutter, and clean checkpoint recovery if a page needs attention.

## 7.1.2 - 2026-12-23

- **批量读页截断一目了然**：单字段批量读页结果新增 `truncatedPages` 统计，一眼就能看出有几页超出了 512 字预览上限，避免把摘要预览误当成完整长文。
- **Clear truncation count for quick page reads**: Batch page-list replies now report `truncatedPages` at the top level so assistants immediately know when any 512-character preview was trimmed rather than mistaking a preview for full multi-row data.

## 7.1.1 - 2026-12-22

- **查找重名元素不再误停任务，默认环境正忙也能随开随用**：页面上有多个同名文字或链接时，只读探针会贴心提示“有多个候选”而不再把正常会话拦停；当默认 Chrome 环境正在跑别的任务时，临时查个普通网页会自动开一个干净的空白临时环境，互不打扰、关窗即回收。
- **Smoother page search & automatic temporary browser fallback**: Read-only probes now flag duplicate matches as helpful hints without halting healthy sessions, and opening an ordinary public page while your default Chrome profile is busy automatically spins up a clean temporary profile that recycles on close.

## 7.1.0 - 2026-12-16

- **全平台一键安装包回归，任何 AI 助手都能轻松接上**：恢复经过五大系统/芯片平台完整实测的 Windows、macOS、Linux 安装包与免安装便携包；源码安装也会自动为本机检测到的各类桌面 AI 助手同步好使用技能（Skill）。同时进一步精简了实时指令通道，响应更干脆，断线也绝不误重发动作。
- **One-click installers for every platform & effortless multi-agent setup**: Verified native installers and portable bundles return for Windows, macOS, and Linux, while source bootstrap automatically syncs the Task Master Skill across detected local AI assistants. Live browser sessions now run over a lighter direct channel with strict no-replay safety.

## 7.0.0 - 2026-12-16

- **四个词搞定日常网页操作**：把任何 Agent 操作浏览器的日常动作收敛成最直观的四个词——`open`（打开）、`see`（查看）、`do`（操作）、`close`（收尾）。支持把连续小动作合并一步发完、在同一窗口里顺手批量读页，同时把核心使用说明浓缩到二十几行，让轻量模型和自建小助手也能一眼看懂。
- **Four simple commands any agent can master**: Everyday browser work now centers on `open`, `see`, `do`, and `close` with compact, crystal-clear replies, grouped local gestures, in-session page collection, and a ~20-line guide small enough for any lightweight or custom agent to follow effortlessly.

## 6.0.0 - 2026-12-15

- **看得懂页面前因后果的「站点操作图」**：自动把看过的页面状态、表单关系和弹窗阻挡串成清晰的路线图，并支持在本机私密记录已核实的常用读取路径，下次访问同站点更省步数。
- **Site Operation Map & verified private shortcuts**: Links observed page states, form transitions, and blockers into a lightweight session map, with optional private learning of verified reading paths on your own profile.

## 5.1.0 - 2026-12-15

- **一条命令完成诊断、自检与平滑升级**：新增无副作用的 `doctor` 环境体检和 `smoke` 本地隔离真机自检；源码安装与空闲升级更快，迁移环境时自动跳过无用的浏览器缓存垃圾，完整保留你的登录态和任务记录。
- **One-step bootstrap, health check & clean migration**: Added read-only `doctor` diagnostics and isolated `smoke` verification, plus faster upgrades that skip disposable browser caches while keeping your profiles and task history intact.

## 5.0.0 - 2026-12-15

- **全面转向「实时看、实时做」的现代网页交互**：从固定脚本升级为随时可看的实时浏览器会话，从容应对多层菜单、弹窗、内嵌框架与动态加载列表；默认在后台安静运行不抢桌面焦点，并正式支持接入**比特浏览器（BitBrowser）**指定环境。
- **Live interactive sessions & BitBrowser support**: Evolved into a live, inspect-as-you-go browser runtime that handles dynamic menus, dialogs, and frames cleanly off-screen by default, alongside safe local bridging for authorized BitBrowser profiles.

## 4.2.1 - 2026-11-16

- **长会话更稳，项目主页焕新**：打磨连续网页操作的稳定性与错误提示，更新中英双语项目介绍与快速上手指引。
- **Steadier long sessions & clearer onboarding**: Refined continuous session reliability, clearer recovery hints, and refreshed bilingual documentation.

## 4.0.2 - 2026-11-15

- **升级衔接更顺畅**：修复主程序覆盖升级与不同 AI 助手之间的版本一致性检查，避免旧入口干扰新版本。
- **Cleaner upgrades & version alignment**: Improved in-place runtime upgrades and version consistency checks across connected assistants.

## 4.0.1 - 2026-11-15

- **修正媒介桥 Press Bridge 官网链接**：更新面板与文档中的媒介桥访问地址，确保一键直达。
- **Updated Press Bridge link**: Corrected the Press Bridge URL across documentation and panel links.

## 4.0.0 - 2026-11-15

- **引入实时网页交互模式与完整技能包分发**：让 AI 助手不仅能跑整段脚本，还能一步步边看网页边做决定，并随安装包一并提供配套的 Agent Skill。
- **Interactive agent sessions & bundled Skill archive**: Introduced step-by-step live browser operations alongside standalone scripts, packaged together with the matching Agent Skill.

## 3.2.0 - 2026-11-15

- **单次发送保护与长时稳定性实测**：为重要提交动作加入防重复发送保护，并通过连续四小时双通道稳定性压力测试。
- **Duplicate-send protection & endurance testing**: Added guarded single-send protection for sensitive actions, backed by a four-hour dual-lane endurance gate.

## 3.1.11 - 2026-10-26

- **控制面板新增 NPC 核子力与媒介桥介绍**：在本地工作台下方加入清爽的团队与产品介绍及常见网页用法灵感，保持纯粹的「任务 + 浏览器环境」双视图，无任何追踪或后台外连。
- **Quiet NPC & Press Bridge overview in Dashboard**: Added a clean, tracker-free introduction to NPC, Press Bridge, and everyday browser workflow ideas beneath the workspace.

## 3.1.10 - 2026-10-25

- **空间清理更快、进度不断线**：大幅加快大量历史任务产物的清理速度；即使关掉清理弹窗再重新打开，也能实时看到当前清理进度，绝不误删登录态。
- **Faster space cleanup with live progress**: Sped up cleanup across large task histories and kept live cleanup progress visible even if you close and reopen the dialog.

## 3.1.9 - 2026-10-20

- **任务出错一眼看到现场截图**：当脚本任务遇到意外报错时，在状态查询中直接附上失败瞬间的页面截图引用，排查问题更直观。
- **Instant failure screenshot reference**: Task status responses now surface the exact failure screenshot artifact when a script hits an unexpected error, making troubleshooting effortless.

## 3.1.8 - 2026-10-10

- **多个 AI 助手安全共用同一个本地服务与浏览器环境池**：不管是哪个桌面助手发来指令，都能复用同一个后台服务和浏览器 Profile，同时支持按项目独立隔离数据目录。
- **Safe sharing across multiple AI assistants**: Multiple desktop agents on the same computer now smoothly share one local Manager and profile pool, while still supporting isolated per-project workspaces.

## 3.1.7 - 2026-10-10

- **优先识别正在运行的新版服务**：解决 Windows 上旧环境变量可能指向老版本启动器的问题，诊断提示更清楚且不泄露任何敏感信息。
- **Smarter active-runtime detection on Windows**: Automatically prefers the verified running Manager over stale PATH entries and gives clearer, secret-free mismatch guidance.

## 3.1.6 - 2026-10-09

- **内置 Windows 启动器自动定位工具**：就算命令行环境变量还没刷新，AI 助手也能只读查找到本机已装好的任务大师，不会误触发重复安装。
- **Built-in Windows launcher locator**: Helps assistants find your installed or portable Task Master reliably even when terminal PATH hasn't refreshed, preventing unnecessary reinstalls.

## 3.1.5 - 2026-10-09

- **重装软件也能自动找回原有浏览器环境**：升级或重装后自动识别并恢复保留下来的浏览器 Profile 目录与登录态，清理失效的旧进程锁。
- **Automatic profile recovery after reinstall**: Smoothly reconnects existing browser profile folders and sign-in states after an update or reinstall, and safely clears stale Windows locks.

## 3.1.4 - 2026-09-08

- **品牌视觉焕新，查面板地址不再乱弹窗**：更新 NPC 视觉图标；助手用代码查本地面板地址时不再自动弹出一堆浏览器标签页。
- **Refreshed NPC branding & quieter panel lookup**: Updated Dashboard brand visuals and ensured programmatic panel URL checks don't pop open extra browser tabs.

## 3.1.3 - 2026-09-08

- **本地鉴权自动刷新与异常恢复命令**：长时间运行不因本地令牌刷新而断连，新增一键安全收拢并恢复异常服务状态的能力。
- **Seamless local token refresh & service recovery**: Long-running sessions stay connected across local token updates, paired with a safe `manager recover` command.

## 3.1.2 - 2026-09-06

- **面板只聚焦正在干的活**：已完成或已停止的历史任务不再堆满面板首页，界面更清爽，同时历史产物依然完整保留供随时查阅。Windows 环境检测响应也更轻快。
- **Focused Dashboard for active work**: Keeps the live task view clean by showing only active or waiting work while retaining finished outputs on disk for whenever you need them.

## 3.1.1 - 2026-09-06

- **关窗稍慢也能稳妥释放环境**：浏览器关闭较慢时持续等待确认，避免不必要的强制结束进程，让 Profile 回收更温和稳妥。
- **Gentler browser close handling**: Tracks slower browser shutdowns past the initial timeout so profiles release cleanly without unnecessary force-kills.

## 3.1.0 - 2026-09-05

- **遇到验证码立刻发桌面提醒**：任务撞上验证暂停时，第一时间弹出系统桌面通知并每 30 秒温和提醒，满 20 分钟自动转为安静暂停并保留浏览器现场等你回来处理。
- **Desktop notifications when verification needs you**: Sends an OS notification right away (and gentle reminders up to 20 minutes) whenever a task pauses for human verification, keeping your browser page alive until you return.

## 3.0.3 - 2026-09-04

- **一键清理缓存空间 + 原生窗口手动登录**：控制面板新增三分类空间清理器（先预览大小再清理，绝不误删账号登录态与插件）；手动打开环境时直接启动纯净本机 Chrome，登好关窗后自动化任务即可无缝复用。
- **Safe space cleaner & native manual sign-in**: Added a preview-first space cleaner in Dashboard that protects your logins and extensions, plus pure native Chrome launches for manual account sign-in.

## 3.0.2 - 2026-09-04

- **默认开启浏览器安全沙箱 + 全平台免安装便携包**：全面启用 Chrome 原生安全沙箱，并为 Windows、macOS、Linux 提供解压即用的 `portable.zip` 免安装包。
- **Chrome security sandbox & portable ZIPs**: Enabled native Chrome sandboxing across manual and automated runs, and added zero-install portable ZIP bundles for every supported OS and chip.

## 3.0.1 - 2026-09-04

- **支持给浏览器环境改名，启动更稳**：在双语面板中直接重命名不同用途的浏览器 Profile，修复早期启动退出的提示细节。
- **Profile renaming & smoother startup**: Added easy profile renaming in the bilingual Dashboard and smoothed out early browser startup edge cases.

## 3.0.0 - 2026-09-03

- **全新极简命令行架构（3.0 里程碑）**：彻底去掉繁琐的插件注册与复杂的配置绑死，确立「一条极简本地命令行，任何 AI 助手拿来即用」的核心路线；统一本机持久化 Chrome 环境管理，面板化繁为简只留「任务」与「浏览器环境」两块核心视图。
- **Clean, agent-agnostic CLI architecture (3.0 milestone)**: Stripped away heavy registration layers and complex couplings in favor of a fast, universal local CLI that any AI assistant can drive, backed by persistent Chrome profiles and a focused two-view Dashboard.

## 2.9.2 - 2026-09-02

- **支持手动清理卡住的旧任务记录**：当历史任务异常滞留时，允许用户一键清理并释放空间。
- **Manual cleanup for stuck legacy tasks**: Allowed owners to clear out stale historical tasks and reclaim workspace cleanly.

## 2.9.1 - 2026-09-01

- **安全回收意外中断留下的环境占用**：电脑断电或进程异常退出后，可安全解锁并恢复原本的浏览器 Profile。
- **Safe recovery for interrupted profile locks**: Added clean owner recovery when an unexpected exit left a browser profile marked as busy.

## 2.9.0 - 2026-09-01

- **稳定性全面收敛与产品定位简化**：精简任务产物与进度存储逻辑，提升 Windows 临时文件清理与跨平台长时间运行的可靠性。
- **Stability convergence & simpler storage**: Streamlined task artifact and checkpoint handling for rock-solid Windows cleanup and cross-platform reliability.

## 2.8.2 - 2026-08-31

- **浏览器扩展与自动化动作有序排队**：避免浏览器插件动作与任务点击撞车，跨平台收尾更稳。
- **Coordinated extension & task actions**: Serialized extension interactions with automated steps so concurrent browser actions never collide.

## 2.8.1 - 2026-08-31

- **持久化浏览器环境更好支持常用扩展插件**：改进多任务场景下持久化 Profile 中浏览器扩展的协同表现。
- **Better browser extension support in persistent profiles**: Improved how user-installed browser extensions work inside persistent profiles.

## 2.8.0 - 2026-08-29

- **通知与任务收尾体验打磨**：优化系统提醒关闭后的资源回收，避免残留后台小进程。
- **Cleaner notification & task teardown**: Polished notification lifecycle cleanup when tasks finish or stop.

## 2.7.0 - 2026-08-29

- **人工接手恢复更可靠**：在人工介入处理完页面后，要求后台执行进程明确确认就绪才继续往下跑，新增验证提醒治理。
- **Confirmed handoff continuation & verification alerts**: Ensured the browser worker explicitly confirms readiness before continuing after human intervention.

## 2.6.0 - 2026-08-29

- **刷新面板不冲掉正在查看的任务报告**：改进工作台刷新体验，查看详情更安心。
- ** uninterrupted report viewing in console**: Preserved open task reports across live workspace refreshes.

## 2.5.4 - 2026-08-28

- **报错提示更说人话，升级衔接更稳**：让失败原因能直接指导下一步怎么处理，修复服务替换升级时的边界情况。
- **Clearer error hints & safer upgrades**: Made failure messages more actionable and smoothed out service replacement during updates.

## 2.5.3 - 2026-08-28

- **多助手同时连接互不串台**：隔离不同桌面助手连接时的运行上下文，配合 WorkBuddy 等工具更稳定。
- **Isolated runtime sessions across assistants**: Kept concurrent desktop assistant connections cleanly separated.

## 2.5.2 - 2026-08-27

- **临时浏览器环境自动自愈回收**：异常退出留下的临时环境可自动清理恢复，不占多余磁盘空间。
- **Automatic cleanup for temporary profiles**: Recovered and cleaned up temporary browser profiles left behind by interrupted runs.

## 2.5.1 - 2026-08-27

- **长页面滚动浏览更流畅自然**：优化长网页连续滚动的速度与顺滑度。
- **Smoother, faster long-page scrolling**: Made scrolling through long pages continuous and responsive.

## 2.5.0 - 2026-08-27

- **优化多步连续浏览与大页面感知**：提升在复杂长页面里连续跳转和查找内容时的稳定性。
- **Smoother multi-step browsing on large pages**: Improved navigation flow and element detection across content-heavy websites.

## 2.4.0 - 2026-08-26

- **浏览器环境偏好实时生效**：调整浏览器 Profile 运行设置后无需重配即可保持一致体验。
- **Consistent live profile behavior**: Profile behavior settings now stay consistent across execution modes without extra reconfiguration.

## 2.3.0 - 2026-08-26

- **精细化浏览器环境运行控制**：新增实时 Profile 行为控制能力，并打通自动化跨平台发布校验。
- **Live profile control & automated release checks**: Added live profile controls alongside automated cross-platform release verification.

## 2.2.0 - 2026-08-26

- **原生下拉框选择更准**：大幅改进 Windows 与 macOS 上网页原生 `<select>` 下拉菜单的按键选择与确认体验。
- **Reliable native dropdown selection**: Fixed tricky native `<select>` menu picking and confirmation across Windows and macOS.

## 2.1.1 - 2026-08-25

- **推出本地可视化任务工作台**：带来直观的本地控制面板，方便随时查看任务进度与管理浏览器环境。
- **Visual local task workbench**: Introduced the local web console for monitoring active tasks and managing browser profiles at a glance.

## 2.0.1 - 2026-08-25

- **新增命令行兜底控制与等待超时保护**：网页卡住时有明确的时间上限，不会无限期挂死。
- **CLI fallback & bounded page waits**: Added clean CLI fallback controls and sensible wait timeouts so stalled pages never hang forever.

## 2.0.0 - 2026-08-25

- **2.0 跨平台运行底座升级**：重构任务与发布完整性校验，面板焦点保持更稳，为多平台稳定分发打下基础。
- **2.0 cross-platform foundation**: Hardened runtime integrity, smoother console focus handling, and verified multi-platform packaging.

## 1.0.4 - 2026-08-25

- **正式以 MIT 协议开源**：确立面向 AI 助手的持久化本地浏览器工具定位，修复 Windows 文件占用下的诊断日志保留，完整开放 MIT 开源许可。
- **Open-sourced under the MIT license**: Published Eric Task Master under the MIT license with improved Windows diagnostic reliability.

## 1.0.3 - 2026-08-25

- **发布包不可篡改保护**：启用不可变发布（Immutable Releases）校验，确保你下载到的每一个正式版本都真实可靠、未被替换。
- **Immutable release protection**: Enabled immutable release verification so published installers and archives stay tamper-proof.

## 1.0.2 - 2026-08-24

- **初代公开版本亮相**：支持 Windows、macOS、Linux 三大桌面平台驱动本机 Chrome，支持后台无窗口安静启动，迈出「给 AI 助手一双可靠浏览器之手」的第一步。
- **First public cross-platform release**: Initial release across Windows, macOS, and Linux with clean headless background Chrome launches — the first step toward giving every AI assistant reliable hands in the browser.
