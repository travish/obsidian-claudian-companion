# Contributing Guidelines

Thanks for contributing to this repository.

## Branching and Release Flow

This repository uses a three-branch flow:

1. Create feature/fix branches from `develop`.
2. Open contributor PRs into `preview`.
3. Workflow `01-build-release.yml` prepares a release PR and retargets it to `main`.
4. Merge the release PR on `main` to publish release artifacts via `02-publish-release.yml`.
5. Merge the automated sync PR from `main` back to `develop` (created by `03-sync-release.yml`).

Release PR titles follow the configured pattern:

- `chore(main): production release <version>`

## Commit Message Rules

Commit messages are validated by `commitlint` through `.husky/commit-msg`.

Use Conventional Commit format:

```text
<type>(<scope>): <description>

[optional body]

[optional footer(s)]
```

Common types:

- `feat`, `fix`, `perf` (can trigger releases)
- `docs`, `style`, `refactor`, `test`, `chore`
- `config`, `build`, `ci`, `db`, `init`, `revert`

For major releases, include `BREAKING CHANGE:` in the footer or use `!` after the type.

## Local Setup

```bash
npm install
```

Then validate commit messages by creating a test commit locally.

## Pull Requests

- Keep PRs focused and small when possible.
- Use `.github/PULL_REQUEST_TEMPLATE.md`.
- Update docs when behavior, setup, or workflow expectations change.

## Code of Conduct

By participating, you agree to uphold `.github/CODE_OF_CONDUCT.md`.
