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
