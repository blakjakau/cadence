# Remote Client

A WebSocket-based client for monitoring and interacting with active Cadence
sessions from a separate browser tab or device. Open it at `/remote`
(also available at `/remote-client`).

## Installable web app

The remote client ships a dedicated web app manifest
(`app/remote-manifest.json`, linked from `remote.html`) so it can be
installed as a standalone PWA on desktop and mobile. It uses the Cadence avatar icon and launches in `standalone` display mode,
focusing an existing client window if one is already open.

## Architecture

```
Browser (remote.html)          Go backend                 Primary editor
┌─────────────────────┐   WS   ┌──────────────────┐      ┌──────────────┐
│ remote-client.mjs   │◄──────►│ remote_handler.go│◄────►│  editor SPA  │
│ remote-service.mjs  │        │  (session data)  │      │  (agent loop)│
└─────────────────────┘        └──────────────────┘      └──────────────┘
```

- **`remote.html`** — standalone page, loads `remote-client.mjs` as a module.
- **`remote-client.mjs`** — frontend: session list, chat view, streaming,
  approval UI, auto-scroll, stop control.
- **`remote-service.mjs`** — frontend: WebSocket transport, message routing,
  session resolution (running → active → workspace client).
- **`remote_handler.go`** — backend: serves the page, manages the WS, pushes
  session data and stream events to connected remote clients.

## Protocol

Messages flow over a single WebSocket. Key message types:

| Direction | Type | Purpose |
|-----------|------|---------|
| client → server | `subscribe` | Request live updates for a session |
| client → server | `send_prompt` | Submit a user prompt |
| client → server | `stop` | Halt the active stream |
| client → server | `respond_approval` | Approve/deny a pending command |
| server → client | `session_data_response` | Full session snapshot (turns, messages, approval state) |
| server → client | `stream_update` | Incremental token / tool-call update |
| server → client | `done` | Stream finished |
| server → client | `error` | Stream error |

## Rendering model

- **Segmented streaming** — only the last markdown block is re-rendered per
  token update; prior blocks are kept as static DOM. Total cost is O(n), not
  O(n²).
- **Paged history** — initial paint shows the last 5 turns. A "show more"
  banner prepends older turns in batches of 10 without re-rendering existing
  DOM.
- **Custom elements** — static UI chrome (buttons, containers) uses Cadence's
  web components (`Button`, `Block`, `Inline` from `elements.mjs`). Dynamic
  message content (turns, tool cards, thought blocks) uses raw DOM for
  performance.

## Command approval flow

When the agent halts to await terminal command approval:

1. `agent.mjs` emits an `approval` phase notification.
2. `remote-service.mjs` pushes fresh session data to the remote client.
3. The remote client renders an approval card (command + Ok/Deny buttons).
4. The user's decision is sent back via `respond_approval`.
5. The agent resumes; the remote re-renders with the command output.

## Auto-scroll

- Enabled on prompt submit and on scroll-to-bottom.
- Disabled when the user scrolls up (manual reading mode).
- A floating action button (FAB) toggles auto-scroll and collapses all but
  the latest turn when enabled.

## Stop button

Available whenever a stream is active, regardless of whether the remote or
the primary editor initiated the prompt. Hidden when the stream is idle or
halted awaiting approval.
