# Live operations

## Site Operation Map (6.0)

Public same-page task: start once with `ops begin URL --goal "short public goal" --json`. Keep id and after. Inspect result.observation.items, matches and control metadata; use `--detail full` at begin if needed. For truncated evidence use `ops get OP_ID --command COMMAND_ID --detail full --json` without changing the head. `ops map OP_ID --json` shows progress, blockers and observed relationships; row numbers are not refs. Do not crawl the site first.

Send this shape to `ops execute OP_ID --input - --json` (or inline JSON). Change labels, values and checks to match the current UI; omit steps you don't need:

```json
{"after":"open-page","plan":{"publicLocal":true,"steps":[{"type":"fill","target":"Town","value":"Bath"},{"type":"select","target":"Travel","value":"rail"},{"type":"click","target":"Preview","expect":"Fare details"},{"type":"read","target":"Fare details"}]}}
```

- 1–12 steps. Exact visible names; optional context is an exact nearby heading. Fill text/search only. Select uses the native option **value**. For a linked listbox use `{"type":"autocomplete","target":"City","value":"Lon","option":"London"}` (exact option and final field value). Click requires newly visible, exact, known text in expect; never invent it. Read returns text, optionally with exact expect. For an unknown result, stop at a known new heading, inspect the last receipt and read the actual result separately.
- When autocomplete value equals option, the Manager searches a short prefix and still requires an exact option click and changed field value. If an exact prefix matters supply it explicitly. INVALID_MAP_PLAN is a pre-dispatch rejection: correct the indicated field once, retaining the same after. Never repeat any executed step.
- Only assert publicLocal for inspected reversible public controls. No consent, account, submission or business action. JS may still send data. For known targets you can pass the plan directly to begin. Optionally include autoLearn:true at begin for private structural learning. Never substitute a hint for current evidence.
- Require verified:true and compare steps with the user's goal. For choice-required, resolve by context and send only `{"after":"RETURNED_ID","ref":"OFFERED_REF"}` to `ops choose OP_ID --input - --json` within two minutes. If unsure ask. Otherwise stop at a blocker, inspect and never replay uncertain actions. Finish with `ops stop OP_ID --json` and check cleanup. Use ordinary ops open from the outset for multi-page, unsupported or sensitive tasks.

## Keep control of the session

Use `ops open-stream URL --json` for a long interactive visit over a pipe. Opening options take inline JSON or an @file, not `--input -`. Read the initial receipt, retain the operation ID and send one JSON command per line, waiting after each. An error or unconfirmed receipt can stop consumption, not the operation. Inspect by original command ID before reconnecting with `ops stream OP_ID --json`. EOF does not release the Profile.

On handoff match goal, Profile, task, last command and lock. Honor `next` and refresh the scene. For verification requiring human action use `verification-request` and respect its lock. Use the matching `verification-wait` or explicitly user-confirmed `verification-handback`, then reobserve. Ordinary resume does not clear it. Never solve a challenge with Agent input.

## BitBrowser

For BitBrowser, bind the exact authorized, closed Profile with `ops bind-bit ID --name LABEL`, then `ops open URL --profile bit:ID --json` (not local-only `ops explore`). Never edit proxy, fingerprint or account settings. Use `ops`, not `run`, for BitBrowser. After `ops stop`, check `status TASK_ID` and `profiles list` for window cleanup and idle state without a lease. Preserve foreign tabs and uncertain ownership. BitBrowser controls its own window. Work only in Agent-owned background tabs. Do not attach to an already-open Profile, reopen a leased Profile or unlock an old session without proof.

## Targeting and proof

For known targets pass `{"openProbe":{"queries":["Search","Filter"]}}` to `ops open`/`open-stream` and inspect `result.observation.matches`; otherwise `probe` once for 1–6 terms. Check stability, context, ambiguity, `scopeCandidates`, `pointer` blockers and top-level `siteWarnings`. Inspect `blockerPanel` choices; never assume consent or act on ranking alone. Stop at `accessBarrier.next:"stop"`.

For missing targets use `find` with `continuation.offset` merged into the same filters; partial is not absent. Follow `progress.next` on read failures. After two identical empty finds or local target failures, change route or stop (third: `NO_PROGRESS`).

- Use `kind:"browse"` only for inspected local interactions on public pages in a general Profile. Not a sandbox: no writes or submissions; `batch` defaults are unchanged. Reuse the returned scene. For a known goal, read-only `plan` takes `{outcome,queries,regions?,routeScope?}` in route order. Narrow duplicate controls to one inspected container with `routeScope` (not `outcome.scope`); `scroll-into-view` means scroll to the inspected ref, then plan again. `done` with verified proof is state only; `existing` never proves change. Inspect the suggested target. Keep the goal in `browse`; add `nextProbe:{queries:[...]}` instead of custom observation to see the next controls without another call. Keys require a target.
- Prefer `expected` for a step. For a verifiable page goal use `payload.outcome` per `ops schema --section actions --json`: pin id, origin, object scope and exact texts before acting, changed result last. Keep the goal when changing routes. Require `result.outcome.verified`; this is not business proof. Never misclassify a write as a local action. For an authorized consequential action use `prepare` with an exact record guard and positive expectation. If already satisfied, do not dispatch; otherwise send the identical action and fresh `preflightId` once in a batch.
- Without expected, outcome or group verification, a final browse click/targeted Enter can return `readiness` or `newTabs`. Keep the original tab unless `followTab` matches a single fresh allowed popup. Neither a transition nor readiness proves success. If stopped with `result.delivery.doNotReplay`, inspect the destination instead of repeating the gesture. A diagnostic scene is not proof.

## Public exploration and private Site Skills

- Public information on local Chrome: `ops explore URL --goal "question" --json` on an authorized clean URL. For exclusions, multi-step or logged-in work keep control yourself. Opt in to private learning with `--input '{"autoLearn":true}'` only when appropriate. Check actual passages; `review-evidence` is not a grade. At `inspect-*` inspect the session; never replay a click.
- Set `consult:true` to choose from untrusted `decision.entries`; `consult:"unverified"` allows a unique accepted route. Send `ops explore-next OP_ID --input '{"after":"LAST_COMMAND_ID","ref":"r12"}' --json` with a current choice or omit ref for a fresh directory. Re-rank/page a complete directory using the same `after` and `focus` or `nextOffset` as `offset`; echo these when selecting.
- Verify all answers against source rows, sections and conversion direction. For a proven private read use `sites review --input '{"operationId":"OP_ID","commandId":"READ_ID","verdict":"accepted"}' --json` (or `rejected` for a wrong route). With `learning.entrance:true`, add `"path":"auto"` on the final read to audit all 1–3 hops. Never splice, skip, approve a title alone, `review-snapshot`, `learnable:false` or uncertain evidence. Review promptly; unreviewed bindings may expire on restart. Stop explicitly.
- On `decision.repair`, inspect alternatives and use `"repair":true` with a fresh choice to retain the verified prefix. A wrong arrival may suspend the route pending supervised review. `related-question`, `route.competition`, `siteTechniques` and `siteWarnings[].alternative` are suggestions, not permissions or answers.
- `shortcutOpportunity` on a reviewed 2–3 hop route is not a saved ref. In a fresh `consult:true` exploration of the same Profile, start and goal, inspect `decision.shortcut` and pass its exact `selection` to `ops explore-next`. Stop on a changed choice, destination or heading. Verify the answer before accepting the final strict read with `path:"auto"`.

Use `sites learn` with operationId and commandId for private semantic reads; optional routeCommandIds teach verified same-origin link paths; a matching successful read in another operation on the same Profile and host can activate the hint. Hints are not permissions. Re-read `siteSkills` template candidates. A private `verifyOnArrival` hint may pair an independently known exact h1 with a predeclared change outcome (id=ruleId); otherwise read separately. Public reuse requires separate authorization and independent verification on a different clean Profile. Never publish account-specific lessons.

## Collection and recovery

Use `ops collect OP_ID --input - --json` only if navigating away is safe. Pass one object like the following, replacing both placeholders with the authorized URL and a verified selector:

```json
{"key":"catalog","pages":[{"url":"AUTHORIZED_URL","selector":"VERIFIED_SELECTOR"}]}
```

Check `status`, not just `ok`. On a partial result stop bulk work, retain records and zero-based `nextIndex`; inspect truncated 512-character previews via `ops get OP_ID --command COMMAND_ID --detail full --json`. For `collectionBlocked`, follow `recovery`: resolve the cause live, then send one `kind:"batch"` with just one `read` of the intended field on that tab. Verify nonempty content and check `ops handoff` for clearance. Count that page once; send only unprocessed pages. Do not change keys, Profiles or sessions to bypass a barrier. On repeated failure stay live or report it. Never rewrite or replay a script to investigate an uncertain effect.

For independent scheduled or parallel reads use `ops queue-create --input @plan.json --json` with explicit pages and one exact Profile ID per job. Inspect `ops queue-get QUEUE_ID --json`. Manager must be running to dispatch; a queued job is not evidence of a collected record.
