# Profiles and sessions

Task Master has two Profile kinds. Profile names are user-facing; immutable IDs are used by tasks.

- `persistent` owns a separate Playwright `userDataDir` and is intended for login state or recurring work.
- `ephemeral` is a reusable task template, not a browser-data directory. Every task launches a fresh browser plus non-persistent context, blocks service workers, and destroys both during cleanup. It cannot be opened manually and cannot receive session transfer.

One live lease is allowed per Profile. Same-Profile tasks wait in FIFO order; different Profiles may run concurrently within the Manager budget. “Ephemeral / 隐身临时” means no local browser state survives the task. It does not claim fingerprint spoofing, anti-detection, CAPTCHA bypass, or immunity from platform controls.

## Login workflow

This workflow applies only to a `persistent` Profile.

1. Ask the user to open the already signed-in site in their everyday Chromium browser.
2. The user opens the Task Master extension, chooses the destination Profile, and clicks **Complete sync current site**.
3. Wait for the panel to report that the browser state was written. Expand that Profile's login-state section to inspect the website, Cookie expiry state, capture coverage, and last update time.
4. If the task depends on a specific account identity, make the first task verify that identity from ordinary page state before performing writes. A browser-state import is not a generic proof that every site still accepts the session.
5. When a site is marked expired or rejects the session, revisit that signed-in site in the everyday browser and use the per-site **Update** action. Other sites stored in the same Profile remain unchanged.

The Agent may request a sync but cannot click it or access its contents. The extension has installed HTTP/HTTPS host permission so the user action does not trigger another per-site permission loop. One click captures the active site's domain-family cookies plus that exact origin's LocalStorage, SessionStorage, and completely serializable IndexedDB state. It does not copy unrelated Google-wide cookies merely because Google was used to sign in; after OAuth, the destination website's own session is the reusable state.

Before reading page state, the popup verifies a fresh nonce signature against the Manager identity pinned during pairing. It re-inspects the active tab and origin before reading and again before sending; any drift cancels the sync. Captured values remain in the request path only until the encrypted Profile vault commit and are cleared from the popup's working arrays in `finally`.

The destination Profile must be idle. Import is a replace transaction, not a merge:

- Task Master snapshots the destination Profile's selected site-family cookies, exact-origin LocalStorage, and any IndexedDB state covered by the bundle.
- It removes that selected-site state before writing the approved bundle. Cookies for unrelated site families and storage for unrelated origins are not changed.
- It verifies that no previous selected-site Cookie, LocalStorage key, or covered IndexedDB record remains. A `partial` result means browser-state replacement was verified but account-level login was not; it does not mean the old and new accounts were merged.
- If writing or verification fails, Task Master restores the previous selected-site snapshot before returning an error. `SESSION_IMPORT_ROLLBACK_FAILED` is a hard failure: do not run an authenticated task in that Profile until the user opens it and confirms the account or repeats the sync.

Each Profile may hold multiple login-site records. They are encrypted at rest inside that Profile's local directory and can be refreshed or removed independently. Values are never returned to the Agent or Dashboard, written to task logs, or stored in a plaintext transfer file. Only origin, counts, coverage, expiry state, and timestamps are exposed. The importer closes its Playwright window and releases the Profile lease before the panel reports success.

An Agent can call `taskmaster_profiles_login_sites` with a persistent `profileId` before an authenticated task. The read-only result lists each saved site family's origin/domain, Cookie state and counts, storage counts, coverage, expiry timestamps, last capture/apply/verification timestamps, and verification label. It never returns Cookie names or values, storage keys or values, database records, tokens, or local Profile paths. Treat `expired` as a definite refresh signal and `expiring_soon`, `partially_expired`, or `verification: failed` as attention signals; `current` or `session_only` still does not prove the website accepts the session.

Task Master never rewrites a Cookie's website-supplied expiry and never imposes a 12-hour limit. Session-only cookies have no browser expiry timestamp, so the encrypted vault replays them on every normal Profile and task launch until the user updates or removes that site record. A website can still revoke any session server-side at any moment.

This is the maximum practical web-session transfer boundary, not a byte-for-byte clone of the operating system or browser account. Passkeys, FedCM grants, device-bound credentials, client certificates, OS keychain/password-manager data, non-exportable CryptoKeys, browser extensions, HTTP cache, and server-revoked sessions cannot be copied generically. Unsupported IndexedDB object types are reported as partial coverage instead of being silently changed.

## Behavior defaults

- `fast`: minimum necessary Playwright waits; default for deterministic and data-heavy work.
- `human`: bounded hover, mouse, typing, reading, and scrolling cadence.
- `adaptive`: begins fast, briefly becomes `cautious` for ordinary dynamic-page signals, and becomes guarded human-paced after occlusion, timeout, uncertain navigation, action failure, or rate limiting. Its effective mode and remaining guarded-action budget are visible in task status. Successful actions decay the temporary guard back to fast.

A task override wins over the profile default and is cleared during cleanup.
