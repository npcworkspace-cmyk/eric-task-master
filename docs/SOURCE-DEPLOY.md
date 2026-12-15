# Deploy Eric Task Master from main · 纯源码部署

> 请从 https://github.com/npcworkspace-cmyk/eric-task-master 的 main 分支，用纯源码部署 Eric 任务大师，给当前 Agent 安装同一提交的 Skill。保留现有任务和 Profile，验收后告诉我提交号和启动器路径。不要打包或下载 Release。

已有旧版要替换时，明确加一句「**空闲时升级到最新 main**」。只有一个仓库、一个日常运行的后台。升级时用新目录验证，切换后旧目录留作备份，不在原地覆盖。不要把源码放在临时目录，运行时仍需读取它。

## 1. Identify the installation

On a fresh machine with no trusted checkout, first run **only the Git commands in section 2**, verify the commit, then return here. Do not install dependencies until you know which installation to use.

Use the current desktop user's shell, Git with read access to this repository, npm, Node.js 22+ with native WebSocket and installed stable Google Chrome. Do not request tokens in chat. Use a normal interactive desktop, not an elevated installer. Verify the Agent's own skills parent (for Codex, normally `~/.codex/skills`, expanded to an absolute path).

- Find the selected launcher first. On Windows run the read-only locator below from a trusted checkout. On macOS/Linux check the launcher in `~/.eric-task-master/default-state.json` before PATH. A missing file on a clean machine is normal. Do not guess if discovery fails, two stores conflict or an active Manager has no verified launcher.
- With the selected absolute launcher run `--help` and `manager status --json`. If ready, note the scope, version and PID, then check `profiles list --json` for the existing IDs, default and leases. Do not log secrets. Do not stop tasks or close user windows to deploy.
- If the selected source launcher belongs to the requested clean main commit (verify its Git root and HEAD), reuse it. To add just a Skill, copy that checkout's `skills/eric-task-master` into the chosen Agent's skills parent only if absent. Check existing edits before any replacement. If the revision is older or unknown, including a legacy package, offer the matching old Skill or an explicit idle upgrade. Never claim a matching commit from just a version number.

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\skills\eric-task-master\scripts\find-launcher.ps1
```

## 2. Prepare the candidate

Choose an unused, persistent, user-owned directory outside the data store, e.g. `TaskMaster/src-<short-commit>` under the user's home. Replace all placeholders below. No second repository, package build or global npm installation is required.

```sh
git ls-remote https://github.com/npcworkspace-cmyk/eric-task-master.git refs/heads/main
git clone --depth 1 --single-branch --branch main https://github.com/npcworkspace-cmyk/eric-task-master.git "NEW_DIRECTORY"
cd "NEW_DIRECTORY"
git rev-parse HEAD
git status --porcelain
```

Check the commit matches the authorized main tip and the tree is clean. If main advanced, verify the new tip first. Do not pull into a live checkout or reinstall its dependencies. Read this guide from that same commit. On Windows use `npm.cmd` if the shell blocks `npm.ps1`.

```sh
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
```

## 3. Deploy once

Choose **one** command. Omit the `--skill-dir` pair if the host only reads the [Skill in place](../skills/eric-task-master/SKILL.md). Use the parent, not the final `eric-task-master` subfolder.

```sh
# New install, or verify this same installation:
node scripts/source-deploy.mjs --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
```

```sh
# Only for an explicit owner upgrade, when existing work is idle:
node scripts/source-deploy.mjs --upgrade --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
```

The script checks the candidate against a temporary loopback site in an isolated real Chrome Profile. It reads one page, collects two records and checks that the test Profile and Manager are released. A failed preflight does not switch the shared runtime. For just this test use `npm run check:source`.

An upgrade rechecks the Manager and refuses an occupied runtime. Windows may copy the complete selected legacy store into the user's shared directory, verify it and retain the old data. Allow enough disk space and time; do not interrupt the copy. Extra files or links in the selected Skill require inspection. An existing replaced Skill is backed up at `previousSkill`.

## 4. Prove the result

Require exit code zero, `ok:true`, the expected `commit`, `manager.scope:"shared"` and successful `smoke`. Save the **absolute** returned launcher: `bin/taskmaster.cmd` on Windows, `bin/taskmaster` elsewhere. The script does not edit PATH, registry, MCP settings or other Agents. Keep the active checkout. Use this launcher even if an old package still appears first on PATH.

Run the launcher's `--help`, `manager status --json` and `profiles list --json`. Verify version, PID, runtime hash, prior Profile IDs and default. Report the commit, launcher, Skill and test results. If a first-time user has no Profile, ask before creating one. The smoke Profile is disposable, not a signed-in account. This test does not exercise external sites or BitBrowser.

For a deliberately isolated project only, pass the same `--state-dir "ABSOLUTE_SEPARATE_DIRECTORY"` to deployment and all CLI commands. Expect scope `project`. Never point it at shared data.

On failure, inspect the reported error and current launcher/Manager before retrying. Keep both directories and any previous Skill. An error after idle shutdown or while installing a Skill does **not** guarantee the old Manager is running. Do not overwrite data, force a downgrade, create replacement Profiles or repeatedly restart. See [state recovery](STATE-BACKUP-RECOVERY.md).
