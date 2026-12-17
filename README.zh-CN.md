<p align="center">
  <img src="docs/assets/task-master-banner.png" alt="NPC 核子力开发的 Eric 任务大师" width="100%">
</p>

# Eric 任务大师

**让你的 AI 助手看得懂网页，也能动手把事做完。**

Eric 任务大师由 **NPC 核子力文化科技（Nuclear Power Creative）** 开发，是一款在你电脑上运行的浏览器工具。你用自然语言交代任务，桌面 Agent 就能打开网页、找按钮、填表、采集数据，再核对结果。日常使用不用写脚本，也不用先选什么模式。

[English](README.md) · [怎么安装](#怎么安装) · [能做什么](#能做什么) · [NPC 官网](https://www.npctech.site/) · [访问媒介桥](https://npcpressbridge.com/)

## 认识 NPC 核子力和媒介桥

| [**媒介桥 Press Bridge｜全球媒体自助发稿**](https://npcpressbridge.com/) | [**NPC 核子力｜全球公关与品牌传播**](https://www.npctech.site/) |
| --- | --- |
| 给品牌和代理商用的媒体采购与发布平台。按市场、语种找媒体，比较合作选项，整理提案、跟进发稿和交付。不用在多份表格和聊天记录里来回找信息。 | 我们是一支做过甲方操盘的公关与品牌团队。帮助品牌做全球公关、创作者合作、搜索与 AI 可见度，以及本土线下活动。官网有服务介绍和实际案例。 |

[去媒介桥找媒体 →](https://npcpressbridge.com/) · [上 NPC 官网认识团队、查看案例 →](https://www.npctech.site/)

## 能做什么

- **找资料、查网页。** 让 Agent 找到售后条款、对比几款商品，或者从一个陌生网站找出你需要的信息，并把原始链接给你。
- **批量采集。** 先核对一页样本，再读剩下的页面。商品价格、文章标题、目录字段都可以采；已有链接和明确字段时，一批可处理最多 40 页。中途哪页读不到，已核对的数据会保留，也能查到从哪一页接着做。
- **操作复杂页面。** 点菜单、筛选、切标签、处理弹窗或填表。比如：「把这些字段填好，停在提交前，让我最后看一眼。」执行后还能让 Agent 检查结果，不只告诉你“点过了”。
- **长任务和多人并行。** 不同浏览器 Profile 可以同时干活。中断后先查最后确认的一步，结果不明的动作不会自动重做。

支持**本机 Chrome** 和**指定的比特浏览器 Profile**。接入比特只需要它的本地 API，不改代理和指纹；任务结束时只关确认归自己管理的窗口，不动你原本开着的窗口。

## 怎么安装

**准备好这几样：**能运行本机命令的桌面 Agent（例如 Codex、Antigravity、Claude Code、WorkBuddy）、本仓库的访问权限、Git、Node.js 22 或更新版本（含 npm），以及 Google Chrome。想用比特再开启它的本地 API。支持 Windows、macOS 和 Linux。

**最简单的办法：把下面这段话发给你的桌面 Agent。**

> 帮我在这台电脑安装 Eric 任务大师。用 [npcworkspace-cmyk/eric-task-master](https://github.com/npcworkspace-cmyk/eric-task-master) 的最新 `main` 源码，按 [docs/SOURCE-DEPLOY.md](docs/SOURCE-DEPLOY.md) 安装，为检测到的受支持 Agent 更新任务大师 Skill，然后做一次安装自检。告诉我装的是哪个提交、怎么启动。保留原有的浏览器 Profile 和正在跑的任务。

**从最新 `main` 源码安装，不用打包，也不要下载 GitHub 历史 Release 里的旧安装包。** 第一次安装也可以自己打开终端，依次运行：

```sh
git clone --depth 1 --branch main https://github.com/npcworkspace-cmyk/eric-task-master.git
cd eric-task-master
node scripts/bootstrap.mjs
```

电脑上已经装过，就继续用现有安装。换一个 Agent 时，只给它安装或更新任务大师 Skill，不用重装软件。要升级到最新软件，请按[源码安装指南](docs/SOURCE-DEPLOY.md)在当前任务做完后切换。

## 安装好，先试一件事

不用背命令，给 Agent 一个网址和一个清楚的目标。例如：

> 打开这个商品目录，整理 100 元以内的商品名称、标价和链接。先核对一页样本。不下单，也不要提交任何表单。

喜欢用命令行的话，记住四个词就行：`open` 打开、`do` 操作、`see` 查看、`close` 收尾。已有脚本也可以继续用，没必要为每个新任务写一个脚本。

[Agent 使用说明](skills/eric-task-master/SKILL.md) · [网页操作与批采指南](docs/AGENT-RUNTIME.md) · [脚本示例](skills/eric-task-master/references/scripts.md) · [现成工作流与 Skill](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/blob/main/README.zh-CN.md)

**你定目标，Agent 做判断，任务大师负责看网页和动手。** 工具在本机运行。发帖、提交表单、付款等操作需要明确授权；只运行你信任的 Agent 和脚本。脚本以你的本机用户权限运行，不是隔离沙箱。

[MIT 许可证](LICENSE) · 由 [NPC 核子力文化科技](https://www.npctech.site/) 开发
