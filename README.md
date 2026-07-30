# bark-workers

A `Hono + Cloudflare D1` Bark Server compatible implementation that can be deployed on Cloudflare Workers.

## Implemented Endpoints

- `GET /` -> service notice text
- `GET /ping`
- `GET /healthz`
- `GET /info`
- `POST /register` (JSON/Form)
- `GET /register` (legacy compatibility: `key`/`devicetoken`)
- `GET /register/:device_key`
- `POST /push` (V2 JSON + V1 Form)
- Legacy push routes:
  - `GET/POST /:device_key`
  - `GET/POST /:device_key/:body`
  - `GET/POST /:device_key/:title/:body`
  - `GET/POST /:device_key/:title/:subtitle/:body`
- MCP (Streamable HTTP):
  - `POST /mcp` (`device_key` supplied in tool arguments)
  - `POST /mcp/:device_key` (`device_key` fixed by the URL)

## Query Parameters

### `GET /register`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `device_token` | string | yes* | APNs device token |
| `devicetoken` | string | yes* | Legacy alias of `device_token` |
| `device_key` | string | no | Existing Bark device key |
| `key` | string | no | Legacy alias of `device_key` |

\* One of `device_token` or `devicetoken` is required.

### Push endpoints (`POST /push` and legacy routes)

Supported query parameters:

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `device_key` | string | yes** | Target device key |
| `device_keys` | string | no | Comma-separated device keys for batch push |
| `title` | string | no | Notification title |
| `subtitle` | string | no | Notification subtitle |
| `body` | string | no | Notification body |
| `sound` | string | no | Sound name (`.caf` is auto-appended if missing) |
| `id` | string | no | Collapse ID (`apns-collapse-id`) |
| `delete` | `1`/`true` | no | Send background/silent notification mode |
| `group` | string | no | Notification group/thread |
| `url` | string | no | Open URL on tap |
| `icon` | string | no | Icon URL |
| `image` | string | no | Image URL |
| `level` | string | no | Notification interruption level |
| `volume` | string/number | no | Critical volume value |
| `badge` | string/number | no | App badge number |
| `call` | `1`/`true` | no | Repeat ringtone behavior |
| `isArchive` | `1`/`true` | no | Archive behavior |
| `ttl` | integer | no | Time to live for archived messages, in seconds; expired archived messages are deleted automatically |
| `copy` | string | no | Copy text |
| `autoCopy` | `1`/`true` | no | Auto-copy behavior |
| `action` | string | no | Notification tap action |
| `ciphertext` | string | no | Encrypted content |
| `iv` | string | no | Encryption IV |
| `markdown` | string | no | Markdown content |

Additional query parameters are also accepted and passed through to Bark payload custom fields.

\** `device_key` is not required if using legacy path routes that already contain `:device_key`.

All query parameter names are normalized to lowercase internally.

Parameter precedence:

1. For `POST /push` with JSON: `JSON body < query < path params`
2. For form/legacy requests: `query < form body < path params`

## MCP

The worker speaks [MCP](https://modelcontextprotocol.io/) over Streamable HTTP, so AI agents can send
notifications through Bark. It exposes a single `notify` tool.

| Endpoint | Description |
| --- | --- |
| `/mcp` | Generic endpoint. Requires `device_key` in the tool arguments. |
| `/mcp/:device_key` | Device-specific endpoint. `device_key` is taken from the URL, so the agent does not need to know it. |

The transport mirrors `bark-server`'s `mcp-go` setup: SSE streaming is disabled (`GET /mcp` returns
`405`), `POST` requests must be `application/json` and are answered with a single JSON-RPC response,
and `initialize` returns an `Mcp-Session-Id` header that later requests must carry. Session IDs are
validated by format only (prefix plus UUID), so any worker instance accepts a session issued by
another one; initialized session IDs are additionally remembered in-process, only so that sampling
responses get the same reply upstream gives. Negotiated protocol versions are `2025-11-25`,
`2025-06-18`, `2025-03-26` and `2024-11-05`.

Claude Code:

```bash
claude mcp add bark --transport http https://<your-worker>/mcp/<device-key>
```

Cherry Studio / VS Code:

```json
{
  "mcpServers": {
    "bark": {
      "type": "streamableHttp",
      "url": "https://<your-worker>/mcp/<device-key>"
    }
  }
}
```

Tool arguments: `title`, `subtitle`, `body`, `markdown`, `level`, `volume`, `badge`, `call`, `sound`,
`icon`, `image`, `group`, `isArchive`, `ttl`, `url`, `copy` (plus `device_key` on `/mcp`).

## Differences from bark-server

Request parsing and response structures follow `bark-server` (Go) closely enough to be a drop-in for
Bark and MCP clients: routes, status codes, `CommonResp` shapes, parameter precedence, path
unescaping, APNs payloads and headers, MCP JSON-RPC envelopes and the `notify` tool schema all match,
including Fiber's case-insensitive routing, trailing-slash handling, `HEAD` behavior and Go's `%v`
value formatting. The following are known, deliberate differences:

- `GET /` returns this deployment's service notice; upstream returns `ok`.
- `/info` reports `arch: cloudflare/workers` and `version: dev` with empty `build`/`commit`, since
  there are no build-time ldflags; the same `dev` version appears in MCP `initialize`
  `serverInfo.version`.
- No Basic Auth, `--url-prefix` or `--max-batch-push-count`; behavior matches upstream defaults
  (auth off, no prefix, unlimited batch). Do not use this as a replacement for an upstream install
  that relies on those flags.
- Paths containing dot segments (`/a/../b`) are normalized by the Workers runtime before the worker
  sees them, so they cannot be routed the way Fiber routes them.
- Diagnostic text only: messages for malformed JSON bodies, some malformed XML tokens and non-JSON
  APNs error bodies are approximations of Go's; status codes and response shapes match.
- Duplicate keys inside an MCP JSON-RPC message are collapsed before validation, so a message that
  repeats a field with an invalid value first and a valid value second is accepted here and rejected
  upstream. `/register` bodies do preserve duplicate members.
- Key order inside `data` payloads is stable here and randomized upstream (Go map iteration), and
  Cloudflare supplies its own `Server`/`Date` headers.
- Initialized MCP session IDs are remembered per worker instance and capped at 100k entries, where
  upstream keeps an unbounded per-process map. This is only observable through sampling responses,
  which this server never asks for.

## Local Setup

```bash
npm install
```

## Deployment Guide

1. Create a D1 database:

```bash
npx wrangler d1 create bark-workers
```

2. Update `wrangler.toml`:
   - Put the returned `database_id` into `[[d1_databases]]`.
   - Ensure the D1 binding name is `DB`.

3. Apply migrations:

```bash
npx wrangler d1 migrations apply bark-workers --remote
```

4. Deploy (final step):

```bash
npm run deploy
```

## Runtime Parameters

No runtime parameters are exposed.

All behavior is fixed to defaults in code (same style as `bark-worker-server` default setup):

- APNs host: production (`api.push.apple.com`)
- APNs topic: `me.fin.bark`
- Batch push limit: unlimited (`-1`)
- Basic auth: disabled
- New device registration: enabled
- Device count in `/info`: enabled

## Local Development

```bash
npm run dev
```

## Examples

```bash
curl -X POST "https://<your-worker>/register" \
  -H "content-type: application/json" \
  -d '{"device_token":"<apns-device-token>"}'
```

```bash
curl -X POST "https://<your-worker>/push" \
  -H "content-type: application/json" \
  -d '{"device_key":"<device-key>","title":"Hello","body":"World"}'
```
