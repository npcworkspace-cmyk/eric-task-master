# Deploy from main · 纯源码部署

> 请从 https://github.com/npcworkspace-cmyk/eric-task-master 的 main 分支读取 docs/SOURCE-DEPLOY.md，按我的需求部署 Eric 任务大师。只用源码，保留现有任务和 Profile，最后报告提交号、启动器和验收结果。

从 7.1 起，**安装、复用、升级默认同步当前用户已识别的 Agent**，只处理 `eric-task-master`。首次安装选第一行；只同步 Skill 选第二行（从运行中的 7.1+ 源码目录执行）；明确升级到最新 `main` 选第三行（从可信的 5.1+ 源码目录执行）。三行只选一行。首次安装或旧安装没有 bootstrap 时，先按下方说明获取最新源码。

```sh
node scripts/bootstrap.mjs
node scripts/bootstrap.mjs --skill-only
node scripts/bootstrap.mjs --latest --upgrade
```

Use the user's Git access, Node.js 22+ with WebSocket, npm and installed stable Google Chrome. No installer, build, Release lookup, global npm install, agent registration or elevated shell. Do not install a second Manager for another Agent. On 5.1–7.0 use `--skill-only --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"` for one Agent or upgrade first with approval.

## Find or obtain the checkout

- On an existing machine use the selected launcher, not an arbitrary command on PATH. For Windows, run the read-only locator below from a trusted current Skill. Else check `~/.eric-task-master/default-state.json`. Verify the running source with its absolute launcher and `doctor --json`. If an old Skill cannot recognize source, use the current main guide and locator. Unresolved ownership, multiple data stores and broken paths require investigation, not a reset.
- For a **5.1+ source installation**, resolve the selected launcher's real path. The parent of `bin` must be the trusted, clean Git checkout containing `src/cli.mjs` and `scripts/bootstrap.mjs`. Verify the origin and commit before using that same checkout for reuse or Skill-only work.
- A packaged launcher also lives under `bin`, but points to `app/src/cli.mjs` and a bundled Node runtime. Neither its path nor its version proves it is a source checkout. For a package or pre-5.1 installation, use only the matching Skill with permission unless the Owner authorizes a source upgrade. Never start a second Manager to work around a mismatch.

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\skills\eric-task-master\scripts\find-launcher.ps1
```

For a fresh install or an approved upgrade without a trusted checkout, clone once into a new persistent user-owned directory outside all data stores. Verify the origin and main tip. Keep the checkout; it is the runtime. Never pull into a serving directory, edit its dependencies, or share a scratch checkout.

```sh
git clone --depth 1 --single-branch --branch main https://github.com/npcworkspace-cmyk/eric-task-master.git "NEW_DIRECTORY"
cd "NEW_DIRECTORY"
git rev-parse HEAD
git ls-remote origin refs/heads/main
```

Read this guide at that commit. If replacing an older version, use `--upgrade` only with Owner authorization. After fetching and checking main yourself, you can omit `--latest` to deploy that exact revision. A source install never depends on GitHub Releases. No artifact named “Latest” is needed.

## What the flags do

| Request | Behavior |
| --- | --- |
| Install or reuse | Checks Git revision, state, Manager ownership, runtime fingerprint, capabilities and dependency versions. Only a fresh tree without dependencies uses locked npm installation with lifecycle scripts disabled. A matching running Manager needs neither npm nor Chrome startup. |
| `--skill-only` | Sync without starting, stopping or switching services. Requires the exact running deployment. Add `--skill-dir` to limit it to one Agent. No `--upgrade` or `--verify`. |
| `--upgrade` | Explicit idle switch to the checkout. Record existing Profile IDs/default and leases before an upgrade. Never close user windows, stop tasks or reset data to clear a blocker. |
| `--latest --upgrade` | Look up the official main tip. Clone a changed revision into a separate persistent folder under the user's `TaskMaster` directory. Verify its SHA before running it. A network failure is not evidence of freshness. |
| `--skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"` | Include a nonstandard destination, e.g. the expanded absolute path to `~/.codex/skills`, not the Skill folder. An explicit conflict stops deployment. |
| `--no-sync-skills` | No automatic discovery. Only write to an explicit destination, if provided. |
| `--sync-existing-skills` | Compatibility option: limit discovery to existing copies. Still honors an explicit destination. Cannot combine with `--no-sync-skills` or `--state-dir`. |
| `--verify` | Force the same real Chrome loopback smoke used on a fresh start or switch even when reuse is possible. No third-party site, account or BitBrowser is tested. |

7.x requires `agent.direct`, `agent.changed-read` and `agent.site-operation-map`. The isolated smoke test opens a page, inspects it, checks a changed result, reads the operation map, collects two pages and confirms cleanup.

For an isolated project only, use the same absolute `--state-dir` on deployment and ordinary CLI commands. No cross-Agent sync in this mode. Windows consolidation copies one verified legacy view, keeping the original and checking hashes. Only known idle local Profiles can omit the three disposable caches under `Default`: `Cache`, `Code Cache` and `GPUCache`. Task output and site storage are retained. Allow disk space and time. Migration progress goes to stderr as JSON lines; never interrupt the copy.

## Automatic Skill sync

Only bootstrap checks [known per-user locations](../scripts/source-skills.mjs): Codex, Antigravity, Claude Code, DeepSeek Harness, WorkBuddy, Hermes, Pi, shared `~/.agents/skills`, Gemini CLI, GitHub Copilot, Cursor and OpenCode. Detection uses an existing skills directory or a known settings filename, not running processes, accounts or settings contents. An unused installation may have no detectable directory; leftover directories can still be detected. Use `--skill-dir` for custom paths.

Existing official copies are checked first, including legacy paths. Install at most one missing copy per detected host. Prefer the shared location for new Gemini CLI and Copilot copies when available. Verified 3.1.11, 4.2.1, 5.0.0, 5.1.0, 6.0.0 and 7.0.0 copies are backed up before replacement. Leave other Skills, local edits, unknown versions and links alone. Unexpected changes during staging or installation stop the batch; inspect the receipt before retrying.

## Read one receipt

Check `skillMode` and each `skills[]` entry's `agent`, `target`, `action` (`installed`, `updated`, `current`, or `skipped`), `reason` and `previousSkill` if present. Report skips and empty lists explicitly: a healthy Manager does not prove an Agent loaded a Skill. A running client may need a new session to refresh its instructions.

Require exit zero, `ok:true`, expected `commit`, absolute `launcher`, `manager.scope` (`shared` by default, `project` for isolated work), PID and `runtimeHash`. Read `action`, `skills[]`, any `previousSkill`, `timings` (milliseconds) and `elapsedMs`. The CLI launcher is `bin/taskmaster.cmd` on Windows, `bin/taskmaster` elsewhere; PATH and registry are not modified. For a switch, compare the original Profile IDs and default via `profiles list --json`. Don't create a Profile without authorization.

- `smoke.skipped` means **reuse**, not a fresh test. Otherwise check `smoke.ok`, `live:"confirmed"`, `collected:2`, `profileReleased` and `managerStopped` for the temporary project only.
- For diagnosis run `taskmaster doctor --json` (read-only). For a standalone browser test run `taskmaster smoke --json` **without selectors**. Neither belongs in the ordinary task path. Don't repeat a successful test by default.
- On failure, keep both checkouts and backups. Verify the actual launcher and Manager before retrying. The prior Manager may already have stopped if activation failed. Do not force termination or downgrade, replace Profiles or merge data. See [state recovery](STATE-BACKUP-RECOVERY.md).
