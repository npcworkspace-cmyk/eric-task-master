<p align="center">
  <img src="docs/assets/task-master-banner.png" alt="Eric Task Master" width="100%">
</p>

# Eric Task Master

**Give your desktop Agent a browser task, a goal and a few limits.** It can work in local Chrome or an authorized BitBrowser Profile, then bring back the evidence and files. No dashboard or manual mode selection required.

English · [简体中文](README.zh-CN.md) · [Deploy from source](docs/SOURCE-DEPLOY.md) · [Agent guide](docs/AGENT-RUNTIME.md) · [Task Master Skills](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill) · **[NPC Website ↗](https://www.npctech.site/)**

## Paste this into your desktop Agent

> Deploy Eric Task Master from the main branch of https://github.com/npcworkspace-cmyk/eric-task-master following docs/SOURCE-DEPLOY.md. Use source only, install the Skill from the same commit for this Agent, run the checks and report the commit and launcher path. Don't download a Release, build packages or disturb existing tasks and Profiles.

Use a desktop Agent that can run local commands and read JSON, such as Codex, Claude Code, WorkBuddy, Hermes or Pi. It needs read access to the repository, Git, Node.js 22+ with built-in WebSocket, npm and stable Google Chrome. For BitBrowser, enable its local API. Request an upgrade explicitly if you want to replace an older runtime. Installing a Skill alone won’t switch the running service.

## What's new in 6.0

**See what a page can do as it opens.** The [Site Operation Map](docs/SITE-OPERATION-MAP.md) connects visited states, field dependencies, blockers and verified outcomes. Hand several clear steps to the Manager together; resolve competing choices only when needed. Page changes require fresh checks. A click alone is not proof.

For a public fare preview, use `ops begin` to open and probe, `ops execute` to run a checked plan against the current labels and `ops map` to inspect progress. Cross-task hints require private learning opt-in. The map does not crawl a site, grant permission or replace receipts.

**One installation for your desktop Agents.** Add another Agent's Skill while tasks keep running. Request the latest source explicitly and Task Master checks GitHub `main`, tests live control and collection in isolated Chrome, and switches only when idle. See stage timings and migration progress while keeping the original data.

**Keep typing while the Agent works.** Local Chrome runs live tasks and batches without showing a desktop window. Web input and popups stay inside Chrome. Say “show the window for this task” before starting if you need to sign in or take over. On Windows, manually opened Profiles start minimized in the taskbar. BitBrowser owns its window; tasks use background tabs, but the vendor may still activate its UI. [Window and handoff details](docs/AGENT-RUNTIME.md#window-focus)

**Try this task: “Start at the store homepage. List every out-of-stock folding table with its name, color and product link. Don't change inventory.”**

| What happens | How the Agent and Task Master handle it |
| --- | --- |
| You don't know the way to the catalog | **Public site exploration.** In local Chrome, start with a homepage and a question. The Agent can choose among links on the current page, then check the returned passages and their sources against the product you asked about. |
| A popup covers the filter, or every row has a Details button | **Live interaction.** Inspect the obstruction and narrow the search to the right row. Work with authorized cross-origin frames, Shadow DOM, custom dropdowns and virtual tables. Locate controls again when the page changes. |
| Nothing seems to happen after a click | **Outcome checks.** Specify the expected product and stock text before acting, then read back the right region. A click receipt alone doesn't prove success. If delivery is uncertain, inspect the result instead of clicking twice. |
| Dozens of product pages look alike | **In-session collection.** Check a sample live, then collect 1–40 known pages per read-only batch. An empty read keeps earlier results. Verify the intended field in the original tab and continue with only the remaining pages. |
| Next week the store changes its menu | **Site Skills.** Opt into private learning and review same-origin routes of 1–3 clicks. Compare verified paths, test a shortcut or repair one renamed link. Recheck the live page on reuse and withdraw a route that no longer works. |
| Several Agents are working at once | **Parallel Profiles and BitBrowser.** Separate Profiles can run concurrently, each with one writer. The bridge opens an authorized idle Profile through the official local API without changing its proxy or fingerprint. On stop, it cleans up task tabs and closes only its own verified window if no unrelated tabs have appeared. |

For long sessions, `ops open-stream` keeps one CLI process open across actions. Inspect queue, write and action timings with `ops performance`. Under sustained pressure the background queue admits fewer new jobs without interrupting work already running.

[Explore public sites](docs/AGENT-RUNTIME.md#fast-public-exploration) · [Review or roll back a Site Skill](docs/AGENT-RUNTIME.md#site-skills) · [BitBrowser ownership](docs/AGENT-RUNTIME.md#bitbrowser-window-ownership) · [Long sessions](docs/AGENT-RUNTIME.md#long-sessions)

## Deploy from source

**First, check for the Manager, install only if missing.** If the existing runtime is compatible, preserve its data and install/update only the Agent Skill. If the running Manager's launcher or state location is uncertain, report the conflict. Don't reinstall, migrate data or recreate Profiles. Follow the [source deployment guide](docs/SOURCE-DEPLOY.md).

Run this in a trusted source tree. For a fresh install clone `main` into a separate permanent directory. On 5.1 or later use the running launcher's own checkout. Substitute the Agent's absolute **skills parent**.

```sh
node scripts/bootstrap.mjs --skill-dir "/absolute/path/to/skills"
```

- **Add another Agent:** append `--skill-only` to require the current service without starting or replacing it.
- **Explicit latest upgrade:** append `--latest --upgrade`. Add `--sync-existing-skills` only with permission to update other recognized official copies. Custom edits are preserved.
- **Diagnosis and verification:** use the returned absolute launcher for read-only `taskmaster doctor --json` or isolated `taskmaster smoke --json`. Neither is needed before ordinary tasks.

**First use:** Keep your default Profile if you have one. Otherwise, use `taskmaster panel` to create or select one. If sign-in is needed, sign in yourself in that Profile's native Chrome window and close it afterward. Check the identity of any `Recovered profile_<id>` before selection. See [state recovery](docs/STATE-BACKUP-RECOVERY.md).

## Use your imagination

Built by **NPC**, a global PR and brand team with client-side experience—the creators of the Media Bridge media-resource platform and Task Master AI tool.

[Explore NPC ↗](https://www.npctech.site/) · [Media Bridge · media.npctech.site ↗](https://media.npctech.site/)

| Tell your Agent | A useful approach |
| --- | --- |
| “Find the return policy in this catalog and cite the source.” | Inspect the page with `ops open`. For a public question in local Chrome, `ops explore` can start from the authorized homepage. |
| “Get the model and price for these products. I need to be able to check each one.” | Prefer an authorized native export. Otherwise, use `ops collect` for verified fields and retain source URLs and command IDs. |
| “Check these pages once a day for the next three days.” | Schedule a finite read-only queue with `ops queue-create`. The Manager records the results for the Agent to compare. |
| “Pick up where we left off.” | Locate the session with `ops handoff` and check the goal, Profile and latest receipt before acting. |

## How it works

```text
Natural language goal + Skill
           ↓
Desktop Agent → taskmaster CLI → local Manager → Worker → Chrome / BitBrowser Profile
                                      ├── progress, receipts and files
                                      └── optional Dashboard for tasks and Profiles
```

- **Decisions:** The Agent interprets limits, chooses actions and verifies outcomes. New decisions require an active Agent. Submitted scripts and scheduled queues can continue without the chat while the local Manager is running.
- **State:** Agents running as the same OS user share one Manager and Profile pool by default. The Manager binds only to `127.0.0.1`. No MCP registration, browser extension or pairing code is required. For a separate project, pass the same `--state-dir ABSOLUTE_DIRECTORY` on every command.
- **Cleanup:** The Agent ends a completed live session with `ops stop` and confirms cleanup and Profile release. Preserve sessions that require human takeover or investigation. Files already saved remain available after the task stops.
- **Scripts:** A proven routine, custom data processing or checkpoint logic can still run as one `.mjs` file with Playwright, CDP, HTTP, local files and custom concurrency. Turn a tested workflow into a reusable Skill when it makes sense.

## The script path

```bash
taskmaster run ./job.mjs --input '@./input.json' --detach --json
taskmaster panel --json
taskmaster follow TASK_ID --wait-ms 60000 --json
taskmaster files TASK_ID --json
```

The first `follow` call needs no cursor. On later calls, continue with the returned `after` value: `taskmaster follow TASK_ID --after AFTER --wait-ms 60000 --json`. Omit `--profile` to use the default Profile selected in the Dashboard. `run` starts the Manager in the background when needed. Every command supports `--json`, giving different Agents the same stable interface.

`panel --json` returns the fixed Dashboard link without opening a browser. Reuse that link across tasks; use `taskmaster panel` only to explicitly open the panel. Task browser windows close when their task ends; a manually opened Dashboard stays open.

Minimal task:

```js
export async function run({ page, input, outputDir, progress, signal }) {
  await page.goto(input.url, { waitUntil: 'domcontentloaded' });
  const title = await page.title();
  await progress({ current: 1, total: 1, message: 'Collected title' });
  return { title, outputDir, aborted: signal.aborted };
}
```

Only the submitted `.mjs` entry is frozen. Keep it self-contained: use Node.js built-ins, bare `playwright`, task `input`, absolute paths, or `outputDir`. Relative sibling imports and resources beside the source entry are not copied automatically.

## Essential commands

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

## Long work, verification, and results

- Task scripts should write valuable data incrementally under `outputDir` instead of saving everything only at the end.
- `progress()` reports the current action and processed count; `follow` continues from its event cursor after an Agent reconnects.
- When a script detects a verification page, it can call `wait({ reason: 'verification' })`. The Manager retains Chrome and the Worker, notifies the user, captures diagnostic screenshots, and automatically pauses with the session retained after a bounded wait.
- The Agent or human can resume the task; during screenshot probes, the Agent resumes against the current `probeId` returned by `follow`. Task Master does not automatically identify or solve CAPTCHAs.
- The Dashboard shows only current queued, running, waiting, and stopping work. Terminal cards disappear automatically, while records and outputs remain readable through the CLI or available for explicit cleanup.
- **Clean space** clears idle Profile caches and finished-task temporary scripts. Historical output is a separate opt-in; signed-in state, extension data, and active work are preserved.

## How scripts and Skills stay portable

- **Site-specific knowledge:** keep business rules in the task or a dedicated Skill. Private Site Skills can suggest verified reading techniques but never grant new permissions.
- **Clear upgrade boundaries:** application files are stored separately from Profiles, signed-in state, task records, and outputs.
- **Locked dependencies:** source deployment uses `npm ci` with the repository lockfile. Scripts import `playwright` directly without choosing a second version.
- **No script registration:** a new one-off task runs directly and does not become an asset or Task Type to maintain.
- **Skills evolve separately:** website adapters, domain knowledge, and result validation can be released, replaced, and reused independently.
- **One cross-platform contract:** Windows, macOS, and Linux use the same CLI and task-file model.

## Task Master Skills community

Looking for a workflow an Agent can use now? Visit the [Task Master Skills library](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill) for creator discovery, community research, and other capabilities. A Skill can include the working instructions, task script, and result checks for a specific job. Skills are optional; any trusted script can still run directly.

Have a workflow that saves time? Package its useful parts as a Skill. Start with a [workflow idea](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/issues/new?template=skill-proposal.md), improve an existing Skill, or follow the [contribution guide](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill/blob/main/CONTRIBUTING.md) to prepare a pull request. Reviewed contributions can become downloadable releases that others can install and use.

Our goal is to let one person and their Agents organize large batches of useful work. Every shared workflow, tested fix, and clearer instruction helps the next person automate more and makes personal or small-team automation increasingly practical.

**The two projects have separate roles:**

- [Eric Task Master](https://github.com/npcworkspace-cmyk/eric-task-master): the durable local task execution foundation.
- [Task Master Skills](https://github.com/npcworkspace-cmyk/eric-task-master-task-pack-skill): a place to find, build, and share reusable professional workflows.

## Trust model

Task scripts run as trusted local code with the current operating-system user's permissions. Task Master does not pretend to provide a security sandbox. Run only Agents, Skills, and scripts you trust.

The Manager control plane binds to local `127.0.0.1`, redacts credentials from Manager-owned diagnostics, never automatically replays an entire failed script, and never launches two writers against the same Profile directory. Task scripts themselves have network and filesystem access; their actual behavior remains the script author's responsibility.

## Project principle

> **Inspect the live page, verify the result, and automate the repeatable part.**

If a feature cannot make work start faster, run more reliably, or finish more cleanly—but adds a required step before the first browser action—it does not belong in the Manager.

## License

MIT

Keywords: AI agent browser automation, AI automation platform, Playwright automation, Chrome automation, long-running Agent tasks, unattended automation, local AI Agent, multi-Agent automation, browser Profile manager, CLI automation, RPA, web research, data collection, workflow Skills, cross-platform Agent tools.
