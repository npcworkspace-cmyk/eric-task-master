# Release gate

Native packages are the default [installation and update path](INSTALLERS.md). Publishing requires source CI, CodeQL and all five native builds for the same current `main` commit. A green pull request or a manual run alone is insufficient.

## Routine checks and previews

Pull requests run source checks and CodeQL without packaging. An owner push to `main` also automatically builds, installs, smoke-tests, and uploads all five native packages and portable ZIPs. CodeQL runs separately. New pushes cancel superseded native builds.

The owner can still run `cross-platform-release-gate` manually on `main` for a preview or recovery. Select one target for a preview or `all` to recover a full set. The default `source` runs checks only. Single-platform previews cannot authorize publication.

## Required evidence for one commit

No tag or commit message is needed. A successful owner-push build and CodeQL check automatically qualify the current `main` commit for publication when its package version is newer than the published stable versions. Publishing creates one immutable Release and marks it Latest. A failed check, stale commit or already-published version does not change Latest.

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

Each artifact contains its native packages, portable ZIP, bundle manifest, SPDX inventory, target checksum file, and acceptance evidence. The workflow verifies the owner, event, repository, workflow, branch, exact SHA and success of the run supplying the assets. The collector requires all five complete sets, with checksums and manifests matching the same version and SHA.

## Publication

Normally the successful CI and CodeQL runs trigger publication automatically. For manual recovery only, dispatch `.github/workflows/release.yml` with the exact current `main` SHA, matching package version and both confirmations:

```bash
gh workflow run release.yml \
  --repo npcworkspace-cmyk/eric-task-master \
  -f release_sha=<40-character-current-main-sha> \
  -f native_run_id=<manual-all-run-id> \
  -f confirm_version=<package-version> \
  -f confirm_unsigned=true \
  -f confirm_immutable=true
```

The workflow downloads `release-*` from the exact verified build. It does not rebuild packages. It checks the manifests, creates the small Agent Skill archive, regenerates `SHA256SUMS`, and revalidates current `main`, the required workflow runs, release immutability, and tag absence before publication. It marks the verified Release as Latest and checks GitHub's Latest endpoint. A `RELEASE_ADMIN_TOKEN` secret with read-only repository Administration access is required to verify immutability. Published versions and assets are never replaced.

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

Supply the original `native_run_id` for a release built manually. Omit it for releases built by push CI. The original SHA need not still be current `main`, but it must have successful exact-SHA `main` push CI and CodeQL runs. Verification resolves `refs/tags/v<version>` explicitly, requires the Release to be immutable, downloads the original CI artifacts, and recreates only the deterministic Skill ZIP and checksums. Every published filename and SHA-256 must match. Missing or expired original artifacts fail verification rather than silently rebuilding installers.

## Signing boundary

Windows and macOS packages are currently unsigned, macOS is not notarized, and Linux packages are not repository-signed. Every Release must include `UNSIGNED-BUILD.txt`, SPDX inventories, manifests, and `SHA256SUMS`. Windows Authenticode, Apple Developer ID/notarization, and Linux repository signing require future platform credentials; neither CI nor documentation may claim them before those credentials and verification steps exist.
