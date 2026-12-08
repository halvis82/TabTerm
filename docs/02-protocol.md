# 02 — Wire Protocol

Transport: WebSocket over `127.0.0.1`. Two roles, `control` and `data`. See `01-architecture.md`
for why they are separate.

Protocol version is an integer. The daemon accepts exactly the versions it knows and closes with a
readable error otherwise. Never negotiate silently to a degraded mode.

---

## 1. Framing

The first byte of every WebSocket frame is the frame type.

| Byte | Type | Payload |
|---|---|---|
| `0x00` | Control | UTF-8 JSON |
| `0x01` | Output | `u32 streamId` (BE) + raw PTY bytes |
| `0x02` | Input | `u32 streamId` (BE) + raw bytes to write to the PTY |
| `0x03` | Ack | `u32 streamId` + `u32 bytesConsumed` |

Terminal bytes are never JSON-encoded or base64-encoded. Base64 would inflate high-throughput
output by a third for no benefit, and JSON escaping of arbitrary bytes is a correctness trap.

`streamId` is scoped to the connection, assigned by the daemon at attach time. It is not the
session ID. A page with three panes uses one connection and three stream IDs.

---

## 2. Authentication handshake

```
client → daemon   0x00 {"t":"auth","v":1,"role":"data","token":"<hex>","clientId":"<uuid>"}
daemon → client   0x00 {"t":"auth-ok","serverVersion":"...","sessionCount":n}
```

Rules, all enforced:

1. The auth frame must arrive within **2000 ms** of connection open, or the daemon closes with 1008.
2. No other frame is processed before `auth-ok`. Anything else closes the connection immediately.
3. Token comparison is constant-time.
4. On failure the daemon closes with 1008 and applies increasing backoff per source.
5. `clientId` is a stable per-Chrome-profile UUID. It identifies a *client*, not a session, and is
   how mirrored views and multi-profile attachment are tracked.
6. Origin is checked and logged, but **is not a security boundary**. Any local process can forge it.
   See `05-security.md`.

---

## 3. Control messages, client to daemon

| Message | Fields | Notes |
|---|---|---|
| `auth` | `v`, `role`, `token`, `clientId` | Must be first |
| `create-session` | `cwd?`, `command?`, `env?`, `cols`, `rows`, `projectId?` | `command` is `string[]` argv, never a shell string |
| `attach` | `sessionId` or `workspaceId`, `cols`, `rows` | Returns snapshot |
| `detach` | `sessionId` | Explicit. Connection close implies detach for all its streams |
| `resize` | `sessionId`, `cols`, `rows` | Daemon applies min across attached clients |
| `request-scrollback` | `sessionId`, `beforeSeq`, `maxLines` | Paged, never wholesale |
| `kill-session` | `sessionId`, `signal?` | Escalates per `04-session-lifecycle.md` |
| `get-attention` | `recheck?` | What the daemon's live checks found. `recheck` runs them first |
| `attention-fixture` | `concerns[]` | Honored by a test daemon only |
| `split-template` | `workspaceId`, `paneId`, `panes`, `direction`, `shape?`, `layout?`, `cols`, `rows` | A template's panes beside an existing pane, in its directory. See `14-command-menu.md` |
| `set-pin` | `sessionId` or `workspaceId`, `pinned` | Pinned is never reaped. Written to the database, so a restart adopts the session back pinned. Sent by **Keep alive** on a pane's menu and on a session card |
| `set-persistence` | `sessionId`, `policyId` | |
| `create-workspace` | `layout`, `chromeTabId?`, `chromeGroupId?` | |
| `update-layout` | `workspaceId`, `layout` | Transactional, validated |
| `merge-session` | `sessionId`, `workspaceId`, `targetPaneId`, `direction`, `replace?`, `keepDisplaced?` | `replace` takes the pane over instead of splitting it. The session it replaces is ended, unless `keepDisplaced`, which gives it a workspace of its own so it keeps running in the background |
| `reopen-pane` | `workspaceId`, `sessionId`, `targetPaneId?` | Puts back a pane closed within the last five minutes |
| `detach-pane` | `workspaceId`, `paneId` | Returns a URL for the new tab |
| `list-sessions` / `list-workspaces` / `list-projects` | filters | |
| `search-history` | `query`, `scope`, `page`, `pageSize` | Paged, always |
| `save-item` / `delete-item` | | Notes and saved commands |
| `open-workspace-template` | `templateId`, `overrides?` | |
| `subscribe` | `topics[]` | Control connection only |
| `get-notify-policy` / `set-notify-policy` | `policy{}` | Partial. Threshold clamped to 5s..10m |
| `get-agent-hooks` / `set-agent-hooks` | `enabled` | Writes agent CLI settings. See `09-agent-integration.md` |
| `clear-scrollback` | `sessionId` | Drops every stored copy, not just the screen |
| `find-dropped` | `sessionId`, `requestId?`, `names[]` | Resolve up to eight dropped names to original paths. A file includes its size and a directory omits it |
| `list-live-sessions` | | Sessions that have run something, with a preview of their screen |
| `complete-path` | `partial` | Directory completion. The daemon reads the filesystem; a page cannot |
| `choose-folder` | `from` | Command Shift G in a folder box: the macOS Choose a Folder window at `from`. Answered with `folder-chosen` (`from`, `path` or `null` when cancelled) |
| `check-folder` | `path`, `checkId?` | Is that folder there? Same reason as above: only the daemon can look. `checkId` names the question |
| `create-folder` | `path`, `checkId?` | Make it, then answer as `check-folder` would |
| `get-scrollback-budget` / `set-scrollback-budget` | `bytes` | Clamped to 1 MB..50 MB |
| `tabs-open` | `workspaceIds[]`, `reporterIncarnation?`, `generation?` | Which workspaces Chrome still has a tab for. The daemon cannot see Chrome and a dropped socket is not a closed tab. See `04-session-lifecycle.md` §4 |
| `list-resumable` | `cwd?`, `limit?` | Agent conversations that could be picked up. Both stores, filtered to what would work |
| `resume-agent` | `sessionId`, `cwd`, `cols`, `rows`, `agent?` | `agent` decides the argv: Claude takes a flag, Codex a subcommand. See `09-agent-integration.md` |
| `run-at-prompt` | `sessionId`, `command` | Runs a command TabTerm chose, setting aside what is typed at the prompt. See `08-shell-integration.md` |
| `insert-marker` | `sessionId`, `label`, `color?` | A landmark, printed as output so it survives a reload |
| `set-pane-label` | `workspaceId`, `paneId`, `label`, `color?` | Names the session. Empty label removes it |
| `detach-pane-to-tab` | `workspaceId`, `paneId` | The pane leaves; the answer carries the workspace it went to |
| `detach-session-to-tab` | `sessionId` | The same move asked from outside the tab, where only the session is known. See `06-chrome-integration.md` |

---


**Why `tabs-open` is numbered.** The reporter is asynchronous from end to end: it awaits startup,
awaits the tab query, awaits two storage writes, and then calls a sender that retries for about
eight seconds. It is triggered from tab removal, creation, url change, replacement, browser
startup, extension install and a poll alarm, so two runs overlap routinely and can arrive in the
opposite order to the snapshots they describe.

An older snapshot replacing a newer one is not merely stale. When the older one is the empty list,
it is an authorisation to end a terminal whose tab is open.

`generation` counts snapshots within one service-worker lifetime, taken at the moment the browser
is asked rather than when the report is sent. `reporterIncarnation` names that lifetime, so a
worker that has been replaced and counts from one again is not mistaken for a very stale report.
The daemon keeps the newest pair per reporter and ignores anything older from the same lifetime.

The worker also serialises its reports, which removes the race at its source. The numbering stays
because a send outlives its own turn: it retries for eight seconds while newer snapshots are taken.
Both fields are optional, so an older extension still reports and is simply not ordered.

## 4. Control messages, daemon to client

| Message | Fields | Trigger |
|---|---|---|
| `auth-ok` / `auth-fail` | | Handshake |
| `session-created` | `sessionId`, `streamId`, `pid` | |
| `snapshot` | `sessionId`, `streamId`, `seq`, `cols`, `rows`, `screen`, `scrollback`, `cursor`, `altScreen`, `attrs` | Attach response. See §6 |
| `cwd` | `sessionId`, `cwd`, `gitRoot?` | OSC 7 |
| `title` | `sessionId`, `fields{}` | Structured fields, frontend formats. Never a raw string |
| `session-kept-alive` | `sessionId`, `keptAlive` | To every connection, after `set-pin`, before the `live-sessions` that follows it |
| `process-state` | `sessionId`, `state`, `foreground?` | |
| `command-start` | `sessionId`, `commandId`, `command`, `cwd`, `startedAt` | OSC 133 |
| `command-end` | `sessionId`, `commandId`, `exitCode`, `completedAt`, `interrupted` | OSC 133 |
| `agent-state` | `sessionId`, `state`, `detail?`, `turnStartedAt?`, `lastTurnMs?`, `lastTurnEndedAt?`, `agentSessionId?` | Hook bridge, see `09-agent-integration.md`. `turnStartedAt` is when the person asked, absent between turns and absent for a turn whose prompt was never seen. Completed turn values come from the daemon. Reattach sends the same timing fields |
| `session-exited` | `sessionId`, `exitCode`, `signal?` | |
| `workspace-ended` | `workspaceId` | Sent to control connections after the last pane was deliberately ended. The browser closes only that workspace's tab |
| `session-detached` | `sessionId`, `remainingClients` | |
| `session-expiring` | `sessionId`, `expiresAt`, `reason` | **Reserved. Nothing sends it.** See `04-session-lifecycle.md` |
| `session-expired` | `sessionId` | |
| `workspace-updated` | `workspaceId`, `layout` | Another client changed it |
| `server-detected` | `sessionId`, `port`, `proto` | |
| `notify` | `priority`, `title`, `body`, `target{}`, `suppressIfVisible?` | Control connection only |
| `notify-policy` | `policy{}` | After a get or a set |
| `agent-hooks` | `status{}` | `installed`, per-target detail, `lastEventAt?` |
| `scrollback-budget` | `bytes` | After a get or a set |
| `attention` | `concerns[]` | To every connection whenever the live checks change their answer, and in reply to `get-attention`. See `05-security.md` |
| `live-sessions` | `sessions[]` | Each with `attached`, `busy`, `keptAlive?` and a `preview`. See §4.1 |
| `path-completion` | `partial`, `completed`, `matches[]` | `partial` is echoed so a stale answer can be dropped |
| `dropped-found` | `sessionId`, `requestId?`, `found[]` | One lookup result. Entries contain the names and original paths the companion resolved in request order |
| `folder-checked` | `path`, `exists`, `isFile?`, `error?`, `checkId?` | `path` and `checkId` are both echoed. A folder that is not there is an answer, not an error |
| `resumable-sessions` | `sessions[]` | Each with `agent`, `cwd`, `modifiedAt` and a `summary?`. Never contains one that would fail |
| `pane-detached` | `workspaceId`, `newWorkspaceId` | The tab opens the new workspace beside itself |
| `session-detached-to-tab` | `sessionId`, `fromWorkspaceId`, `newWorkspaceId` | Answered to the tab that asked, which is not the tab it left. `fromWorkspaceId` is where the new tab goes beside |
| `error` | `code`, `message`, `context?` | Never a bare string |

`auth-ok` advertises `dropPathLookup: true` when `find-dropped` is a path-only lookup and
echoes `requestId` in its single reply. The extension uses that field to associate a reply with
its drop. Older companions omit the capability, so the extension stages supplied paths directly
and shows Finder's copy-path shortcut for file metadata drops.

### 4.1 Which sessions are live

`live-sessions` is not every session the daemon holds. A session appears once a command has run
in it, and stays for as long as it is alive, including after that command finishes. A session
started with an explicit command is included from the moment it exists, since the command is the
reason it was spawned and may still be running.

A shell that has printed a prompt and nothing else is deliberately absent. It is a session in the
daemon's bookkeeping and an empty tab to the person who opened it, and including those makes the
list read as terminals they do not recognize.

`attached` means a client connection is reading the session, which is not quite the same as a tab
being on screen. A client showing a session should filter its own out of the list before
presenting it, because the daemon serves one list to every connection and cannot tell which tab
is asking.

---


**Why `folder-checked` echoes an id and not only the path.** The path alone cannot tell two
questions apart, and two questions about one path is an ordinary thing to produce: type a path,
change it, type the same path again. Both answers then match the box, and the older one arriving
last replaces a current reading of the disk with a stale one, which sticks. The line under the box
says a folder is missing when it is there and offers to create it.

The asker names each question and ignores answers to any question but the current one. The daemon
echoes what it was given and has no opinion, because only the asker knows which question it still
cares about. The field is optional in both directions: an answer carrying no id is believed, so a
daemon that does not echo one leaves the box working rather than permanently blank.

This is the same defect, and the same fix, as the request ids on the PTY host protocol.

## 5. Flow control

Terminal output is the only high-volume traffic and the only thing that can kill a tab.

**Credit window per stream.** The daemon may have at most `WINDOW` bytes outstanding and unacked
per stream. The client sends `0x03 Ack` with `bytesConsumed` from the xterm.js write callback, which
fires after the data is actually parsed, not merely queued.

**Coalescing.** Output is accumulated for `COALESCE_MS` and flushed as one frame, capped at
`MAX_CHUNK`. This turns `cat bigfile` from tens of thousands of tiny frames into a manageable stream.

| Parameter | Value |
|---|---|
| `WINDOW` | 256 KiB |
| `COALESCE_MS` | 6 ms |
| `MAX_CHUNK` | 64 KiB |

Measured: the loopback socket sustains 1,783 MB/s while the VT parser sustains 50 MB/s. The socket
is not the constraint. The window exists to protect the frontend renderer, and `MAX_CHUNK` is set at
the point where parse throughput stops improving. See `11-performance.md`.

**The critical rule:** when a client's window is exhausted, the daemon stops *sending* to that
client. It never stops *reading* the PTY. Output continues into the VT state machine and scrollback.
When the client catches up, the daemon does not replay the backlog byte by byte. If the client fell
behind by more than one window, the daemon drops the intermediate stream and sends a fresh snapshot
instead. Terminals are idempotent on redraw; nobody needs to watch a 500 MB `cat` scroll past in
real time.

**Detached sessions** have no window and no sending. Draining and VT feeding continue unchanged.

---

## 6. The snapshot

The single most important message in the protocol. It answers "what does this screen look like right
now" so a fresh renderer can become identical to the one that was destroyed.

It must carry, at minimum:

- Grid dimensions
- Every cell: codepoint(s), foreground, background, and attribute flags (bold, dim, italic,
  underline and style, inverse, invisible, strikethrough)
- Cursor position, visibility, and shape
- Saved cursor state
- Alternate screen flag, and if active, the primary screen's preserved content
- Scroll region top and bottom
- Active character set and any pending mode state
- Bracketed paste, application cursor, and mouse reporting modes
- Scrollback, up to the requested cap
- The sequence number the live stream resumes from

Anything the chosen emulator library cannot round-trip is recorded in `07-terminal-fidelity.md` as a
known fidelity gap. the VT fidelity spike exists to find those before they surprise us.

Snapshot encoding is chosen in the VT fidelity spike against measured size and cost at 1k, 10k, and 50k scrollback
lines. It is not JSON if JSON proves too slow.

---

## 7. Ordering and idempotence

- Output frames for a given stream are strictly ordered. Control frames are ordered relative to each
  other but not relative to output, except that a `snapshot` establishes a sequence point.
- Every state-changing control message is idempotent. Re-sending `attach` after a reconnect is safe
  and returns a fresh snapshot.
- The daemon never sends a delta the client could have missed. On reconnect it re-sends current
  state. This is why the control connection can drop without consequence.

---

## 8. Errors

Every error carries a machine-readable `code`. The frontend never parses `message`: the code
chooses the sentence, and `message` is appended as the detail, because that is the half naming
the folder, the session, or the command.

**An error carries a `context`, and a client acts only on its own.** The daemon tells every
client when a workspace ends, since the tab that needs to hear it is not necessarily attached at
that moment. A page that ignored the context put "this terminal session expired" over every open
tab whenever any one workspace ended, including tabs whose own session was running.

**A message names the cause, not the category.** "could not launch the agent" cannot be acted on;
the reason underneath it usually names the command that was missing or the directory that was not
there.

**Nothing is reported as a bare number.** A pane showing an exit code and nothing else cannot
distinguish a missing program from a crash, so a command that fails to start says so in the
session's own output, the way a shell does.

**A field of the wrong type is ignored, never coerced.** The temptation is to run a bad value
through the same clamp as a good one and take whatever comes out. That is how a setting reset
itself: `set-background-timeout` carrying a string reached a clamp that returns null for anything
that is not a finite number, null means keep a session forever, and so the most permissive setting
in the product was what a malformed message quietly selected. A message the daemon cannot read is
logged and dropped, and the setting keeps the value the person chose.

**A bad frame does not take the tab with it.** Decoding and handling are both contained, and a
failure in either is reported rather than left to escape into an event handler, where it presents
as a tab that quietly stopped updating.

| Code | Meaning |
|---|---|
| `auth-required` | Frame received before `auth-ok` |
| `auth-failed` | Bad token |
| `version-unsupported` | Protocol version not accepted |
| `session-not-found` | Unknown or already reaped |
| `session-expired` | Known but reaped. Frontend shows the recovery page |
| `session-attached-elsewhere` | Merged into a workspace. See `04-session-lifecycle.md` §merge |
| `workspace-invalid-layout` | Rejected layout tree |
| `path-not-found` | Path action target does not exist |
| `not-trusted` | Project config requires an explicit trust grant |
| `rate-limited` | Auth backoff active |
| `internal` | Bug. Logged with context, never leaks a stack to the page |

---

## Who receives a broadcast

Two audiences, and confusing them is silent.

| Method | Reaches | For |
|---|---|---|
| `broadcast` | The control connection only | Things only the offscreen document can act on, such as a desktop notification |
| `broadcastAll` | Every authenticated connection | Shared state that terminal pages render |

Terminal pages connect with role `data`. Sending page state to the control role alone means the
one context that cannot draw anything receives the update and every context that can does not.
There is no error: the change simply never appears. A favorite edited in one tab stayed stale in
all of them, and a page asking for the memory mode never heard back at all.


## Companion update control

Authenticated clients may send `get-companion-update`, `check-companion-update`,
`install-companion-update` and `set-companion-updates` with boolean `automaticChecks` and
`automaticInstall`. The daemon broadcasts `companion-update` with installed/latest version,
phase, message, check timestamp, preferences and installation availability. Unknown messages
remain harmless to older daemons. No update URL or shell command is accepted from a client.

The local helper uses `update-health`, `prepare-companion-update` and
`finish-companion-update`. The response contains daemon version, durable-host availability,
host instance and session count. Preparation pauses new session creation for at most two minutes.
These messages require the same local authentication token as every other control operation.
See [companion updates](16-companion-updates.md).

## Remote access control

Authenticated clients may send `remote-get`, `remote-set` with optional boolean `enabled` and
string `relayUrl` and `relaySecret`, `remote-pair`, and `remote-device` with `deviceId` and one of
boolean `typing`, string `name` or `forget: true`. Each is answered with `remote-state`, which is
also sent to every client whenever it changes. It carries whether remote access is on, the relay
address, whether a secret is set, the connection status, how many devices are connected and the
trusted devices, with whether each gets notifications. It never carries the secret or any key.
`remote-pair` is also answered with `remote-pairing`: the link for a new device and when it
expires.

A remote browser never speaks this protocol. It reaches the daemon through the relay and speaks the
sealed protocol in `shared/src/remote.ts`, which offers listing, watching and typing only. See
[remote access](17-remote-access.md).
