# Changelog

All notable changes to the open-source edition are listed here. Versions of
PromptOps Desktop, the hosted edition, have their own release notes.

## Unreleased

### Added

- Browser tab: a progress bar while a page loads, and a "Proceed anyway"
  button when Chrome blocks a page for an untrusted certificate. It applies to
  that tab only.
- Automations: when an agent proposes one, you choose in the terminal whether
  to create it right away or to review it in the Automations panel.
- Token Slayer, a new built-in plugin (off by default): one switch per workspace
  that sends `/compact` to Claude Code and Codex at the end of a turn, when the
  context passes the threshold you set. It never writes over a draft.
- My Prompts: the history of the prompts you wrote to Claude Code and Codex, read
  from this computer, a scan that suggests the ones worth keeping, and
  translation into the 15 app languages. The scan runs through your own CLI and
  only when you start it.
- Chat view: a switch for auto mode, and agents left in chat come back in chat
  after a restart.
- Rename an agent with a double click on its name, in panes, tabs and sidebar.

### Changed

- Switching back to one of the last three sessions is immediate: its terminals
  stay alive in the background instead of being rebuilt.
- Terminals use the full width of their pane.
- Tabs layout: the agent name, status and actions are no longer repeated under
  the tab, and the chat has a single composer bar.
- Assets load small thumbnails, only for the files in view.
- Less GPU work while agents run: terminal output is drawn at a steady pace
  (your own typing stays immediate) and the status dots pulse in steps.
- The agent Chrome no longer keeps every tab painting in the background, the
  mirror is capped at about 30 frames per second, and deleting a session closes
  its browser tabs.

### Fixed

- Memory no longer grows for hours with the Browser tab open.
- Token history and app state are written off the main thread, so the interface
  no longer freezes for a moment while saving.
- Claude Code redraws no longer show half-drawn frames.
- macOS: clicking the Chrome icon opens your own Chrome, not the agent browser.
- Several agents with the same name keep their order.
- Sessions reattached after a restart no longer show lines broken at the wrong
  width.
- Linux: voice input works. The microphone permission is granted to the app's
  own pages, for audio only, and the AppImage ships the GStreamer plugins.
- Linux AppImage: programs started by the app, usage probes included, get your
  own `PATH` and Python environment.
- Linux with WebGL: the last typed character shows up right away.
- A browser panel you closed no longer reopens when you go back to its session.
- Narrow agent panes keep the agent name readable, and the actions menu opens
  above the startup overlay.

## 2.3.0 — 2026-12-18

### Added

- Browser per session: a Browser tab next to Editor and Brief mirrors a real
  Chrome with a dedicated agent profile. Pick an element on the page and send
  it to the agent. Agents drive it through the `promptops_browser_*` MCP tools
  and `promptops ctl browser`; a local URL opened from a terminal lands there.
- State restore after an update: open sessions, panes and layout are saved to
  a restore point before the installer runs and come back at the next start,
  with a notice for any session that could not be restored.
- Chat view for Claude Code agents: a native conversation in place of the
  terminal (messages, tool calls, permission prompts, interrupt), switchable
  per agent and on by default in Settings > Terminal.
- Automations built-in plugin: schedule a prompt on a session (daily,
  weekdays, weekly or every N minutes). Each run starts an agent, with a
  notification and a recap when it ends. Agents can propose one through the
  `promptops_automation_create` MCP tool; you confirm it in the panel.
- Agents Dashboard built-in plugin: every agent that waits for you in one
  place, with a Reply modal that shows the live terminal and a pill to jump
  back to the dashboard.
- Brief tab next to the editor: the provider instruction files, memories and
  context files of the project in one view.
- Context usage per terminal, conversation history search in the top bar and
  a list view with search in the Assets panel.
- Plugins: a detail drawer, HTML panel pages and the `sessions:questions`
  permission.
- Voice: the language is picked among the candidates you set, and a sentence
  that is not a command is dictated to the focused agent.
- KodinnCli as an agent provider: launch (`kodinn`), resume by session id
  (`kodinn --resume <id>`, discovered by probing `kodinn --sessions` in the
  session's folder) and auto-approve (`--dangerously-skip-permissions`). Model,
  provider and thinking level stay inside KodinnCli's own CLI; an isolated
  account profile maps to `KODINNCLI_HOME`. State degrades to PTY activity like
  the other hookless CLIs.
- Context management (off by default, in Settings): the main Claude
  session can keep `state.md` and `logbook.md` in
  `<workspace>/.promptops/sessions/<id>/`. Turn it on per workspace from the
  notebook icon in the session header; PromptOps offers to exclude the folder
  from git, approves writes to those two files only, and puts the state first
  in a provider handoff. `PROMPTOPS_SESSION_STATE=0` turns it off.
- Clean restart: starts a fresh conversation with the same provider, command
  and arguments from an editable handoff draft.

### Changed

- Icons move to the Lucide outline set; icon names saved earlier keep
  rendering. Accent colors are neutral and interactive rows are reachable
  from the keyboard.
- Bottom bar: usage chips, and one menu for language, shortcuts, support and
  updates.
- Eco Mode and Check with another provider are built-in plugins, off by
  default.
- Spawning an agent sends the prompt as soon as the input box is on screen.

### Fixed

- Auto-standby no longer parks a session while a background task is running.
- Large assets no longer freeze the app: uploads are written to disk in
  chunks.
- A project no longer falls out of its sidebar folder after a reload.
- Reopening a closed lead re-attaches its terminal instead of leaving it
  black.
- The pane order stays the same across restarts.
- Windows: the webview is hidden while the window is minimized and idle
  animations pause, which lowers CPU and GPU use. Claude Code installs with
  the native installer first and `~\.local\bin` is on the terminal PATH.
- Linux: the lighter graphics fallbacks follow the operating system reported
  by the native side.
- Changing the folder of an existing session now applies on the next spawn or
  wake and is no longer written back to the old path on exit.
- The "context is heavy" notice starts its 15-minute cooldown when it is
  shown, so a session that was off screen still gets it.
- Tooltips on agents in the sidebar open beside the row, and long tooltips are
  cut at eight lines.

### Security

- Updated vite, dompurify, terser, css-what, semver and cookie to the patched
  versions, and refreshed the Rust and web dependency groups.

## 2.2.1 — 2026-11-01

### Added

- Worktrees in the Git Explorer: a "Worktree" button next to the branch
  lists every worktree of the repo with its number of changed files, opens
  one in the explorer, creates (new or existing branch), removes (with a
  force confirmation when dirty) and prunes stale ones.
- Voice onboarding for macOS, Windows and Linux: per-OS microphone steps, a
  button to the OS microphone settings (not on Linux) and a microphone test.
  The wizard and the voice widget show Alt+M (⌥M on macOS).
- Kora CLI as an agent provider: launch (`kora`), resume by session id
  (`kora --resume <id>`, discovered by probing `kora sessions --json`) and
  auto-approve (`-y`). Model, provider and effort stay inside Kora's own
  CLI; state degrades to PTY activity like the other hookless CLIs.

### Fixed

- Session assets reach agents working in a git worktree: prompts, terminal
  paste and attachments now give local agents the absolute path, since
  `.promptops-assets/` is gitignored and missing from worktree checkouts.
  Remote sessions (`cmd://`, `ssh://`) keep the relative path.
- "Open in a dedicated window" creates a top-level window, so on macOS it
  can be moved to another desktop (Space).

## 2.2.4 — 2026-11-05

### Added

- Each agent can work in its own git worktree: a pine button on the agent card
  in the right sidebar picks an existing worktree or creates one. Claude Code
  sessions keep their conversation (`/cd`); other providers restart in the new
  folder with a handoff prompt. In a folder holding several repositories each
  worktree shows folder and branch.
- A starting worktree can be chosen next to the microphone when spawning an
  agent, and is remembered per workspace.
- Import a folder of projects: dropping it or choosing it in New session
  creates a sidebar folder with one workspace per repository.
- Agents, Ports and Editor tabs above the terminals replace the layout switch.
  Agent tabs wrap so they all stay visible.

### Changed

- The Auto Approve plugin is off by default; while off it also stops flags
  that were already armed.
- New git worktrees receive the gitignored files listed in `.worktreeinclude`.
- Git ignore lookups are faster on large repositories.

### Fixed

- Windows builds with the terminal host close `promptops-termd` before the
  installer overwrites it.

## 2.1.7 — 2026-10-24

First public release of the source. From here the open-source edition uses
the same version numbers as PromptOps Desktop; each edition keeps its own
list of changes.

### Added

- Backup & restore in Settings: a passphrase-encrypted file (Argon2id and
  AES-256-GCM) with all your local data, including saved connections and API
  keys, to move to another computer or recover lost data. Restore can replace
  or merge, and keeps a copy of the previous data.
- Stars on prompts (a personal bookmark with a Starred filter) and session
  categories, stored locally.
- Arabic is laid out right to left, and the page language follows the UI
  language. Dates are formatted in the UI language.
- More of the interface is translated: the Plugins page, Plugin Studio,
  plugin permissions, session screens, modals, menus and panels.
- A **Question** issue template.

### Security

- Agent CLIs are never typed into your shells: provider commands, key paths
  and hosts are no longer pasted into terminals or Git Setup shells, and Git,
  terminal and editor commands are started without re-parsed command lines.
- Usage limits are read from a provider CLI only when you ask (Refresh in the
  Usage panel) or from a session of that CLI you already started; opening a
  session no longer launches one.
- PromptOps no longer writes into your repository when a session opens: the
  project context snapshot lives in the app data folder, and Claude Code
  hooks are passed with `--settings` instead of `.claude/settings.local.json`
  (except for older Claude Code versions and WSL).
- Agent profiles, recent workspaces and the last active session name moved
  into the encrypted store; the PromptOps CLI API key is kept there too and
  cannot be read through `ctl.json`.
- A damaged data file is set aside instead of overwritten, a file from a
  newer version or a second running copy opens read-only, and the app tells
  you.
- Plugins: IPv6 addresses that hide an internal IPv4 address are refused,
  `tasks:write` is enforced, `agents:propose` is no longer accepted, plugin
  text is stripped of control characters, and Tauri's own shell and dialog
  scripts no longer run in the plugin host page.
- The control plane refuses callers that are not a live session or
  sub-agent, and checks the model and effort of spawned agents.
- App windows cannot navigate to remote sites, links open without `cmd.exe`
  on Windows, remote files that can run code are not opened automatically,
  and the code editor writes only inside the real workspace.
- The database explorer enforces read-only mode and keeps connection URIs
  out of the process list; database passwords stay out of browser storage;
  passwords in `.env` URLs are masked before the dev links scan sends them to
  your AI provider.
- Voice input uses only keys saved in the app and verifies downloaded
  Whisper models. Recordings and prompts for headless AI runs go through a
  private temporary folder.
- The embeddings sidecar loads its library only from known places, never
  from the folder the app was started in.
- Vulnerable transitive dependencies were patched; the rest are documented
  in `docs/supply-chain.md`.

### Fixed

- Sessions: race-free create, restore and close; same-name sessions no
  longer share a record; a missing workspace folder no longer starts the
  session in your home folder; a parked session wakes up before a sub-agent
  is added or a library prompt is sent to it; a spawned prompt is counted
  once and sent with a single Enter.
- Headless AI features (commit messages, smart context, database AI) share
  one provider pipeline with the right flags for Grok and Copilot, run off
  the main thread, and stop as a whole on cancel or timeout.
- Git: the last change is never dropped, renames are unstaged as a whole,
  worktree git folders are watched, and repository fsmonitor settings no
  longer slow down context snapshots.
- Terminals end without zombie or orphan processes, also when the app is
  killed.
- Hooks: user configs are backed up and restored around hook installs, and
  System cleanup also removes the hooks PromptOps installed.
- Claude Code transcripts of managed accounts are found, and only Claude Code
  sub-agents are told they run in Claude Code.
- Trash works without Finder automation on macOS.
- The SSH panel works with the desktop commands, with deadlines on every
  step.
- Text that claimed savings, privacy or saves that the app does not provide
  was corrected, and the AI Agent Evals page says what it measures.
- Many smaller fixes for stale panel data, stuck polls, contrast in both
  themes, keyboard and screen reader access, and unhandled errors.

## 0.1.0 (pre-release)

First release of the open-source edition.

- Runs entirely on your computer: no account, no sign-in, no server. Every
  request the interface makes is answered on the device.
- Session Vault: sessions, prompts, notes, settings, saved SSH and database
  connections and terminal history are encrypted with AES-256-GCM, with the
  key in the OS keychain.
- Agents that run agents through a built-in MCP server, sub-agents with their
  own provider and model, Floor Plan, prompt library, plugins you build on
  your computer, voice input on the device.
- Features that need a server (Teams, sync, mobile app, organizations,
  community) are part of PromptOps Desktop and show a lock here.
- The local hook and control servers only accept requests that carry the
  token of the running app.
- After a restart the app opens the session you were working in.
- A strict Content Security Policy, fonts bundled with the app and no
  inline scripts.
