# Project Rail for Orca

English · [简体中文](README.zh-CN.md)

See which agent needs your input without opening every project. Project Rail puts your projects, workspaces, and bot chats in Orca’s right sidebar. Use **Ctrl Alt →** on Windows or **⌘ ⌥ →** on macOS to jump to a chat that needs attention. Use the left arrow with the same modifiers to go back.

- **Follow parallel work.** See unread replies, running tasks, and subagent activity across workspaces.
- **Recover a tab.** Use the clock beside a project to reopen one of its 30 most recently closed chats.
- **Check usage.** See token totals by chat, workspace, and project. Expand the overview for system load and today's usage.

## Install the preview

Requires Orca desktop 1.4.316 or later. Tested on macOS. Windows support is experimental from 0.1.1 and has not yet been verified on a Windows machine. Version 0.1.0 is macOS-only. No build step or third-party dependencies. This preview uses internal Orca interfaces that may change.

```sh
orca plugin install uigdwunm/orca-project-rail --json
```

Review the publisher, source, and permissions. If you trust the release, run the approval command Orca provides. Open **Project Rail** in the right sidebar. You can disable the workspace history command replacements in plugin settings.

The sidebar uses Simplified Chinese when Orca’s UI language is Chinese and English otherwise. Reload the panel if a language change hasn't taken effect. The plugin name and command titles are in English. Project and chat names stay as written.

**Access and privacy.** The Node.js worker runs with your user account's permissions. It reads local session information, native chat metadata on paired Orca servers, local Codex and DSH logs, and Orca’s local usage reports for Claude Code, Muse and OpenCode. Recently closed chat titles are stored locally. When the current response appears stalled, the plugin may test a TLS connection to `chatgpt.com:443`. See [Local data and network access](#local-data-and-network-access) before approving.

## Navigate chats

| Windows | macOS | Action |
| --- | --- | --- |
| Ctrl Alt → | ⌘ ⌥ → | Skip the current chat. Visit chats awaiting input first, then unread completed replies, then failed, interrupted or unconfirmed turns, then working chats. |
| Ctrl Alt ← | ⌘ ⌥ ← | Go back up to 20 visits, skipping tabs that have closed. |

The shortcuts replace Orca’s workspace history commands, including menu actions. Custom key bindings follow Orca settings. Chats in folded groups and discovered bot chats participate. Within each priority, the oldest state comes first. Missing times sort last. Ties follow sidebar order, wrapping from the current row. Unresolved chats can be selected again. With no candidate, the selection stays put.

If a chat’s directly dispatched tasks are still running after a reply, the forward shortcut treats the chat as working and preserves the reply’s read or unread status. Each shortcut checks local task assignments. For paired hosts, samples less than 10 seconds old identify independent tasks by host, workspace and session without sharing the parent title. Reusing a parent’s active task count also requires matching valid turn start times. Otherwise they use Orca’s native state. Shortcuts never request or wait for remote statistics.

Failed and interrupted turns appear in red. An unknown outcome appears in amber. These three outcomes share one priority and stay pinned even after you view them. Cancelled and superseded turns have gray icons, pin only while selected and are skipped by the forward shortcut. Hover over an icon to see the outcome.

After a successful shortcut or a click on a pinned chat, the rail temporarily expands the project and workspace and scrolls the project heading below the overview and pinned rows. If space is tight, the selected chat takes priority. Regular list clicks and background refreshes do not trigger this scroll. Back history lives in worker memory and resets on reload. Manual switches between samples or while the panel is hidden can be missed.

After cancellation or 1.7 seconds including queue time, the plugin stops issuing new navigation requests. Requests already sent to Orca can still complete. Orca may run its original command if the plugin fails or takes over two seconds.

### Multiple windows

When you select a chat, use a navigation shortcut or reopen a chat, Project Rail checks the local Orca window list. It looks for a detached tab group before checking workspace and project ownership. It can bring the owning window forward using `orca window focus` and checks the focused window again after navigation. It does not move tabs or open a new window. Closing a chat does not request window focus. If ownership is ambiguous or the target window has closed, refresh before retrying.

### Organize the sidebar

- Click a workspace name to switch to it. Use the arrow to fold a group. Drag the six-dot handle or focus it and press ↑ or ↓ to reorder projects or workspaces. Hidden items keep their positions.
- Each project initially shows three workspaces, and each workspace shows three chats. The current workspace, selected chat, running tasks, errors, unread replies, and chats awaiting input stay visible even beyond that limit. Use **Show more** to reveal the rest. Manual folds still apply.
- Chats sort by recent Orca activity, so a reply can move a chat up. Selected, running, waiting, unread and abnormal chats stick to the top or bottom as you scroll. Idle chats, including empty chats, stick only while selected. Each edge shows at most three rows within one third of the viewport. Hover for the full title and location.
- Expand a chat to see subagent names, status and available token counts. Hover for the type, model and start time when available. The rail reads native subagent status from `orca worktree ps`, excluding commands and workflows. Unverified activity is labeled **Unverified**. Codex rows combine status and usage by thread ID. A historical **Open** row may be idle. A dash means no usage record is available.
- Click a chat to activate its native tab. Use × or right-click **Close chat** to request closure. Orca’s confirmation still applies. For regular local and paired project chats, a complete snapshot up to six seconds old can replace the pre-close lookup when the tab ID identifies the session. Once Orca accepts the request, the row dims while verification runs in the background. Other chats remain usable. The panel warns if verification fails. Other native tabs keep their live checks before and after closing. Create new projects, workspaces, and chats through Orca.

Remote projects show their host name, initially the host ID until the background lookup finishes. Names are cached for a minute. Duplicate names include the ID. The rail checks `orca host list` for paired servers and fetches projects, workspaces, and open native chats in the background for servers outside the local workspace list’s coverage. The rail uses `workspace.open` with `workspace:write` on the current client. For paired workspaces, an ambiguous host and path match or a truncated list stops navigation. If the complete list has no match, the rail checks the local window’s host and workspace through the internal read-only `window.list` method, falling back to `orca window list` if needed. Workspace events trigger a live check of the last paired selection. Local shortcuts read current workspaces and chats and can reuse the project list for up to six seconds. When a local tab ID identifies the session, clicks and shortcuts can use a matching activation reply to confirm selection. After opening a different workspace, the rail still rechecks its restored layout. When needed, it broadcasts navigation through the internal `worktree.activate` method. The server and other clients may switch too. For paired hosts absent from the local list, the rail can reuse a complete snapshot up to six seconds old if the tab ID identifies the session. In the last selected workspace, tab activation and the window check run concurrently. If the window has moved, the rail opens the target workspace and activates the chat again. A cached selection requires a matching workspace, tab and session in the reply. Stale snapshots and opaque tab IDs use live queries. Workspace identity alone cannot confirm which chat is visible. For Bot Home chats, `orca bot chats open` uses `--focus` only on this computer. A paired server receives a background open request. Select the tab manually if it appears on this client. Other chat operations still use the owning server. Orca controls which windows receive navigation. A confirmed active tab does not guarantee foreground focus on this computer. An unavailable host is retried on subsequent polls. Its missing chats do not count as closed. Terminals and archived history are excluded. The overview and chat rows use separate host selections. See [Usage and response details](#usage-and-response-details).

### Layout and recovery

Manual order and folds sync across panels sharing a worker. New chats, shortcuts, pinned chat clicks, and restoration can temporarily expand groups in the current panel. Manual changes override those temporary reveals. Reloading clears temporary reveals, expanded lists, and subagent expansion.

A partial workspace list preserves missing items. If storage reads are slow, you can use the default layout immediately. When the saved layout arrives, the worker reapplies valid changes. Persistent storage errors produce a warning and automatic retries. Quitting before a save succeeds can lose unsaved changes.

The first upgrade migrates `layout` to `layoutV2` and retains the old key for rollback. A newer or unreadable layout is preserved. In that case changes last only for the current session.

### Recently closed chats

Click the clock in a project header and choose a chat to restore it in its original workspace. Press Escape, click ×, or click outside the dialog to dismiss it. Bots share a separate list of 30 recent chats. Reduced-motion settings suppress the closing animation.

The rail compares valid snapshots while visible. Missing tab data or a failed bot lookup delays closure detection for that workspace. A failed save still allows in-memory tracking. Reopening a chat removes it from history. Entries for unavailable workspaces stay hidden. Closures before tracking began or between observations may be missed.

### Unassigned chats

Unassigned chats and Bots always appear first, in that order, even when empty. Each section folds independently. Chats started without a project appear in order of recent activity, without workspace headings. The rail recognizes Orca’s `thread-home` workspaces and keeps regular Home projects and the floating workspace separate. Switching and reopening use the original workspace.

### Bots

Bot workspaces are grouped under **Bots**. Project Rail matches the Bot Home name from `orca worktree ps` to a unique entry on the same host in `orca bot list`. It skips bots listed through other computers and reports missing or ambiguous matches. Background chat records remain keyed by Bot ID. The first successful lookup establishes a baseline. New background conversations can appear without an open tab. Background discovery uses `orca bot chats --bot <id> --json` and excludes Home, closed chats, and internal workers. The worker discards the last question and reply when parsing the CLI result. Events and the visible panel’s five-second poll drive discovery, with at most three bot requests running at once.

A shortcut uses already discovered rows without waiting for discovery. A new chat may take a refresh to appear. Live state takes precedence over recent events. After five minutes without confirmation, a background working or waiting state falls back to unread. After opening a bot chat, the plugin tries to restore the sidebar.

**Remove from rail** dismisses a background row without stopping the task. You can restore it from history. If the chat has since opened as a native tab, the dismissal is canceled.

## Usage and response details

With multiple hosts, use the selector above the overview to choose a computer. The default is this computer. Project Rail saves your choice locally and keeps it when you change chats or projects. Each chat, workspace, and project still gets its statistics from its own host.

For full metrics, run this version on both paired Orca desktops. The receiving worker uses Orca’s existing pairing to call the read-only `readRailMetrics` command. The overview requests system and daily totals only for the selected host. Separately, chat statistics include workspace and session IDs, an independent task flag, provider and model totals, subagent names, types, status, models, start times and usage, and response timing. The command excludes titles, message bodies, raw logs and paths. Only the source machine reads its logs. Local TLS probes do not measure a remote connection.

If remote plugin metrics are unavailable, the overview runs `orca diagnostics memory --environment <target> --json` and keeps only the host’s total and used memory. SSH-only targets require a paired Orca server for metrics. Missing values stay blank or show a dash. An unavailable selection stays selected and retries while the overview is visible.

Expand the overview to see CPU, memory use, and free disk space. Windows reports the drive containing your home folder. Memory pressure and thermal state are macOS-only. System metrics update about every 15 seconds. CPU needs two samples and changes color at 80% and 95%. Free disk space changes color below 10% and 5%. Thermal state comes from macOS, not a temperature sensor.

**Tokens today** combines linked Codex and DSH usage since local midnight with Orca’s daily totals for Claude Code, Muse and OpenCode on the selected host. These daily reports can include activity outside Orca. **Speed** is Codex output over the last 30 seconds divided by 30. Both refresh about every five seconds while the overview is visible. New Codex threads use database totals for today. Older threads use log deltas from midnight. Recent output uses incremental log reads. These numbers are estimates and may lag.

Hover over totals for a breakdown by provider and model. Project totals include listed workspaces. Threads count once per workspace, including attributable subagents and closed chats while their source records remain available. Model changes use the last known model per thread. Deleting records or correcting source data may lower totals. Missing data appears as a dash. Failed reads retain known totals and show a warning until recovery.

For Claude Code, Muse and OpenCode, the rail reads existing Orca usage reports when tracking is enabled. Chat, workspace and project totals include only sessions matched by ID. A missing report leaves the usage field blank (—). The rail never enables tracking or scans these tools’ logs.

When you switch tools in a chat, the rail includes earlier supported sessions linked by Orca’s `agent_session_past_conversations` table. Resuming a session counts it once. This applies to chat, workspace and project totals. Older Orca versions without this table use the current session links only.

For linked Codex chats on each host, the rail shows tool activity, recent output, response timing, and retries. TTFT means time to first token. Hover to inspect the last ten response times, median, P90, and retries over 30 minutes. Orange bars indicate at least five seconds. A retry within 15 seconds can show a retry number. The latest output or reasoning activity stays visible for up to ten seconds.

After 10 seconds without observed progress the row shows **Slow response**, then **Possibly stuck** at 30 seconds. Long reasoning or generation can cause gaps in logs. Tool execution, approval waits, and background monitoring pause these alerts. A completed reply can remain unread while background work runs. Independent dispatched tasks stay in their own workspaces and are excluded from forward navigation.

## Local data and network access

Open **Logs** to see the Orca and plugin versions and the latest local results for workspaces, chats, live tabs, saved tabs, window lookup and token usage. A check stays marked **Not checked** until it runs. Successful SQLite and CLI fallbacks appear only in the log. Hover over a sidebar warning for details. Warnings clear after recovery.

Reopen **Logs** after reproducing a problem. **Copy logs** copies the latest snapshot for manual sharing. The worker keeps the last 120 diagnostic entries in memory until reload. They include timestamps, operation names, timings, match results, runtime and pairing store mode. They exclude chat text, host names, identifiers, paths and credentials. The plugin does not upload them. On Windows with Bun, paired calls try the in-process environment store used by the Orca CLI before the first remote RuntimeClient request.

- The worker reads project lists, workspace snapshots, and plugin lists through the public `orca repo list`, `orca worktree ps`, and `orca plugin list` commands with `--environment <target> --json` for local and paired hosts. After switching to a local Bot chat, the worker uses `orca plugin open` with `--panel rail --environment local` to restore the sidebar panel. It still uses Orca’s bundled RuntimeClient for navigation and remote metrics commands. For paired tab activation only, Project Rail advertises the native chat formats supported by Orca’s agent reader. Diagnostics compare the returned tab, workspace and session to the requested target when available. They include recognized error codes and reasons. A matching server reply does not confirm the visible chat on the client. It sorts using native activity timestamps without extra message lookups. Visible panels merge events over 120 ms and poll roughly every five seconds.
- Open chats come from `orca agent list --json` on each host. For local chats, the worker matches workspace and session IDs against the live tabs and selection from Orca’s internal read-only `session.tabs.listAll` method. The rail also includes open local native chats missing from the CLI list, including empty chats, when the tab ID uniquely identifies the session. If live data is unavailable, it reads tab IDs from `agent-session-domain.db` and uses `orca-profile-index.json` to locate the active profile’s `profiles/<id>/profile-state.db`. It reads the selected tab group and tab IDs from the local workspace layout. When a completed or monitored chat lacks an unread flag from `orca worktree ps`, the worker can read local acknowledgement timestamps from `ui.acknowledgedAgentsByPaneKey` in the same database. Orca normally suppresses unread flags while a chat is working. For local chats still working in monitoring mode, the rail also checks whether the main reply finished after the last acknowledgement. Remote chats never use local timestamps. If read status is unavailable, the rail shows a warning and suppresses the unread indicator. A confirmed selection takes precedence for two seconds only when using saved layouts. After opening a workspace the rail checks the selection again without that override. If a local activation reply still shows another tab but confirms the target belongs to the requested session, the rail can reselect it once after the workspace opens. If the reply still lags, the rail verifies the live workspace, tab and session without further activation requests. If you click other chats during a switch, only your last choice follows the current switch. Native switches may appear on a later refresh. With multiple windows, the rail uses the client’s focused workspace and selected tab in a detached group for paired chats. It falls back to the remembered selection when the corresponding window or tab information is missing. Empty paired chats may be missing until the CLI lists them.
- It uses SQLite in read-only mode (system SQLite on macOS, the worker’s built-in SQLite on Windows) for Orca’s `agent-session-domain.db` and `orchestration.db`, and Codex’s `~/.codex/state_5.sqlite` and `logs_2.sqlite`. It reads local JSONL logs and compressed DSH v3/v4 session logs under `~/.dsh/sessions`. DSH scans normally run at most once per 30 seconds. Response sampling starts with up to 2 MiB per thread and then reads appended bytes.
- Private plugin storage holds overview visibility, the selected host ID and name, layout, recent chat identifiers, full titles and closure times, and known and pending bot chat IDs. Usage totals stay in memory. Legacy `tokenUsage` and `tokenError` keys are left untouched.
- With the overview visible, a linked local Codex chat using the OpenAI or custom provider can trigger a DNS lookup and TLS handshake to `chatgpt.com:443` after at least ten seconds without progress. Only the current chat qualifies. Probes are at least ten seconds apart and time out after four seconds. The probe sends no HTTP request, credentials, or chat content. A custom endpoint or proxy may use a different route. Remote navigation also connects to paired Orca servers through RuntimeClient.

## Local development

The commands below use a POSIX shell such as Git Bash. Orca may reject a repository root containing skill symlinks. Copy the runtime files to a clean development directory after each change.

```sh
mkdir -p .orca/dev/panel .orca/dev/media
cp orca-plugin.json icon.png worker.mjs runtime.mjs snapshot.mjs chat-actions.mjs chat-tabs.mjs window-navigation.mjs paired.mjs paired-chat.mjs metrics.mjs platform.mjs layout.mjs layout-storage.mjs storage-writer.mjs bot-chats.mjs dsh.mjs overview.mjs network.mjs recent.mjs response.mjs usage.mjs .orca/dev/
cp panel/index.html panel/i18n.js panel/layout-sync.js .orca/dev/panel/
cp media/*.png .orca/dev/media/
orca plugin dev load .orca/dev --json
```

Review the approval request on first load or after command changes. Open the panel with `orca plugin open local.project-rail --panel rail`. Remove the development folder with `orca plugin dev unload .orca/dev --json`.

Use Node.js 24 or later to run `node --test` for the isolated suite and `orca plugin check . --json` for manifest validation. Verify HTML rendering in Orca. Use a separate plugin ID and folder for layout tests to protect everyday preferences.

## License

[MIT License](./LICENSE) © 2026 uigdwunm
