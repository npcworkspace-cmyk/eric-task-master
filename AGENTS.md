# Repository instructions

For a **deployment or upgrade** request, default to the verified, matching platform installer from GitHub Latest; see [docs/INSTALLERS.md](docs/INSTALLERS.md). Never downgrade an existing runtime. For an explicit source deployment, follow [docs/SOURCE-DEPLOY.md](docs/SOURCE-DEPLOY.md) from a separate clean checkout; never run npm ci on a live runtime. Do not stop shared work to install a Skill.

Keep the stable script path:

> Receive the task, write the smallest free `.mjs`, run one CLI command, stream results.

## Scope

- Agent integration is CLI only.
- Use stable local Chrome with Task Master-owned persistent Profiles for scripts.
- Manager owns process lifetime, Profile leases, progress, output metadata, stop, resume, and delete.
- Task scripts own browser actions, selectors, waits, retries, checkpoints, HTTP, CDP, and data processing.
- Agent-only real-time operations and Site Skills are opt-in CLI paths. Do not add an Agent window panel, MCP, Task Type registration, mandatory checks for ordinary scripts, or unattended host dispatch.
- BitBrowser bindings use an exact Profile ID, never replace the Chrome default, preserve user-owned windows, and allow only Agent-owned background task tabs. Never change the account, proxy, credentials or fingerprint.
- Site Skills record bounded semantic reads from authentic Manager receipts. Lessons are advisory, not permissions; public reuse requires an independent Profile.
- A task may enter `wait({ reason: 'verification' })`: runtime keeps Chrome alive, requests a desktop notification immediately and every 30 seconds, and takes screenshots at 5/10/15/20 minutes. At 20 minutes it automatically pauses, stops reminders, and requires manual resume; the final screenshot is diagnostic only. The Agent judges earlier images; runtime never decides a page is cleared by itself.

## Engineering

- Prefer the smallest implementation that proves the requested outcome.
- Keep Dashboard limited to Tasks and Profiles.
- Show only current tasks in Dashboard; terminal task cards disappear without deleting records or output needed by CLI follow.
- Any new required pre-run step needs explicit product justification.
- Add a regression test for every bug fix.
- Run `npm run check` before commit.
- Use SemVer. Source deployment does not imply publishing a Release.
