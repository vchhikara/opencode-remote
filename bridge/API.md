# Bridge WebSocket API

Protocol reference for `bridge/main.js`. The bridge exposes one WebSocket endpoint (`ws://<host>:<port>/ws`, or `wss://` through an independently configured TLS reverse proxy) using a flat JSON frame on both directions:

```json
{ "eventType": "SOME_TYPE", "payload": { ... } }
```

`bridge/main.js`'s `switch` statement (inbound) and its `broadcast()`/`ws.send()` call sites (outbound) are the authoritative source of truth — this document is generated from reading that switch statement plus every `eventType:` string emitted in the file, cross-checked against the Kotlin DTOs in `android-application/app/src/main/java/com/opencode/remote/data/dto/DtoModels.kt`. Where the two disagreed, the bridge won; no such case exists as of this pass.

Until `CONNECT` succeeds, the only frame the bridge accepts is `CONNECT` itself — every other event type gets the socket closed (code `4001`).

## Inbound events (client → bridge)

### `CONNECT`
Authenticates the socket. Must be the first frame sent.

```json
{ "eventType": "CONNECT", "payload": { "deviceName": "string", "token": "string" } }
```

- `token` is either an issued per-device token, or an unexpired and unspent startup pairing secret (`BRIDGE_TOKEN`). One pairing during the first 120 seconds is permitted by default.
- On success: replies `CONNECTED`, then `WORKSPACE_LIST`, then pushes `GIT_STATUS`.
- On failure (unrecognized token): closes the socket with code `4001`; after ten failed attempts from one peer IP within 60 seconds, returns `4008` until the window expires. An unauthenticated socket is also closed after ten seconds.

### `FETCH_WORKSPACES`
No payload. Replies with `WORKSPACE_LIST`.

### `FETCH_RUNTIME_STATE`
No payload. Authenticated clients receive a `RUNTIME_STATE` object containing `workspace`, `sessionId`, current tasks, pending diffs, in-memory permission/question requests and the active PTY ID. The Android client requests this immediately after a successful handshake. It is **not** a durable event journal or replay of terminal output.

### `RELEASE_CONTROL`
Releases the modifying-device lease if owned by the requesting device and no prompt is running. Replies `CONTROL_RELEASED`; otherwise `ERROR`. A single device may mutate the globally scoped workspace/session/PTY at a time. Other paired devices may still read state.

### `OPEN_WORKSPACE`
Switches the active workspace and restarts `opencode serve` bound to it if already running.

```json
{ "eventType": "OPEN_WORKSPACE", "payload": "/absolute/path" }
```
`payload` is a bare string path, must resolve inside `WORKSPACE_ROOT`. Replies `WORKSPACE_OPENED` or `ERROR`; broadcasts `WORKSPACE_LIST` to all clients on success.

### `ADD_WORKSPACE`
Registers a directory in the workspace list without switching to it.

```json
{ "eventType": "ADD_WORKSPACE", "payload": "/absolute/path" }
```
Same path-confinement rule as `OPEN_WORKSPACE`. Replies with `ERROR` on failure; broadcasts `WORKSPACE_LIST` on success.

### `FETCH_FILE_TREE`
Legacy no-payload requests receive a bare `FILE_TREE` node. Correlated clients send `{"requestId":"uuid"}` and receive `{"requestId":"uuid","tree":{...}}`. The Android client rejects stale request IDs and clears the file tree when the workspace changes. Files are enumerated to a maximum depth of 24, a maximum of 10,000 entries and an 8 MiB JSON response. A limit violation returns `ERROR` with `operation: FETCH_FILE_TREE`.

### `FETCH_FILE`
Legacy payloads are bare relative or absolute paths and receive bare-string `FILE_CONTENT` responses:
```json
{ "eventType": "FETCH_FILE", "payload": "src/main.kt" }
```
New clients supply request identities:
```json
{ "eventType": "FETCH_FILE", "payload": { "path": "src/main.kt", "requestId": "client-generated-id" } }
```
New replies use `{ "path", "requestId", "content" }`. Errors use `{ "message", "operation": "FETCH_FILE", "requestId" }`. The client ignores stale responses. All paths are canonicalized and escaping symlinks rejected. The legacy response format remains supported.

### `PROMPT`
Sends a prompt to the persistent `opencode serve` session.

```json
{ "eventType": "PROMPT", "payload": "prompt text" }
```
`payload` is a bare string. No direct reply frame — starts/reuses the session, streams `STREAM_TEXT_DELTA`/`STREAM_TOOL_CALL`/`STREAM_TOOL_RESULT` via the `/event` SSE relay, then pushes `CHAT_MESSAGE`, `FILE_DIFF` (per changed file), `TASK_UPDATED`/`TASK_REMOVED`, and `NOTIFY`.

### `ACCEPT_DIFF` / `REJECT_DIFF`
```json
{ "eventType": "ACCEPT_DIFF", "payload": "fileName" }
```
`payload` is a bare filename string. Both just clear the bridge's local `pendingDiffs` bookkeeping for that file. The Android client labels the REJECT action **Dismiss review** rather than Revert — neither calls back into opencode serve (there is no upstream per-hunk/partial-apply endpoint; see `ACCEPT_HUNK`/`REJECT_HUNK` below). No reply frame.

### `LIST_SESSIONS`
No payload. Replies `SESSION_LIST` (array) or `ERROR`.

### `SWITCH_SESSION`
```json
{ "eventType": "SWITCH_SESSION", "payload": "sessionId" }
```
Bare string session id. Replies `SESSION_SWITCHED` or `ERROR`.

### `NEW_SESSION`
```json
{ "eventType": "NEW_SESSION", "payload": { "title": "optional string" } }
```
Replies `SESSION_SWITCHED` or `ERROR`.

### `FORK_SESSION`
```json
{ "eventType": "FORK_SESSION", "payload": "sourceSessionId" }
```
Bare string session id to fork from. Replies `SESSION_SWITCHED` (with the new forked session's id) or `ERROR`.

### `FETCH_ALL_SESSIONS`
```json
{ "eventType": "FETCH_ALL_SESSIONS", "payload": { "limit": 50, "cursor": "opaque string, optional" } }
```
Global, cross-workspace session list — read directly from OpenCode's own on-disk session database (`~/.local/share/opencode/opencode.db`), independent of `activeWorkspace` and of whether `opencode serve` is even running. `payload` is optional; both fields default (`limit` to 50, capped at 200). New clients include an optional `requestId` string, echoed in `ALL_SESSIONS_LIST` and `ERROR`, so delayed responses cannot overwrite newer results. See `adr/0002-global-cross-workspace-session-search.md`.

### `OPEN_SESSION_GLOBAL`
```json
{ "eventType": "OPEN_SESSION_GLOBAL", "payload": { "id": "sessionId", "worktree": "/absolute/path" } }
```
Opens a session found via `FETCH_ALL_SESSIONS`, which may belong to a workspace other than the currently-active one. Same path-confinement rule as `OPEN_WORKSPACE` (rejects a `worktree` outside `WORKSPACE_ROOT` or that doesn't exist). On success: switches `activeWorkspace` to `worktree`, registers it in the workspace list if new, restarts `opencode serve` bound there, and switches to the given session id — replies `SESSION_OPENED` and broadcasts `WORKSPACE_LIST`. Replies `ERROR` if the worktree is invalid or the session id isn't found once bound to it.

### `KILL_TASK`
```json
{ "eventType": "KILL_TASK", "payload": "taskId" }
```
Bare string task id. Requests a server-side abort and keeps the task active until both the abort request and prompt runner settle. A successful cancellation pushes a `CHAT_MESSAGE` ("Cancelled"), followed by `TASK_REMOVED` when the prompt runner exits. A failed abort sends `ERROR` with `operation: "KILL_TASK"` and leaves the task active until the prompt finishes normally.

### `LIST_DEVICES`
No payload. Replies `DEVICE_LIST` (never includes raw tokens).

### `ROTATE_TOKEN_PREPARE` and `ROTATE_TOKEN_ACK`
The authenticated controller sends `ROTATE_TOKEN_PREPARE` without payload. The bridge persists the staged verifier but keeps the previous token valid and replies `TOKEN_ROTATION_PREPARED` with a new `issuedToken` and `deviceId`. The client must durably store the replacement before sending `ROTATE_TOKEN_ACK`, which invalidates the old token and returns `TOKEN_ROTATION_COMMITTED`. Reconnecting with a staged replacement token after a crash confirms the rotation automatically.

### `ROTATE_TOKEN` (legacy)
No payload. Older clients may rotate in one step and receive `TOKEN_ROTATED`, immediately invalidating the old token. The bridge rejects this request with `ERROR` while a two-phase replacement is staged for the device; the staged rotation must be acknowledged or recovered by reconnecting first. This legacy path is not crash safe; updated Android clients use the two-phase protocol.

### `REVOKE_TOKEN`
```json
{ "eventType": "REVOKE_TOKEN", "payload": "deviceId" }
```
Bare string device id (not the token itself). Any authenticated paired device may invoke this even while another device owns the controller lease. Atomically removes all verifiers (including staged replacements) for that device, replies `TOKEN_REVOKED` and force-closes its open sockets (code `4001`). A persistence failure replies `ERROR` and preserves the old verifier.

### `FETCH_AUDIT_LOG`
No payload. Replies `AUDIT_LOG` with up to the last 200 entries.

### `PERMISSION_REPLY`
```json
{ "eventType": "PERMISSION_REPLY", "payload": { "permissionId": "string", "decision": "string" } }
```
Relayed to opencode serve (`POST /permission/{id}/reply`) and appended to the audit log. No reply frame.

### `QUESTION_REPLY`
```json
{ "eventType": "QUESTION_REPLY", "payload": { "questionId": "string", "answer": "string" } }
```
Relayed to opencode serve (`POST /question/{id}/reply`) and audit-logged. No reply frame.

### `QUESTION_REJECT`
```json
{ "eventType": "QUESTION_REJECT", "payload": { "questionId": "string" } }
```
Relayed to opencode serve (`POST /question/{id}/reject`). No reply frame. (Not currently in the documented Kotlin DTO set — bridge-only.)

### `ACCEPT_HUNK` / `REJECT_HUNK`
Accepted but **not implemented** — opencode serve has no per-hunk/partial-apply endpoint upstream (only whole-file diff endpoints exist). Logged and silently ignored.

### `TERMINAL`
```json
{ "eventType": "TERMINAL", "payload": "shell command" }
```
Bare string command. Spawns a PTY via opencode serve, streams output as `TERMINAL_OUTPUT`. Audit-logged. No direct reply frame.

### `TERMINAL_RESIZE`
```json
{ "eventType": "TERMINAL_RESIZE", "payload": { "cols": 80, "rows": 24, "ptyId": "optional string" } }
```
If `ptyId` is omitted, resizes the most recently started PTY. No reply frame.

### `GIT`
```json
{ "eventType": "GIT", "payload": "status --porcelain" }
```
Bare string of the git subcommand + args (parsed with quote-aware tokenization). Only these subcommands are allowed: `status, add, commit, push, pull, fetch, checkout, branch, stash, cherry-pick, diff, log, rev-parse` — anything else is rejected with a `TERMINAL_OUTPUT` error line. Audit-logged. Output streamed via `TERMINAL_OUTPUT`; refreshes and broadcasts `GIT_STATUS` on completion. No direct reply frame.

### Unknown event types
Any `eventType` not in the switch above (post-authentication) gets an `ERROR` reply: `{ "message": "Unknown eventType: <type>" }`.

## Outbound events (bridge → client)

### `CONNECTED`
```json
{ "sessionId": "token", "deviceId": "uuid", "deviceName": "string", "issuedToken": "token (only on first pairing)" }
```
Sent once per successful `CONNECT`.

### `RUNTIME_STATE`
Explicit snapshot reply to `FETCH_RUNTIME_STATE`, not an unsolicited frame to legacy clients.

### `CONTROL_RELEASED`
`{"deviceId":"uuid"}` acknowledgement of an idle controller-lease release.

### `TOKEN_ROTATED`
`{"deviceId":"uuid","issuedToken":"64-char hex"}`; the sensitive bearer is sent only to the requesting connection.

### `WORKSPACE_LIST`
Array of `{ "id": "path", "name": "basename", "path": "path" }`. Sent after connect, `FETCH_WORKSPACES`, and broadcast on `OPEN_WORKSPACE`/`ADD_WORKSPACE`.

### `WORKSPACE_OPENED`
```json
{ "path": "resolved path" }
```

### `FILE_TREE`
```json
{ "name": "string", "path": "string", "isDirectory": true, "children": [ ... ] }
```
Recursive tree of the active workspace (dotfiles and `node_modules` excluded).

### `FILE_CONTENT`
Bare string — the requested file's raw content.

### `CHAT_MESSAGE`
```json
{ "id": "string", "text": "string", "isUser": false, "actionDescription": "string", "hasDetails": false }
```
Pushed for assistant responses and errors during a `PROMPT`. The bridge never echoes the user's own message back — the client appends that locally.

### `STREAM_TEXT_DELTA`
```json
{ "sessionId": "string|null", "text": "string" }
```
Incremental assistant text, relayed from opencode serve's `/event` SSE feed (`message.part.delta`).

### `STREAM_TOOL_CALL`
```json
{ "sessionId": "string|null", "tool": "string", "input": { } }
```
Emitted when a tool part's state is `pending` or `running`.

### `STREAM_TOOL_RESULT`
```json
{ "sessionId": "string|null", "tool": "string", "output": "string or error object" }
```
Emitted when a tool part's state is `completed` or `error`.

### `PERMISSION_REQUEST`
```json
{ "permissionId": "string", "sessionId": "string|null", "tool": "string|null", "input": { } }
```
Relayed from opencode serve's `permission.asked`/`permission.v2.asked` SSE events. Also triggers a `NOTIFY` frame.

### `QUESTION_REQUEST`
```json
{ "questionId": "string", "sessionId": "string|null", "text": "string|null", "options": ["string"] | null }
```
Relayed from `question.asked`/`question.v2.asked` SSE events.

### `TERMINAL_OUTPUT`
Bare string — one line/chunk of PTY or git command output (also used for `$ git ...` echo lines and error lines).

### `TASK_UPDATED`
```json
{ "id": "string", "name": "string", "port": "number|null", "status": "string" }
```

### `TASK_REMOVED`
Bare string — the removed task's id.

### `GIT_STATUS`
```json
{
  "branch": "string",
  "modifiedFiles": ["string"],
  "addedFiles": ["string"],
  "deletedFiles": ["string"],
  "canPush": false,
  "canPull": false
}
```

### `FILE_DIFF`
```json
{ "fileName": "string", "diffText": "string (unified diff)" }
```
Pushed live as each tool call's edit completes, and again with the session's full per-file diff set after a prompt finishes.

### `DEVICE_LIST`
Array of `{ "deviceId": "string", "deviceName": "string", "issuedAt": "number (ms epoch)" }`. Never includes raw tokens.

### `TOKEN_REVOKED`
```json
{ "deviceId": "string" }
```

### `AUDIT_LOG`
Array of entries: `{ "timestamp": "ISO string", "kind": "string", "detail": { }, "deviceId": "string|null", "deviceName": "string|null" }`. `kind` is one of `permission_decision`, `question_reply`, `terminal_command`, `git_command`; `detail`'s shape varies by `kind`.

### `SESSION_LIST`
Array of `{ "id": "string", "title": "string|null", "updatedAt": "number|null" }`.

### `SESSION_SWITCHED`
```json
{ "id": "string" }
```
Sent for `NEW_SESSION`, `SWITCH_SESSION`, and `FORK_SESSION`.

### `ALL_SESSIONS_LIST`
```json
{
  "sessions": [
    { "id": "string", "title": "string", "worktree": "/absolute/path", "updatedAt": "number", "reachable": "boolean" }
  ],
  "nextCursor": "opaque string, present only if more rows exist"
}
```
Reply to `FETCH_ALL_SESSIONS`, sorted most-recently-updated first. `reachable` reflects whether `worktree` currently exists on disk as a directory — an unreachable session is still included, never silently dropped.

### `SESSION_OPENED`
```json
{ "id": "string", "worktree": "/absolute/path" }
```
Reply to `OPEN_SESSION_GLOBAL`.

### `NOTIFY`
```json
{ "kind": "string", "detail": { } }
```
General-purpose live notification hook, with an incrementing `seq` on new frames. The bridge holds at most 100 notifications **in memory** and replays those missed by a previously paired device during a temporary disconnect. The queue is not persistent, delivery is not acknowledged, and this does **not** deliver notifications to terminated Android apps. FCM is not configured.

### `ERROR`
```json
{ "message": "string", "operation": "optional request type", "requestId": "optional correlation ID" }
```
Sent for malformed JSON frames, unauthorized access, unknown event types, and per-handler failures (e.g. `OPEN_WORKSPACE` outside `WORKSPACE_ROOT`, `LIST_SESSIONS` failure).

### Not observed as bridge-pushed frames
`AGENT_STATE` (`Thinking...`/`Idle`) and `FileTree` (a separate legacy tree-push helper, distinct from `FETCH_FILE_TREE`'s `FILE_TREE` reply) exist as internal broadcast helpers in `main.js` but are not part of the documented client-facing DTO set in `DtoModels.kt` — included here for completeness since they do go out over the wire.
