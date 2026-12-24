# Changelog

## 7.3.0 - 2026-12-24

- Opt-in manual verification handoff pauses a live task on its original Chrome tab. Windows shows the task window without taking keyboard focus; macOS leaves it in the Dock until you restore it.
- After you confirm, Task Master checks the original tab, site and expected result, then hides or minimizes the window. It never automatically repeats an action whose result is unknown.

## 7.2.0 - 2026-12-24

- Use `do` to preview structured rows, collect exact same-origin pages, and save a verified JSONL artifact in the existing task.
- Keep bounded receipts and checkpoints. Resume a repairable extraction from the verified prefix; reject incomplete fields, incorrect row counts and duplicate keys.

## 7.1.2 - 2026-12-23

- Page-list collection reports `truncatedPages` without changing the 512-character previews or the meaning of `completed`. Use a script and file output for complete multi-row data.

## 7.1.1 - 2026-12-22

- Read-only probes keep ambiguous candidates advisory without stopping a healthy session. Loading, dialog blockers and uncertain actions keep their existing gates.
- Running live sessions show browser startup, waiting for a command or execution instead of `Queued`, without an extra write per command.
- Ordinary short `open` without a Profile can use a fresh, temporary local Chrome Profile if the default is busy. Close the session to recycle it. Name a Profile for signed-in work.

## 7.1.0 - 2026-12-16

- Owner pushes to `main` build native installers and portable bundles. The current version becomes Latest only when exact-commit source, CodeQL and all five native gates pass. Install or update using the matching Release package; source deployment remains available.

- Live commands use a one-use Worker channel instead of staging a script and persisting pause/resume transitions. Keep durable command IDs and receipts. Lost delivery acknowledgements and Worker exits do not trigger replay.
- Stop streaming on a blocked nested scene or uncertain result. Open streams return a scene first; attached streams wait for a command. Compact ready replies skip unused map summaries without disabling learning.
- Remove unused workflow templates, host dispatch and unattended scheduling. Historical records stay readable; the bounded collection queue and explicit script waits remain available.
- Check action limits only when relevant. Reject nonnumeric adjustments before comparing authorization limits and preserve cross-session reply deduplication.

- [Source deployment](docs/SOURCE-DEPLOY.md) now installs or refreshes the Task Master Skill across detected desktop Agents for the current user. Reuse the running Manager with `--skill-only`. Keep backups of recognized releases, report custom copies, and opt out with `--no-sync-skills`. No scanning during browser commands.

## 7.0.0 - 2026-12-16

- Default to open, do, see and close. Compact replies share id, state and items. Inspect an original receipt without repeating the gesture. Detailed replies and the ops interface retain their shapes.
- Group up to 16 local actions, read multiple refs together, or stream commands. Verify in-place text changes after one trigger; loading placeholders are not results.
- Reuse the same browser session for collection, with bounded page reads and explicit partial results. Preserve free .mjs jobs, guarded actions, Site Skills and BitBrowser bindings.
- Shorten the portable Skill, include a runnable offline script and recognize official 6.0 Skills during upgrades.

## 6.0.0 - 2026-12-15

- [Site Operation Map](docs/SITE-OPERATION-MAP.md) links live page states, form relationships, blockers and evidence across committed receipts. Bounded session memory, optional private Site Skill learning, no extra browser service.
- Use `ops begin` for a predictive probe, `ops execute` for checked same-page steps and `ops choose` only for a fresh offered choice. `ops map` inspects the graph. Managed sessions refuse raw action batches. Ordinary open, stream, exploration, scripts and collection remain available.
- Harden observation against page-defined DOM properties. The source smoke test now verifies a live map as well as collection and cleanup. Recognize official 5.1.0 Skills during explicit upgrades.

## 5.1.0 - 2026-12-15

- One [source bootstrap](docs/SOURCE-DEPLOY.md) for fresh installs, reuse, Skill-only updates and explicit idle upgrades from main. Report the commit, launcher, selected action and stage timings. No change to the Manager API or data format.
- Reuse the same verified running tree without npm, browser tests or a restart. Use `doctor --json` for a read-only diagnosis or `smoke --json` for an isolated Chrome live and collection check.
- Sync recognized Agent Skills on request, keeping backups and refusing custom or linked content. Load deployment, live and script details only when needed.
- Show migration progress and avoid copying disposable Chrome cache directories from verified idle Profiles. Keep original data and task outputs.

## 5.0.0 - 2026-12-15

**Source-first deployment.** Give a desktop Agent the repository and a goal. Follow [the deployment guide](docs/SOURCE-DEPLOY.md) with Git, Node.js 22+, npm and local stable Chrome. No installer, Release assets, global npm install, MCP registration or compilation required. Verify the candidate with an isolated local site before switching; install the same checkout's Skill for the selected Agent. Existing data and the Manager API keep their own formats. This entry describes source, not a new binary release.

- **Live by default.** Start from the user's question and an authorized URL. Inspect frames, Shadow DOM, menus, dialogs and virtualized rows; rebind stale controls instead of repeating a gesture. A click receipt alone does not prove a business result.
- **Evidence and learning.** On public sites, inspect passages and source context. Opt in to private Site Skills, review one to three same-origin hops, compare proven shortcuts and repair a changed step. Advice never expands permissions; a different Profile needs independent evidence for public reuse.
- **Collection without restarting the task.** Verify a sample live, batch 1–40 known pages, retain completed rows when a field fails, then repair on the same tab. Scheduled work respects Profile leases; standalone `.mjs` tasks remain supported.
- **Local Chrome and BitBrowser.** Separate Profiles can work concurrently. Configure the vendor's loopback API, bind the authorized Profile, preserve proxy and fingerprint settings, and release only windows whose ownership is confirmed.
- **Long sessions.** Reuse a CLI stream, inspect stage latency, and bound comparison caches. Durable receipts still allow reconciliation after an uncertain effect. No automatic retries of unknown writes.

See [live control and evidence](docs/AGENT-RUNTIME.md) for the command contracts.

**Window focus.** Local automation runs off the desktop by default. Request a visible session up front for manual takeover. On Windows, ordinary Profile windows launch minimized without requesting activation. BitBrowser retains control of its own UI.

## 3.1.11 - 2026-10-26

- Add a quiet NPC and Media Bridge introduction beneath the Dashboard workspace, with explicit external links, larger readable text and a native, expanded-by-default overview of open-ended browser workflows.
- Keep the approved Chinese copy and its English translation aligned with the bilingual README introductions. Preserve Tasks and Profiles as the only views, with no tracking, automatic external requests, new services or task-control changes.
- Verify keyboard disclosure, language switching, responsive layouts, link safety and unchanged task/Profile/cleanup controls through the existing isolated Dashboard acceptance.

## 3.1.10 - 2026-10-25

- Batch cleanup metadata snapshots instead of rewriting the full task history after every output directory; persist completed batches and the final partial batch, and avoid no-op updates while still checking for late-arriving files.
- Delete at most four ordinary sibling files concurrently while preserving managed-root, ancestor, link, identity and Profile-login safeguards; recurse into directories only after the current leaf batch finishes.
- Keep cleanup progress and the latest outcome in the existing status response. Let the Dashboard follow a long-running cleanup across dialog reopening or request interruption without duplicate deletion requests or a misleading one-minute timeout.
- Add large-history write-count, repeat-cleanup, partial-failure, bounded-concurrency and isolated Dashboard regressions. No new service, database, scheduling engine or runtime dependency.

## 3.1.9 - 2026-10-20

- Expose the existing failure screenshot as a nullable, artifact-relative reference in task snapshots returned by status/follow. Allow only the Worker's fixed `failure.png` artifact name and hide the reference after output cleanup; preserve old task compatibility without new storage, I/O, commands or services.
- Keep task handoff and result summaries in the existing Skill by composing status/follow/files. Distinguish partial business results from terminal process state, refresh stale handoff state, and preserve secret-free cursor and artifact references.
- Clarify script-owned atomic checkpoints, explicit new attempts after Manager restart, uncertain external-effect handling, and host-owned Agent wakeup. Do not automatically replay failed scripts or persist secret task input for recovery.
- Verify the diagnostic reference through isolated service regressions and a real Chrome failure followed by the existing CLI artifact reader.
- Launch Windows cross-host test fixtures through a no-console GUI bridge and assert that packaged and breakaway fixture hosts have no console window; keep the production runtime unchanged.

## 3.1.8 - 2026-10-10

- Keep one selected same-user Manager and Profile pool across Agent hosts. Resolve Windows packaged/unpackaged state views to their physical store while preserving the selected legacy identity and Profiles across restarts, without silently merging or creating a replacement pool.
- Isolate explicitly selected data projects, discover their own ports and publish locations atomically. Verify physical identity and a nonce ownership proof before transmitting credentials; copied state cannot take over another project.
- Reuse compatible running Managers during ordinary startup. Make runtime replacement an explicit idle-only `--upgrade` action; refuse downgrades and occupied native install/uninstall without stopping other Agents.
- Preserve Profile names, IDs, defaults and browser files when a verified state alias is rebased. Reject data within replaceable application payloads, and complete shutdown after task cleanup even when an HTTP client is unfinished.
- Keep background cleanup from racing an in-progress graceful task stop or changing a successful stop into a termination error; other Profiles continue running independently.
- Consolidate a selected legacy Windows union view only during explicit Owner upgrade, verify its complete copied tree, retain the original, and keep shared/project locations separate. Refuse incomplete Profile rebasing instead of opening an empty replacement Profile.
- Retain the one-script/one-command workflow with no new dependency, per-Agent service or normal-task preflight. Add real Windows packaged/unpackaged and concurrency regressions alongside native installer safety acceptance.

## 3.1.7 - 2026-10-10

- Prefer a running Windows Manager's verified embedded runtime over older PATH or installation entries, including when uninstall registration is unavailable. Keep an unlocatable live Manager unresolved instead of silently selecting an older launcher.
- Include the CLI's resolved state directory, port, and expected/actual identity fingerprints in state-mismatch errors without exposing credentials or changing recovery safeguards.
- Add regressions for missing/stale registration, old launcher coexistence, unreadable process ownership, package-version mismatch, and secret-free state diagnostics. Preserve the existing Windows path-canonicalization algorithm and user state.
- Drive the transient-write recovery regression with controlled interval ticks instead of flooding slow CI storage with 10 ms wall-clock polls; retain its real three-second completion deadline and all production recovery behavior.

## 3.1.6 - 2026-10-09

- Include a read-only Windows launcher locator in the Agent Skill. Prefer the registered `InstallLocation` over an old Agent-host PATH and recognize custom installations and known nested portable extractions.
- Distinguish a found launcher, unresolved installation evidence, and confirmed absence. Uncertain registry/path/loopback queries or an existing Manager never authorize automatic reinstall, configuration changes, or Profile recreation.
- Verify stale/missing PATH discovery, both uninstall records, retained data, no launcher execution, portable fallback, and conservative loopback health handling with isolated Windows regressions.

## 3.1.5 - 2026-10-09

- Recover retained v3 Profile directories into the Manager and Dashboard when their registry metadata is missing or incomplete. Preserve browser files and existing names/defaults; leave Profiles with active or uncertain Chrome ownership quarantined.
- Reclaim a stale Windows Manager lock when its recorded PID has been reused by a later process; record process creation identity for new locks and keep uncertain ownership fail-closed.
- Tell a new Agent to check for an existing Manager and import only the Skill when one is present, including portable launchers not on `PATH`. Clarify state-mismatch recovery without reinstalling or recreating Profiles.
- Clarify that Playwright is bundled with the Manager and does not require per-Agent version selection; leave the internal dependency pin in package metadata.

## 3.1.4 - 2026-09-08

- Return the fixed Dashboard link without opening a browser for `panel --json`; explicit `taskmaster panel` still opens it. Align the Agent Skill and bilingual quick start so repeated tasks do not accumulate Dashboard windows.
- Replace the Dashboard header and favicon with the current NPC Signal Flow brand assets; preserve task, Profile, and manually opened browser lifecycles.
- Add an explicit NPC website link to Dashboard navigation, the Logo, and both README introductions; external links open only on user interaction.
- Ignore stale containment callbacks after task finalization, so late lease-renewal failures cannot revive completed tasks or block output cleanup.

## 3.1.3 - 2026-09-08

- Reload local token changes without restarting Manager; refresh a long-running CLI request once when its former token is rejected before dispatch.
- Detect a different state directory or replaced task/Profile state and return an actionable state error. Lightweight file-identity checks reject detected external changes and fence both stores; restoring data still requires stopping Manager first.
- Replace an idle stale Manager automatically. Explicit `taskmaster manager recover` contains its active processes before reloading state, using a scoped proof instead of sending the primary token to a mismatched service.
- Put the managed Windows CLI first in the user `PATH` while preserving unrelated entries, so old temporary launchers cannot shadow an installed update.
- Add isolated and real-process regressions for token drift, legacy configuration, recovery races, active/waiting tasks, manual Profiles, state-write conflicts, and Windows launcher precedence.

## 3.1.2 - 2026-09-06

- Keep the Dashboard task list limited to current work: queued, running, waiting, automatically paused, and stopping tasks. Finished, stopped, and failed tasks leave the list on refresh, including when opened through an old task link.
- Count only visible tasks, label queued work accurately, and show a concise empty state. Preserve task records and output for CLI follow and explicit cleanup; hiding a card never deletes files.
- Exercise automatic task removal, terminal states, empty lists, old links, and stop/resume behavior in the real Dashboard acceptance.
- Drive resume-timeout regressions with a controlled clock so CI filesystem latency cannot create false acknowledgement failures; production timeouts remain unchanged.
- Query Windows Chrome command lines directly through WMI without loading CIM cmdlets on the first Profile probe. Keep one query, the five-second limit, exact Profile matching, and unknown results on enumeration failure.

## 3.1.1 - 2026-09-06

- Keep observing the single Chrome close operation after its ten-second deadline, so a later confirmed close can acknowledge cleanup and release the Profile without unnecessary force termination.
- Retain the original timeout failure and task output; report whether closure timed out or threw, with elapsed time and bounded, redacted error details. Do not retry closure or extend its deadline.
- Add regressions for late-close acknowledgement, missing Manager acknowledgement, close errors, and Profile release through the Worker/Manager cleanup protocol.

## 3.1.0 - 2026-09-05

- Send a desktop notification immediately when verification stops work, then every 30 seconds until actual resume, explicit stop/delete, completion, or automatic pause at 20 minutes. Notification failures never gate task control.
- Preserve Chrome, Worker, Profile and checkpoint on automatic pause; require manual resume after the deadline and retain the final screenshot for diagnosis only.
- Bound startup cancellation and resume acknowledgement, reject obsolete probes, and handle tasks that complete immediately after resuming without false failures.
- Contain background Profile cleanup failures with bounded retries, recover after transient state-write failures, bound stalled IPC sends, and reuse confirmed cleanup within one lease.
- Terminate detached descendant process groups during POSIX forced cleanup using bounded ownership snapshots; retain the lease when browser inactivity cannot be confirmed.
- Coalesce frequent progress writes, avoid global task-history rewrites for heartbeats, and share recent output-budget scans on progress.
- Add optional submission request keys and bounded follow calls; drain retained terminal events before returning the final cursor.
- Reuse API-compatible Managers without automatic replacement on normal commands; guard explicit idle maintenance against concurrent task/Profile creation.
- Add clock-driven notification, real Windows notification submission, real Chrome verification, lifecycle, and control-race regressions.
- Run one CI/CodeQL gate per pull-request update and a separate exact-main push gate for publication, avoiding duplicate feature-push checks without removing any required platform or release verification.

## 3.0.3 - 2026-09-04

- Added a three-category Dashboard space cleaner: preview before deletion, preserve login/extension data, skip active Profiles/tasks, and require opt-in for historical task output.
- Opened manual Profile windows with native stable Chrome, without a Playwright or CDP connection; automated tasks reuse the same Profile after the manual window closes.
- Added verification waits with live browser/Worker heartbeats, four five-minute screenshot probes, and Agent-reviewed or manual resume.
- Paused execution timeout accounting during verification waits and rejected stale screenshot resume references.
- Returned screenshot attention and a continuation cursor from CLI follow without ending the task.

## 3.0.2 - 2026-09-04

- Enabled Chrome sandboxing for manual Profile windows and automated tasks while retaining extension support and raw Playwright/CDP access.
- Added launch-configuration and real-browser regression checks to prevent silent unsandboxed startup.
- Added installer-free portable ZIPs for every supported OS/CPU, with bundled-runtime startup and cleanup acceptance on each native CI target.

## 3.0.1 - 2026-09-04

- Fixed early Manager and Profile Worker exits being reported as unhandled promise rejections.
- Aligned manual Chrome startup timeouts, maintained startup heartbeats, and preserved bounded underlying failure details.
- Added Profile renaming to the bilingual Dashboard.
- Resolved release tags explicitly and added read-only verification of immutable published assets.

## 3.0.0 - 2026-09-03

Eric Task Master 3.0 is a clean CLI-first runtime.

- Replaced registered Task Types and Task Pack assets with direct disposable `.mjs` execution.
- Removed MCP, host registration, exact adapter version coupling, mandatory surface probes, Journey/Human behavior, special verification handoff, and completion gating.
- Unified Profiles as persistent stable-Chrome directories with one configurable default.
- Added heartbeat-based stale lease recovery and atomic stop/delete.
- Added streaming progress, partial outputs, generic wait/resume, and direct Playwright/CDP access.
- Rebuilt the Dashboard around Tasks and Profiles only.
- Added self-contained Manager bundles for Windows, macOS, and Linux.

For 2.x history, see Git tags through `v2.9.2`.
