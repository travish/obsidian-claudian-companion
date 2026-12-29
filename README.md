# Claudian Companion

A companion plugin for [Claudian](https://github.com/YishenTu/claudian) that lets you watch your Claude Code agents work, live, inside Obsidian.

![The live call and the sessions board following a session in demo mode: a sub-agent, an edit, a failing test run, a question for you, and the fix.](docs/images/demo.gif)

Claudian runs Claude Code through the Agent SDK, so every chat is written as a normal Claude Code transcript under `~/.claude/projects/<vault-folder>/`. Claudian Companion reads those transcripts (it never writes outside your vault, nothing leaves your machine, no Claude calls) and shows:

- **Sessions board**: every recent session grouped by state: *Needs you*, *Working*, *Your turn*, *Idle*, *Done*. Each card shows the title, the current tool, output tokens (⚡), sub-agents (👥), and indicators: ⏳ tool running over a minute, 💤 quiet mid-turn, ✗ failed tool calls, ♻ repeating the same call.
- **Live call**: the session as a call. The lead agent and its sub-agents appear as tiles in a tree, and whoever is talking gets the spotlight. A *shared screen* shows the current tool: terminal output for Bash/PowerShell (with a pass/fail line when the output is from a test run), a diff for Edit/Write, file contents for Read, the todo list for TodoWrite, the URL, status and summary for WebFetch, the links and summary for WebSearch, the action and URL for browser tools (Claude in Chrome, Playwright and similar), and images that tools return or read. See [Shared screen](#shared-screen). File paths in the vault are clickable. Below it, a ticker shows what was said.
- **Live background output**: when an agent runs a command in the background (or one is moved there after its 2-minute timeout), the shared screen follows the command's output as it is written, showing the last 200 lines, colour codes removed and progress bars collapsed to their latest state. It stops when the command finishes or is stopped, and shows how it ended. See [Background command output](#background-command-output).
- **Plan**: when a session has a plan from plan mode, a collapsible *Plan* section in the call view shows it as Markdown, with its title, when it was last changed, and whether you approved it. It follows the plan file as Claude revises it. *Save as note* writes it to a vault folder with frontmatter. See [Plans](#plans).
- **Agent inspector**: click an agent tile's ⓘ button (or double-click the tile) to open a detail panel:
  - its model, start time, duration, output tokens and context use (e.g. 143k of 1M);
  - its **brief** (the task it was given; for the lead, your latest prompt) and its **report** (a sub-agent's final result; for the lead, its last message), both rendered as Markdown in sections you can expand;
  - the tools it used, with counts and failed calls, and its recent tool calls. Click one to show it on the shared screen, then **Back to live** to return.

  A sub-agent's full report is kept (up to 100,000 characters) even when tool output is limited.
- **Context gauge**: each tile shows `ctx NN%`, how full the agent's context window is, with a thin bar that turns amber above 70% and red above 90%, so you can see compaction coming. Current Claude models have a 1M-token window, older ones 200K. If an agent uses more than its model's listed window, a 1M window is assumed (this covers 1M-context variants). You can override any model in settings.
- **Session replay**: replay any session on the board from its start, like a video. The stage, shared screen, feed and plan show the session as it was at that moment. A timeline lets you scrub, play or pause at 1×, 4× or 16×, and jump between markers for your prompts, sub-agent spawns, failed tool calls and repeated calls. See [Replay](#replay).
- **Session recaps**: save any session as a vault note: its prompts, the files it read and changed (linked when they are in the vault), tools, errors, to-dos, sub-agents and plan, with frontmatter for Bases. Saving again updates the same note. See [Recaps](#recaps).
- **Status bar**: live counts, which turn red when a session needs you.
- **Notifications**: when a session starts needing you, a notice says which one and why (a question, a plan to approve, a likely permission prompt, or a turn that ended with a question). Click it, or use its **Open live call** button (reachable with the keyboard), to open that session in the live call. When Obsidian isn't the focused window you also get a desktop notification; clicking it brings Obsidian to the front, restoring it if minimized. Each session alerts once per wait, and quiet hours can silence alerts.

CLI sessions started in the vault folder show up too, and so do Codex sessions. See [Codex sessions](#codex-sessions).

**Claudian or terminal.** When the board has sessions from both, each card says where it runs: *Claudian* or *Terminal*. The call view always says so when it's known. Claude sessions are told apart by their transcript's `entrypoint`: Claudian runs Claude Code through the Agent SDK (`sdk-ts`), the terminal writes `cli`. Other apps built on the Agent SDK look like Claudian. Codex sessions are told apart by the client that started the thread: `claudian`, or Codex's own command line. Sessions from elsewhere, such as an editor extension or Codex's desktop app, get no badge; the card shows what started them instead.

## Screenshots

These come from [demo mode](#demo-mode), so the session is made up. GitHub shows the light or dark versions to match your theme.

**The live call**: the lead and its sub-agent as tiles, the shared screen showing a failed test run, and what was said below.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/call-dark.png">
  <img alt="The live call: tiles for the lead and a finished sub-agent, a shared screen with a failed vitest run, and the feed of what was said." src="docs/images/call-light.png">
</picture>

**The sessions board**, when a session needs you:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
  <img alt="The sessions board with one session under Needs you: it has a question for you, and one tool call failed." src="docs/images/board-light.png" width="450">
</picture>

**A question for you**: the live call shows the agent's question and its options, and where to answer. Once you answer, the option you chose is marked.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/question-dark.png">
  <img alt="The live call while the session needs you: the shared screen shows the question with its two options and says the agent is waiting for your answer in Claudian." src="docs/images/question-light.png">
</picture>

**An expanded feed line**: click a line in the feed to see the whole message, rendered as Markdown.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/feed-dark.png">
  <img alt="The live call after the session ended its turn: the last feed line expanded into a Markdown summary with a list of changed files." src="docs/images/feed-light.png">
</picture>

## Requirements, file access and privacy

- **Obsidian 1.8.7 or later, desktop only.** Older Obsidian versions get 0.3.1, the last release that supports them.
- **Why desktop only:** the sessions are files that Claude Code and Codex write outside the vault, which the plugin reads with Node's file system. Obsidian on mobile has no access to them.
- **What it reads, outside the vault (read-only):**
  - the Claude folders (`$CLAUDE_CONFIG_DIR` or `~/.claude`, plus any you list or that **Also read ~/.claude-\* folders** finds): transcripts in `projects/`, live session status in `sessions/`, and plans in `plans/`;
  - the names of the folders in your home folder, only when **Also read ~/.claude-\* folders** is on, to find those folders;
  - the output files of background commands: the path comes from the transcript, and is read only if it is a task's own `tasks/<task id>.output` file on a local drive (see [Background command output](#background-command-output));
  - the Codex folder (`$CODEX_HOME` or `~/.codex`), when Codex sessions are on: threads in `sessions/` and their names in `session_index.jsonl`.
- **What it writes:** only notes in the vault (saved plans and recaps), through Obsidian's API. Nothing outside the vault: a [lint rule](eslint.config.mjs) that runs on every pull request allows only calls that read files.
- **Network:** none. The plugin makes no web requests and calls no AI service.
- **Privacy:** everything stays on your computer. There is no telemetry or account. What the plugin reads from transcripts is kept in memory only, except the plans and recaps you choose to save as notes. Its settings file in the vault holds the settings and, for each saved recap, the session's id and the note's path.
- **Window:** clicking a "needs you" notification brings Obsidian's window to the front, through Electron.

## Commands

- *Claudian Companion: Open sessions board*
- *Claudian Companion: Open live call*
- *Claudian Companion: Replay the session in the live call*
- *Claudian Companion: Save session recap as note*
- *Claudian Companion: Refresh sessions now*
- *Claudian Companion: Send a test notification*
- *Claudian Companion: Turn demo mode on or off*

## Settings

Settings are grouped as in Obsidian's settings tab. In Obsidian 1.13 and later, settings search finds them too.

**General**

| Setting | Default | What it does |
| --- | --- | --- |
| Demo mode | Off | Shows a made-up session instead of yours. See [Demo mode](#demo-mode). |
| Claude folders | Empty | Where Claude Code keeps its data, one folder per line, e.g. one per Claude account (`~/.claude`, `~/.claude-work`). Empty means `$CLAUDE_CONFIG_DIR`, or `~/.claude`. A session found in more than one folder is shown once, read from the copy written to last, and its plans come from that folder. |
| Also read ~/.claude-* folders | Off | Also read every folder in your home folder named like `.claude-work` that holds a Claude config (a `projects` folder). New ones are picked up within a minute. |
| Show sessions from every project | Off | Off: only sessions whose working folder is this vault (Claudian chats, and terminal sessions started in the vault folder). |
| Show Codex sessions | On if Codex's folder exists | Also shows Codex sessions whose working folder is this vault. |
| Codex folder | Empty | Where Codex keeps its data. Empty means `$CODEX_HOME`, or `~/.codex`. |
| Look back (hours) | 24 | Only sessions active within this many hours are loaded (1 to 168). |
| Live call follows the newest session | On | The live call switches to the newest session unless you picked one. |
| Idle after (minutes) | 3 | A session with no activity for this long is shown as idle (1 to 30). After an hour it is done. |
| Refresh interval (ms) | 2000 | How often session files are checked for changes (500 to 10,000). |
| Status bar counts | On | Shows session counts in the status bar. |
| Lead agent name | Lead | What the main agent is called on the call. |
| Sub-agent names | Task description | What sub-agents are called on the live call: their task description, their agent type, or a nickname. The description stays in the tooltip and the inspector. |
| Nicknames | (empty) | Your own nicknames, one per line or separated by commas. Empty: a built-in list of bird names. |
| Avatar folder | (empty) | A vault folder of images to use as avatars on the live call. See [Avatars](#avatars). |

**Notifications**

| Setting | Default | What it does |
| --- | --- | --- |
| Notify when a session needs you | On | Shows a notice when an agent asks a question, wants a plan approved, is probably waiting for permission, or ends its turn with a question. |
| Desktop notifications | On | Also notifies through your operating system when Obsidian isn't the focused window. |
| Quiet hours | Off | No notifications between the start and end times. The board and status bar still update. |
| Quiet hours start | 22:00 | When quiet hours begin, as 24-hour local time (HH:MM). |
| Quiet hours end | 07:00 | When quiet hours end, as HH:MM. |
| Test notification | | A button that sends a sample alert. |

**Context gauge**

| Setting | Default | What it does |
| --- | --- | --- |
| Context window overrides | Empty | One model per line as `model = tokens`, e.g. `claude-opus-4-5 = 1m` (also `400k` or `400000`). Lines starting with `#` are ignored. Text with a line that can't be read isn't saved, and the line is named. Without an override, current Claude models have a 1M window and older or unknown ones 200K. |

**Plans and recaps**

| Setting | Default | What it does |
| --- | --- | --- |
| Plan folder | `Claude plans` | Where *Save as note* puts a session's plan. Empty means the vault's top folder. |
| Recap folder | `Claude recaps` | Where a new recap goes. Empty means the vault's top folder. Saving again updates the recap note, also after you move it in Obsidian. |
| Recap template | Empty | A note to start new recaps from. See [Recaps](#recaps). |

**Text limits** (0 means no limit)

| Setting | Default | What it does |
| --- | --- | --- |
| Feed preview length | 300 | Characters shown for a collapsed line in the live call's feed. Click a line to see all of it. |
| Feed preview lines | 3 | Lines shown for a collapsed line in the feed. |
| Stored message length | 2000 | Characters kept per message when transcripts are read. Changing it reads the sessions again. |
| Stored tool output length | 6000 | Characters kept per tool result, for the shared screen. Changing it reads the sessions again. |

## Sub-agent names

Sub-agents are named after their task description, which is long and different every time. **Sub-agent names** can show their agent type (`Explore`) or a nickname instead:

- Each sub-agent keeps the same nickname for the whole session, and two agents in a session never share one. When the list runs out, names repeat with a number ("Robin 2").
- Codex gives its sub-agents nicknames of its own. Those are used first.
- The full description is still in the name's tooltip and under the name in the inspector.
- An image in the avatar folder can be named after a nickname too (`Ada.png`).

## Avatars

Set **Avatar folder** to a vault folder of images (PNG, JPG, GIF, WebP, SVG, AVIF or BMP; subfolders count too) to use them on the live call instead of the built-in faces. The vault's top folder can't be used:

- `lead.png` is the lead agent's. An image named after the lead name you set works too.
- An image named after a sub-agent's name or type is that agent's, e.g. `Explore.png`. Case, spaces and punctuation don't matter, so `General purpose.png` matches `general-purpose`.
- Any other agent gets one of the folder's images other than `lead.png`, and keeps it for as long as the session lasts. It can be one named after another agent: the plugin doesn't know which names and types a session will use, and a pick that changed whenever a new agent joined would make avatars jump.
- An image that can't be shown falls back to the built-in avatar. Adding, renaming or removing images updates the call straight away.

## Demo mode

Demo mode shows a made-up session instead of yours. Use it to see what the plugin does before you've run an agent, to try the views, or to take screenshots that show none of your work. Turn it on with the *Demo mode* setting, the *Turn demo mode on or off* command, or the *Try the demo* button on an empty board; a banner on the board turns it off again.

The session plays in a loop of two minutes. Claude is asked to change how a project shows dates: it keeps a to-do list, sends a sub-agent to find the code, reads and edits files, and runs the tests, which fail once. It then asks you a question, so for about 20 seconds the session needs you. After the answer it fixes the test, the tests pass, and it ends its turn.

It is played through the same code that reads real transcripts, so the board, the live call, replay and recaps all work on it. While it's on, no session folder is read and no alerts are sent. *Send a test notification* still works, using the demo session. A recap of it is saved to your recap folder like any other.

## How state is worked out

- **Needs you**: AskUserQuestion / ExitPlanMode is waiting, a normally instant tool has had no result for 10s+ (likely a permission prompt), or the turn ended with a question.
- **Working**: a tool is running, the model is answering, or there was activity in the last 20s. Live CLI sessions also report `busy` in `~/.claude/sessions/`.
- **Your turn**: the turn ended recently.
- **Idle / Done**: quiet for the idle threshold / an hour.

## Shared screen

- **Images**: a Read of an image file in the vault is shown from the vault itself. Other images (screenshots, images outside the vault) come from the tool result in the transcript. PNG, JPEG, GIF and WebP up to about 1.5 MB are shown; SVG never is. Only the newest 4 images per session are kept in memory, since each is often half a megabyte; older calls say so instead.
- **Test runs**: vitest, jest, pytest, cargo test, go test and mocha are recognised in shell output, including live background output. The line shows failed, passed and skipped counts from the runner's last summary. `go test` without `-v` counts packages.
- **Web**: only `http` and `https` links are shown, and they open in your browser.
- **Other tools** show their input as JSON, any image, and their result.

## Replay

Start a replay with the ⟲ button on a session's card on the board, the same button in the live call's header, or the *Replay the session in the live call* command. **Exit replay** (or picking another session) goes back to the live view.

- The whole session is read once, its main transcript and every sub-agent's, and merged into one timeline. Transcripts over 256 MB in total aren't replayed. The live view reads only the last 4 MB of a long transcript, so a replay can show more, for example higher token counts.
- Pauses longer than 5 seconds are shortened to 5 seconds, so playback doesn't sit through idle time. The clock time shown is the real time of that moment.
- Markers above the timeline: blue for your prompts, purple for sub-agent spawns, red for failed tool calls, and orange where the same call starts repeating (three times among the last 30, as the ♻ indicator counts). Hover over a marker to see what it is, click it to jump there, or use the ⏮ and ⏭ buttons to go from marker to marker.
- The state badge and indicators are worked out for that moment.
- The output of a background command is shown as it is now: the output file isn't recorded over time.
- The plan section shows the plan as the transcript had it then, not the current plan file.

## Plans

Claude Code keeps each plan in a Markdown file in `~/.claude/plans`, named `<words>-of-<session id>.md`, and Claude writes and edits that file during plan mode. The transcript names the file in plan-mode attachments and in `ExitPlanMode`, and holds the plan text there too.

The plugin shows the plan file when there is one, and re-reads it when it changes. It finds the file from the transcript, or by the session id in its name, which also covers plans from early in a very long session. Only Markdown files directly in the plans folder are read, and only for reading. Without a file, the plan text from the transcript is shown.

*Save as note* creates a new note each time (`Title.md`, then `Title 2.md`…) and opens it. Note names, for plans and recaps, leave out characters that file names and links can't hold, backticks and invisible characters, and a leading `=` or `$=`. So a template that puts the note's name in a code span can't turn a title into a Dataview query. The frontmatter works with Bases:

```yaml
title: "Get the hotkeys into the menu"
type: claude-plan
session: "5b91ab46-…"
date: 2026-12-18
updated: "2026-12-18T14:03:10.000Z"
project: "/path/to/project"
approved: true
plan-file: "brave-otter-of-5b91ab46-….md"
```

## Recaps

Save a recap with the 📄 button on a session's card on the board, the same button in the live call's header, or the *Save session recap as note* command (it asks which session, starting with the one the live call shows). The recap is built from the session's whole transcript, sub-agents included, so it also covers what the live view no longer keeps. It holds:

- start, end and duration, the project, models, agents, output tokens and cost (when Claudian reports it);
- every prompt you typed;
- the files Claude changed (successful writes and edits only) and read, as `[[wikilinks]]` for files in the vault, else as paths;
- calls and failures per tool, and the errors, each with its first line;
- the last to-do list (TodoWrite), the sub-agents, and the plan, in a folded callout.

**Quoted text is shown, never rendered.** Prompts and the plan are in code blocks, and to-dos, sub-agent names and errors in inline code. So nothing a session quoted can embed a note, load an image or a web page, or run a query when you open the recap. Text that is still Markdown (the title, the summary table, properties) is guarded so it can't start a query or a template command.

The note's frontmatter works with Bases:

```yaml
type: claude-recap
title: Tidy the inbox
session_id: 5b91ab46-…
provider: claude
project: /path/to/project
started: 2026-12-18T14:03:10
ended: 2026-12-18T15:20:41
duration_minutes: 78
cost: 1.24
output_tokens: 48210
models: [opus-5-5]
agents: [Explore the vault]
prompts: 6
errors: 1
files: ["[[Notes/Inbox]]", /path/outside/the/vault.txt]
```

**Saving again** updates the session's note: the recap sits between `<!-- claudian-companion:recap -->` markers, and only that part and these properties change. Text you add outside the markers, and other properties, are kept. If you delete the markers, the next save adds the recap at the end. The plugin remembers where each recap is and follows it when you move or rename it in Obsidian. If it isn't there, the plugin looks for its `session_id` in the recap folder and its subfolders (in the vault's top folder, only the notes directly in it). It never goes through the rest of the vault. So a recap that was moved out of the recap folder while the plugin wasn't running, or before version 0.4.1, isn't found, and the next save makes a second note. To have it found again, move it back to the recap folder and save.

**Template:** a new recap can start from a note (the *Recap template* setting: a vault path or note name). `{{recap}}` marks where the recap goes, else it goes at the end. `{{title}}`, `{{date}}`, `{{time}}` (with formats, e.g. `{{date:YYYY-MM-DD}}`, defaulting to core Templates' formats) and `{{session_id}}` are filled in. Nothing else in the template is run: other plugins' template commands, such as Templater's, stay as written. The template is used only when the note is created.

## Background command output

Claude Code doesn't put a background command's output in the transcript. It writes it to a file and records that file in the transcript: in the tool result's `backgroundOutputPath` (with `backgroundTaskId`), when the command starts. The end is recorded as a `<task-notification>` with its status. It appears in a user record when the agent is idle, and in a `queue-operation` record (then an `attachment`) when the agent is busy. A command stopped by the agent shows up as a `TaskStop` call.

The plugin uses the recorded path, so it doesn't depend on where Claude Code keeps these files. On Windows they are in `%TEMP%\claude\<project hash>\<session id>\tasks\<task id>.output`. On macOS and Linux they are in Claude Code's temporary folder; this hasn't been checked on those systems.

A transcript could name any file, so the plugin reads the path only if it ends in `tasks/<task id>.output`, with that command's own task id, and is on a local drive. Network paths and paths containing `..` are refused, and the screen says the output can't be read.

The plugin only ever opens these files for reading. It reads only what was added since the last read, and the file's end on first sight. If a file is gone or can't be read, the screen says so and nothing else is affected. If a session's Claude Code process has gone and a command's output hasn't changed for 10 minutes, the command is no longer shown as running.

## Languages

The board, the live call, settings, notices and commands follow Obsidian's language (**Settings → General → Language**, then restart Obsidian). Available: English and Spanish. Notes the plugin writes, such as recaps and saved plans, stay in English. To add a language, see [Translations](.github/CONTRIBUTING.md#translations).

## Development

```sh
npm install
npm test          # vitest unit tests
npm run lint      # Obsidian's lint rules, as the community plugin review runs them
npm run build     # typecheck + bundle main.js
npm run deploy    # build and copy into <vault>/.obsidian/plugins/claudian-companion
npm run dev       # watch, redeploying on every rebuild
```

`deploy` assumes the repo lives at `<vault>/.dev/obsidian-claudian-companion`; set `OBSIDIAN_PLUGIN_DIR` to deploy elsewhere.

**Node types follow Obsidian.** `@types/node` matches the Node major version that Obsidian's Electron runs (24 today), so the types only allow what the plugin can use. Dependabot leaves its major version alone; change it by hand when Obsidian moves to a newer Node.

**TypeScript stays on 6.** Obsidian's lint rules (`eslint-plugin-obsidianmd`) run through `typescript-eslint`, which doesn't support TypeScript 7 yet: TypeScript 7 has no JavaScript API so far. Move to 7 once `typescript-eslint` supports it.

## Releasing

Branches flow `develop` → `preview` → `main`. Work branches start from `develop` and merge into `preview` with conventional-commit messages.

- Every push to `preview` runs release-please. It keeps one release PR open into `main`, which bumps the version in `package.json`, `package-lock.json` and `manifest.json` and updates `CHANGELOG.md`. Before version 1.0, `feat` bumps the minor version and `fix` the patch. A `Release-As: x.y.z` commit footer sets the version by hand.
- Merge commits repeat their PR's title, which release-please would list as a second entry. The build workflow removes changelog lines that point at merge commits, from both `CHANGELOG.md` and the release PR's body.
- Merging the release PR into `main` first tests and builds the plugin and checks that `manifest.json` carries the release version, so a failure leaves no release behind. Then it tags the release (`0.2.0`, with no `v`, as Obsidian expects) and attaches `main.js`, `manifest.json` and `styles.css` to the GitHub release. Those three files are what Obsidian installs.
- The build also signs an [attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds) for each of the three files, from 0.4.1 on. To verify a download, run `gh attestation verify main.js -R travish/obsidian-claudian-companion` with the [GitHub CLI](https://cli.github.com), and the same for `manifest.json` and `styles.css`. It passes only if this repository's workflows built that exact file.
- Publishing stops if another merged release PR is still unpublished, because only the merged one was built and checked.
- If the upload fails, use "Re-run failed jobs" on that run. To rebuild and re-attach the files to an existing release, run the publish-release workflow by hand with its tag.
- After a release, a PR syncs `main` back into `develop`, and `preview` is moved forward to `main`.
- Dependabot opens security updates against `main`. A workflow moves them to `preview`, so they ship with the next release.
- The workflows call the shared ones in [git-flow](https://github.com/travish/git-flow/blob/main/docs/git-flow.md) at a fixed release. Only the plugin's build and upload jobs live here.
- Pull requests into `preview` need passing tests, a build and a conventional-commit title. Claude reviews each one, and the `ollama-review` label asks for a second opinion.
- `versions.json` maps a plugin version to the oldest Obsidian version it supports. Obsidian reads it only for apps older than `minAppVersion`, so add an entry only when `minAppVersion` changes.

## Codex sessions

Sessions of OpenAI's Codex (the CLI, the IDE extension, or Claudian running Codex) appear on the board next to Claude's, with a **Codex** badge; once both kinds are on the board, Claude's cards get a **Claude** badge too. They work like Claude sessions: the live call, the inspector, replay and recaps.

- **Where:** Codex keeps a file per thread under `~/.codex/sessions/YYYY/MM/DD/` (or `$CODEX_HOME`), compressed to `.jsonl.zst` once the thread is no longer in use. Compressed threads are read too.
- **Which:** threads whose working folder is the vault (or a folder in it), or every thread with *show every project*. Thread names come from Codex's `session_index.jsonl`.
- **Sub-agents:** threads Codex starts for sub-agents appear as sub-agents of the thread that started them, named after their task.
- **What is shown:** commands as Bash, file changes as Edit or Write, MCP tools under their own names, the plan (`update_plan`) as a to-do list, and questions Codex asks as *Needs you*. A session counts as *Working* while Codex says its turn is open, since Codex writes a command only once it finishes. In a very long thread, read from its end, a turn that started more than about 64 MB earlier isn't seen. The context gauge uses the window Codex reports.
- **Settings:** *Show Codex sessions* (on by default when Codex's folder exists) and *Codex folder*.

## Credits

Inspired by [Agent Standup](https://github.com/Atoll92/agent-standup) (MIT) by DoubleGeste, a VS Code extension that shows Claude Code sessions as a live team call. This plugin is an independent rewrite for Obsidian. Reading Codex's session files follows Agent Standup's notes on their format. It uses none of Agent Standup's name, logo or character art, and is not affiliated with Agent Standup, Claudian or Anthropic.
