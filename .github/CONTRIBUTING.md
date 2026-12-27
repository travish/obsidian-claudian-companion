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

## Translations

The plugin's own screens (the board, the live call, settings, notices and commands) follow Obsidian's language, which you choose in **Settings → General → Language**. Notes the plugin writes, such as recaps and saved plans, stay in English, so their headings and properties don't change with the language.

Every string is in `src/i18n/en.ts`. English is the fallback: a key a translation leaves out is shown in English.

### Adding a language

1. Find Obsidian's code for the language, as `getLanguage()` returns it, e.g. `de`, `pt-BR` or `zh-TW`. A code like `es-419` falls back to its base language (`es`) when there's no translation of its own.
2. Copy `src/i18n/es.ts` to `src/i18n/<code>.ts`, rename the export, and translate the values. Leave the keys as they are.
3. Add it to `LANGUAGES` in `src/i18n/index.ts`.
4. Keep every `{name}` placeholder exactly as in English, and leave `{{title}}`-style template tags untranslated: they are typed by users in their templates.
5. Plural keys end in `_one` and `_other`. If your language has more plural forms, add the ones [`Intl.PluralRules`](https://developer.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/Intl/PluralRules) gives for it (`_zero`, `_two`, `_few`, `_many`).
6. Leave tool, model and product names (Claude, Codex, Claudian, Bash, WebFetch…) as they are.
7. Run `npm test`. The tests check that the placeholders in a translation match English.

To see a translation without changing Obsidian's own language, run `localStorage.setItem("language", "<code>")` in the developer console, then reload the plugin. Run `localStorage.removeItem("language")` afterwards, or Obsidian starts in that language the next time.

### Adding a string

Add it to `src/i18n/en.ts` and call `t("key")` (or `tn("key", count)` for a count) where it's shown. Add the Spanish string to `src/i18n/es.ts` too: the tests require Spanish to have every key. Other languages may lag behind and fall back to English.

## Code of Conduct

By participating, you agree to uphold `.github/CODE_OF_CONDUCT.md`.
