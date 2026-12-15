---
name: eric-task-master
description: Use Eric Task Master (Eric 任务大师) for live browser tasks, batch reads, scripts, Site Skills or an authorized BitBrowser Profile. Also for source deployment, diagnostics and upgrades.
---

# Eric Task Master

Use the selected absolute `taskmaster` launcher in place of the command name below. **Do not add a preflight check to a normal task.** No source inspection, install, controller, registration, panel or separate Manager start. Same-user Agents share one Manager and Profile pool; a compatible Manager starts or is reused automatically.

Confirm the goal, scope and success evidence. Ask for the goal if the user only names the tool. Preserve limits like “只查看” and “别提交”; never relax the success criteria. Use the default Profile unless the user names one (`--profile NAME_OR_ID`). Never silently switch runtime, Profile or mode. For an explicitly isolated project only, use the same `--state-dir ABSOLUTE_DIRECTORY` on every command; preserve any explicit `--port`.

Local Chrome stays off the desktop by default. Only for an explicit visible handoff, set `"showWindow":true` in opening input or use `run JOB.mjs --show-window`. Never restart a hidden session or replay a write to reveal it. Offer `panel --json` for a Dashboard URL only on request.

## Live by default

**Public same-page controls first:** `taskmaster ops begin URL --goal "goal" --json` probes while opening. Inspect controls, matches and blockers. Use **one** `ops execute OP_ID --input - --json` with the returned after and a plan of exact labels. Read the map recipe in the live guide below first. No raw actions in this session. Check verified steps, not ok. Only resume offered choices; never guess or retry. No login, consent, submission or writes here.

- “打开这页” / “看看这页的数据”: `taskmaster ops open URL --goal "short nonsecret goal" --json` returns the first scene. Without a URL use `ops start --json`. For a simple public question on local Chrome, `ops explore URL --goal "question" --json` can find passages; check them against the source.
- “接着上次”: first use `ops handoff [OP_ID] --json`. Resolve ambiguity, pauses and ownership before acting. For BitBrowser use only `ops` with the exact authorized, closed Profile (`--profile bit:ID`); never change proxy, fingerprint or account settings.
- Retain the operation ID. Choose from the current scene: `ops command OP_ID --input - --json` takes one JSON object; `ops stream OP_ID --json` takes one per line. See `ops schema --json` as needed. Wait for each receipt and reobserve after changes. Never assume consent or bypass a barrier. Inspect uncertainty via `ops get OP_ID --command COMMAND_ID --detail full --json`; verify the destination, never replay an uncertain effect.
- Even for “采集”, keep changing layouts, filters, verification, branching and submissions live. Prefer authorized native exports. For repeatable reads verify a sample (two if layouts vary), count it once, then send only remaining pages to `ops collect OP_ID --input - --json` (1–40 explicit pages). Check `status`, not just `ok`. Stop bulk work on partial results; retain records and `nextIndex`.
- Finish with `ops stop OP_ID --json` and verify cleanup. Preserve unresolved or human-held work for handoff. Keep the launcher, state/port selectors, Profile, operation/task IDs, last command, progress, waits and artifact references.

For BitBrowser, interactions, exploration decisions, Site Skills, collection plans or recovery, read [Live operations](references/live.md).

## Scripts

Run a supplied script or proven routine directly, once:

```sh
taskmaster run ./job.mjs --input '@input.json' --detach --json
taskmaster follow TASK_ID --json
taskmaster files TASK_ID --json
```

Keep the task ID. Continue `follow` with the returned `--after SEQUENCE` and optional `--wait-ms 30000`. Read JSON even on exit 1. Inspect artifacts with `files TASK_ID --read RELATIVE_PATH --json`; follow pagination. To write a self-contained `.mjs`, handle verification waits, recover failures or hand off a script, read [Scripts](references/scripts.md). Check `taskmaster status TASK_ID --json` before continuing an existing task; resume only a live waiting Worker when authorized. Controls on request: `taskmaster stop TASK_ID --json`, `taskmaster resume TASK_ID --json`, `taskmaster delete TASK_ID --json` (permanent, including outputs).

Report actual progress, verified counts, missing work and usable artifacts. A click or `finished` alone is not business proof. Keep secrets out of receipts, logs, outputs and checkpoints; review files and screenshots before sharing.

## Installation or launcher problems only

For a new Agent or Skill update, locate the existing application and install/update only this Skill from the matching checkout. Never stop the shared Manager to install or update an Agent Skill. For deployment, explicit Owner upgrades, a missing launcher or a capability mismatch, read [Deployment and diagnosis](references/deploy.md). `taskmaster doctor --json` is read-only; `taskmaster smoke --json` runs an isolated loopback test. Neither is a normal task prerequisite.
