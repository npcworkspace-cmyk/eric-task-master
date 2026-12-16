# Deploy from main · 纯源码部署

> 请从 https://github.com/npcworkspace-cmyk/eric-task-master 的 main 分支读取 docs/SOURCE-DEPLOY.md，按我的需求部署 Eric 任务大师。只用源码，保留现有任务和 Profile，最后报告提交号、启动器和验收结果。

**已有同版本，只给当前 Agent 装 Skill**：从正在运行的源码目录执行第二行。**明确要升级到最新 main**：在当前可信的 5.1+ 源码目录执行第三行。首次安装或旧安装没有 bootstrap 时，先按下方说明获取最新源码。三行只选一行，不要依次执行。

```sh
node scripts/bootstrap.mjs --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
node scripts/bootstrap.mjs --skill-only --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
node scripts/bootstrap.mjs --latest --upgrade --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
```

Use the user's Git access, Node.js 22+ with WebSocket, npm and installed stable Google Chrome. No installer, build, Release lookup, global npm install, agent registration or elevated shell. Replace the placeholder with the **absolute skills parent**, e.g. the expanded path of `~/.codex/skills`. Omit the pair for hosts that read the [Skill directly](../skills/eric-task-master/SKILL.md). Do not install a second Manager for another Agent.

## Find or obtain the checkout

- On an existing machine use the selected launcher, not an arbitrary command on PATH. For Windows, run the read-only locator below from a trusted current Skill. Else check `~/.eric-task-master/default-state.json`. Verify the running source with its absolute launcher and `doctor --json`. If an old Skill cannot recognize source, use the current main guide and locator. Unresolved ownership, multiple data stores and broken paths require investigation, not a reset.
- On **5.1+** the source directory is the parent of the launcher's `bin` directory. Use that same verified clean tree for reuse or Skill-only work. If onboarding an Agent without upgrading a pre-5.1 installation, use only the matching old Skill with permission. Don't run a new deployment on a different tree as a workaround.

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\skills\eric-task-master\scripts\find-launcher.ps1
```

If no trusted source checkout exists, or the old version predates bootstrap, clone once into a new persistent user-owned directory outside all data stores. Verify the origin and main tip. Keep the checkout; it is the runtime. Never pull into a serving directory, edit its dependencies, or share a scratch checkout.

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
| `--skill-only` | Requires the exact running deployment. Adds a Skill without starting, switching or stopping the Manager, even when it is busy. No `--upgrade` or `--verify`. |
| `--upgrade` | Explicit idle switch to the checkout. Record existing Profile IDs/default and leases before an upgrade. Never close user windows, stop tasks or reset data to clear a blocker. |
| `--latest --upgrade` | Look up the official main tip. Clone a changed revision into a separate persistent folder under the user's `TaskMaster` directory. Verify its SHA before running it. A network failure is not evidence of freshness. |
| `--sync-existing-skills` | Optional, with permission. Scan known Codex, Gemini, Claude, Agents, WorkBuddy and Hermes skills parents. Update existing exact official 3.1.11, 4.2.1, 5.0.0, 5.1.0 or 6.0.0 copies; do not create absent hosts. Explicit `--skill-dir` can add one. Keep backups; linked or locally changed copies are skipped (an explicitly selected conflict blocks the operation). No Agent configuration changes. |
| `--verify` | Force the same real Chrome loopback smoke used on a fresh start or switch even when reuse is possible. No third-party site, account or BitBrowser is tested. |

7.0 requires `agent.direct`, `agent.changed-read` and `agent.site-operation-map`. The isolated smoke test opens a page, inspects it, checks a changed result, reads the operation map, collects two pages and confirms cleanup.

For an isolated project only, use the same absolute `--state-dir` on deployment and ordinary CLI commands. No cross-Agent sync in this mode. Windows consolidation copies one verified legacy view, keeping the original and checking hashes. Only known idle local Profiles can omit the three disposable caches under `Default`: `Cache`, `Code Cache` and `GPUCache`. Task output and site storage are retained. Allow disk space and time. Migration progress goes to stderr as JSON lines; never interrupt the copy.

## Read one receipt

Require exit zero, `ok:true`, expected `commit`, absolute `launcher`, `manager.scope` (`shared` by default, `project` for isolated work), PID and `runtimeHash`. Read `action`, `skills[]`, any `previousSkill`, `timings` (milliseconds) and `elapsedMs`. The CLI launcher is `bin/taskmaster.cmd` on Windows, `bin/taskmaster` elsewhere; PATH and registry are not modified. For a switch, compare the original Profile IDs and default via `profiles list --json`. Don't create a Profile without authorization.

- `smoke.skipped` means **reuse**, not a fresh test. Otherwise check `smoke.ok`, `live:"confirmed"`, `collected:2`, `profileReleased` and `managerStopped` for the temporary project only.
- For diagnosis run `taskmaster doctor --json` (read-only). For a standalone browser test run `taskmaster smoke --json` **without selectors**. Neither belongs in the ordinary task path. Don't repeat a successful test by default.
- On failure, keep both checkouts and backups. Verify the actual launcher and Manager before retrying. The prior Manager may already have stopped if activation failed. Do not force termination or downgrade, replace Profiles or merge data. See [state recovery](STATE-BACKUP-RECOVERY.md).
