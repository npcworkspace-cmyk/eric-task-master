# Run a trusted .mjs job

Use for a supplied script or a repeatable batch on local Chrome. This creates a new task, not a continuation of an open session. Never switch to a script to bypass a blocker.

## Copy and run offline

Save these two UTF-8 files in one directory. No website or login needed.

`input.json`

```json
{"maxPrice":20}
```

`job.mjs`

```js
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function run({ page, input, outputDir, progress }) {
  if (!Number.isFinite(input.maxPrice)) throw new Error('Expected numeric maxPrice');
  await page.setContent('<p data-price="12">Lamp</p><p data-price="35">Desk</p>');
  const rows = await page.locator('[data-price]').evaluateAll(nodes =>
    nodes.map(n => ({ name: n.textContent.trim(), price: Number(n.dataset.price) }))
  );
  if (!rows.length || rows.some(r => !r.name || !Number.isFinite(r.price))) {
    throw new Error('Missing or invalid products');
  }
  const items = rows.filter(r => r.price <= input.maxPrice);
  await writeFile(join(outputDir, 'items.json'), JSON.stringify(items));
  await progress({ current: rows.length, total: rows.length, message: 'Saved' });
  return { scanned: rows.length, saved: items.length };
}
```

Run one line at a time. Replace `TASK_ID` with the first response's `task.id`.

```sh
taskmaster run ./job.mjs --input '@input.json' --detach --json
taskmaster follow TASK_ID --wait-ms 30000 --json
taskmaster files TASK_ID --read items.json --json
```

Read the last JSON line of `follow`. If still running, repeat with `--after SEQUENCE` using its `after`. Expect `finished`, `task.result` = `{"scanned":2,"saved":1}` and base64 `artifact.data` decoding to `[{"name":"Lamp","price":12}]`.

## Adapt safely

- For full multi-row extraction, use `run` with an explicitly selected independent Chrome Profile (`--profile NAME_OR_ID`); an omitted Profile uses the default and may queue. Extract each row's fields from a sample page, compare page and unique row counts, and save JSON/JSONL under `outputDir`. Do not use the 512-character `do` page preview as a dataset.
- Replace `setContent` with Playwright navigation and wait for the expected content. Only the entry module is copied. Save batches incrementally under `outputDir`; keep files and progress secret-free.
- On verification, pause with `await wait({ reason: 'verification' })` (add `wait` to the parameters). Only after confirming recovery in `attention.screenshotPath`, use `taskmaster resume TASK_ID --probe PROBE_ID --json` with `attention.probeId`. If `manualResumeRequired`, wait for the user to request `taskmaster resume TASK_ID --json`.
- Check `taskmaster status TASK_ID --json` and partial files before retrying. Never repeat an uncertain external action. On request, `taskmaster stop TASK_ID` cancels; `taskmaster delete TASK_ID` permanently removes the record and outputs.
