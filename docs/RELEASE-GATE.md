# Release gate

Native packages are optional and separate from [source deployment](SOURCE-DEPLOY.md). Publishing requires source CI, CodeQL and an all-target native build for the same current `main` commit. A green pull request or a manual run alone is insufficient.

## Routine checks and previews

Pull requests and ordinary pushes to `main` run `npm run check` once on Linux x64, without creating or uploading packages. CodeQL runs separately. New updates cancel superseded runs of the same workflow, event, ref and target. Feature branches use the pull request checks.

For a native change, run `cross-platform-release-gate` manually and select the affected target, e.g. `windows-x64` for the Windows installer. The default `source` runs checks only. Select `all` only when testing all five platforms is necessary. Only the repository owner can request or rerun native builds. Single-platform previews are retained for one day and cannot authorize publication.

## Required evidence for one commit

No push, tag, or commit message starts a native build. To prepare a release, dispatch `cross-platform-release-gate` on `main` with `target=all`. Save the numeric run ID from its `actions/runs/<id>` URL. This builds and tests all five targets and retains the assets for 14 days. Publishing is a separate manual action. Finalize changes before requesting these builds.

The candidate must be the current 40-character `main` SHA. That same SHA must have two separate successful `push` workflow runs:

1. `.github/workflows/ci.yml` (`cross-platform-release-gate`);
2. `.github/workflows/codeql.yml` (`code-scanning`).

The release workflow looks up both runs by workflow, `main`, and `push`, then verifies their returned `head_sha`, `head_branch`, event, status, and conclusion. If either proof is absent or unsuccessful, it exits before creating a tag, draft, or Release.

## Cross-platform CI

Every native job runs `npm run check`, stages a self-contained Manager with bundled Node.js and production dependencies, verifies that no Chromium payload was bundled, installs the native package, starts and exercises a real stable Chrome task, and uninstalls it. The five required jobs and uploaded artifact names are:

| Target | GitHub runner | CI artifact |
| --- | --- | --- |
| Windows x64 | `windows-2025` | `release-windows-x64` |
| macOS Apple silicon | `macos-15` | `release-macos-arm64` |
| macOS Intel | `macos-15-intel` | `release-macos-x64` |
| Linux x64 | `ubuntu-24.04` | `release-linux-x64` |
| Linux arm64 | `ubuntu-24.04-arm` | `release-linux-arm64` |

Each job also extracts the target's portable ZIP after native uninstall, then runs its launcher and a real Chrome task using bundled Node in isolated state. Payload hashes, POSIX executable permissions, paths containing spaces, host Node environment isolation, and process/Profile cleanup must pass. The Linux jobs also package the same staged tree as `.tar.gz`; CI does not separately extract or launch those tarballs.

Each artifact contains its native packages, portable ZIP, bundle manifest, SPDX inventory, target checksum file, and acceptance evidence. A new release also requires a successful manual build on the same main SHA. The workflow validates the run ID, actor, workflow path, event, branch, SHA and conclusion. The collector requires all five complete sets of assets.

## Publication

Dispatch `.github/workflows/release.yml` with the exact current `main` SHA, the matching package version, and both explicit confirmations:

```bash
gh workflow run release.yml \
  --repo npcworkspace-cmyk/eric-task-master \
  -f release_sha=<40-character-current-main-sha> \
  -f native_run_id=<manual-all-run-id> \
  -f confirm_version=<package-version> \
  -f confirm_unsigned=true \
  -f confirm_immutable=true
```

The workflow downloads `release-*` from the verified manual run. It does not rebuild the native Manager packages. It checks every manifest against the requested version and SHA, creates the small Agent Skill archive, regenerates `SHA256SUMS`, and revalidates current `main`, all three exact workflow runs, release immutability, and tag absence immediately before publication. It marks the verified Release as Latest and checks that GitHub's Latest endpoint returns that tag. A `RELEASE_ADMIN_TOKEN` secret with read-only repository Administration access is required to verify the immutable-release policy. Published versions and assets are never replaced.

## Read-only verification of an existing Release

If publication succeeded but its final verification failed, do not republish or replace that version. Dispatch the same workflow with `verify_existing=true`, `release_sha=<original-release-sha>`, and `confirm_version=<published-version>`. The two required publication confirmation inputs can be `false` in this mode; no publication is attempted:

```bash
gh workflow run release.yml \
  --repo npcworkspace-cmyk/eric-task-master \
  -f release_sha=<40-character-original-release-sha> \
  -f confirm_version=<published-version> \
  -f confirm_unsigned=false \
  -f confirm_immutable=false \
  -f verify_existing=true
```

This separate job has only `contents: read` and `actions: read` permissions. It never creates, edits, deletes, or uploads a Release.

Supply the original `native_run_id` for a release built manually. Omit this input only for older releases built by push CI. The original SHA need not still be current `main`, but it must have successful exact-SHA `main` push CI and CodeQL runs. Verification resolves `refs/tags/v<version>` explicitly so a same-name branch cannot shadow the tag, requires the published Release to be immutable, downloads its original CI artifacts, and recreates only the Skill ZIP and checksums using the original source and archive timestamp. Every published filename and SHA-256 (including `SHA256SUMS`) must match. Missing or expired original CI artifacts fail verification rather than silently rebuilding installers or weakening the proof. New publication remains the default (`verify_existing=false`) and retains every current-main gate above.

## Signing boundary

Windows and macOS packages are currently unsigned, macOS is not notarized, and Linux packages are not repository-signed. Every Release must include `UNSIGNED-BUILD.txt`, SPDX inventories, manifests, and `SHA256SUMS`. Windows Authenticode, Apple Developer ID/notarization, and Linux repository signing require future platform credentials; neither CI nor documentation may claim them before those credentials and verification steps exist.
