import { VERSION } from '../contracts.mjs';

export const HELP = `Eric Task Master ${VERSION}

  taskmaster open URL [--profile NAME_OR_ID]
  taskmaster see OP_ID [find TEXT]
  taskmaster do OP_ID click REF | fill REF VALUE | read REF
  taskmaster close OP_ID

Use the returned id and current items[].ref. Continue only when state=ready.
Check result.actions. Never replay an uncertain action. Close when done.
More: taskmaster see --help | taskmaster do --help
Scripts, taskmaster manager foreground and advanced commands: taskmaster help all
panel --json returns its URL without opening a browser.`;

export const ADVANCED_HELP = `Eric Task Master ${VERSION}

One browser session (compact JSON; use the returned id and current refs):
  taskmaster open URL [--profile NAME_OR_ID] [--stream] [--goal TEXT] [--input JSON_OR_@FILE]
  taskmaster see OP_ID [REF | find TEXT | probe TERM ... | links | frames | tabs | --image | --input OBSERVATION_JSON]
  taskmaster do OP_ID click REF | fill REF VALUE | read REF
  taskmaster do OP_ID --input JSON_OR_@FILE_OR_- | --stream
  taskmaster close OP_ID
  --detail full returns the original receipt. Only continue when the compact state is ready.
  Short gestures declare authorized local browsing only, never consent or submission.
  Send one action or an array of up to 16 together. Use full guarded commands for effects.
  See taskmaster do --help for gestures, verified reads and page lists.
  open URL --stream: read the opening receipt first. do OP_ID --stream: send first (no opening receipt).
  Send one JSON request per line and wait for its reply. Stop on interruption; EOF does not close.

Existing script:
  taskmaster run JOB.mjs [--profile NAME_OR_ID] [--input JSON_OR_@FILE] [--label TEXT] [--request-key KEY] [--detach] [--show-window]
  Local Chrome runs without a desktop window by default. For manual handoff opt in at start:
  scripts: --show-window; ops open/start/open-stream: --input '{"showWindow":true}'. BitBrowser manages its own UI.
  Windows/macOS live Chrome: open --input '{"windowMode":"handoff"}' starts a background window for manual verification.

Tasks:
  taskmaster follow TASK_ID [--after SEQUENCE] [--wait-ms 0..60000]
  taskmaster status [TASK_ID]
  taskmaster stop TASK_ID
  taskmaster resume TASK_ID [--probe PROBE_ID] [--value JSON_OR_@FILE]
  taskmaster delete TASK_ID
  taskmaster files TASK_ID [--read RELATIVE_PATH]

Profiles:
  taskmaster profiles list
  taskmaster profiles create NAME
  taskmaster profiles default NAME_OR_ID
  taskmaster profiles rename NAME_OR_ID --name NEW_NAME
  taskmaster profiles open|close|delete NAME_OR_ID

Agent:
  taskmaster ops schema
  taskmaster ops open URL [--profile NAME_OR_ID] [--goal TEXT] [--input JSON_OR_@FILE_OR_-]
  taskmaster ops begin URL --goal TEXT [--profile NAME_OR_ID] [--input JSON_OR_@FILE_OR_-]
  taskmaster ops map OP_ID
  taskmaster ops execute|choose OP_ID --input JSON_OR_@FILE_OR_-
  taskmaster ops open-stream URL [--profile NAME_OR_ID] [--goal TEXT] [--input JSON_OR_@FILE] < commands.ndjson
  taskmaster ops start [--profile NAME_OR_ID] [--input JSON_OR_@FILE_OR_-]
  taskmaster ops handoff [OPERATION_ID]
  taskmaster ops performance
  taskmaster ops explore URL --goal TEXT [--profile NAME_OR_ID] [--input JSON_OR_@FILE_OR_-]
  taskmaster ops explore-next OP_ID --input JSON_OR_@FILE_OR_-
  taskmaster ops collect OPERATION_ID --input JSON_OR_@FILE_OR_-
  taskmaster ops bind-bit BIT_PROFILE_ID [--name NAME]
  taskmaster ops command|stream|get|events|stop OPERATION_ID
  taskmaster ops queue-create --input JSON_OR_@FILE | queue-list | queue-get|queue-cancel QUEUE_ID
  taskmaster sites list|learn|propose|replay|promote|rollback|review --input JSON_OR_@FILE_OR_-

Manager:
  taskmaster panel
  taskmaster manager start [--upgrade]
  taskmaster manager foreground|status|stop|recover

Optional diagnostics:
  taskmaster doctor --json [--state-dir DIR]  Read-only local checks; never starts Manager or Chrome.
  taskmaster smoke --json                     Source only: isolated local Chrome test, no state or port selectors.

All commands accept --json. Manager starts automatically when needed.
panel opens the Dashboard; panel --json returns its URL without opening a browser.
Compatible running Managers are reused, including manager start. --upgrade is explicit and idle-only.
Data is independent of the application and Agent host. Defaults share one selected state.
--state-dir DIR isolates a project and discovers its own port unless --port is supplied.
follow --wait-ms returns current state and an after cursor when the wait expires.`;
