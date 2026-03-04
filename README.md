# bark-workers

A `Hono + Cloudflare D1` Bark Server compatible implementation that can be deployed on Cloudflare Workers.

## Implemented Endpoints

- `GET /` -> `ok`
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

## Local Setup

```bash
npm install
```

## D1 Setup

1. Create a D1 database:

```bash
npx wrangler d1 create bark-workers
```

2. Put the returned `database_id` into `wrangler.toml` under `[[d1_databases]]`.

3. Apply migrations:

```bash
npx wrangler d1 migrations apply bark-workers --remote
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

## Deploy

```bash
npm run deploy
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
