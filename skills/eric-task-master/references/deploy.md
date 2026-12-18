# Deployment and diagnosis

Use only for setup, an explicit upgrade or a launcher problem. Default to the [latest official Release](https://github.com/npcworkspace-cmyk/eric-task-master/releases/latest) installer for the current OS and CPU. Verify `SHA256SUMS` and follow [installation and update instructions](https://github.com/npcworkspace-cmyk/eric-task-master/blob/main/docs/INSTALLERS.md). Never downgrade to an older Latest. Use [source deployment](https://github.com/npcworkspace-cmyk/eric-task-master/blob/main/docs/SOURCE-DEPLOY.md) only for development or when explicitly requested. Never edit another user's state, Agent settings, PATH or registry.

For a new Agent or Skill update, locate the existing application and install/update only this Skill. Never stop the shared Manager to install or update an Agent Skill. Preserve explicit `--state-dir ABSOLUTE_DIRECTORY` and `--port`.

## Find the existing runtime

When onboarding an Agent or if the expected launcher fails, identify the selected installation. On Windows use the bundled read-only locator (replace `<SKILL_ROOT>` with this Skill folder; optionally add `-PortableRoot 'KNOWN_EXTRACTION'`):

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '<SKILL_ROOT>/scripts/find-launcher.ps1'
```

- `found`: keep the returned absolute launcher even if PATH is stale. A running Manager, selected shared launcher or existing package can identify the installation.
- `unresolved`: stop and report the conflict. If `reason:"skill_outdated"`, the locator cannot use the newer Manager. Obtain the matching Skill from a trusted checkout, with permission, then retry discovery. Do not infer that Manager is missing.
- `absent`: a fresh install still requires an installation request. A broken launcher, unknown owner, permission or state error is **not** absence.
- On macOS/Linux check the selected launcher in `~/.eric-task-master/default-state.json` before PATH, then known source or package paths (macOS `/usr/local/bin/taskmaster`; Linux `/usr/bin/taskmaster`).

When comparing installations check the required commands in `help all` (e.g. `open`, `see`, `do`, `close`, `ops explore`, `ops open-stream`, `sites …|review`) and, when live, `manager status --json` for the matching runtime and scope. Neither a version string nor `ops open` proves compatibility. Prefer a matching Skill for an existing compatible runtime. If the commit or capabilities differ, report the mismatch and offer a matching Skill or an explicit idle Owner upgrade. Never stop shared tasks to add an Agent.

## Deploy from source

Require repository read access, Git, Node.js 22+ with native WebSocket, npm and stable Chrome. Use the desktop user's account. Start from a trusted clean main checkout; if absent, clone the official main branch into an unused persistent directory outside the data store and verify the origin and commit. Never pull into a live checkout or run `npm ci` there. Let bootstrap handle dependencies. Keep the runtime checkout after deployment.

From 7.1, shared installs, reuse and upgrades automatically sync this Skill across detected local Agents for the current user. For an additional custom location, pass the **absolute skills parent**, not the `eric-task-master` subfolder. Choose one:

```sh
node scripts/bootstrap.mjs
node scripts/bootstrap.mjs --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"
```

Add flags only for the relevant request:

- `--skill-only`: use the running Manager's own trusted checkout. Sync all detected Agents or add `--skill-dir` to target just one (required before 7.1). Never start or switch a service. Do not combine with `--upgrade` or `--verify`.
- `--latest`: only with `--upgrade` when the Owner explicitly requests the latest main. Check the official origin and use a separate checkout for the new revision.
- `--upgrade`: only with explicit Owner approval to upgrade an **idle** runtime. Never force-stop work or replace Profiles. Windows consolidation can retain the original selected legacy store; allow it to finish. An incomplete legacy view requires Owner intervention.
- `--no-sync-skills`: only an explicit destination, if any. `--state-dir` also disables discovery. Alternatively, `--sync-existing-skills` limits discovery to existing copies. Check `skills[]` for each destination and report skipped copies. Preserve local edits and links; never change Agent settings.
- `--verify`: request verification, including the isolated smoke test. Do not repeat a test already evidenced by the deployment receipt.

## Check the result

`taskmaster doctor --json` is a read-only diagnostic for Node, Chrome, Playwright and Manager state. Check `ok` and `nextAction`. A stopped Manager alone does not mean an installation is broken. For an explicitly isolated project retain its state/port selectors.

`taskmaster smoke --json` uses an isolated scratch project and a local loopback site. Pass **no selectors**. Check the live read, two collected records, test Profile release and test Manager shutdown. This tests neither a signed-in account nor BitBrowser. Never substitute a public site.

Report the actual commit, absolute launcher, Skill target, Manager identity/reuse and checks performed. Distinguish skipped smoke from a pass. Verify existing Profile IDs and default when switching. If no default is selected, ask the user to pick an existing Profile; create only when none exists and authorized. On failure or an ambiguous switch, keep both checkouts and any Skill backup, inspect the current Manager and report the blocker. Never force a downgrade, reset state or assume rollback.
