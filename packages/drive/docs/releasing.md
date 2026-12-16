# Releasing

This repository contains one public npm package (`opencode-drive` under `packages/drive`) and uses Changesets for versioning and publishing. Publishing runs from `.github/workflows/publish.yml` when a `v*` version tag is pushed. The workflow authenticates to npm with GitHub Actions OIDC, so it does not use a long-lived npm token. Use Bun for installation, validation, and package scripts.

## Trusted Publisher Setup

Configure the `opencode-drive` package on npm with this GitHub Actions trusted publisher before pushing a release tag:

- Organization: `anomalyco`
- Repository: `opencode-drive`
- Workflow filename: `publish.yml`
- Environment: leave blank

The workflow requires a GitHub-hosted runner, grants only `contents: read` and `id-token: write`, verifies that the tag exactly matches the package version, and publishes through the configured Changesets command.

## Release Process

1. Run `bun run changeset` for each user-facing change and commit the generated `.changeset/*.md` file with that change.
2. Confirm npm still reports the version in the current package manifest with `bun pm view opencode-drive version`.
3. Run `bun run release:version` (which runs `changeset version`). This consumes pending changesets and updates `packages/drive/package.json` and `packages/drive/CHANGELOG.md`.
4. Run `bun install`, then `bun run release:validate` from the repository root. It runs `check`, `test`, `bun pm pack --dry-run`, and `scripts/verify-pack.ts`, which packs `packages/drive`, imports every public export in a temporary consumer, and removes the temporary files. The publish workflow installs `ffmpeg` first because the tests need it.
5. The pack and clean-consumer check is already part of `release:validate`; no separate manual tarball step is required. If you pack manually for inspection, run `bun pm pack` in `packages/drive` and remove the generated tarball afterward.
6. Commit and merge the version, changelog, lockfile, and consumed changesets.
7. Push tag `v<version>` from that exact merge commit. The publish workflow verifies the tag matches `packages/drive/package.json`, reruns `release:validate`, and publishes through `changeset publish` with npm trusted publishing.
8. Watch the publish workflow, verify npm reports the new version, and install the published artifact in a clean consumer.

Do not publish with `npm publish` directly.
