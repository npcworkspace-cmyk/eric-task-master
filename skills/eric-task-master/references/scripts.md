# Script tasks on local Chrome

## Minimal task module

```js
export async function run({ page, context, input, outputDir, progress, wait, signal }) {
  await page.goto(input.url, { waitUntil: 'domcontentloaded' });
  await progress({ current: 1, total: 1, message: 'Done' });
  return { processed: 1 };
}
```

The `page` and `context` values are normal Playwright objects. The task decides navigation, selectors, concurrency, retry, pacing, waiting, recovery, and result format. Write valuable output incrementally under `outputDir`; do not wait until the end to persist a large batch. For restartable work, the script atomically saves a secret-free checkpoint with its version/input fingerprint, committed IDs or cursor, pending external effects and next step. The script validates and consumes it; Manager does not interpret business checkpoints. Use `progress()` after meaningful units and generic `wait()` only when this task chooses to pause.

## Reliable submissions and recovery

Only the entry `.mjs` is copied and frozen. Keep it self-contained: use Node built-ins, bare `playwright`, task `input`, absolute paths, or `outputDir`. Relative sibling imports/files are not copied. For uncertain submission retries, optionally use `run --request-key KEY` (1-160 ASCII letters/digits/`._:-`, starting with a letter/digit): identical submissions return the same task; changed content requires a new key. This prevents duplicate submission, not duplicate business actions. After `MANAGER_RESTARTED`, the old Worker cannot resume and original input is not retained. Read partial outputs first; only explicitly start a new attempt with a compatible script/checkpoint, freshly supplied authorized input and a distinct attempt key when continuation is safe.

For errors, inspect `status`/`follow` error details, last progress and nullable `task.failureScreenshot`. When present, it is an artifact-relative hint: confirm it through `files`, decode base64 if returned, and inspect locally; it is not a filesystem path or proof of the current page. For older Managers or a missing reference, inspect the artifact listing; do not assume a screenshot exists. If an external effect has an unknown outcome, inspect the page/service before repeating it; if still uncertain, stop and ask. Never put cookies, tokens, passwords or authorization headers in progress, outputs, checkpoints or handoff receipts. Artifacts are raw task-written bytes, not automatically redacted; review files and screenshots before sharing.

When handing work to another Agent or conversation, retain a secret-free receipt: absolute launcher, explicit state/port selectors if used, task ID, Profile identity, `after`, latest state/progress, pending wait/probe and artifact references. The receiving Agent refreshes `status` and continues `follow --after` for that same task; stale receipt state or `canResume` is not authority to resume, repeat actions or create another task. Report truncated event history as incomplete. No Agent registration is needed.

## Verification waits

When the task detects a verification page, stop dispatching work and call `await wait({ reason: 'verification' })`. If it is in another tab, pass `page: thatPage`. Detection belongs to the task; Manager does not intercept arbitrary raw scripts. Do not add a screenshot timer to the task.

Manager retains Chrome, Worker and heartbeat, freezes execution timeout, and requests a system notification immediately and every 30 seconds until actual resume or the 20-minute deadline. Page screenshots occur at 5/10/15/20 minutes. Before the deadline, `follow` returns screenshot `attention` and an `after` cursor. Open `attention.screenshotPath`; only if clearly recovered, run `taskmaster resume TASK_ID --probe PROBE_ID --json` with `attention.probeId`. Otherwise continue following with `--after SEQUENCE`; uncertainty means stay waiting.

At 20 minutes Manager automatically pauses and stops reminders, preserving the browser and checkpoint. `follow` returns `manualResumeRequired`; the final screenshot is diagnostic only and must not trigger probe-based resume. The Dashboard Resume button or user's resume request maps to `taskmaster resume TASK_ID --json`. `stop`/`delete` cancel reminders and end the task. Keep following before automatic pause: CLI cannot wake an Agent whose turn or terminal session ended. Any later wakeup belongs to a supported, user-authorized Agent-host mechanism, not Manager; otherwise hand off the receipt without promising automatic continuation. Notification presentation follows OS settings; failures never block task control.

## Manual sign-in

Manager owns browser startup, one-writer Profile leases, process cleanup, and task persistence. The task module owns the work. For manual sign-in, open the Profile in the Dashboard or with `taskmaster profiles open NAME_OR_ID`: this is native Chrome without a debugging connection. Close all its windows before starting a task. Automation reuses that same Profile; individual sites can still require verification again.
