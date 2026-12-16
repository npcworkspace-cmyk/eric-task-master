# Site Operation Map · 站点操作地图

站点操作地图记录的是**已观察到的页面状态及其变化**。Agent 提供目标，浏览器报告实际控件和结果，Manager 根据已确认的回执推进。不预爬全站，不从 HTML 猜测后台接口，不在用户未访问的页面试点按钮。自然语言由调用方 Agent 理解，命令行不会在本机另跑模型。

日常任务从 `taskmaster open URL` 开始，用 `do` 操作，缺信息时用 `see`，完成后用 `close` 释放会话。需要回顾已访问的页面和控件关系时，再用 `taskmaster ops map OP_ID --json`。参见[四条命令入门](AGENT-RUNTIME.md#getting-started)。

## 什么时候使用进阶接口

| 用户要做什么 | 入口 | 结束标准 |
| --- | --- | --- |
| 同一公开页面上的查询、筛选、预览 | `ops begin`，再 `ops execute` | 每一步有证据，最后读回的内容回答了问题 |
| 查一篇公开文章、跨目录找资料 | `ops explore`，或 `ops open` 后逐步判断 | 读到来源和正文；跳转只是候选路径 |
| 多标签、复杂编辑器、必须登录或有外部影响 | 常规 `ops open` / `ops start`，沿用授权、确认、接管和对账 | 验证目标资源的最终状态；不重发未决动作 |
| 已知结构的多页批采、用户指定的脚本 | `ops collect` 或 `run` | 验证样本、数量和缺失项 |

实时通道共享观察器和回执。普通实时会话也能用 `ops map`；批采记录和脚本不自动进入托管执行或学习。比特浏览器仍是原有桥接方式，必须选择明确授权的 Profile。

## Example: one-page public preview

Start once. The public URL must be HTTP(S), with no credentials, query or fragment. Use `--profile` only when selecting a specific Profile. The opening probe searches up to six goal terms while observing the first page. A full receipt is available without a new interaction.

```sh
taskmaster ops begin URL --goal "Preview the rail fare to Bath" --json
taskmaster ops get OP_ID --command open-page --detail full --json
```

Inspect live labels and expected results. For example, suppose the page shows Town, a native Travel selector with a known option value, and a Preview button that reveals a Fare details heading. Send one input object to `taskmaster ops execute OP_ID --input - --json`:

```json
{
  "after": "open-page",
  "plan": {
    "publicLocal": true,
    "steps": [
      {"type":"fill","target":"Town","value":"Bath"},
      {"type":"select","target":"Travel","value":"rail"},
      {"type":"click","target":"Preview","expect":"Fare details"},
      {"type":"read","target":"Fare details"}
    ]
  }
}
```

For known controls, pass `{"plan":...}` at begin to combine opening and execution. For a linked combobox use `{"type":"autocomplete","target":"Destination","value":"Bri","option":"Bristol"}`. A full name supplied as both value and option is shortened **for the search only** so that the completed field must change. The exact option must belong to that input's list; an unrelated suggestion is not a match.

A plan uses 1–12 exact public labels, not selectors, scripts, arbitrary keys or old element IDs. Optional `context` identifies a nearby heading. Local control actions require `publicLocal:true`; only use it for known reversible interactions. This is not a network sandbox. A web page can send data even when typing. Don't use it for personal data, login, consent, registration, transactions or other writes.

## Decisions and proof

- `verified:true` means the checked UI steps completed. Inspect `steps`, not just `ok`. If a heading appeared, read the actual fare from the final receipt (`ops get OP_ID --command AFTER --detail full`) or make a new read plan with the latest `after`. Never equate a heading with a fare or a successful order.
- `choice-required`: inspect `choices`. Only if context identifies one target, send `{"after":"RETURNED_ID","ref":"OFFERED_REF"}` to `ops choose OP_ID --input - --json` within two minutes. The Manager keeps the plan, verified prefix, task, page and authorization version. A fresh probe must still identify the chosen node. Don't send the original plan again.
- `INVALID_MAP_PLAN` rejects before steps run. Correct the indicated field from the same receipt. For a changed head, interruption, timeout, ownership change or uncertain delivery, inspect `ops handoff OP_ID` and the original receipt first. A stop never authorizes a retry.
- Read `ops map OP_ID --json` before `ops stop OP_ID --json`. Verify cleanup. A map is not a historical ledger; stop and revoke discard it. A restarted Manager cannot continue a held choice from memory.

## Runtime boundaries

The CLI starts a guarded live session. The local Manager takes one plan per operation at a time. Each action passes through the normal Worker authority and receipt journal. No ordinary raw action batch can advance a managed session. The Manager checks the latest command ID and task at admission; the Worker checks the document, target, native control kind and actionability. Mapped clicks revalidate after hover. Suggestions may load asynchronously; unrelated options, changed buttons and unresolved outcomes stop the plan. The Manager stops issuing steps after a 30-second plan budget; it cannot cancel a gesture already sent. Inspect uncertain delivery before doing anything else.

On authenticated sessions the graph derives from committed general Profile receipts, not from Agent claims. Compact ops responses can include a summary; use `ops map` for the graph when working with the four direct commands. `ops map` returns observed states, controls, edges, recent same-site routes, evidence, blockers, changes and counters. A row is a position in the corresponding observation, not a reusable ref. Partial search is not complete site coverage. Isolated DOM diagnostics can report bounded category counts when a scan fails; those counts never become clickable elements.

The Manager keeps up to 32 session maps (30 minutes idle), 8 tab contexts, 32 states, 64 edges and 128 recent command IDs per operation. A repeated blocker can advise changing route. This does not remove ledger evidence. Private `autoLearn:true` can save bounded, hashed, non-executable Site Skill advice for eligible public pages, never localhost. Two independent operations must corroborate a technique. Advice expires after seven days, is capped at 64 entries and requires a fresh exact match for the same Profile, goal, site, page and structure. Neither a stored hint nor an observed transition grants authority.

## Reproduce

```sh
node --test --test-concurrency=1 test-v3/map-live.test.mjs test-v3/map-autocomplete.test.mjs test-v3/map-observer.test.mjs test-v3/map-runner.test.mjs test-v3/site-operation-map.test.mjs
node --test test-v3/bench-map.mjs
```

The benchmark alternates separate CLI commands and a known plan against one loopback calculator, verifies every result and counts actual preview requests. The first six samples include opening through readback; the second six start after the opening receipt. Each group uses three trials per lane on the same machine. The baseline uses known selectors, the managed path resolves exact labels. No model time, external network, cleanup or token estimates are included.

### Local acceptance snapshot · 2026-12-15

Windows, Chrome 159, Node 22.22.3. All 12 previews returned the expected total exactly once. Median elapsed time and JSON bytes per task:

| Scope | Individual CLI commands | Managed plan |
| --- | ---: | ---: |
| Including opening | 5 calls · 3641 ms · 9074 B | 1 call · 2619 ms · 989 B |
| Already open | 4 calls · 1479 ms · 6927 B | 1 call · 1270 ms · 990 B |

Two GPT-6.1 Terra low-reasoning blind tasks used a separate local exercise: choose the correct campus and read a workshop time; resolve a delayed city suggestion and read the platform. Initial runs exposed a public heading falsely rejected as a secret and a full option name rejected as a prefix. A stale test Manager also repeated the latter rejection. Fresh sessions after fixes returned the right answers with exactly one preview each, independently counted by the exercise server. This small check is not a first-pass success rate across unfamiliar sites or a claim of 10× lower latency.
