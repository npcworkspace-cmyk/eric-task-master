<p align="center">
  <img src="docs/assets/task-master-banner.png" alt="Eric Task Master" width="100%">
</p>

# Eric Task Master · 任务大师

**把网页任务交给桌面 Agent。** 说清目标和限制，Agent 就能在本机 Chrome 或指定的比特浏览器环境里操作，带回页面证据和结果文件。无需打开面板，也不用先决定写脚本还是实时操作。

[English](README.md) · 简体中文 · [源码部署](docs/SOURCE-DEPLOY.md) · [交互与采集指南](docs/AGENT-RUNTIME.md) · [Skill 社区](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/blob/main/README.zh-CN.md) · **[NPC 官网 ↗](https://www.npctech.site/)**

## 直接把这句话发给 Agent

> 请从 https://github.com/npcworkspace-cmyk/eric-task-master 的 main 分支按 docs/SOURCE-DEPLOY.md 用纯源码部署 Eric 任务大师，给当前 Agent 安装同一提交的 Skill，验收后告诉我提交号和启动器路径。不下载 Release，不打包，保留现有任务和 Profile。

适用于能运行本机命令并读取 JSON 的桌面 Agent，如 Codex、Claude Code、WorkBuddy、Hermes 和 Pi。需要仓库读取权限、Git、Node.js 22+（内置 WebSocket）、npm 和稳定版 Google Chrome。使用比特桥接还需启用比特本机 API。需要替换旧版时，请明确说「升级」；仅安装 Skill 不会切换运行中的后台。

## 6.0 新特性

**页面打开时，先看清能做什么。** [Site Operation Map（站点操作地图）](docs/SITE-OPERATION-MAP.md) 把已访问页面、表单依赖、遮挡和已验证结果连起来。Agent 可以把同一页上能确定的几步一次交给任务大师，遇到同名选项再做决定。页面变了就重新核对；未验证的点击不算成功。

例如「用公开票价计算器预览报价，不提交订单」：`ops begin` 边打开边探测，`ops execute` 按当前标签执行并返回逐步证据，`ops map` 查看进度。只在明确启用私有学习后积累跨任务提示。地图不会自动遍历全站、替你授权或代替真实回执。

**同一台电脑，只装一次。** 新 Agent 可以单独补 Skill，不必停任务或重启后台。明确要求升级时，任务大师从 GitHub `main` 获取新源码，先在独立 Chrome 里验证实时操作和批采，空闲时再切换。每一步有耗时，迁移有进度，旧数据保留。

**你继续打字，Agent 在后台操作。** 本机 Chrome 的实时任务和批采默认不显示桌面窗口，网页输入和弹窗留在浏览器里。需要亲手登录或接管时，先告诉 Agent「这次显示窗口」。Windows 手动打开 Profile 时默认最小化到任务栏，点开才接管。比特由官方客户端开窗，任务使用后台标签，不能承诺第三方窗口永远不抢焦点。[窗口与接管说明](docs/AGENT-RUNTIME.md#window-focus)

**例如：「从这家商店的首页找到折叠桌，列出所有缺货款的名称、颜色和商品链接。只查看，不改库存。」**

| 遇到的情况 | 任务大师和 Agent 怎么处理 |
| --- | --- |
| 不知道从哪里进入 | **公开网页探索**：在本机 Chrome 上，Agent 可以从首页和问题出发，根据当前目录挑选入口。返回的正文片段带有来源，Agent 可核对答案是否对应所问的商品。 |
| 筛选器被遮住，或者多行都有「详情」 | **实时交互**：先检查遮挡、弹窗和目标所在行，再操作。支持授权范围内的跨域框架、Shadow DOM、浮层下拉框和虚拟表格。页面变了就重新定位。 |
| 点完以后页面迟迟没反应 | **结果核验**：可预先指定要出现的商品名和库存状态，再从对应区域读回。点击回执只说明执行情况；如果无法确认是否生效，先检查现场，不盲目重发。 |
| 几十个商品页结构相同 | **同一会话批采**：先实时核实样本，再分批只读采集，每批 1–40 个已知页面。读到空值时保留进度，回原标签核实字段，只补剩余页。 |
| 下周还要查，网站又换了菜单 | **Site Skill 自进化**：按需开启私有学习，审核 1–3 次点击的同源路线。能比较已验证路径、试验更短入口，或只修复改名的一步。下次仍要核对当前页面，失效的路线可以撤回。 |
| 多个 Agent 同时工作 | **多 Profile 与比特桥接**：不同 Profile 可并行，同一 Profile 同时只允许一个任务写入。比特通过官方本机 API 打开指定的空闲环境，不改代理或指纹；停止时先清理任务标签，只关闭能确认归属且没有外来标签的窗口。 |

长任务可以用 `ops open-stream` 保持连接，避免每一步都启动新的 CLI。用 `ops performance` 查看排队、写入和动作耗时。后台队列在持续高负载时会减少新任务并发，不打断已在运行的任务。

[公开网页探索](docs/AGENT-RUNTIME.md#fast-public-exploration) · [Site Skill 审核与回滚](docs/AGENT-RUNTIME.md#site-skills) · [比特窗口归属](docs/AGENT-RUNTIME.md#bitbrowser-window-ownership) · [长任务诊断](docs/AGENT-RUNTIME.md#long-sessions)

## 从源码部署

**先检查 Manager，缺少时才安装。** 有兼容的运行环境时，保留原有数据，只给新 Agent 安装或更新 Skill。若找不到已运行的 Manager 对应的启动器，或数据位置有冲突，先报告，不重装、不迁移、不重建 Profile。详细步骤见[源码部署指南](docs/SOURCE-DEPLOY.md)。

在可信的源码根目录里运行。首次安装从 `main` 克隆到独立的长期目录；已有 5.1 或更高版本时直接使用当前启动器所在的源码。把示例路径换成当前 Agent 的 **skills 父目录**。

```sh
node scripts/bootstrap.mjs --skill-dir "/absolute/path/to/skills"
```

- **同机加 Agent**：追加 `--skill-only`，只装 Skill，不启动或替换后台。
- **明确升级最新版**：追加 `--latest --upgrade`。获准同步其他已安装的官方 Skill 时再加 `--sync-existing-skills`。自定义内容不会被覆盖。
- **排错和验收**：用返回的绝对启动器执行 `taskmaster doctor --json` 只读检查，或 `taskmaster smoke --json` 做独立本地自检。普通任务不需要先执行它们。

**首次使用**：已有默认 Profile 就继续用。否则可用 `taskmaster panel` 创建或选择默认 Profile。需要登录时，由用户在该 Profile 的原生 Chrome 窗口中完成登录并关闭窗口。看到 `Recovered profile_<id>` 时先核对身份，参见[状态恢复说明](docs/STATE-BACKUP-RECOVERY.md)。

## 发挥你的想象力

**NPC 核子力文化科技**：甲方操盘手出身的全球公关与品牌团队，也是媒体资源平台「媒介桥」和 AI 工具「任务大师」的打造者。

[了解 NPC ↗](https://www.npctech.site/) · [媒介桥 · media.npctech.site ↗](https://media.npctech.site/)

| 告诉 Agent | 建议做法 |
| --- | --- |
| 「打开这份目录，找到售后条款并标明出处。」 | `ops open` 实时查看。已授权的本机 Chrome 公开页问题也可用 `ops explore` 从首页探索。 |
| 「采集这些商品页，每页的型号和价格都要能复核。」 | 优先使用获准的原生导出。没有导出时，用 `ops collect` 读取已验证的稳定字段，保留来源和命令编号。 |
| 「接下来三天，每天看一次这几页有没有变化。」 | `ops queue-create` 安排有限次数的只读任务。后台保留各次结果，Agent 再进行比对。 |
| 「接着上次没做完的任务。」 | `ops handoff` 查找现场，核对目标、Profile 和最后回执后再决定下一步。 |

## 工作方式

```text
自然语言目标 + Skill
        ↓
桌面 Agent → taskmaster CLI → 本机 Manager → Worker → Chrome / 比特 Profile
                                   ├── 进度、回执、结果文件
                                   └── 可选面板：任务与 Profile 管理
```

- **谁做判断？** 桌面 Agent 理解限制、挑选操作并复核结果。交互中遇到新分支，需要 Agent 在线。已提交的脚本和定时队列可在本机 Manager 运行期间继续工作，不依赖聊天窗口。
- **谁保存状态？** 同一系统用户下的 Agent 默认共享一个 Manager 和 Profile 池。Manager 只监听 `127.0.0.1`，无需 MCP 注册、浏览器插件或配对码。独立项目在每条命令都指定相同的 `--state-dir 绝对目录`。
- **谁负责收尾？** Agent 完成实时任务后发送 `ops stop`，检查清理结果和 Profile 是否释放。需要人工接管或状态不明时保留现场。已落盘的成果可以在任务停止后继续读取。
- **何时写脚本？** 有成熟流程、复杂数据处理或自定义检查点时，仍可直接提交一份 `.mjs`，使用 Playwright、CDP、HTTP、本地文件和自定义并发逻辑。可把反复验证过的流程整理成专业 Skill。

## 自定义脚本路径

```bash
taskmaster run ./job.mjs --input '@./input.json' --detach --json
taskmaster panel --json
taskmaster follow TASK_ID --wait-ms 60000 --json
taskmaster files TASK_ID --json
```

第一次 `follow` 不需要游标；后续调用使用返回的 `after` 值继续读取：`taskmaster follow TASK_ID --after AFTER --wait-ms 60000 --json`。不指定 `--profile` 时使用面板中的默认 Profile。Manager 未启动时，`run` 会自动在后台启动。所有命令都支持 `--json`，便于不同 Agent 稳定解析。

`panel --json` 只返回固定面板地址，不打开浏览器。多个任务复用同一链接；明确需要打开面板时才执行 `taskmaster panel`。任务使用的浏览器窗口在任务结束后关闭，手动打开的管理面板保留。

最小任务：

```js
export async function run({ page, input, outputDir, progress, signal }) {
  await page.goto(input.url, { waitUntil: 'domcontentloaded' });
  const title = await page.title();
  await progress({ current: 1, total: 1, message: '已读取标题' });
  return { title, outputDir, aborted: signal.aborted };
}
```

提交时只冻结入口 `.mjs`。请保持单文件自包含：可以使用 Node.js 内置模块、裸导入 `playwright`、任务 `input`、绝对路径和 `outputDir`；入口旁边的相对导入或资源不会被自动复制。

## 核心命令

```bash
taskmaster status --json
taskmaster profiles list --json
taskmaster profiles create NAME --json
taskmaster profiles default NAME_OR_ID --json
taskmaster run ./job.mjs --input '@./input.json' --detach --json
taskmaster follow TASK_ID --wait-ms 60000 --json
taskmaster files TASK_ID --json
taskmaster files TASK_ID --read RELATIVE_PATH --json
taskmaster stop TASK_ID --json
taskmaster resume TASK_ID --json
taskmaster delete TASK_ID --json
taskmaster panel
```

## 长任务、验证和结果

- 任务脚本应把有价值的数据持续写入 `outputDir`，不要等到最后才一次保存。
- `progress()` 用于报告当前动作和已处理数量；`follow` 可在 Agent 重连后从事件游标继续读取。
- 脚本检测到验证页面时可以调用 `wait({ reason: 'verification' })`。Manager 保留 Chrome 和 Worker，通知用户、保存诊断截图，并在限定时间后保留现场自动暂停。
- 任务可以由 Agent 或人在面板恢复；截图探测期间，Agent 按 `follow` 返回的当前 `probeId` 恢复。Task Master 不自动识别或破解验证码。
- 面板只显示排队、运行、等待和停止中的当前任务。任务结束后卡片自动消失，但记录和结果仍可通过 CLI 读取或显式清理。
- 面板的「清理空间」可删除闲置 Profile 缓存和已结束任务的临时脚本；历史结果需要单独选择，登录态、扩展数据和正在使用的任务不会被清理。

## 复用脚本和 Skill

- **站点经验与权限分开：**业务规则写在脚本或专业 Skill 里。私有 Site Skill 可以提示读法和路径，不会扩大授权范围。
- **升级边界清楚：**应用程序与用户 Profile、登录态、任务记录分开存放，升级 Manager 不需要重建业务能力。
- **依赖版本固定：**源码部署通过 `npm ci` 按仓库锁文件安装依赖。脚本可直接导入 `playwright`，无需自行选版本。
- **脚本无需注册：**新任务不进入资产库，不用维护 Task Type；一次性脚本提交后即可运行。
- **Skill 独立演进：**网站适配、行业知识和结果验收在各自 Skill 中维护，可以单独发布、替换和复用。
- **跨平台一致：**Windows、macOS 和 Linux 使用同一 CLI 合约与同一种任务文件。

## Task Master Skills 社区

想先用现成工作流，可以到 [Task Master Skills 社区库](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/blob/main/README.zh-CN.md)寻找红人开发、社群调研等能力。配套 Skill 提供具体工作的操作说明、执行脚本和结果检查方法；Skill 按需安装，也可以继续直接运行自己的脚本。

有一套已经帮你节省时间的工作流？欢迎把有用部分整理成 Skill。可以先[提交想法](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/issues/new?template=skill-proposal.md)，改进已有 Skill，或者按照[贡献指南](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/blob/main/CONTRIBUTING.md)提交 PR。审核通过后，它就能成为其他人可以下载、安装和使用的版本。

我们希望一个人和自己的 Agent 也能组织大批量、有结果的工作。每一个共享工作流、经过验证的修复和更清楚的说明，都在帮助下一个人多自动化一部分工作，让个人与小团队的规模化自动化逐步成为可能。

**两个项目的分工：**

- [Eric Task Master 任务大师](https://github.com/npcworkspace-cmyk/eric-task-master)：安装在本机的长期任务执行基座。
- [Task Master Skills](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill)：寻找、开发和分享可复用的专业工作流。

## 信任模型

任务脚本以当前操作系统用户权限运行，属于可信本地代码。Task Master 不假装为脚本提供安全沙箱；只运行你信任的 Agent、Skill 和脚本。

Manager 控制面只监听本机 `127.0.0.1`，对自己的诊断信息进行凭据脱敏，不会自动重放整份失败脚本，也不会让两个浏览器同时写入同一个 Profile。任务脚本本身拥有网络和文件能力，其实际行为由脚本作者负责。

## 项目第一原则

> **先看现场，核实结果，再把可以重复的部分交给自动化。**

如果一个功能不能让任务更快启动、更稳定运行或更容易收尾，却让 Agent 在第一次浏览器操作前多走一步，它就不应该进入 Manager。

## License

MIT

关键词：AI Agent 浏览器自动化、AI 自动化平台、Playwright、Chrome 自动化、长期任务、无人值守自动化、多 Agent、浏览器 Profile、CLI 自动化、RPA、网页调研、数据采集、工作流 Skill、跨平台 Agent 工具。
