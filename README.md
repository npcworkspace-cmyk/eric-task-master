<p align="center">
  <img src="docs/assets/task-master-banner.png" alt="Eric Task Master by NPC" width="100%">
</p>

# Eric Task Master

**Give your AI assistant the ability to see and use a browser.**

Task Master is a local tool developed by **NPC · Nuclear Power Creative**. Tell your desktop AI assistant what you need in plain language. It can open a website, find the right controls, fill fields, collect information and check what actually happened. You don't need to write code to get started.

[简体中文](README.zh-CN.md) · [Install on your computer](#install-on-your-computer) · [What you can do](#what-you-can-do) · [Visit NPC](https://www.npctech.site/en) · [Explore Press Bridge](https://npcpressbridge.com/)

## Built by NPC

| [**Press Bridge · Media sourcing and publishing**](https://npcpressbridge.com/) | [**NPC · Global PR & brand communications**](https://www.npctech.site/en) |
| --- | --- |
| Find relevant media by market and language, compare options, build a proposal and track publishing. Built for brands and agencies that want to manage media buying in one place. | A boutique PR and brand team with in-house brand experience. We work across global PR, creator partnerships, search and AI visibility, and local events. |

[Explore the Press Bridge media library →](https://npcpressbridge.com/) · [Meet the NPC team and see our work →](https://www.npctech.site/en)

## What you can do

- **Find answers on a website.** Ask your assistant to locate a warranty, check a policy or compare several products and give you the source links.
- **Collect information from many pages.** Check one sample, then collect names, prices or other fields from the rest. With known page links and a checked field, you can read up to 40 pages in one batch. If a page fails, keep the verified results and check where to continue.
- **Handle real browser work.** Use menus, filters, pop-ups, tabs and forms. Ask the assistant to fill a form and stop before submitting, or verify the result of an action you authorized.
- **Keep tasks running and pick up where you left off.** Separate browser profiles can run in parallel. If a session is interrupted, inspect its last confirmed step. An action with an unknown result is not automatically repeated.

Use **local Google Chrome** or an explicitly selected **BitBrowser profile**. Task Master uses BitBrowser's local API without changing your proxies or fingerprints. It closes the windows it has verified as its own; it leaves unrelated windows alone.

## Install on your computer

**What you need:** A desktop AI assistant that can run local commands, such as Codex, Antigravity, Claude Code or WorkBuddy; access to this GitHub repository; Git; Node.js 22+ with npm; and Google Chrome. Enable BitBrowser's local API only if you want to use BitBrowser. Windows, macOS and Linux are supported.

**The simplest way:** Copy the following into your desktop assistant:

> Install Eric Task Master on this computer from the latest `main` at [npcworkspace-cmyk/eric-task-master](https://github.com/npcworkspace-cmyk/eric-task-master). Follow [docs/SOURCE-DEPLOY.md](docs/SOURCE-DEPLOY.md). Install from source, update the Task Master Skill for the supported local assistants you detect, and run the smoke test. Tell me which commit is installed and how to launch it. Preserve my browser profiles and active tasks.

Task Master is installed **directly from the latest `main` source**. Don't use an installer from an older GitHub Release. On a computer where it isn't installed, you can also install it from a terminal:

```sh
git clone --depth 1 --branch main https://github.com/npcworkspace-cmyk/eric-task-master.git
cd eric-task-master
node scripts/bootstrap.mjs
```

Already installed? Reuse the existing installation. For another Agent, only add or update its Task Master Skill. To get the latest app version, follow the [source installation guide](docs/SOURCE-DEPLOY.md) and upgrade after active tasks finish.

## Try your first task

Give your assistant a website and a result you can check. For example:

> Open this catalog. Find the products under $100 and give me their names, listed prices and product links. Start with one sample page. Don't make a purchase.

If you prefer the terminal, the everyday commands are `open` to start, `do` to act, `see` to inspect and `close` to finish. For ready-made workflows or trusted custom scripts, see the links below.

[Agent Skill](skills/eric-task-master/SKILL.md) · [Operation and collection guide](docs/AGENT-RUNTIME.md) · [Script example](skills/eric-task-master/references/scripts.md) · [Task Master Skills community](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill)

**You stay in control.** Your assistant decides what to do; Task Master sees and acts in the browser. The manager runs locally. Use assistants and scripts you trust, and explicitly authorize publishing, submissions and other changes. Trusted scripts run with your own computer permissions; they are not sandboxed by Task Master.

[MIT license](LICENSE) · Developed by [NPC · Nuclear Power Creative](https://www.npctech.site/en)
