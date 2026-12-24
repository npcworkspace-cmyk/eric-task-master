<p align="center">
  <img src="docs/assets/task-master-banner.png" alt="Eric Task Master by NPC" width="100%">
</p>

# Eric Task Master

**Every AI assistant deserves reliable hands for the browser.**

Dependable browser action shouldn't be an exclusive perk reserved for flagship closed agents like Codex. Whether you use a popular desktop assistant (Codex, Antigravity, Claude Code, WorkBuddy), an open-source lightweight agent, or a small custom assistant you built yourself — **if it can run local commands, Eric Task Master gives it fast, accurate, and trustworthy hands in a real browser.**

All the repetitive browser work you normally do by hand — digging through dozens of pages for answers, comparing prices and policies, pulling structured lists into files, or navigating multi-step filters and forms — can now be handed off in plain language, locally on your computer, without writing a line of code.

[简体中文](README.zh-CN.md) · [What you can do](#what-you-can-do) · [How to use it](#how-to-use-it) · [How it works](#how-it-works) · [About NPC & Open Co-Creation](#about-npc--open-co-creation) · [Visit NPC](https://www.npctech.site/en) · [Explore Press Bridge](https://npcpressbridge.com/)

---

## What you can do

- **Research across websites and bring back verified sources.** Ask your assistant to check a warranty policy, read real community discussions, or filter and compare products across complex menus — and hand you a clean summary with original links.
- **Collect dozens of pages of structured data straight into a file.** From product catalogs and public directories to articles and threads: verify one sample page first, then gather the rest into a clean local file in seconds. If a page fails along the way, verified items are kept so you know right where to continue.
- **Handle complex real-world web pages and semi-automated forms.** Work seamlessly with pop-over menus, multi-level filters, dialogs, and multiple tabs. Ask your assistant to fill out a long form and **pause right before submitting or accepting terms** so you can review it first.
- **Step in effortlessly when a website needs a real person.** With [manual verification handoff](skills/eric-task-master/references/live.md#人工验证交接windows--macos-本机-chrome), Task Master pauses on the exact tab: Windows reveals the original window without stealing your keyboard focus, and on macOS you restore it from the Dock. Complete the sign-in or check, tell your assistant you're done, and it picks right back up.
- **Run multiple accounts and browser profiles side by side.** Use **local Google Chrome** (including an automatic blank temporary profile when your default profile is busy) or an explicitly selected **BitBrowser profile**. Task Master talks to BitBrowser's local API without touching your proxies or fingerprints, and only closes windows it verified as its own — leaving your personal tabs untouched.

---

## How to use it

### Step 1: Install on your computer

Pick whichever path feels easiest:

**Option A: Download the ready-to-run installer (recommended for everyday use)**
Grab the **[latest tested installer](https://github.com/npcworkspace-cmyk/eric-task-master/releases/latest)** for your OS and CPU: `setup.exe` on Windows, `.pkg` on macOS, or `.deb` on Debian/Ubuntu. Prefer no installer? Pick the matching `*-portable.zip` (not GitHub's auto-generated "Source code (zip)"). Node.js is bundled inside — all you need is Google Chrome and a desktop assistant that can run local commands, with no Git or npm required. See the [installation and update guide](docs/INSTALLERS.md).

**Option B: Let your AI assistant install from source**
If you have **Git**, **Node.js 22+**, and **Google Chrome**, just paste this into your assistant and let it set everything up:

> Install Eric Task Master on this computer from the latest `main` at `https://github.com/npcworkspace-cmyk/eric-task-master`. Follow `docs/SOURCE-DEPLOY.md` to install from source, sync the Task Master Skill across the local assistants you detect, and run the smoke check. Preserve my existing browser profiles and tasks.

*(Or run three lines in your terminal to [install from source](docs/SOURCE-DEPLOY.md):)*
```sh
git clone --depth 1 --branch main https://github.com/npcworkspace-cmyk/eric-task-master.git
cd eric-task-master
node scripts/bootstrap.mjs
```

Already installed? Reuse the existing installation. For another Agent, only add or update its Task Master Skill using the archive from the same Release.

### Step 2: Just tell your assistant what you want

No commands to memorize — describe the website and the outcome you want to verify:

1. **Filter & research complex pages**
   > "Open this project's GitHub Issues, filter for closed issues labeled `browser-chromium`, sort by most commented, and summarize the top three discussions with their links."
2. **Batch-collect multi-page catalogs**
   > "Open this public catalog. Check page 1 first to make sure we get product names, listed prices, and links, then collect all 50 pages into a file and tell me the average and highest price. Don't make a purchase."
3. **Fill forms with human handoff at key moments**
   > "Open the dashboard so we can set up a new site property. Pause and hand me the window if sign-in or verification comes up, then fill in the basic details and stop before the final submit button so I can review."
4. **Work inside a dedicated BitBrowser profile**
   > "Bind my specified BitBrowser profile ID, open the target page in a background tab to verify the latest numbers, and clean up only the task's own window when finished."

Prefer the terminal — or wiring Task Master into your own agent? Everyday control comes down to four words: `open` to start, `see` to inspect, `do` to act, and `close` to finish. Explore more below:
[Agent Skill](skills/eric-task-master/SKILL.md) · [Operation and collection guide](docs/AGENT-RUNTIME.md) · [Script example](skills/eric-task-master/references/scripts.md) · [Task Master Skills community](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill)

---

## How it works

Our design philosophy is simple: **keep complex browser mechanics handled cleanly inside Task Master locally, expose a tiny and crystal-clear interface that any agent can drive, and keep the human in control.**

```text
You ask in plain language ──▶ Any AI assistant decides ──▶ Task Master drives a real browser locally
                              (model & host agnostic)                     │
                                      You confirm sign-in / checks / submit ◀─┘ (seamless handoff)
```

1. **Built for every agent, not locked to one ecosystem.** No proprietary plugins or closed protocols. The entire core guide fits in ~20 lines, so even lightweight or homegrown agents understand how to operate a browser cleanly on the first try.
2. **Reads page structure instead of guessing from screenshots.** Many browser tools screenshot every step and guess pixel coordinates — slow, costly, and easy to miss off-screen content. Task Master distills pages into crisp control lists and writes multi-row batch data straight to disk locally without flooding your chat window.
3. **Quiet in the background, ready to hand you the window when needed.** Runs silently off-screen by default without stealing focus. When a real sign-in or human check appears, it pauses and surfaces the original tab for you — never attempting to bypass verification behind your back.
4. **Stops when uncertain — never blindly replays.** Every step leaves a local receipt. If a page is still loading, covered by a dialog, or returns an unclear outcome, Task Master pauses to inspect rather than blindly clicking again, preventing duplicate submissions or accidental actions.

---

## About NPC & Open Co-Creation

**Eric Task Master** is built and open-sourced by **[NPC · Nuclear Power Creative](https://www.npctech.site/en)**.

| [**Press Bridge · Media sourcing and publishing**](https://npcpressbridge.com/) | [**NPC · Global PR & brand communications**](https://www.npctech.site/en) |
| --- | --- |
| Find relevant global media by market and language, compare options, build proposals, and track publishing — built for brands and agencies managing media buying in one place. | A boutique PR and brand team with in-house brand experience, working across global PR, creator partnerships, search & AI visibility, and local events. |

**Why did a PR and brand team build this?**
Because our daily work lives in the browser: sourcing global media across languages, tracking publication status, researching market sentiment, and verifying forms across separate accounts. We needed browser hands that were **fast enough and reliable enough to run on our own work computers every single day without messing up accounts**. Once it became indispensable to our own team, we decided to open it up for everyone.

**Our belief in open co-creation:**
We believe **giving AI reliable hands in the browser shouldn't be a closed moat for tech giants — it should be open infrastructure that every team and every agent can count on.**

Released under the MIT license, we warmly welcome you to build with us:
- **If you use it for real work:** open an Issue with tricky websites or repetitive workflows you wish were smoother, or share your favorite workflows in the [Skills community](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill).
- **If you build agents or tools:** wire Task Master into your own agent and join us in refining cross-platform polish, interaction edge cases, and reusable task packs.

**You stay in control.** Your assistant decides what to do; Task Master sees and acts in the browser locally. Explicitly authorize publishing, submissions, and other changes, and only run assistants and scripts you trust (trusted scripts run with your own user permissions and are not sandboxed).

[Explore Press Bridge →](https://npcpressbridge.com/) · [Meet the NPC team →](https://www.npctech.site/en) · [MIT license](LICENSE)
