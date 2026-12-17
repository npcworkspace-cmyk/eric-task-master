# Architecture

Eric Task Master runs trusted local scripts and interactive browser sessions through the same Manager.

See the [runtime refactor audit](docs/REFACTOR-AUDIT.md) for the working-tree baseline, measured costs, verification boundaries and rollback notes.

## Fixed product path

```text
Agent -> taskmaster CLI -> loopback Manager -> Worker -> stable local Chrome (default)
                                                     -> BitBrowser (explicit Agent binding)
Human -> fixed Dashboard -> same Manager
```

The CLI is the only Agent integration. There is no MCP adapter, browser extension, Task Type registry, Pack asset catalog, behavior engine, or mandatory preflight probe.

## Components

- **CLI:** starts or reuses the Manager, controls tasks and Profiles, and supports [live sessions](docs/AGENT-RUNTIME.md) (`open`, `see`, `do`, `close`) and local scripts (`run`, `follow`).
- **Manager:** owns durable state, HTTP Dashboard/API, queues, leases, Worker processes, cleanup, and task output metadata.
- **Worker:** runs the built-in session handler for live commands or imports a copied task script and exposes Playwright objects to it.
- **Dashboard:** two views only: current Tasks and Profiles. Terminal tasks disappear from the panel; Manager retains their records and output for CLI follow and explicit cleanup.
- **Skill:** a short CLI guide with optional references for deployment, live operations and scripts.

## Live command path

The CLI loads the client only after local parsing. Help and the action schema work offline. Script commands load `task-cli.mjs`; only an explicit map or exploration command loads `plan-cli.mjs`. The Manager authenticates Agent requests before loading `agent-runtime.mjs`. Concurrent first requests share one initialization; persisted collection queues may also start the runtime during recovery.

`open`, `see`, `do`, streaming and collection share one command sender. A live Worker imports the installed session handler and offers one numbered slot at a time. No task script, dependency link or script wait is created. The first slot requires a committed session-ready event and, for BitBrowser, the original binding proof. Slots belong to that Worker and cannot survive restart.

The Manager reserves the command and its single delivery attempt before sending. The Worker acknowledges receipt separately from committing the result. A lost acknowledgement or exit after dispatch is not a reason to replay. Only the original delivery can supply a missing result; committed results are immutable. The operation journal holds that evidence. The task snapshot tracks lifecycle changes, not every turn between Agent and Worker.

The Worker holds its command slot through the final result acknowledgement. A repeated committed ID is a receipt lookup, not a new task. Waiters register by operation before reading the snapshot, so a commit during the read cannot be lost. A page change and a verified result are different: a cross-document click may need the new document to finish parsing before its arrival can be recorded.

`worker-receipts.mjs` handles Worker record transitions. `site-evidence.mjs` reconstructs routes only from committed data and has no dispatch path. Ordinary collection and queued collection use the same page reader, including stricter split checks when required by the authorization scope.

Long replay guards in the checksummed journal use a bound suffix after 64 IDs. Replacement and reordering still write full rows. Recovery validates the operation ID, prefix length, sequence, hash chain and total byte limits. Older readers reject the new three-field entries. Never downgrade in place; keep the pre-upgrade state with its matching runtime.

## Script task contract

A task exports `run(ctx)` or a default function. The context contains:

```js
{
  page,
  context,
  browser,
  playwright,
  input,
  outputDir,
  signal,
  progress,
  wait
}
```

Scripts are free to use Playwright, evaluate, CDP, network and filesystem APIs. Manager copies the submitted script into the task directory, records its SHA-256, and executes that frozen copy. It never deletes the Agent's source file.

Current task state is stored atomically, and the Manager retains a bounded event history for progress and diagnostics. Output files are available while the task is running and remain useful after stop or error. A task that needs checkpoints writes them incrementally under `outputDir` and decides how a later task consumes them.

`status` and `follow` expose a nullable `failureScreenshot` artifact reference for the existing failure capture. This is a recorded diagnostic hint, not a filesystem path or proof of current file availability; use `files` to inspect/read it. Output cleanup clears the reference. Task handoff and result summaries compose these existing CLI responses in the Skill, while checkpoint interpretation stays in task code and Agent wakeup stays in the authorized host.

Space cleanup persists output metadata in batches of at most 64 task changes, including the final partial batch. A process crash can leave the last batch's diagnostic markers stale; cleanup always rechecks disk, including previously cleared outputs, and does not replay task actions. The existing status response exposes only the latest in-memory cleanup summary so Dashboard can follow long operations without resubmitting deletion; this is not a persisted job registry or scheduler. Managed paths and file identities remain checked, with at most four ordinary sibling files deleted concurrently and directories visited sequentially.

Frequent progress updates coalesce to the latest value once per second; state transitions flush pending progress first. Heartbeats renew the lease without rewriting task history. Output-budget scans share in-flight work and a five-second cache on progress; startup, periodic checks, diagnostics, and completion still enforce the budget directly.

An optional `run --request-key KEY` makes submission retries return the existing task. A key is bound to the frozen module bytes and canonical request parameters; conflicting reuse is rejected. Different keys permit intentional repeats. `follow` drains retained terminal events and returns a cursor; `--wait-ms` optionally bounds one call. A compatible Manager is reused without maintenance on normal commands. Explicit idle maintenance is serialized with task creation and Profile operations.

## Profiles and concurrency

Scripts use Task Master-owned persistent Chrome Profiles. Only a local Chrome Profile can be the default. For Agent operations, an explicit `bit:ID` selects a [BitBrowser binding](docs/AGENT-RUNTIME.md#bitbrowser-window-ownership). The vendor manages that Profile; Task Master requires a closed window at startup and does not take over an existing window.

- one browser writer per Profile;
- different Profiles may run concurrently;
- a task may parallelize stable DOM reads, pages, HTTP, and local processing;
- Manager does not serialize code inside a task;
- heartbeat, process liveness, nonce, and lease generation recover stale leases.

## Waiting and recovery

Generic `wait()` retains its Worker and Profile until explicit resume, stop, or delete. A task chooses when verification is present and calls `wait({ reason: 'verification' })`; Manager does not inspect arbitrary pages. Verification waiting freezes execution timeout accounting, retains Chrome, and takes four screenshots at 5/10/15/20 minutes. The Agent may resume against a current screenshot during the first 20 minutes. Resume requires Worker acceptance and the actual resumed transition, bounded by a timeout.

Notifications are an independent side effect: immediately on entering verification waiting, then every 30 seconds while that wait remains active. At 20 minutes, an independent timer marks the wait automatically paused, stops reminders and future automatic decisions, and preserves the browser for manual resume. The fourth screenshot is diagnostic only. Screenshot delays and notification failures cannot extend this deadline or block control commands. Resume requests alone do not stop reminders; actual resume, explicit stop/delete, terminal state, or automatic pause does.

Windows uses current-user WinRT toast registration, macOS uses `osascript`, and Linux uses optional `notify-send`. OS notification settings determine presentation. Helpers run outside the state mutation queue, have bounded execution, and are cancelled with the wait. Scripts that need restartable recovery persist their own checkpoint files under `outputDir`.

Manager never replays an entire failed script automatically. Resume is an explicit Agent or human action.

## Deletion

Delete is always available. The task disappears from the public API immediately. Cleanup then follows a private, durable tombstone:

```text
remove public task -> request stop -> contain owned process tree -> release proven lease -> remove output and tombstone
```

If process death or browser cleanup cannot yet be proved, the private tombstone and Profile lease remain quarantined and the reaper retries. Output is removed only after the old Worker can no longer write. A Manager restart reloads pending tombstones and continues recovery; public deletion never forces an unsafe Profile release.

User-selected output files outside Manager state are not removed.

## Trust boundary

Task scripts are trusted code running as the current OS user. Manager provides no domain or API permission sandbox. Web content remains data: only an Agent-authored local module is imported as executable code.

The Manager binds to loopback, checks same-origin mutations from the Dashboard, protects CLI mutations with a local token, and redacts credentials from Manager-owned logs.
