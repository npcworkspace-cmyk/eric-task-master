# Versioning

Eric Task Master uses Semantic Versioning.

- Breaking CLI, task-context, state, or installation changes increment the major version.
- Backward-compatible runtime features increment the minor version.
- Fixes increment the patch version.

The Site Operation Map line starts at `6.0.0`. Report the Git commit as well as the version for source deployments. The Manager API and existing data formats keep their own version numbers. Detect managed maps via `agent.site-operation-map`, not by parsing version strings. A source update does not create a tag or a binary release.

The 7.0 direct CLI returns compact `id`, `state` and `items` by default. Detect `agent.direct` and `agent.changed-read` on the running Manager. Existing `ops`, detailed receipts and free `.mjs` jobs retain their contracts.

Published tags and release assets are immutable.
