import { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

type Bindings = {
  DB: D1Database
}

type CommonResp<T = unknown> = {
  code: number
  message: string
  timestamp: number
  data?: T
}

type PushMessage = {
  id: string
  deviceKey: string
  deviceToken: string
  subtitle: string
  title: string
  body: string
  sound: string
  extParams: Record<string, unknown>
}

const APNS_KEY_ID = 'LH4T9V5U4R'
const APNS_TEAM_ID = '5U8LBRXG3A'
const APNS_TOPIC = 'me.fin.bark'
const APNS_HOST = 'https://api.push.apple.com'
const APNS_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg4vtC3g5L5HgKGJ2+
T1eA0tOivREvEAY2g+juRXJkYL2gCgYIKoZIzj0DAQehRANCAASmOs3JkSyoGEWZ
sUGxFs/4pw1rIlSV2IC19M8u3G5kq36upOwyFWj9Gi3Ejc9d3sC7+SHRqXrEAJow
8/7tRpV+
-----END PRIVATE KEY-----`
const MAX_BATCH_PUSH_COUNT = -1
const INFO_VERSION = 'dev'
const INFO_BUILD = ''
const INFO_COMMIT = ''

const KEY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const GENERATED_KEY_LENGTH = 22

let jwtCache: { token: string; iat: number; kid: string; teamId: string; pem: string } | null = null
let privateKeyCache: { pem: string; key: CryptoKey } | null = null

const app = new Hono<{ Bindings: Bindings }>()
type AppContext = Context<{ Bindings: Bindings }>

app.onError((err, c) => {
  const status = err instanceof HTTPException ? err.status : 500
  return c.json(failed(status, err.message), status)
})

app.get('/', (c) =>
  c.text(
    'This Bark App backend is provided for free by OwO Network, LLC. We do not collect any of your information. Our service is deployed on Cloudflare and powered by Cloudflare Workers for reliability. We do not limit request volume or frequency, so feel free to use it.'
  )
)

app.get('/ping', (c) => c.json(success('pong')))

app.get('/healthz', (c) => c.text('ok'))

app.get('/info', async (c) => {
  const devices = await countAll(c.env.DB)
  return c.json({
    version: INFO_VERSION,
    build: INFO_BUILD,
    arch: 'cloudflare/workers',
    commit: INFO_COMMIT,
    devices,
  })
})

app.post('/register', async (c) => doRegister(c, false))
app.get('/register', async (c) => doRegister(c, true))

app.get('/register/:device_key', async (c) => {
  const deviceKey = c.req.param('device_key')
  if (deviceKey === '') {
    return c.json(failed(400, 'device key is empty'), 400)
  }

  try {
    await deviceTokenByKey(c.env.DB, deviceKey)
  } catch (err) {
    return c.json(failed(400, String((err as Error).message)), 400)
  }

  return c.json(success())
})

app.post('/push', async (c) => routeDoPush(c))

// compatibility routes
app.get('/:device_key/:title/:subtitle/:body', async (c) => routeDoPush(c))
app.post('/:device_key/:title/:subtitle/:body', async (c) => routeDoPush(c))

app.get('/:device_key/:title/:body', async (c) => routeDoPush(c))
app.post('/:device_key/:title/:body', async (c) => routeDoPush(c))

app.get('/:device_key/:body', async (c) => routeDoPush(c))
app.post('/:device_key/:body', async (c) => routeDoPush(c))

app.get('/:device_key', async (c) => routeDoPush(c))
app.post('/:device_key', async (c) => routeDoPush(c))

async function doRegister(c: AppContext, compat: boolean) {
  let params: Record<string, unknown>
  try {
    params = compat ? queryParams(c.req.url) : await bodyOrFormParams(c)
  } catch (err) {
    return c.json(failed(400, `request bind failed: ${(err as Error).message}`), 400)
  }

  const key = pickString(params, 'device_key') || pickString(params, 'key')
  const token = pickString(params, 'device_token') || pickString(params, 'devicetoken')

  if (token === '') {
    return c.json(failed(400, 'device token is empty'), 400)
  }
  if (token.length > 160) {
    return c.json(failed(400, 'device token is invalid'), 400)
  }

  try {
    const newKey = await saveDeviceTokenByKey(c.env.DB, key, token)
    return c.json(
      data({
        key: newKey,
        device_key: newKey,
        device_token: token,
      }),
    )
  } catch (err) {
    return c.json(failed(500, `device registration failed: ${(err as Error).message}`), 500)
  }
}

async function routeDoPush(c: AppContext) {
  if (isJsonContentType(c.req.header('content-type') ?? '')) {
    return routeDoPushV2(c)
  }
  return routeDoPushV1(c)
}

async function routeDoPushV1(c: AppContext) {
  const params: Record<string, unknown> = {}

  Object.assign(params, queryParams(c.req.url))

  const bodyParams = await formParams(c)
  Object.assign(params, bodyParams)

  try {
    Object.assign(params, extractPathParams(c))
  } catch (err) {
    return c.json(failed(400, `url path parse failed: ${(err as Error).message}`), 400)
  }

  const [code, err] = await push(c.env.DB, params)
  if (err) {
    c.status(code as 400 | 500)
    return c.json(failed(code, err.message))
  }
  return c.json(success())
}

async function routeDoPushV2(c: AppContext) {
  const params: Record<string, unknown> = {}

  try {
    const json = await jsonParams(c)
    Object.assign(params, json)
  } catch (err) {
    return c.json(failed(400, `request bind failed: ${(err as Error).message}`), 400)
  }

  Object.assign(params, queryParams(c.req.url))

  try {
    Object.assign(params, extractPathParams(c))
  } catch (err) {
    return c.json(failed(400, `url path parse failed: ${(err as Error).message}`), 400)
  }

  let deviceKeys: string[] = []
  const rawDeviceKeys = params.device_keys
  if (rawDeviceKeys !== undefined) {
    if (typeof rawDeviceKeys === 'string') {
      deviceKeys = rawDeviceKeys.split(',')
    } else if (Array.isArray(rawDeviceKeys)) {
      deviceKeys = rawDeviceKeys.map((item) => String(item))
    } else {
      return c.json(failed(400, 'invalid type for device_keys'), 400)
    }
    delete params.device_keys
  }

  if (deviceKeys.length === 0) {
    const [code, err] = await push(c.env.DB, params)
    if (err) {
      c.status(code as 400 | 500)
      return c.json(failed(code, err.message))
    }
    return c.json(success())
  }

  if (MAX_BATCH_PUSH_COUNT !== -1 && deviceKeys.length > MAX_BATCH_PUSH_COUNT) {
    return c.json(failed(400, `batch push count exceeds the maximum limit: ${MAX_BATCH_PUSH_COUNT}`), 400)
  }

  const result = await Promise.all(
    deviceKeys.map(async (deviceKey) => {
      const nextParams = { ...params, device_key: deviceKey }
      const [code, err] = await push(c.env.DB, nextParams)
      const item: Record<string, unknown> = {
        code,
        device_key: deviceKey,
      }
      if (err) {
        item.message = err.message
      }
      return item
    }),
  )

  return c.json(data(result))
}

async function push(db: D1Database, params: Record<string, unknown>): Promise<[number, Error | null]> {
  const msg: PushMessage = {
    id: '',
    deviceToken: '',
    deviceKey: '',
    subtitle: '',
    title: '',
    body: '',
    sound: '1107',
    extParams: {},
  }

  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string') {
      const lowered = key.toLowerCase()
      switch (lowered) {
        case 'id':
          msg.id = value
          msg.extParams.id = value
          break
        case 'device_key':
          msg.deviceKey = value
          break
        case 'subtitle':
          msg.subtitle = value
          break
        case 'title':
          msg.title = value
          break
        case 'body':
          msg.body = value
          break
        case 'sound':
          msg.sound = value.endsWith('.caf') ? value : `${value}.caf`
          break
        default:
          msg.extParams[lowered] = value
      }
      continue
    }

    if (isPlainObject(value)) {
      for (const [extKey, extValue] of Object.entries(value)) {
        msg.extParams[extKey] = extValue
      }
      continue
    }

    msg.extParams[key] = value
  }

  if (msg.deviceKey === '') {
    return [400, new Error('device key is empty')]
  }

  if (isEmptyAlert(msg)) {
    msg.body = 'Empty Message'
  }

  try {
    msg.deviceToken = await deviceTokenByKey(db, msg.deviceKey)
  } catch (err) {
    return [400, new Error(`failed to get device token: ${(err as Error).message}`)]
  }

  const apnsResp = await pushToApns(msg)
  if (apnsResp.status === 410 || (apnsResp.status === 400 && apnsResp.reason.includes('BadDeviceToken'))) {
    await clearDeviceTokenByKey(db, msg.deviceKey)
  }

  if (apnsResp.error) {
    return [500, new Error(`push failed: ${apnsResp.error.message}`)]
  }

  return [200, null]
}

function isEmptyAlert(msg: PushMessage): boolean {
  return msg.title === '' && msg.subtitle === '' && msg.body === ''
}

function isDelete(extParams: Record<string, unknown>): boolean {
  const value = extParams.delete
  return value === '1' || value === 1 || value === 1.0
}

async function pushToApns(msg: PushMessage): Promise<{ status: number; reason: string; error: Error | null }> {
  let jwt = ''
  try {
    jwt = await createApnsJwt()
  } catch (err) {
    return {
      status: 500,
      reason: '',
      error: err as Error,
    }
  }

  const pushIsDelete = isDelete(msg.extParams)
  const payload = buildApnsPayload(msg, pushIsDelete)

  const headers: HeadersInit = {
    authorization: `bearer ${jwt}`,
    'apns-topic': APNS_TOPIC,
    'apns-push-type': pushIsDelete ? 'background' : 'alert',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 24 * 60 * 60),
    'content-type': 'application/json',
  }
  if (msg.id !== '') {
    headers['apns-collapse-id'] = msg.id
  }

  try {
    const response = await fetch(`${APNS_HOST}/3/device/${msg.deviceToken}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })

    if (response.status === 200) {
      return { status: 200, reason: '', error: null }
    }

    let reason = response.statusText
    try {
      const body = (await response.json()) as { reason?: string }
      if (body.reason) {
        reason = body.reason
      }
    } catch {
      // ignore parse error and keep statusText
    }

    return {
      status: response.status,
      reason,
      error: new Error(reason),
    }
  } catch (err) {
    return {
      status: 500,
      reason: '',
      error: err as Error,
    }
  }
}

function buildApnsPayload(msg: PushMessage, deleteMode: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  const aps: Record<string, unknown> = {
    'mutable-content': 1,
  }

  if (deleteMode) {
    aps['content-available'] = 1
  } else {
    const alert: Record<string, string> = {}
    if (msg.title !== '') {
      alert.title = msg.title
    }
    if (msg.subtitle !== '') {
      alert.subtitle = msg.subtitle
    }
    if (msg.body !== '') {
      alert.body = msg.body
    }
    if (Object.keys(alert).length > 0) {
      aps.alert = alert
    }

    aps.sound = msg.sound
    aps.category = 'myNotificationCategory'

    const group = msg.extParams.group
    if (group !== undefined) {
      aps['thread-id'] = String(group)
    }
  }

  payload.aps = aps
  for (const [key, value] of Object.entries(msg.extParams)) {
    payload[key.toLowerCase()] = String(value)
  }
  return payload
}

async function createApnsJwt(): Promise<string> {
  const privateKey = APNS_PRIVATE_KEY.trim()
  if (privateKey === '') {
    throw new Error('APNS_PRIVATE_KEY is empty')
  }

  const kid = APNS_KEY_ID
  const teamId = APNS_TEAM_ID
  const now = Math.floor(Date.now() / 1000)

  if (
    jwtCache &&
    now - jwtCache.iat < 50 * 60 &&
    jwtCache.kid === kid &&
    jwtCache.teamId === teamId &&
    jwtCache.pem === privateKey
  ) {
    return jwtCache.token
  }

  const header = {
    alg: 'ES256',
    kid,
  }
  const claims = {
    iss: teamId,
    iat: now,
  }

  const encodedHeader = base64UrlEncodeString(JSON.stringify(header))
  const encodedClaims = base64UrlEncodeString(JSON.stringify(claims))
  const input = `${encodedHeader}.${encodedClaims}`

  const importedKey = await importApnsPrivateKey(privateKey)
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    importedKey,
    new TextEncoder().encode(input),
  )
  const encodedSignature = base64UrlEncodeBytes(new Uint8Array(signature))

  const token = `${input}.${encodedSignature}`
  jwtCache = { token, iat: now, kid, teamId, pem: privateKey }
  return token
}

async function importApnsPrivateKey(rawPem: string): Promise<CryptoKey> {
  if (privateKeyCache && privateKeyCache.pem === rawPem) {
    return privateKeyCache.key
  }

  const normalizedPem = rawPem.replace(/\\n/g, '\n').trim()
  const body = normalizedPem
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.includes('BEGIN') && !line.includes('END'))
    .join('')

  const der = base64ToBytes(body)
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der.buffer as ArrayBuffer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  privateKeyCache = { pem: rawPem, key }
  return key
}

async function countAll(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM devices').first<{ count: number | string }>()
  return Number(row?.count ?? 0)
}

async function deviceTokenByKey(db: D1Database, key: string): Promise<string> {
  const row = await db.prepare('SELECT device_token FROM devices WHERE device_key = ?1 LIMIT 1').bind(key).first<{
    device_token: string
  }>()
  if (!row) {
    throw new Error(`failed to get [${key}] device token from database`)
  }
  if (row.device_token.length === 0) {
    throw new Error('device token invalid')
  }
  return row.device_token
}

async function saveDeviceTokenByKey(db: D1Database, key: string, token: string): Promise<string> {
  let nextKey = key
  if (nextKey !== '') {
    const exists = await db.prepare('SELECT 1 AS ok FROM devices WHERE device_key = ?1 LIMIT 1').bind(nextKey).first<{
      ok: number
    }>()
    if (!exists) {
      nextKey = ''
    }
  }

  if (nextKey === '') {
    nextKey = generateDeviceKey()
  }

  const now = Math.floor(Date.now() / 1000)
  await db
    .prepare(
      `
      INSERT INTO devices (device_key, device_token, created_at, updated_at)
      VALUES (?1, ?2, COALESCE((SELECT created_at FROM devices WHERE device_key = ?1), ?3), ?3)
      ON CONFLICT(device_key) DO UPDATE SET
        device_token = excluded.device_token,
        updated_at = excluded.updated_at
      `,
    )
    .bind(nextKey, token, now)
    .run()

  return nextKey
}

async function clearDeviceTokenByKey(db: D1Database, key: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await db.prepare('UPDATE devices SET device_token = ?1, updated_at = ?2 WHERE device_key = ?3').bind('', now, key).run()
}

function generateDeviceKey(): string {
  const bytes = new Uint8Array(GENERATED_KEY_LENGTH)
  crypto.getRandomValues(bytes)
  let key = ''
  for (const value of bytes) {
    key += KEY_ALPHABET[value % KEY_ALPHABET.length]
  }
  return key
}

function queryParams(requestUrl: string): Record<string, unknown> {
  const url = new URL(requestUrl)
  const out: Record<string, unknown> = {}
  for (const [key, value] of url.searchParams.entries()) {
    out[key.toLowerCase()] = value
  }
  return out
}

async function formParams(c: AppContext): Promise<Record<string, unknown>> {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    return {}
  }

  const contentType = (c.req.header('content-type') ?? '').toLowerCase()
  if (contentType.includes('multipart/form-data')) {
    try {
      const body = await c.req.parseBody({ all: true })
      const out: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(body)) {
        if (Array.isArray(value)) {
          if (value.length > 0 && typeof value[0] === 'string') {
            out[key] = value[0]
          }
          continue
        }
        if (typeof value === 'string') {
          out[key] = value
        }
      }
      return out
    } catch {
      return {}
    }
  }

  const raw = await c.req.text()
  if (raw.trim() === '') {
    return {}
  }

  const out: Record<string, unknown> = {}
  for (const [key, value] of new URLSearchParams(raw).entries()) {
    out[key] = value
  }
  return out
}

async function jsonParams(c: AppContext): Promise<Record<string, unknown>> {
  const raw = await c.req.text()
  if (raw.trim() === '') {
    return {}
  }

  const parsed = JSON.parse(raw) as unknown
  if (!isPlainObject(parsed)) {
    throw new Error('request body must be an object')
  }
  return parsed
}

async function bodyOrFormParams(c: AppContext): Promise<Record<string, unknown>> {
  if (isJsonContentType(c.req.header('content-type') ?? '')) {
    return jsonParams(c)
  }
  return formParams(c)
}

function extractPathParams(c: AppContext): Record<string, unknown> {
  const params: Record<string, unknown> = {}

  const deviceKey = c.req.param('device_key') ?? ''
  if (deviceKey !== '') {
    params.device_key = deviceKey
  }

  const subtitle = c.req.param('subtitle') ?? ''
  if (subtitle !== '') {
    params.subtitle = decodePathSegment(subtitle)
  }

  const title = c.req.param('title') ?? ''
  if (title !== '') {
    params.title = decodePathSegment(title)
  }

  const body = c.req.param('body') ?? ''
  if (body !== '') {
    params.body = decodePathSegment(body)
  }

  return params
}

function decodePathSegment(value: string): string {
  if (!value.includes('%')) {
    return value
  }
  return decodeURIComponent(value)
}

function pickString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key]
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value) && value.length > 0) {
    const first = value[0]
    if (typeof first === 'string') {
      return first
    }
  }
  return ''
}

function isJsonContentType(rawContentType: string): boolean {
  const [contentType] = rawContentType.toLowerCase().split(';', 1)
  const trimmed = contentType.trim()
  return trimmed === 'application/json' || trimmed.endsWith('+json')
}

function success(message = 'success'): CommonResp {
  return {
    code: 200,
    message,
    timestamp: nowSeconds(),
  }
}

function failed(code: number, message: string): CommonResp {
  return {
    code,
    message,
    timestamp: nowSeconds(),
  }
}

function data<T>(payload: T): CommonResp<T> {
  return {
    code: 200,
    message: 'success',
    timestamp: nowSeconds(),
    data: payload,
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function base64ToBytes(base64: string): Uint8Array {
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i)
  }
  return bytes
}

function base64UrlEncodeString(input: string): string {
  const bytes = new TextEncoder().encode(input)
  return base64UrlEncodeBytes(bytes)
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 1) {
    raw += String.fromCharCode(bytes[i])
  }
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export default app
