import { Context, Hono, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'

type Bindings = {
  DB: D1Database
}

type CommonResp<T = unknown> = {
  code: number
  message: string
  data?: T
  timestamp: number
}

type JsonRpcId = string | number | null

type PushMessage = {
  id: string
  deviceKey: string
  deviceToken: string
  deviceType: string
  subtitle: string
  title: string
  body: string
  sound: string
  extParams: Record<string, unknown>
}

const APNS_KEY_ID = 'LH4T9V5U4R'
const APNS_TEAM_ID = '5U8LBRXG3A'
const APNS_TOPIC = 'me.fin.bark'
const APNS_WATCHOS_TOPIC = 'me.fin.bark.watch'
const DEVICE_TYPE_IOS = 'ios'
const DEVICE_TYPE_WATCHOS = 'watchos'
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

const MCP_SERVER_NAME = 'Bark MCP Server'
const MCP_SERVER_NAME_SPECIFIC = 'Bark MCP Server (Specific)'
// 2026-07-28 dropped the initialize handshake and protocol level sessions; the
// versions before it are served through the legacy, session based path
const MCP_MODERN_PROTOCOL_VERSION = '2026-07-28'
const MCP_LATEST_LEGACY_PROTOCOL_VERSION = '2025-11-25'
const MCP_FALLBACK_PROTOCOL_VERSION = '2025-03-26'
const MCP_VALID_PROTOCOL_VERSIONS = [
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_LATEST_LEGACY_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]
const MCP_PROTOCOL_VERSION_HEADER = 'Mcp-Protocol-Version'
const MCP_METHOD_HEADER = 'Mcp-Method'
const MCP_NAME_HEADER = 'Mcp-Name'
const MCP_META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
const MCP_META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
const MCP_META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'
const MCP_META_SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId'
const MCP_HEADER_MISMATCH = -32020
const MCP_MISSING_REQUIRED_CLIENT_CAPABILITY = -32021
const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022
const MCP_SESSION_ID_HEADER = 'Mcp-Session-Id'
const MCP_SESSION_ID_PREFIX = 'mcp-session-'
const MCP_TOOL_NAME = 'notify'
// methods mcp-go routes but this server has no capability for
const MCP_UNSUPPORTED_METHODS: Record<string, string> = Object.assign(Object.create(null), {
  'logging/setLevel': 'logging not supported',
  'resources/list': 'resources not supported',
  'resources/subscribe': 'resources not supported',
  'resources/unsubscribe': 'resources not supported',
  'resources/templates/list': 'resources not supported',
  'resources/read': 'resources not supported',
  'prompts/list': 'prompts not supported',
  'prompts/get': 'prompts not supported',
  'tasks/get': 'tasks not supported',
  'tasks/list': 'tasks not supported',
  'tasks/result': 'tasks not supported',
  'tasks/cancel': 'tasks not supported',
  'completion/complete': 'completions not supported',
})
// methods a 2026-07-28 request may no longer use, checked before the capability
const MCP_REMOVED_IN_MODERN_METHODS = new Set([
  'initialize',
  'ping',
  'logging/setLevel',
  'resources/subscribe',
  'resources/unsubscribe',
  'tasks/list',
  'tasks/result',
])
// methods introduced by 2026-07-28 that a legacy request cannot use
const MCP_MODERN_ONLY_METHODS = new Set(['server/discover', 'subscriptions/listen'])
// the request struct and params type each method unmarshals into
const MCP_PARAMS_TYPES: Record<string, [string, string]> = Object.assign(Object.create(null), {
  initialize: ['InitializeRequest.params', 'mcp.InitializeParams'],
  ping: ['PingRequest.Request.params', 'mcp.RequestParams'],
  'tools/list': ['ListToolsRequest.PaginatedRequest.params', 'mcp.PaginatedParams'],
  // CallToolParams unmarshals itself through a local params struct
  'tools/call': ['CallToolRequest.params', 'mcp.params'],
  'server/discover': ['DiscoverRequest.params', 'mcp.DiscoverParams'],
  'subscriptions/listen': ['SubscriptionsListenRequest.params', 'mcp.SubscriptionsListenParams'],
})
// mirrors each StreamableHTTPServer's in-process activeSessions map: the generic
// and the device specific endpoint are separate servers upstream. Values are the
// last activity, since WithSessionIdleTTL sweeps sessions idle for 10 minutes.
const MCP_SESSION_LIMIT = 100000
const MCP_SESSION_IDLE_TTL_MS = 10 * 60 * 1000
const mcpActiveSessions: Record<'generic' | 'specific', Map<string, number>> = {
  generic: new Map<string, number>(),
  specific: new Map<string, number>(),
}

const SHORTUUID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const SHORTUUID_PAD_LENGTH = 13
const originalPaths = new WeakMap<Request, string>()
const DEVICE_INFO_FIELDS = ['device_key', 'device_token', 'device_type', 'key', 'devicetoken'] as const

const CONTENT_TYPE_JSON = 'application/json'
const CONTENT_TYPE_TEXT = 'text/plain; charset=utf-8'

let jwtCache: { token: string; iat: number; kid: string; teamId: string; pem: string } | null = null
let privateKeyCache: { pem: string; key: CryptoKey } | null = null

const app = new Hono<{ Bindings: Bindings }>()
type AppContext = Context<{ Bindings: Bindings }>

app.onError((err, c) => {
  const status = err instanceof HTTPException ? err.status : 500
  return jsonResp(c, failed(status, err.message), status)
})

// Fiber answers unmatched requests with its JSON error handler: 405 when the same
// path is registered under another method, 404 otherwise.
app.notFound((c) => {
  const detection = trimTrailingSlashes(rawPath(c.req.url))
  let methodMismatch = false
  if (detection === '/') {
    // the root route is registered for GET and HEAD
    methodMismatch = true
  } else if (detection !== '') {
    const segments = detection.slice(1).split('/')
    // the 1..4 segment push routes cover every other method mismatch, and an
    // empty segment never matches a Fiber route param
    methodMismatch = segments.length <= 4 && segments.every((segment) => segment !== '')
  }

  if (methodMismatch) {
    // methodExist appends every other method whose route matches the path
    const allowed = (detection === '/' ? ['GET', 'HEAD'] : ['GET', 'HEAD', 'POST']).filter(
      (method) => method !== c.req.method,
    )
    c.header('Allow', allowed.join(', '))
    return jsonResp(c, failed(405, 'Method Not Allowed'), 405)
  }
  const original = originalPaths.get(c.req.raw) ?? rawPath(c.req.url)
  return jsonResp(c, failed(404, `Cannot ${c.req.method} ${htmlEscapeString(original)}`), 404)
})

// Fiber's Get() also registers HEAD, so every GET route below answers HEAD too.

// Hono percent-decodes the path before matching while Fiber matches the raw path,
// so a fixed route only applies when its literal segment is really there.
function fixedRoute(literal: string, handler: (c: AppContext) => Response | Promise<Response>) {
  return async (c: AppContext, next: Next) => {
    const first = rawPathSegments(c)[0] ?? ''
    if (first.toLowerCase() !== literal) {
      await next()
      return
    }
    return handler(c)
  }
}

// compatible with old requests (registered first, like the weight 100 route)
app.on(['GET', 'HEAD'], '/register', fixedRoute('register', async (c) => doRegister(c, true)))

// MCP over Streamable HTTP, must stay ahead of the legacy push routes
app.all('/mcp', fixedRoute('mcp', async (c) => routeMcp(c, '')))
app.all('/mcp/:device_key', fixedRoute('mcp', async (c) => routeMcp(c, rawPathSegments(c)[1] ?? '')))

app.on(['GET', 'HEAD'], '/', (c) =>
  textResp(
    c,
    'This Bark App backend is provided for free by OwO Network, LLC. We do not collect any of your information. Our service is deployed on Cloudflare and powered by Cloudflare Workers for reliability. We do not limit request volume or frequency, so feel free to use it.'
  )
)

app.on(['GET', 'HEAD'], '/ping', fixedRoute('ping', (c) => jsonResp(c, success('pong'))))

app.on(['GET', 'HEAD'], '/healthz', fixedRoute('healthz', (c) => textResp(c, 'ok')))

app.on(
  ['GET', 'HEAD'],
  '/info',
  fixedRoute('info', async (c) => {
  let devices = 0
  try {
    devices = await countAll(c.env.DB)
  } catch {
    // upstream ignores the counting error and still returns the info object
  }
    return jsonResp(c, {
      version: INFO_VERSION,
      build: INFO_BUILD,
      arch: 'cloudflare/workers',
      commit: INFO_COMMIT,
      devices,
    })
  }),
)

app.post('/push', fixedRoute('push', async (c) => routeDoPush(c, false)))

app.post('/register', fixedRoute('register', async (c) => doRegister(c, false)))

app.on(
  ['GET', 'HEAD'],
  '/register/:device_key',
  fixedRoute('register', async (c) => {
    const deviceKey = rawPathSegments(c)[1] ?? ''
    if (deviceKey === '') {
      return jsonResp(c, failed(400, 'device key is empty'), 400)
    }

    try {
      await deviceTokenByKey(c.env.DB, deviceKey)
    } catch (err) {
      return jsonResp(c, failed(400, String((err as Error).message)), 400)
    }

    return jsonResp(c, success())
  }),
)

// compatibility routes (the weight 1 routes, registered last)
app.on(['GET', 'HEAD', 'POST'], '/:device_key', async (c) => routeDoPush(c, true))
app.on(['GET', 'HEAD', 'POST'], '/:device_key/:body', async (c) => routeDoPush(c, true))
app.on(['GET', 'HEAD', 'POST'], '/:device_key/:title/:body', async (c) => routeDoPush(c, true))
app.on(['GET', 'HEAD', 'POST'], '/:device_key/:title/:subtitle/:body', async (c) => routeDoPush(c, true))

async function doRegister(c: AppContext, compat: boolean) {
  const prefix = compat ? 'request bind failed1' : 'request bind failed2'

  let params: Record<string, unknown>
  // the schema decoder and encoding/json both match the tags case insensitively,
  // encoding/xml matches the element's local name exactly
  let caseInsensitive = true
  // encoding/json decodes members in order, so duplicated keys are all seen
  let rawMembers: JsonMember[] | null = null
  if (compat) {
    try {
      params = queryParams(c.req.url, false, true)
    } catch (err) {
      return jsonResp(c, failed(400, `${prefix}: ${(err as Error).message}`), 400)
    }
  } else {
    try {
      const parsed = await fiberBodyParser(c, 'main.DeviceInfo')
      params = parsed.params
      caseInsensitive = parsed.kind !== 'xml'
      rawMembers = parsed.members ?? null
    } catch (err) {
      return jsonResp(c, failed(400, `${prefix}: ${(err as Error).message}`), 400)
    }
  }

  const bound = bindDeviceInfo(params, caseInsensitive, rawMembers)
  if (bound.err !== null) {
    return jsonResp(c, failed(400, `${prefix}: ${bound.err.message}`), 400)
  }

  let deviceKey = bound.values.device_key
  if (deviceKey === '' && bound.values.key !== '') {
    deviceKey = bound.values.key
  }

  let token = bound.values.device_token
  if (token === '') {
    if (bound.values.devicetoken !== '') {
      token = bound.values.devicetoken
    } else {
      return jsonResp(c, failed(400, 'device token is empty'), 400)
    }
  }

  // DeviceToken length is variable, but should not be too long (Go counts bytes)
  if (byteLength(token) > 160) {
    return jsonResp(c, failed(400, 'device token is invalid'), 400)
  }

  // device type is used to select the APNs topic when pushing; default to ios for compatibility
  let deviceType = goToLower(bound.values.device_type)
  if (deviceType === '') {
    deviceType = DEVICE_TYPE_IOS
  }
  if (deviceType !== DEVICE_TYPE_IOS && deviceType !== DEVICE_TYPE_WATCHOS) {
    return jsonResp(c, failed(400, `invalid device type: ${bound.values.device_type}`), 400)
  }

  try {
    const newKey = await saveDeviceTokenByKey(c.env.DB, deviceKey, token, deviceType)
    return jsonResp(
      c,
      data({
        key: newKey,
        device_key: newKey,
        device_token: token,
        device_type: deviceType,
      }),
    )
  } catch (err) {
    return jsonResp(c, failed(500, `device registration failed: ${(err as Error).message}`), 500)
  }
}

// encoding/json matches field tags case insensitively and ignores JSON null,
// and it reports the first offending key in body order.
function bindDeviceInfo(
  params: Record<string, unknown>,
  caseInsensitive: boolean,
  rawMembers: JsonMember[] | null,
): { values: Record<string, string>; err: Error | null } {
  const values: Record<string, string> = { device_key: '', device_token: '', device_type: '', key: '', devicetoken: '' }
  let err: Error | null = null

  const entries: [string, unknown][] =
    rawMembers === null
      ? Object.entries(params)
      : rawMembers.map((member) => [member.key, member.value] as [string, unknown])

  for (const [key, value] of entries) {
    const field = matchDeviceInfoField(key, caseInsensitive)
    if (field === null || value === null || value === undefined) {
      continue
    }
    if (typeof value !== 'string') {
      if (err === null) {
        err = new Error(
          `json: cannot unmarshal ${goJsonKind(value)} into Go struct field DeviceInfo.${field} of type string`,
        )
      }
      continue
    }
    values[field] = value
  }

  return { values, err }
}

function matchDeviceInfoField(key: string, caseInsensitive: boolean): string | null {
  for (const field of DEVICE_INFO_FIELDS) {
    if (field === key) {
      return field
    }
  }
  if (!caseInsensitive) {
    return null
  }
  const lowered = key.toLowerCase()
  for (const field of DEVICE_INFO_FIELDS) {
    if (field === lowered) {
      return field
    }
  }
  return null
}

async function routeDoPush(c: AppContext, hasPathParams: boolean) {
  if (isJsonPushContentType(c.req.header('content-type') ?? '')) {
    return routeDoPushV2(c, hasPathParams)
  }
  return routeDoPushV1(c, hasPathParams)
}

async function routeDoPushV1(c: AppContext, hasPathParams: boolean) {
  const params = nullObject()

  // parse query args (medium priority)
  assignParams(params, queryParams(c.req.url, true, false))

  // parse post args and multipartForm values
  assignParams(params, await formParams(c))

  // parse url path (highest priority)
  try {
    assignParams(params, extractUrlPathParams(c, hasPathParams))
  } catch (err) {
    return jsonResp(c, failed(400, `url path parse failed: ${(err as Error).message}`), 400)
  }

  const [code, err] = await push(c.env.DB, params)
  if (err) {
    return jsonResp(c, failed(code, err.message), code)
  }
  return jsonResp(c, success())
}

async function routeDoPushV2(c: AppContext, hasPathParams: boolean) {
  const params = nullObject()

  // parse body
  try {
    assignParams(params, (await fiberBodyParser(c, 'map[string]interface {}')).params)
  } catch (err) {
    if (!isUnprocessableEntity(err)) {
      return jsonResp(c, failed(400, `request bind failed: ${(err as Error).message}`), 400)
    }
  }

  // parse query args (medium priority)
  assignParams(params, queryParams(c.req.url, true, false))

  // parse url path (highest priority)
  try {
    assignParams(params, extractUrlPathParams(c, hasPathParams))
  } catch (err) {
    return jsonResp(c, failed(400, `url path parse failed: ${(err as Error).message}`), 400)
  }

  let deviceKeys: string[] = []
  const rawDeviceKeys = params.device_keys
  if (rawDeviceKeys !== undefined) {
    if (typeof rawDeviceKeys === 'string') {
      deviceKeys = rawDeviceKeys.split(',')
    } else if (Array.isArray(rawDeviceKeys)) {
      deviceKeys = rawDeviceKeys.map((item) => goFormatValue(item))
    } else {
      return jsonResp(c, failed(400, 'invalid type for device_keys'), 400)
    }
    delete params.device_keys
  }

  if (deviceKeys.length === 0) {
    const [code, err] = await push(c.env.DB, params)
    if (err) {
      return jsonResp(c, failed(code, err.message), code)
    }
    return jsonResp(c, success())
  }

  if (MAX_BATCH_PUSH_COUNT !== -1 && deviceKeys.length > MAX_BATCH_PUSH_COUNT) {
    return jsonResp(c, failed(400, `batch push count exceeds the maximum limit: ${MAX_BATCH_PUSH_COUNT}`), 400)
  }

  const result = await Promise.all(
    deviceKeys.map(async (deviceKey) => {
      const nextParams = nullObject()
      assignParams(nextParams, params)
      nextParams.device_key = deviceKey
      const [code, err] = await push(c.env.DB, nextParams)
      const item: Record<string, unknown> = {}
      if (err) {
        item.message = err.message
      }
      item.code = code
      item.device_key = deviceKey
      return item
    }),
  )

  return jsonResp(c, data(result))
}

async function routeMcp(c: AppContext, pathDeviceKey: string) {
  const generic = pathDeviceKey === ''
  if (c.req.method === 'GET') {
    if (isModernMcpProtocol(mcpHeader(c, MCP_PROTOCOL_VERSION_HEADER))) {
      return rejectModernMcpMethod(c, 'GET')
    }
    // SSE streaming is disabled, same as the upstream deployment path
    return httpError(c, 'Streaming is disabled on this server', 405)
  }
  if (c.req.method === 'DELETE') {
    if (isModernMcpProtocol(mcpHeader(c, MCP_PROTOCOL_VERSION_HEADER))) {
      return rejectModernMcpMethod(c, 'DELETE')
    }
    // the stateless generating session manager has nothing to terminate
    mcpSessionStore(generic).delete(c.req.header(MCP_SESSION_ID_HEADER) ?? '')
    return c.body(null, 200)
  }
  if (c.req.method === 'HEAD') {
    return c.body(null, 200)
  }
  if (c.req.method !== 'POST') {
    // ServeHTTP falls through to http.NotFound for every other method
    return httpError(c, '404 page not found', 404)
  }

  // Check content type
  const mediaType = parseMediaType(c.req.header('content-type') ?? '')
  if (mediaType !== 'application/json') {
    return httpError(c, "Invalid content type: must be 'application/json'", 400)
  }

  const raw = await c.req.text()
  let envelope: unknown
  try {
    envelope = JSON.parse(raw)
  } catch {
    return jsonRpcErrorResponse(c, null, -32700, 'request body is not valid json')
  }
  // strings are normalized, but numbers only matter where Go decodes them
  envelope = sanitizeJsonValue(envelope, raw, false)
  // the transport unmarshals into a fixed envelope struct, so anything that is
  // not a JSON object (or null) fails to parse
  if (envelope !== null && !isPlainObject(envelope)) {
    return jsonRpcErrorResponse(c, null, -32700, 'request body is not valid json')
  }
  const message: Record<string, unknown> = isPlainObject(envelope) ? envelope : {}
  const rawMethod = message.method
  if (rawMethod !== undefined && rawMethod !== null && typeof rawMethod !== 'string') {
    return jsonRpcErrorResponse(c, null, -32700, 'request body is not valid json')
  }

  const method = typeof rawMethod === 'string' ? rawMethod : ''
  // the envelope keeps the raw id, so an explicit null still counts as present
  const hasRawId = 'id' in message
  const resultEmpty = isJsonEmpty(message.result)
  const errorEmpty = isJsonEmpty(message.error)

  // detect ping/empty responses, they skip session ID validation
  if (method === '' && hasRawId && resultEmpty && errorEmpty) {
    return c.body(null, 202)
  }

  const era = detectMcpEra(c, message)
  // the raw ID unmarshaled into an any, nil when Go cannot decode it
  const requestId = (hasNonFiniteNumber(message.id) ? null : (message.id ?? null)) as JsonRpcId

  // sampling responses are answered before the session is prepared
  if (method === '' && hasRawId && (message.result !== undefined || message.error !== undefined)) {
    if (era.modern) {
      return jsonRpcErrorResponse(
        c,
        requestId,
        -32600,
        `client-to-server responses are not supported in protocol version ${MCP_MODERN_PROTOCOL_VERSION}: server-initiated requests were replaced by multi round-trip requests`,
      )
    }
    return handleMcpSamplingResponse(c, raw, generic)
  }

  const isInitialize = method === 'initialize' && !era.modern
  let sessionId = ''
  if (era.modern) {
    // 2026-07-28 has no sessions: Mcp-Session-Id is ignored and never minted
    const rejected = validateModernMcpRequest(c, era, requestId)
    if (rejected !== null) {
      return rejected
    }
  } else if (isInitialize) {
    sessionId = generateMcpSessionId()
  } else {
    sessionId = c.req.header(MCP_SESSION_ID_HEADER) ?? ''
    if (!validateMcpSessionId(sessionId)) {
      return httpError(c, 'Invalid session ID', 404)
    }
    touchMcpSession(sessionId, generic)
  }

  const response = await handleMcpMessage(c, pathDeviceKey, message, raw)
  if (!response) {
    return c.body(null, 202)
  }

  if (isMcpStream(response)) {
    // the acknowledgement notification upgrades the response to SSE
    const body = response.stream.map((event) => `event: message\ndata: ${marshalJson(event)}\n\n`).join('')
    return bodyResp(c, body, 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  }

  const headers: Record<string, string> = { 'content-type': CONTENT_TYPE_JSON }
  if (isInitialize && sessionId !== '') {
    // send the session ID back to the client and register the session
    headers[MCP_SESSION_ID_HEADER] = sessionId
    rememberMcpSession(sessionId, generic)
  }
  // 2026-07-28 maps JSON-RPC error codes onto HTTP status codes
  let status = 200
  if (era.modern && isPlainObject(response.error) && typeof response.error.code === 'number') {
    status = mcpHttpStatusForError(response.error.code)
  }
  return bodyResp(c, encodeJsonLine(response), status, headers)
}

// validateModernRequest: the transport level checks of a 2026-07-28 POST
function validateModernMcpRequest(c: AppContext, era: McpEra, id: JsonRpcId): Response | null {
  const reject = (code: number, message: string) => jsonRpcErrorResponse(c, id, code, message)
  // streams are no longer resumable
  if (mcpHeader(c, 'Last-Event-ID') !== '') {
    return reject(
      MCP_HEADER_MISMATCH,
      `Last-Event-ID is not supported in protocol version ${MCP_MODERN_PROTOCOL_VERSION}: streams are not resumable, re-issue the request with a new ID`,
    )
  }
  // the version must be stated in both the header and the body, and agree
  if (era.headerVersion === '') {
    return reject(
      MCP_HEADER_MISMATCH,
      `${MCP_PROTOCOL_VERSION_HEADER} header is required for requests carrying ${MCP_META_PROTOCOL_VERSION}`,
    )
  }
  if (era.metaVersion === '') {
    return reject(-32602, `missing or invalid _meta field ${MCP_META_PROTOCOL_VERSION}`)
  }
  if (era.headerVersion !== era.metaVersion) {
    return reject(
      MCP_HEADER_MISMATCH,
      `${MCP_PROTOCOL_VERSION_HEADER} header ${era.headerVersion} does not match request ${MCP_META_PROTOCOL_VERSION} ${era.metaVersion}`,
    )
  }
  if (!MCP_VALID_PROTOCOL_VERSIONS.includes(era.metaVersion)) {
    return bodyResp(c, encodeJsonLine(mcpUnsupportedVersionError(id, era.metaVersion)), 400, {
      'content-type': CONTENT_TYPE_JSON,
    })
  }
  return null
}

// httpStatusForJSONRPCError
function mcpHttpStatusForError(code: number): number {
  switch (code) {
    case -32601:
      return 404
    case MCP_HEADER_MISMATCH:
    case MCP_MISSING_REQUIRED_CLIENT_CAPABILITY:
    case MCP_UNSUPPORTED_PROTOCOL_VERSION:
    case -32600:
    case -32602:
    case -32700:
      return 400
    default:
      return 200
  }
}

// rejectModernSessionMethod: GET and DELETE are gone from the 2026-07-28 transport
function rejectModernMcpMethod(c: AppContext, verb: string) {
  c.header('Allow', 'POST')
  return httpError(
    c,
    `${verb} is not supported in protocol version ${MCP_MODERN_PROTOCOL_VERSION}: server-to-client messages use subscriptions/listen`,
    405,
  )
}

function handleMcpSamplingResponse(c: AppContext, raw: string, generic: boolean) {
  const sessionId = c.req.header(MCP_SESSION_ID_HEADER) ?? ''
  if (sessionId === '') {
    return httpError(c, 'Missing session ID for sampling response', 400)
  }
  if (!validateMcpSessionId(sessionId)) {
    return httpError(c, 'Invalid session ID', 404)
  }
  // the raw id is unmarshaled into an int64, so only an integer literal fits
  if (!isInt64Literal(rawJsonMember(raw, 'id'))) {
    return httpError(c, 'Invalid request ID in sampling response', 400)
  }
  if (!hasActiveMcpSession(sessionId, generic)) {
    return httpError(c, 'No active session found for the given session ID', 404)
  }
  // this server never issues sampling requests, so nothing is ever pending
  return httpError(c, 'No pending sampling request found for the given request ID', 400)
}

// every top level member as a (key, raw literal) pair in body order, so numeric
// precision, notation and duplicated keys survive JSON.parse
function rawJsonMembers(raw: string): [string, string][] {
  const members: [string, string][] = []
  let i = 0

  const skipSpace = () => {
    while (i < raw.length && /\s/.test(raw[i])) {
      i += 1
    }
  }
  const readString = (): string | null => {
    const start = i
    i += 1
    while (i < raw.length) {
      if (raw[i] === '\\') {
        i += 2
        continue
      }
      if (raw[i] === '"') {
        i += 1
        try {
          return JSON.parse(raw.slice(start, i)) as string
        } catch {
          return null
        }
      }
      i += 1
    }
    return null
  }
  const skipValue = (): boolean => {
    skipSpace()
    if (i >= raw.length) {
      return false
    }
    const char = raw[i]
    if (char === '"') {
      return readString() !== null
    }
    if (char === '{' || char === '[') {
      const stack: string[] = [char]
      i += 1
      while (i < raw.length && stack.length > 0) {
        const inner = raw[i]
        if (inner === '"') {
          if (readString() === null) {
            return false
          }
          continue
        }
        if (inner === '{' || inner === '[') {
          stack.push(inner)
        } else if (inner === '}' || inner === ']') {
          stack.pop()
        }
        i += 1
      }
      return stack.length === 0
    }
    while (i < raw.length && !/[,}\]\s]/.test(raw[i])) {
      i += 1
    }
    return true
  }

  skipSpace()
  if (raw[i] !== '{') {
    return members
  }
  i += 1

  for (;;) {
    skipSpace()
    if (i >= raw.length || raw[i] === '}') {
      return members
    }
    if (raw[i] !== '"') {
      return members
    }
    const key = readString()
    if (key === null) {
      return members
    }
    skipSpace()
    if (raw[i] !== ':') {
      return members
    }
    i += 1
    skipSpace()
    const valueStart = i
    if (!skipValue()) {
      return members
    }
    members.push([key, raw.slice(valueStart, i).trim()])
    skipSpace()
    if (raw[i] === ',') {
      i += 1
      continue
    }
    return members
  }
}

// the literal at a nested member path, following each level's raw text
function rawJsonPath(raw: string, path: string[]): string | null {
  let current: string | null = raw
  for (const name of path) {
    if (current === null) {
      return null
    }
    current = rawJsonMember(current, name)
  }
  return current
}

// the literal a single top level member was written with
function rawJsonMember(raw: string, name: string): string | null {
  for (const [key, literal] of rawJsonMembers(raw)) {
    if (key === name) {
      return literal
    }
  }
  return null
}

// every top level member in body order, so duplicated keys are all visible the
// way encoding/json sees them
function jsonTopLevelMembers(raw: string, checkNumbers: boolean): JsonMember[] {
  const members: JsonMember[] = []
  for (const [key, literal] of rawJsonMembers(raw)) {
    let value: unknown
    try {
      value = JSON.parse(literal)
    } catch {
      return members
    }
    try {
      value = sanitizeJsonValue(value, literal, checkNumbers)
    } catch {
      // leave the raw value in place, the type check reports it
    }
    members.push({ key, value })
  }
  return members
}

function isInt64Literal(literal: string | null): boolean {
  if (literal === null) {
    return false
  }
  if (literal === 'null') {
    // unmarshalling null leaves the int64 at zero
    return true
  }
  if (!/^-?[0-9]+$/.test(literal)) {
    return false
  }
  const value = BigInt(literal)
  return value >= -(2n ** 63n) && value <= 2n ** 63n - 1n
}

// The typed request each method unmarshals into: the params field itself plus
// the fields inside params, checked in JSON encounter order like encoding/json,
// which keeps decoding after a type error and reports the first one.
type McpFieldCheck = {
  kind: 'object' | 'string' | 'array' | 'bool' | 'int64' | 'map'
  field: string
  type: string
  children?: McpFieldChecks
  // per element checks for arrays of structs
  elements?: McpFieldChecks
  // element type for arrays of primitives
  elementKind?: 'string'
  // a map whose values are left undecoded (json.RawMessage like), so a float
  // Go cannot represent is not an error
  opaqueValues?: boolean
}
type McpFieldChecks = Record<string, McpFieldCheck>

// _meta decodes through Meta.UnmarshalJSON into a map[string]any
function mcpMetaCheck(field: string): McpFieldCheck {
  return { kind: 'map', field, type: 'map[string]interface {}' }
}

const MCP_CLIENT_CAPABILITIES_FIELDS: McpFieldChecks = {
  extensions: {
    kind: 'map',
    field: 'ClientCapabilities.params.capabilities.extensions',
    type: 'map[string]interface {}',
  },
  experimental: {
    kind: 'map',
    field: 'ClientCapabilities.params.capabilities.experimental',
    type: 'map[string]interface {}',
  },
  roots: {
    kind: 'object',
    field: 'ClientCapabilities.params.capabilities.roots',
    type: 'struct { ListChanged bool "json:\\"listChanged,omitempty\\"" }',
    children: {
      listChanged: {
        kind: 'bool',
        field: '.params.capabilities.roots.listChanged',
        type: 'bool',
      },
    },
  },
  sampling: {
    kind: 'object',
    field: 'ClientCapabilities.params.capabilities.sampling',
    type: 'mcp.SamplingCapability',
    children: {
      context: {
        kind: 'object',
        field: 'SamplingCapability.params.capabilities.sampling.context',
        type: 'struct {}',
      },
      tools: {
        kind: 'object',
        field: 'SamplingCapability.params.capabilities.sampling.tools',
        type: 'struct {}',
      },
    },
  },
  elicitation: {
    kind: 'object',
    field: 'ClientCapabilities.params.capabilities.elicitation',
    type: 'mcp.ElicitationCapability',
    children: {
      form: {
        kind: 'object',
        field: 'ElicitationCapability.params.capabilities.elicitation.form',
        type: 'struct {}',
      },
      url: {
        kind: 'object',
        field: 'ElicitationCapability.params.capabilities.elicitation.url',
        type: 'struct {}',
      },
    },
  },
  tasks: {
    kind: 'object',
    field: 'ClientCapabilities.params.capabilities.tasks',
    type: 'mcp.TasksCapability',
    children: {
      list: {
        kind: 'object',
        field: 'TasksCapability.params.capabilities.tasks.list',
        type: 'struct {}',
      },
      cancel: {
        kind: 'object',
        field: 'TasksCapability.params.capabilities.tasks.cancel',
        type: 'struct {}',
      },
      requests: {
        kind: 'object',
        field: 'TasksCapability.params.capabilities.tasks.requests',
        type: 'mcp.TaskRequestsCapability',
        children: {
          tools: {
            kind: 'object',
            field: 'TaskRequestsCapability.params.capabilities.tasks.requests.tools',
            type: 'struct { Call *struct {} "json:\\"call,omitempty\\"" }',
            children: {
              call: {
                kind: 'object',
                field: '.params.capabilities.tasks.requests.tools.call',
                type: 'struct {}',
              },
            },
          },
          sampling: {
            kind: 'object',
            field: 'TaskRequestsCapability.params.capabilities.tasks.requests.sampling',
            type: 'struct { CreateMessage *struct {} "json:\\"createMessage,omitempty\\"" }',
            children: {
              createMessage: {
                kind: 'object',
                field: '.params.capabilities.tasks.requests.sampling.createMessage',
                type: 'struct {}',
              },
            },
          },
          elicitation: {
            kind: 'object',
            field: 'TaskRequestsCapability.params.capabilities.tasks.requests.elicitation',
            type: 'struct { Create *struct {} "json:\\"create,omitempty\\"" }',
            children: {
              create: {
                kind: 'object',
                field: '.params.capabilities.tasks.requests.elicitation.create',
                type: 'struct {}',
              },
            },
          },
        },
      },
    },
  },
}

const MCP_PARAMS_FIELDS: Record<string, McpFieldChecks> = Object.assign(Object.create(null), {
  // InitializeParams shadows the embedded Request.Params, so it has no _meta
  initialize: {
    protocolVersion: { kind: 'string', field: 'InitializeParams.params.protocolVersion', type: 'string' },
    capabilities: {
      kind: 'object',
      field: 'InitializeParams.params.capabilities',
      type: 'mcp.ClientCapabilities',
      children: MCP_CLIENT_CAPABILITIES_FIELDS,
    },
    clientInfo: {
      kind: 'object',
      field: 'InitializeParams.params.clientInfo',
      type: 'mcp.Implementation',
      children: {
        name: { kind: 'string', field: 'Implementation.params.clientInfo.name', type: 'string' },
        version: { kind: 'string', field: 'Implementation.params.clientInfo.version', type: 'string' },
        title: { kind: 'string', field: 'Implementation.params.clientInfo.title', type: 'string' },
        description: {
          kind: 'string',
          field: 'Implementation.params.clientInfo.description',
          type: 'string',
        },
        websiteUrl: {
          kind: 'string',
          field: 'Implementation.params.clientInfo.websiteUrl',
          type: 'string',
        },
        icons: {
          kind: 'array',
          field: 'Implementation.params.clientInfo.icons',
          type: '[]mcp.Icon',
          elements: {
            src: { kind: 'string', field: 'Icon.params.clientInfo.icons.src', type: 'string' },
            mimeType: { kind: 'string', field: 'Icon.params.clientInfo.icons.mimeType', type: 'string' },
            sizes: {
              kind: 'array',
              field: 'Icon.params.clientInfo.icons.sizes',
              type: '[]string',
              elementKind: 'string',
            },
            theme: { kind: 'string', field: 'Icon.params.clientInfo.icons.theme', type: 'mcp.IconTheme' },
          },
        },
      },
    },
  },
  ping: {
    _meta: mcpMetaCheck('RequestParams.Request.params._meta'),
  },
  'tools/list': {
    cursor: {
      kind: 'string',
      field: 'PaginatedParams.PaginatedRequest.params.cursor',
      type: 'mcp.Cursor',
    },
    _meta: mcpMetaCheck('PaginatedParams.PaginatedRequest.params._meta'),
  },
  // decoded by CallToolParams.UnmarshalJSON; arguments is only decoded (into an
  // any) once every other field has, see mcpCallTool
  'tools/call': {
    name: { kind: 'string', field: 'CallToolRequest.params.name', type: 'string' },
    _meta: mcpMetaCheck('CallToolRequest.params._meta'),
    task: {
      kind: 'object',
      field: 'CallToolRequest.params.task',
      type: 'mcp.TaskParams',
      children: {
        ttl: { kind: 'int64', field: 'CallToolRequest.params.task.ttl', type: 'int64' },
      },
    },
    inputResponses: {
      kind: 'map',
      field: 'CallToolRequest.params.MultiRoundTripParams.inputResponses',
      type: 'mcp.InputResponses',
      opaqueValues: true,
    },
    requestState: {
      kind: 'string',
      field: 'CallToolRequest.params.MultiRoundTripParams.requestState',
      type: 'string',
    },
  },
  'server/discover': {
    _meta: mcpMetaCheck('DiscoverParams.params._meta'),
  },
  'subscriptions/listen': {
    notifications: {
      kind: 'object',
      field: 'SubscriptionsListenParams.params.notifications',
      type: 'mcp.SubscriptionFilter',
      children: {
        toolsListChanged: {
          kind: 'bool',
          field: 'SubscriptionFilter.params.notifications.toolsListChanged',
          type: 'bool',
        },
        promptsListChanged: {
          kind: 'bool',
          field: 'SubscriptionFilter.params.notifications.promptsListChanged',
          type: 'bool',
        },
        resourcesListChanged: {
          kind: 'bool',
          field: 'SubscriptionFilter.params.notifications.resourcesListChanged',
          type: 'bool',
        },
        resourceSubscriptions: {
          kind: 'array',
          field: 'SubscriptionFilter.params.notifications.resourceSubscriptions',
          type: '[]string',
          elementKind: 'string',
        },
      },
    },
    _meta: mcpMetaCheck('SubscriptionsListenParams.params._meta'),
  },
})

function validateMcpParams(method: string, params: Record<string, unknown>, rawParams: string | null): string | null {
  const checks = Object.hasOwn(MCP_PARAMS_FIELDS, method) ? MCP_PARAMS_FIELDS[method] : undefined
  if (checks === undefined) {
    return null
  }
  return validateMcpFields(params, checks, rawParams)
}

// raw is the literal of the object being checked, so numbers can be judged the
// way they were written
function validateMcpFields(params: Record<string, unknown>, checks: McpFieldChecks, raw: string | null): string | null {
  for (const key of Object.keys(params)) {
    const check = Object.hasOwn(checks, key) ? checks[key] : undefined
    if (check === undefined) {
      // encoding/json ignores unknown fields
      continue
    }
    const value = params[key]
    if (value === null || value === undefined) {
      // JSON null leaves the field untouched
      continue
    }
    const literal = raw === null ? null : rawJsonMember(raw, key)
    const typeError = `json: cannot unmarshal ${goJsonKind(value)} into Go struct field ${check.field} of type ${check.type}`
    if (check.kind === 'array') {
      if (!Array.isArray(value)) {
        return typeError
      }
      if (check.elementKind === 'string') {
        for (const element of value) {
          if (element !== null && element !== undefined && typeof element !== 'string') {
            return `json: cannot unmarshal ${goJsonKind(element)} into Go struct field ${check.field} of type string`
          }
        }
      }
      if (check.elements !== undefined) {
        for (const element of value) {
          if (element === null || element === undefined) {
            continue
          }
          if (!isPlainObject(element)) {
            return `json: cannot unmarshal ${goJsonKind(element)} into Go struct field ${check.field} of type ${check.type.replace(/^\[\]/, '')}`
          }
          const nested = validateMcpFields(element, check.elements, null)
          if (nested !== null) {
            return nested
          }
        }
      }
      continue
    }
    if (check.kind === 'bool') {
      if (typeof value !== 'boolean') {
        return typeError
      }
      continue
    }
    if (check.kind === 'int64') {
      if (typeof value !== 'number') {
        return typeError
      }
      // only an in-range integer literal decodes into an int64
      if (literal !== null && !isInt64Literal(literal)) {
        return `json: cannot unmarshal number ${literal} into Go struct field ${check.field} of type ${check.type}`
      }
      continue
    }
    if (check.kind === 'map') {
      if (!isPlainObject(value)) {
        return typeError
      }
      // values decode into interface{}, where a float Go cannot represent fails
      if (!check.opaqueValues && hasNonFiniteNumber(value)) {
        return `json: cannot unmarshal number ${overflowingNumberLiteral(literal ?? '')} into Go struct field ${check.field} of type float64`
      }
      continue
    }
    if (check.kind === 'object') {
      if (!isPlainObject(value)) {
        return typeError
      }
      if (check.children !== undefined) {
        const nested = validateMcpFields(value, check.children, literal)
        if (nested !== null) {
          return nested
        }
      }
      continue
    }
    if (typeof value !== 'string') {
      return typeError
    }
  }
  return null
}

type McpEra = {
  // the request declared protocol version 2026-07-28 or later
  modern: boolean
  // the version in params._meta, or '' when absent or not decodable
  metaVersion: string
  // the Mcp-Protocol-Version header, or ''
  headerVersion: string
}

// a response the transport streams as SSE events instead of one JSON body
type McpStream = { stream: Record<string, unknown>[] }
type McpReply = Record<string, unknown> | McpStream

function isMcpStream(reply: McpReply): reply is McpStream {
  return Array.isArray((reply as McpStream).stream)
}

// params._meta as a { params: { _meta *mcp.Meta } } wrapper decodes it: null
// when params or _meta is missing, or when the wrapper fails to decode
function mcpRequestMeta(message: Record<string, unknown>): Record<string, unknown> | null {
  const params = message.params
  if (!isPlainObject(params)) {
    return null
  }
  const meta = params._meta
  // Meta.UnmarshalJSON decodes into a map[string]any
  if (!isPlainObject(meta) || hasNonFiniteNumber(meta)) {
    return null
  }
  return meta
}

function mcpMetaProtocolVersion(meta: Record<string, unknown> | null): string {
  const version = meta === null ? undefined : meta[MCP_META_PROTOCOL_VERSION]
  return typeof version === 'string' ? version : ''
}

// detectRequestEra: either the body or the header naming 2026-07-28 or later
// makes the request modern
function detectMcpEra(c: AppContext, message: Record<string, unknown>): McpEra {
  const headerVersion = mcpHeader(c, MCP_PROTOCOL_VERSION_HEADER)
  const metaVersion = mcpMetaProtocolVersion(mcpRequestMeta(message))
  return {
    modern: isModernMcpProtocol(metaVersion) || isModernMcpProtocol(headerVersion),
    metaVersion,
    headerVersion,
  }
}

async function handleMcpMessage(
  c: AppContext,
  pathDeviceKey: string,
  message: Record<string, unknown>,
  raw: string,
): Promise<McpReply | null> {
  const id = (message.id ?? null) as JsonRpcId

  // the base message decodes the ID into an any, so a number Go cannot represent
  // fails the whole message
  if (hasNonFiniteNumber(message.id)) {
    return jsonRpcError(null, -32700, 'Failed to parse message')
  }

  // the base message unmarshals jsonrpc into a string field
  if (message.jsonrpc !== undefined && message.jsonrpc !== null && typeof message.jsonrpc !== 'string') {
    return jsonRpcError(null, -32700, 'Failed to parse message')
  }

  // Check for valid JSONRPC version
  if (message.jsonrpc !== '2.0') {
    return jsonRpcError(id, -32600, 'Invalid JSON-RPC version')
  }

  // notifications carry no ID and get no reply
  if (message.id === undefined || message.id === null) {
    if (message.params !== undefined && message.params !== null && !isPlainObject(message.params)) {
      return jsonRpcError(null, -32700, 'Failed to parse notification')
    }
    return null
  }

  // a response to a request sent by the server
  if (message.result !== undefined && message.result !== null) {
    return null
  }

  const method = typeof message.method === 'string' ? message.method : ''

  // extractRequestProtocolInfo: only a _meta naming 2026-07-28 or later makes
  // the request modern, which then has to carry its client capabilities
  const meta = mcpRequestMeta(message)
  const protocolVersion = mcpMetaProtocolVersion(meta)
  const modern = isModernMcpProtocol(protocolVersion)
  if (modern && meta !== null) {
    const capabilities = meta[MCP_META_CLIENT_CAPABILITIES]
    if (capabilities === undefined || capabilities === null) {
      return jsonRpcError(
        id,
        MCP_MISSING_REQUIRED_CLIENT_CAPABILITY,
        `missing required client capability: ${goQuote(MCP_META_CLIENT_CAPABILITIES)}`,
      )
    }
    if (
      !isPlainObject(capabilities) ||
      validateMcpFields(capabilities, MCP_CLIENT_CAPABILITIES_FIELDS, null) !== null
    ) {
      return jsonRpcError(
        id,
        MCP_HEADER_MISMATCH,
        `header mismatch: invalid _meta field ${MCP_META_CLIENT_CAPABILITIES}`,
      )
    }
    if (!MCP_VALID_PROTOCOL_VERSIONS.includes(protocolVersion)) {
      return mcpUnsupportedVersionError(id, protocolVersion)
    }
    const headerError = validateMcpStandardHeaders(c, method, message.params)
    if (headerError !== null) {
      return jsonRpcError(id, MCP_HEADER_MISMATCH, headerError)
    }
  }

  if (modern && MCP_REMOVED_IN_MODERN_METHODS.has(method)) {
    return jsonRpcError(id, -32601, `${goQuote(method)} was removed in protocol version ${MCP_MODERN_PROTOCOL_VERSION}`)
  }
  if (!modern && MCP_MODERN_ONLY_METHODS.has(method)) {
    return jsonRpcError(
      id,
      -32601,
      `${goQuote(method)} requires protocol version ${MCP_MODERN_PROTOCOL_VERSION} or later`,
    )
  }

  const unsupported = Object.hasOwn(MCP_UNSUPPORTED_METHODS, method) ? MCP_UNSUPPORTED_METHODS[method] : undefined
  if (unsupported !== undefined) {
    return jsonRpcError(id, -32601, unsupported)
  }

  const paramsTypes = Object.hasOwn(MCP_PARAMS_TYPES, method) ? MCP_PARAMS_TYPES[method] : undefined
  if (paramsTypes === undefined) {
    return jsonRpcError(id, -32601, `Method ${method} not found`)
  }

  // the method-specific request type is unmarshaled before dispatch
  const rawParams = message.params
  if (rawParams !== undefined && rawParams !== null && !isPlainObject(rawParams)) {
    const [fieldPath, paramsType] = paramsTypes
    return jsonRpcError(
      id,
      -32600,
      unparsableMessage(
        method,
        `json: cannot unmarshal ${goJsonKind(rawParams)} into Go struct field ${fieldPath} of type ${paramsType}`,
      ),
    )
  }
  const params = isPlainObject(rawParams) ? rawParams : {}
  const generic = pathDeviceKey === ''

  const fieldError = validateMcpParams(method, params, rawJsonMember(raw, 'params'))
  if (fieldError !== null) {
    return jsonRpcError(id, -32600, unparsableMessage(method, fieldError))
  }

  switch (method) {
    case 'initialize': {
      return jsonRpcResult(id, {
        protocolVersion: negotiateMcpProtocolVersion(params.protocolVersion),
        // WithToolCapabilities(false): listChanged is omitted
        capabilities: { tools: {} },
        serverInfo: mcpServerInfo(generic),
      })
    }
    case 'ping':
      return jsonRpcResult(id, {})
    case 'tools/list':
      return mcpListTools(id, params, generic, modern)
    case 'tools/call':
      return mcpCallTool(c, pathDeviceKey, id, params, raw, modern)
    case 'server/discover':
      return jsonRpcResult(
        id,
        decorateMcpResult(
          {
            supportedVersions: MCP_VALID_PROTOCOL_VERSIONS,
            capabilities: { tools: {} },
          },
          generic,
          true,
        ),
      )
    case 'subscriptions/listen':
      return mcpSubscriptionsListen(id, generic)
    default:
      return jsonRpcError(id, -32601, `Method ${method} not found`)
  }
}

function mcpServerInfo(generic: boolean): Record<string, unknown> {
  return {
    name: generic ? MCP_SERVER_NAME : MCP_SERVER_NAME_SPECIFIC,
    version: INFO_VERSION,
  }
}

// decorateResponse: a 2026-07-28 result names the server in _meta and carries
// resultType, plus the default caching hints on list and discover results
function decorateMcpResult(
  result: Record<string, unknown>,
  generic: boolean,
  cacheable: boolean,
): Record<string, unknown> {
  const decorated: Record<string, unknown> = {
    _meta: { [MCP_META_SERVER_INFO]: mcpServerInfo(generic) },
    resultType: 'complete',
  }
  if (cacheable) {
    decorated.ttlMs = 0
    decorated.cacheScope = 'private'
  }
  return Object.assign(decorated, result)
}

// subscriptions/listen: this server has no listChanged capability, so nothing
// can be subscribed to; the stream carries the acknowledgement and closes.
// Upstream races the acknowledgement against the response and drops it about
// half the time; it is always sent here.
function mcpSubscriptionsListen(id: JsonRpcId, generic: boolean): McpStream {
  return {
    stream: [
      {
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { _meta: { [MCP_META_SUBSCRIPTION_ID]: id }, notifications: {} },
      },
      jsonRpcResult(id, {
        _meta: { [MCP_META_SERVER_INFO]: mcpServerInfo(generic), [MCP_META_SUBSCRIPTION_ID]: id },
        resultType: 'complete',
      }),
    ],
  }
}

function mcpUnsupportedVersionError(id: JsonRpcId, version: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: MCP_UNSUPPORTED_PROTOCOL_VERSION,
      message: `unsupported protocol version: ${goQuote(version)} (supported: [${MCP_VALID_PROTOCOL_VERSIONS.join(' ')}])`,
      data: { supported: MCP_VALID_PROTOCOL_VERSIONS, requested: version },
    },
  }
}

// ValidateStandardHeaders: Mcp-Method mirrors the method, and Mcp-Name mirrors
// params.name for tools/call and prompts/get, params.uri for resources/read
function validateMcpStandardHeaders(c: AppContext, method: string, rawParams: unknown): string | null {
  const headerMethod = mcpHeaderBytes(c, MCP_METHOD_HEADER)
  if (headerMethod.length === 0) {
    return `header mismatch: ${MCP_METHOD_HEADER}: missing required header`
  }
  const methodBytes = utf8Bytes(method)
  if (!sameBytes(headerMethod, methodBytes)) {
    return `header mismatch: ${MCP_METHOD_HEADER}: header value ${goQuote(headerMethod)} does not match body value ${goQuote(methodBytes)}`
  }

  const nameField = method === 'resources/read' ? 'uri' : method === 'tools/call' || method === 'prompts/get' ? 'name' : null
  if (nameField === null) {
    return null
  }
  const headerName = mcpHeaderBytes(c, MCP_NAME_HEADER)
  if (headerName.length === 0) {
    return `header mismatch: ${MCP_NAME_HEADER}: missing required header for method ${goQuote(method)}`
  }
  const decoded = decodeMcpHeaderValue(headerName)
  if (decoded === null) {
    return `header mismatch: ${MCP_NAME_HEADER}: invalid Base64 encoding`
  }
  const params = isPlainObject(rawParams) ? rawParams : {}
  const bodyName = params[nameField]
  if (bodyName !== undefined && bodyName !== null && typeof bodyName !== 'string') {
    return `header mismatch: ${MCP_NAME_HEADER}: failed to extract name from parameters for method ${goQuote(method)}`
  }
  const bodyBytes = utf8Bytes(typeof bodyName === 'string' ? bodyName : '')
  if (!sameBytes(decoded, bodyBytes)) {
    return `header mismatch: ${MCP_NAME_HEADER}: header value ${goQuote(decoded)} does not match body value ${goQuote(bodyBytes)}`
  }
  return null
}

// DecodeHeaderValue: a value wrapped in =?base64?...?= carries Base64 bytes
function decodeMcpHeaderValue(value: number[]): number[] | null {
  const text = String.fromCharCode(...value)
  const prefix = '=?base64?'
  const suffix = '?='
  if (!text.startsWith(prefix) || !text.slice(prefix.length).endsWith(suffix)) {
    return value
  }
  const decoded = goStdBase64DecodeBytes(text.slice(prefix.length, text.length - suffix.length))
  return Array.isArray(decoded) ? decoded : null
}

function mcpListTools(
  id: JsonRpcId,
  params: Record<string, unknown>,
  generic: boolean,
  modern: boolean,
): Record<string, unknown> {
  const rawCursor = params.cursor
  const cursor = typeof rawCursor === 'string' ? rawCursor : ''
  let after = ''
  if (cursor !== '') {
    const decoded = goStdBase64Decode(cursor)
    if (typeof decoded !== 'string') {
      return jsonRpcError(id, -32602, `illegal base64 data at input byte ${decoded.at}`)
    }
    after = decoded
  }

  const tools = cursor === '' || MCP_TOOL_NAME > after ? [mcpNotifyTool(generic)] : []
  return jsonRpcResult(id, modern ? decorateMcpResult({ tools }, generic, true) : { tools })
}

async function mcpCallTool(
  c: AppContext,
  pathDeviceKey: string,
  id: JsonRpcId,
  params: Record<string, unknown>,
  raw: string,
  modern: boolean,
): Promise<Record<string, unknown>> {
  // Arguments is decoded into an any after the rest of the params, so an
  // unrepresentable float fails the request
  if (hasNonFiniteNumber(params.arguments)) {
    return jsonRpcError(
      id,
      -32600,
      unparsableMessage(
        'tools/call',
        `json: cannot unmarshal number ${overflowingNumberLiteral(rawJsonPath(raw, ['params', 'arguments']) ?? raw)} into Go struct field CallToolRequest.params of type float64`,
      ),
    )
  }
  // CallToolResult marshals through a map, so a decorated result has sorted keys
  const toolResult = (result: Record<string, unknown>) =>
    jsonRpcResult(
      id,
      modern
        ? sortedKeys({
            ...result,
            _meta: { [MCP_META_SERVER_INFO]: mcpServerInfo(pathDeviceKey === '') },
            resultType: 'complete',
          })
        : result,
    )

  const rawName = params.name
  const name = typeof rawName === 'string' ? rawName : ''
  if (name !== MCP_TOOL_NAME) {
    return jsonRpcError(id, -32602, `tool '${name}' not found: tool not found`)
  }

  if (!isPlainObject(params.arguments)) {
    return toolResult(mcpToolError('Invalid arguments format'))
  }
  const args = nullObject()
  assignParams(args, params.arguments)

  // Resolve device_key: tool args > context (from URL)
  let deviceKey = typeof args.device_key === 'string' ? args.device_key : ''
  if (pathDeviceKey !== '') {
    deviceKey = pathDeviceKey
  }
  if (deviceKey === '') {
    return toolResult(mcpToolError('device_key is required'))
  }
  args.device_key = deviceKey

  let code = 0
  let err: Error | null = null
  try {
    ;[code, err] = await push(c.env.DB, args)
  } catch (panic) {
    // WithRecovery turns a handler panic into a JSON-RPC internal error
    return jsonRpcError(
      id,
      -32603,
      `panic recovered in ${MCP_TOOL_NAME} tool handler: ${(panic as Error).message}`,
    )
  }

  if (err) {
    return toolResult(mcpToolError(`Failed to send notification: ${err.message} (code ${code})`))
  }
  return toolResult({
    content: [{ type: 'text', text: 'Notification sent successfully' }],
  })
}

// Keys are emitted in the order Go's map marshaling produces (sorted), so the
// serialized tool matches mcp-go byte for byte.
function mcpNotifyTool(includeDeviceKey: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    badge: { description: 'Badge number', type: 'number' },
    body: { description: 'Notification content', type: 'string' },
    call: { description: "Set to '1' to repeat the notification ringtone", type: 'string' },
    copy: { description: 'Text to copy on copy action', type: 'string' },
  }
  if (includeDeviceKey) {
    properties.device_key = { description: 'Device Key', type: 'string' }
  }
  Object.assign(properties, {
    group: { description: 'Notification group', type: 'string' },
    icon: { description: 'Notification icon URL', type: 'string' },
    image: { description: 'Notification image URL', type: 'string' },
    isArchive: {
      description: "Set to '1' to save the notification or any other value to skip saving",
      type: 'string',
    },
    level: {
      description: 'Notification level',
      enum: ['critical', 'active', 'timeSensitive', 'passive'],
      type: 'string',
    },
    markdown: { description: 'Basic Markdown notification content. Overrides body.', type: 'string' },
    sound: { description: 'Notification sound', type: 'string' },
    subtitle: { description: 'Notification subtitle', type: 'string' },
    title: { description: 'Notification title', type: 'string' },
    ttl: {
      description: 'Time to live in seconds for archived messages; expired items are automatically deleted',
      type: 'number',
    },
    url: { description: 'Click action URL', type: 'string' },
    volume: {
      default: 5,
      description: 'Alert volume for important notification',
      maximum: 10,
      minimum: 0,
      type: 'number',
    },
  })

  return {
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description: 'Send a notification to a device via Bark',
    inputSchema: {
      properties,
      required: includeDeviceKey ? ['device_key'] : [],
      type: 'object',
    },
    name: MCP_TOOL_NAME,
  }
}

function mcpToolError(text: string): Record<string, unknown> {
  return {
    content: [{ type: 'text', text }],
    isError: true,
  }
}

function unparsableMessage(method: string, reason: string): string {
  return `unparsable ${method} request: ${reason}`
}

// NegotiateLegacyVersion: initialize can never negotiate 2026-07-28 or later
function negotiateMcpProtocolVersion(requested: unknown): string {
  const version = typeof requested === 'string' && requested !== '' ? requested : MCP_FALLBACK_PROTOCOL_VERSION
  return MCP_VALID_PROTOCOL_VERSIONS.includes(version) && !isModernMcpProtocol(version)
    ? version
    : MCP_LATEST_LEGACY_PROTOCOL_VERSION
}

// versions compare as ISO dates, so anything sorting after 2026-07-28 is modern
function isModernMcpProtocol(version: string): boolean {
  return version >= MCP_MODERN_PROTOCOL_VERSION
}

function generateMcpSessionId(): string {
  return `${MCP_SESSION_ID_PREFIX}${crypto.randomUUID()}`
}

function mcpSessionStore(generic: boolean): Map<string, number> {
  return generic ? mcpActiveSessions.generic : mcpActiveSessions.specific
}

function rememberMcpSession(sessionId: string, generic: boolean): void {
  const store = mcpSessionStore(generic)
  if (!store.has(sessionId) && store.size >= MCP_SESSION_LIMIT) {
    const oldest = store.keys().next()
    if (!oldest.done) {
      store.delete(oldest.value)
    }
  }
  store.set(sessionId, Date.now())
}

// touchSession: every legacy POST carrying the session keeps it alive
function touchMcpSession(sessionId: string, generic: boolean): void {
  const store = mcpSessionStore(generic)
  if (store.has(sessionId)) {
    store.set(sessionId, Date.now())
  }
}

// the idle sweeper has removed a session once it went 10 minutes untouched
function hasActiveMcpSession(sessionId: string, generic: boolean): boolean {
  const store = mcpSessionStore(generic)
  const lastActive = store.get(sessionId)
  if (lastActive === undefined) {
    return false
  }
  if (Date.now() - lastActive >= MCP_SESSION_IDLE_TTL_MS) {
    store.delete(sessionId)
    return false
  }
  return true
}

// StatelessGeneratingSessionIdManager only validates the format, not existence
function validateMcpSessionId(sessionId: string): boolean {
  if (!sessionId.startsWith(MCP_SESSION_ID_PREFIX)) {
    return false
  }
  return isParsableUuid(sessionId.slice(MCP_SESSION_ID_PREFIX.length))
}

// mirrors the shapes google/uuid.Parse accepts, including its lenient 38 byte form
function isParsableUuid(value: string): boolean {
  let candidate = value
  if (candidate.length === 45) {
    if (candidate.slice(0, 9).toLowerCase() !== 'urn:uuid:') {
      return false
    }
    candidate = candidate.slice(9)
  } else if (candidate.length === 38) {
    // Parse only strips the first byte and ignores the last one
    candidate = candidate.slice(1, 37)
  }
  if (candidate.length === 36) {
    return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(candidate)
  }
  if (candidate.length === 32) {
    return /^[0-9a-fA-F]{32}$/.test(candidate)
  }
  return false
}

// isJSONEmpty: absent, null, {} and [] all count as empty
function isJsonEmpty(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true
  }
  if (Array.isArray(value)) {
    return value.length === 0
  }
  return isPlainObject(value) && Object.keys(value).length === 0
}

// base64.StdEncoding.DecodeString, a port of decodeQuantum so CorruptInputError
// offsets land exactly where Go reports them
function goStdBase64Decode(src: string): string | { at: number } {
  const decoded = goStdBase64DecodeBytes(src)
  return Array.isArray(decoded) ? new TextDecoder().decode(new Uint8Array(decoded)) : decoded
}

function goStdBase64DecodeBytes(src: string): number[] | { at: number } {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes: number[] = []
  let si = 0

  while (si < src.length) {
    const dbuf = [0, 0, 0, 0]
    let dlen = 4
    let failed: { at: number } | null = null

    for (let j = 0; j < 4; j += 1) {
      if (si === src.length) {
        if (j === 0) {
          // the quantum ended on a boundary
          dlen = 0
          break
        }
        // StdEncoding is padded, so a short quantum is corrupt
        failed = { at: si - j }
        break
      }

      const char = src[si]
      si += 1
      const index = alphabet.indexOf(char)
      if (index !== -1) {
        dbuf[j] = index
        continue
      }
      if (char === '\n' || char === '\r') {
        j -= 1
        continue
      }
      if (char !== '=') {
        failed = { at: si - 1 }
        break
      }

      // padding
      if (j === 0 || j === 1) {
        failed = { at: si - 1 }
        break
      }
      if (j === 2) {
        while (si < src.length && (src[si] === '\n' || src[si] === '\r')) {
          si += 1
        }
        if (si === src.length) {
          failed = { at: src.length }
          break
        }
        if (src[si] !== '=') {
          failed = { at: si - 1 }
          break
        }
        si += 1
      }
      while (si < src.length && (src[si] === '\n' || src[si] === '\r')) {
        si += 1
      }
      if (si < src.length) {
        // trailing garbage
        failed = { at: si }
        break
      }
      dlen = j
      break
    }

    if (failed !== null) {
      return failed
    }
    if (dlen === 0) {
      break
    }

    const value = (dbuf[0] << 18) | (dbuf[1] << 12) | (dbuf[2] << 6) | dbuf[3]
    if (dlen >= 2) {
      bytes.push((value >> 16) & 0xff)
    }
    if (dlen >= 3) {
      bytes.push((value >> 8) & 0xff)
    }
    if (dlen === 4) {
      bytes.push(value & 0xff)
    }
  }

  return bytes
}

function sortedKeys(value: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    sorted[key] = value[key]
  }
  return sorted
}

function utf8Bytes(value: string): number[] {
  return Array.from(new TextEncoder().encode(value))
}

function sameBytes(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

// a request header as Go's http.Header.Get returns it
function mcpHeader(c: AppContext, name: string): string {
  return goDecodeUtf8(mcpHeaderBytes(c, name))
}

// Go compares header values as raw bytes; the Workers runtime has already
// decoded them as UTF-8 (invalid bytes arrive as U+FFFD)
function mcpHeaderBytes(c: AppContext, name: string): number[] {
  return utf8Bytes(c.req.header(name) ?? '')
}

// string(bytes) as encoding/json writes it: every invalid byte becomes U+FFFD
function goDecodeUtf8(bytes: number[]): string {
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const [rune, width] = goDecodeRune(bytes, i)
    out += rune === null ? '\uFFFD' : String.fromCodePoint(rune)
    i += width
  }
  return out
}

// utf8.DecodeRune: null for an invalid encoding, which always consumes 1 byte
function goDecodeRune(bytes: number[], i: number): [number | null, number] {
  const b0 = bytes[i]
  if (b0 < 0x80) {
    return [b0, 1]
  }
  const cont = (k: number, lo = 0x80, hi = 0xbf) => i + k < bytes.length && bytes[i + k] >= lo && bytes[i + k] <= hi
  if (b0 >= 0xc2 && b0 <= 0xdf && cont(1)) {
    return [((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f), 2]
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const lo = b0 === 0xe0 ? 0xa0 : 0x80
    const hi = b0 === 0xed ? 0x9f : 0xbf
    if (cont(1, lo, hi) && cont(2)) {
      return [((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f), 3]
    }
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const lo = b0 === 0xf0 ? 0x90 : 0x80
    const hi = b0 === 0xf4 ? 0x8f : 0xbf
    if (cont(1, lo, hi) && cont(2) && cont(3)) {
      return [
        ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f),
        4,
      ]
    }
  }
  return [null, 1]
}

// strconv.Quote
function goQuote(value: string | number[]): string {
  const bytes = typeof value === 'string' ? utf8Bytes(value) : value
  const hex = (n: number, width: number) => n.toString(16).padStart(width, '0')
  let out = '"'
  let i = 0
  while (i < bytes.length) {
    const [rune, width] = goDecodeRune(bytes, i)
    i += width
    if (rune === null) {
      out += `\\x${hex(bytes[i - 1], 2)}`
      continue
    }
    if (rune === 0x22 || rune === 0x5c) {
      out += `\\${String.fromCharCode(rune)}`
      continue
    }
    const char = String.fromCodePoint(rune)
    if (char === ' ' || /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(char)) {
      out += char
      continue
    }
    const named: Record<number, string> = { 7: 'a', 8: 'b', 12: 'f', 10: 'n', 13: 'r', 9: 't', 11: 'v' }
    if (named[rune] !== undefined) {
      out += `\\${named[rune]}`
    } else if (rune < 0x20 || rune === 0x7f) {
      out += `\\x${hex(rune, 2)}`
    } else if (rune < 0x10000) {
      out += `\\u${hex(rune, 4)}`
    } else {
      out += `\\U${hex(rune, 8)}`
    }
  }
  return `${out}"`
}

function jsonRpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

// writeJSONRPCError always answers 400
function jsonRpcErrorResponse(c: AppContext, id: JsonRpcId, code: number, message: string) {
  return bodyResp(c, encodeJsonLine(jsonRpcError(id, code, message)), 400, { 'content-type': CONTENT_TYPE_JSON })
}

// modeled after net/http's http.Error
function httpError(c: AppContext, message: string, status: 400 | 404 | 405) {
  return bodyResp(c, `${message}\n`, status, {
    'content-type': CONTENT_TYPE_TEXT,
    'x-content-type-options': 'nosniff',
  })
}

function encodeJsonLine(value: unknown): string {
  return `${marshalJson(value)}\n`
}

// both jsoniter and encoding/json escape <, >, & and the line separators
function marshalJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

// Fiber's c.JSON uses application/json with no charset and no trailing newline
function jsonResp(c: AppContext, value: unknown, status = 200) {
  return bodyResp(c, marshalJson(value), status, { 'content-type': CONTENT_TYPE_JSON })
}

// c.SendString leaves fasthttp's default content type in place
function textResp(c: AppContext, value: string, status = 200) {
  return bodyResp(c, value, status, { 'content-type': CONTENT_TYPE_TEXT })
}

// fasthttp always reports the Content-Length of the body it would have sent,
// which matters for HEAD requests where the body itself is dropped
function bodyResp(c: AppContext, body: string, status: number, headers: Record<string, string>) {
  return c.body(body, status as 200, { ...headers, 'content-length': String(byteLength(body)) })
}

async function push(db: D1Database, params: Record<string, unknown>): Promise<[number, Error | null]> {
  const msg: PushMessage = {
    id: '',
    deviceToken: '',
    deviceType: DEVICE_TYPE_IOS,
    deviceKey: '',
    subtitle: '',
    title: '',
    body: '',
    sound: '1107',
    extParams: nullObject(),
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
    const record = await deviceTokenByKey(db, msg.deviceKey)
    msg.deviceToken = record.token
    msg.deviceType = record.type
  } catch (err) {
    return [400, new Error(`failed to get device token: ${(err as Error).message}`)]
  }

  const apnsResp = await pushToApns(msg)
  if (apnsResp.status === 410 || (apnsResp.status === 400 && apnsResp.reason.includes('BadDeviceToken'))) {
    try {
      await clearDeviceTokenByKey(db, msg.deviceKey)
    } catch {
      // upstream ignores the error while clearing an invalid token
    }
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
    'apns-topic': msg.deviceType === DEVICE_TYPE_WATCHOS ? APNS_WATCHOS_TOPIC : APNS_TOPIC,
    'apns-push-type': pushIsDelete ? 'background' : 'alert',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 24 * 60 * 60),
    'content-type': 'application/json; charset=utf-8',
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
  const payload = nullObject()
  const aps = nullObject()
  aps['mutable-content'] = 1

  if (deleteMode) {
    aps['content-available'] = 1
  } else {
    const alert = nullObject()
    if (msg.title !== '') {
      alert.title = msg.title
    }
    if (msg.subtitle !== '') {
      alert.subtitle = msg.subtitle
    }
    if (msg.body !== '') {
      alert.body = msg.body
    }
    aps.alert = alert

    aps.sound = msg.sound
    aps.category = 'myNotificationCategory'

    if ('group' in msg.extParams) {
      const group = msg.extParams.group
      if (typeof group !== 'string') {
        // upstream asserts group.(string) and the panic surfaces as a 500
        throw new Error(`interface conversion: interface {} is ${goTypeName(group)}, not string`)
      }
      if (group !== '') {
        aps['thread-id'] = group
      }
    }
  }

  payload.aps = aps
  for (const [key, value] of Object.entries(msg.extParams)) {
    payload[key.toLowerCase()] = goFormatValue(value)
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

type DeviceRecord = {
  token: string
  type: string
}

async function deviceTokenByKey(db: D1Database, key: string): Promise<DeviceRecord> {
  const row = await db
    .prepare('SELECT device_token, device_type FROM devices WHERE device_key = ?1 LIMIT 1')
    .bind(key)
    .first<{ device_token: string; device_type: string | null }>()
  if (!row) {
    throw new Error(`failed to get [${key}] device token from database`)
  }
  if (row.device_token.length === 0) {
    throw new Error('device token invalid')
  }
  return { token: row.device_token, type: normalizeDeviceType(row.device_type ?? '') }
}

// strings.ToLower maps rune by rune, so U+0130 becomes a plain 'i' where
// String.prototype.toLowerCase appends a combining dot
function goToLower(value: string): string {
  return value.replace(/\u0130/g, 'i').toLowerCase()
}

function normalizeDeviceType(deviceType: string): string {
  return deviceType === '' ? DEVICE_TYPE_IOS : deviceType
}

async function saveDeviceTokenByKey(db: D1Database, key: string, token: string, deviceType: string): Promise<string> {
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
      INSERT INTO devices (device_key, device_token, device_type, created_at, updated_at)
      VALUES (?1, ?2, ?4, COALESCE((SELECT created_at FROM devices WHERE device_key = ?1), ?3), ?3)
      ON CONFLICT(device_key) DO UPDATE SET
        device_token = excluded.device_token,
        device_type = excluded.device_type,
        updated_at = excluded.updated_at
      `,
    )
    .bind(nextKey, token, now, normalizeDeviceType(deviceType))
    .run()

  return nextKey
}

async function clearDeviceTokenByKey(db: D1Database, key: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await db.prepare('UPDATE devices SET device_token = ?1, updated_at = ?2 WHERE device_key = ?3').bind('', now, key).run()
}

// shortuuid.New(): a UUIDv4 encoded with the base57 alphabet, padded to 22 chars
function generateDeviceKey(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80

  let num = 0n
  for (const byte of bytes) {
    num = (num << 8n) | BigInt(byte)
  }

  const base = BigInt(SHORTUUID_ALPHABET.length)
  let key = ''
  while (num > 0n) {
    key += SHORTUUID_ALPHABET[Number(num % base)]
    num /= base
  }
  return key.padEnd(SHORTUUID_PAD_LENGTH, SHORTUUID_ALPHABET[0])
}

function queryParams(
  requestUrl: string,
  lowercaseKeys: boolean,
  checkBrackets: boolean,
): Record<string, unknown> {
  const url = new URL(requestUrl)
  const out = nullObject()
  for (const [key, value] of url.searchParams.entries()) {
    if (checkBrackets) {
      assertBalancedBrackets(key)
    }
    out[lowercaseKeys ? key.toLowerCase() : key] = value
  }
  return out
}

// fasthttp only fills PostArgs / MultipartForm for the matching content types,
// and it compares the raw header value case sensitively.
async function formParams(c: AppContext): Promise<Record<string, unknown>> {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    return {}
  }

  const contentType = c.req.header('content-type') ?? ''
  if (contentType.startsWith('multipart/form-data')) {
    // route_push takes form.Value[key][0]
    return multipartParams(c, 'first')
  }

  if (!contentType.startsWith('application/x-www-form-urlencoded')) {
    return {}
  }

  return urlEncodedParams(await c.req.text(), true, false)
}

async function multipartParams(c: AppContext, pick: 'first' | 'last'): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.parseBody({ all: true })
    const out = nullObject()
    for (const [key, value] of Object.entries(body)) {
      if (Array.isArray(value)) {
        const strings = value.filter((item): item is string => typeof item === 'string')
        if (strings.length > 0) {
          out[key] = pick === 'first' ? strings[0] : strings[strings.length - 1]
        }
        continue
      }
      if (typeof value === 'string') {
        out[key] = value
      }
    }
    return out
  } catch {
    return nullObject()
  }
}

function urlEncodedParams(raw: string, lowercaseKeys: boolean, checkBrackets: boolean): Record<string, unknown> {
  const out = nullObject()
  if (raw.trim() === '') {
    return out
  }
  for (const [key, value] of new URLSearchParams(raw).entries()) {
    if (checkBrackets) {
      assertBalancedBrackets(key)
    }
    out[lowercaseKeys ? key.toLowerCase() : key] = value
  }
  return out
}

// parseParamSquareBrackets rejects keys whose brackets do not balance
function assertBalancedBrackets(key: string): void {
  if (!key.includes('[')) {
    // parseParamSquareBrackets is only called for bracket notation keys
    return
  }
  let open = 0
  for (const char of key) {
    if (char === '[') {
      open += 1
    } else if (char === ']') {
      open -= 1
      if (open < 0) {
        throw new Error('unmatched brackets')
      }
    }
  }
  if (open > 0) {
    throw new Error('unmatched brackets')
  }
}

type JsonMember = { key: string; value: unknown }

type BodyParserResult = {
  params: Record<string, unknown>
  kind: 'json' | 'form' | 'multipart' | 'xml'
  members?: JsonMember[]
}

// Ctx.BodyParser: pick the decoder from the content type, or fail with 422.
async function fiberBodyParser(c: AppContext, goTypeName: string): Promise<BodyParserResult> {
  const rawContentType = c.req.header('content-type') ?? ''
  let ctype = parseVendorSpecificContentType(rawContentType.toLowerCase())
  const semicolon = ctype.indexOf(';')
  if (semicolon !== -1) {
    ctype = ctype.slice(0, semicolon)
  }

  if (ctype.endsWith('json')) {
    // decoding into a struct never materializes unknown fields as float64
    const checkNumbers = goTypeName.startsWith('map[')
    const raw = await c.req.text()
    const params = jsonBodyParams(raw, goTypeName, checkNumbers)
    return { params, kind: 'json', members: jsonTopLevelMembers(raw, checkNumbers) }
  }
  if (ctype === 'application/x-www-form-urlencoded') {
    // the decoder is driven by fasthttp's PostArgs, which needs the raw header
    if (!rawContentType.startsWith('application/x-www-form-urlencoded')) {
      return { params: nullObject(), kind: 'form' }
    }
    return { params: urlEncodedParams(await c.req.text(), false, true), kind: 'form' }
  }
  if (ctype === 'multipart/form-data') {
    if (!rawContentType.startsWith('multipart/form-data')) {
      return { params: nullObject(), kind: 'multipart' }
    }
    if (!/boundary=/i.test(rawContentType)) {
      throw new Error('request Content-Type has bad boundary or is not multipart/form-data')
    }
    // the schema decoder assigns each repeated value in turn, so the last wins
    const params = await multipartParams(c, 'last')
    for (const key of Object.keys(params)) {
      assertBalancedBrackets(key)
    }
    return { params, kind: 'multipart' }
  }
  if (ctype === 'text/xml' || ctype === 'application/xml') {
    return { params: xmlBodyParams(await c.req.text()), kind: 'xml' }
  }

  throw unprocessableEntity()
}

function jsonBodyParams(raw: string, goTypeName: string, checkNumbers = true): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(goJsonSyntaxError(raw))
  }
  if (parsed === null) {
    // unmarshalling null leaves the target untouched
    return nullObject()
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`json: cannot unmarshal ${goJsonKind(parsed)} into Go value of type ${goTypeName}`)
  }
  return sanitizeJsonValue(parsed, raw, checkNumbers) as Record<string, unknown>
}

// encoding/json rejects floats it cannot represent and replaces unpaired
// surrogates with U+FFFD
function sanitizeJsonValue(value: unknown, raw: string, checkNumbers: boolean): unknown {
  if (typeof value === 'number') {
    if (checkNumbers && !Number.isFinite(value)) {
      throw new Error(
        `json: cannot unmarshal number ${overflowingNumberLiteral(raw)} into Go value of type float64`,
      )
    }
    return value
  }
  if (typeof value === 'string') {
    return replaceLoneSurrogates(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, raw, checkNumbers))
  }
  if (isPlainObject(value)) {
    const out = nullObject()
    for (const key of Object.keys(value)) {
      out[replaceLoneSurrogates(key)] = sanitizeJsonValue(value[key], raw, checkNumbers)
    }
    return out
  }
  return value
}

function hasNonFiniteNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasNonFiniteNumber(item))
  }
  if (isPlainObject(value)) {
    return Object.keys(value).some((key) => hasNonFiniteNumber(value[key]))
  }
  return false
}

function overflowingNumberLiteral(raw: string): string {
  const matches = raw.match(/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?[eE][+-]?[0-9]+/g) ?? []
  for (const literal of matches) {
    if (!Number.isFinite(Number(literal))) {
      return literal
    }
  }
  return 'value'
}

function replaceLoneSurrogates(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

// An encoding/xml-compatible binder: the root element's direct child elements
// bind by local name, and only their direct character data counts.
function xmlBodyParams(raw: string): Record<string, unknown> {
  // the decoder rewrites \r\n and \r into \n before parsing
  const scanner = new XmlScanner(raw.replace(/\r\n?/g, '\n'))
  const out = nullObject()

  // Unmarshal skips character data and directives before the first start element
  let token = scanner.next()
  while (token.kind !== 'start') {
    if (token.kind === 'eof') {
      throw xmlError('unexpected EOF')
    }
    if (token.kind === 'end') {
      throw xmlError(`unexpected end element </${token.name}>`)
    }
    token = scanner.next()
  }

  const root = token
  if (root.selfClosing) {
    return out
  }

  const open: string[] = []
  let child: { name: string; text: string } | null = null

  for (;;) {
    const next = scanner.next()
    if (next.kind === 'eof') {
      throw xmlError('unexpected EOF')
    }
    if (next.kind === 'skip') {
      continue
    }
    if (next.kind === 'text') {
      if (child !== null && open.length === 0) {
        child.text += next.text
      }
      continue
    }
    if (next.kind === 'start') {
      if (child === null) {
        if (next.selfClosing) {
          out[localName(next.name)] = ''
        } else {
          child = { name: next.name, text: '' }
        }
      } else if (!next.selfClosing) {
        open.push(next.name)
      }
      continue
    }

    // end tag
    if (child === null) {
      if (next.name !== root.name) {
        throw xmlError(`element <${root.name}> closed by </${next.name}>`)
      }
      return out
    }
    if (open.length === 0) {
      if (next.name !== child.name) {
        throw xmlError(`element <${child.name}> closed by </${next.name}>`)
      }
      out[localName(child.name)] = child.text
      child = null
      continue
    }
    const expected = open.pop() as string
    if (next.name !== expected) {
      throw xmlError(`element <${expected}> closed by </${next.name}>`)
    }
  }
}

function localName(name: string): string {
  const colon = name.indexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

function xmlError(reason: string): Error {
  return new Error(`failed to unmarshal: XML syntax error on line 1: ${reason}`)
}

type XmlToken =
  | { kind: 'eof' }
  | { kind: 'skip' }
  | { kind: 'text'; text: string }
  | { kind: 'start'; name: string; selfClosing: boolean }
  | { kind: 'end'; name: string }

const XML_SPACE = ' \t\n'

class XmlScanner {
  private readonly src: string
  private pos = 0

  constructor(src: string) {
    this.src = src
  }

  next(): XmlToken {
    if (this.pos >= this.src.length) {
      return { kind: 'eof' }
    }

    if (this.src[this.pos] !== '<') {
      const nextTag = this.src.indexOf('<', this.pos)
      const end = nextTag === -1 ? this.src.length : nextTag
      const text = decodeXmlText(this.src.slice(this.pos, end))
      this.pos = end
      return { kind: 'text', text }
    }

    if (this.src.startsWith('<![CDATA[', this.pos)) {
      const end = this.src.indexOf(']]>', this.pos + 9)
      if (end === -1) {
        throw xmlError('unexpected EOF')
      }
      const text = this.src.slice(this.pos + 9, end)
      assertXmlCharacters(text)
      this.pos = end + 3
      return { kind: 'text', text }
    }
    if (this.src.startsWith('<!--', this.pos)) {
      const end = this.src.indexOf('-->', this.pos + 4)
      if (end === -1) {
        throw xmlError('unexpected EOF')
      }
      if (this.src.slice(this.pos + 4, end).includes('--')) {
        throw xmlError('invalid sequence "--" not allowed in comments')
      }
      this.pos = end + 3
      return { kind: 'skip' }
    }
    if (this.src.startsWith('<?', this.pos)) {
      const end = this.src.indexOf('?>', this.pos + 2)
      if (end === -1) {
        throw xmlError('unexpected EOF')
      }
      const instruction = this.src.slice(this.pos + 2, end)
      // procInst reads the leading XML name as the target and ignores the rest
      const target = /^[^\s?]*/.exec(instruction)?.[0] ?? ''
      const name = xmlNamePrefix(target)
      if (name === '') {
        throw xmlError(`invalid XML name: ${target}`)
      }
      if (name === 'xml') {
        const version = /version\s*=\s*("([^"]*)"|'([^']*)')/.exec(instruction)
        const declaredVersion = version?.[2] ?? version?.[3]
        if (declaredVersion !== undefined && declaredVersion !== '1.0') {
          throw new Error(`failed to unmarshal: xml: unsupported version "${declaredVersion}"; only version 1.0 is supported`)
        }
        const encoding = /encoding\s*=\s*("([^"]*)"|'([^']*)')/.exec(instruction)
        const declared = encoding?.[2] ?? encoding?.[3]
        if (declared !== undefined && declared.toLowerCase() !== 'utf-8') {
          throw new Error(
            `failed to unmarshal: xml: encoding "${declared}" declared but Decoder.CharsetReader is nil`,
          )
        }
      }
      this.pos = end + 2
      return { kind: 'skip' }
    }
    if (this.src.startsWith('<!', this.pos)) {
      const after = this.src[this.pos + 2] ?? ''
      if (after === '-') {
        throw xmlError('invalid sequence <!- not part of <!--')
      }
      if (after === '[') {
        throw xmlError('invalid <![ sequence')
      }
      // any other <! ... > run is a directive, and directives are ignored
      this.skipDirective()
      return { kind: 'skip' }
    }
    if (this.src.startsWith('</', this.pos)) {
      const end = this.src.indexOf('>', this.pos)
      if (end === -1) {
        throw xmlError('unexpected EOF')
      }
      const raw = this.src.slice(this.pos + 2, end)
      if (raw !== '' && XML_SPACE.includes(raw[0])) {
        // the name has to follow </ immediately
        throw xmlError(`invalid XML name: ${raw}`)
      }
      const name = trimXmlSpace(raw)
      if (!isXmlName(name)) {
        throw xmlError(`invalid XML name: ${name}`)
      }
      this.pos = end + 1
      return { kind: 'end', name }
    }

    return this.readStartTag()
  }

  private readStartTag(): { kind: 'start'; name: string; selfClosing: boolean } {
    let i = this.pos + 1
    const nameStart = i
    while (i < this.src.length && !XML_SPACE.includes(this.src[i]) && this.src[i] !== '/' && this.src[i] !== '>') {
      i += 1
    }
    const name = this.src.slice(nameStart, i)
    if (!isXmlName(name)) {
      throw xmlError(`invalid XML name: ${name}`)
    }

    // attributes, whose quoted values may hold '>' but never '<'
    let selfClosing = false
    for (;;) {
      while (i < this.src.length && XML_SPACE.includes(this.src[i])) {
        i += 1
      }
      if (i >= this.src.length) {
        throw xmlError('unexpected EOF')
      }
      if (this.src[i] === '>') {
        i += 1
        break
      }
      if (this.src.startsWith('/>', i)) {
        selfClosing = true
        i += 2
        break
      }

      const attrStart = i
      while (
        i < this.src.length &&
        !XML_SPACE.includes(this.src[i]) &&
        this.src[i] !== '=' &&
        this.src[i] !== '/' &&
        this.src[i] !== '>'
      ) {
        i += 1
      }
      const attrName = this.src.slice(attrStart, i)
      if (!isXmlName(attrName)) {
        throw xmlError(`invalid XML name: ${attrName}`)
      }
      while (i < this.src.length && XML_SPACE.includes(this.src[i])) {
        i += 1
      }
      if (this.src[i] !== '=') {
        throw xmlError(`attribute name without = in element <${name}>`)
      }
      i += 1
      while (i < this.src.length && XML_SPACE.includes(this.src[i])) {
        i += 1
      }
      const quote = this.src[i]
      if (quote !== '"' && quote !== "'") {
        throw xmlError(`unquoted or missing attribute value in element <${name}>`)
      }
      const close = this.src.indexOf(quote, i + 1)
      if (close === -1) {
        throw xmlError('unexpected EOF')
      }
      const value = this.src.slice(i + 1, close)
      if (value.includes('<')) {
        throw xmlError(`invalid characters inside attribute value of <${name}>`)
      }
      decodeXmlText(value)
      i = close + 1
    }

    this.pos = i
    return { kind: 'start', name, selfClosing }
  }

  // rawToken accumulates a directive until an unquoted '>' at depth zero, where
  // '<' raises the depth and an embedded <!-- --> comment is skipped entirely
  private skipDirective(): void {
    let i = this.pos + 2
    let depth = 0
    let quote = ''
    while (i < this.src.length) {
      const char = this.src[i]
      if (quote === '' && char === '>' && depth === 0) {
        this.pos = i + 1
        return
      }
      if (char === '"' || char === "'") {
        if (quote === '') {
          quote = char
        } else if (quote === char) {
          quote = ''
        }
        i += 1
        continue
      }
      if (quote === '') {
        if (char === '>') {
          depth -= 1
          i += 1
          continue
        }
        if (char === '<') {
          if (this.src.startsWith('<!--', i)) {
            const end = this.src.indexOf('-->', i + 4)
            if (end === -1) {
              throw xmlError('unexpected EOF')
            }
            i = end + 3
            continue
          }
          depth += 1
          i += 1
          continue
        }
      }
      i += 1
    }
    throw xmlError('unexpected EOF')
  }
}

function trimXmlSpace(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && XML_SPACE.includes(value[start])) {
    start += 1
  }
  while (end > start && XML_SPACE.includes(value[end - 1])) {
    end -= 1
  }
  return value.slice(start, end)
}

// encoding/xml's frozen XML 1.0 name tables, transcribed from the Go source
// (each entry is [lo, hi, stride]).
const XML_NAME_FIRST: [number, number, number][] = [
  [0x003a,0x003a,1], [0x0041,0x005a,1], [0x005f,0x005f,1], [0x0061,0x007a,1], [0x00c0,0x00d6,1],
  [0x00d8,0x00f6,1], [0x00f8,0x00ff,1], [0x0100,0x0131,1], [0x0134,0x013e,1], [0x0141,0x0148,1],
  [0x014a,0x017e,1], [0x0180,0x01c3,1], [0x01cd,0x01f0,1], [0x01f4,0x01f5,1], [0x01fa,0x0217,1],
  [0x0250,0x02a8,1], [0x02bb,0x02c1,1], [0x0386,0x0386,1], [0x0388,0x038a,1], [0x038c,0x038c,1],
  [0x038e,0x03a1,1], [0x03a3,0x03ce,1], [0x03d0,0x03d6,1], [0x03da,0x03e0,2], [0x03e2,0x03f3,1],
  [0x0401,0x040c,1], [0x040e,0x044f,1], [0x0451,0x045c,1], [0x045e,0x0481,1], [0x0490,0x04c4,1],
  [0x04c7,0x04c8,1], [0x04cb,0x04cc,1], [0x04d0,0x04eb,1], [0x04ee,0x04f5,1], [0x04f8,0x04f9,1],
  [0x0531,0x0556,1], [0x0559,0x0559,1], [0x0561,0x0586,1], [0x05d0,0x05ea,1], [0x05f0,0x05f2,1],
  [0x0621,0x063a,1], [0x0641,0x064a,1], [0x0671,0x06b7,1], [0x06ba,0x06be,1], [0x06c0,0x06ce,1],
  [0x06d0,0x06d3,1], [0x06d5,0x06d5,1], [0x06e5,0x06e6,1], [0x0905,0x0939,1], [0x093d,0x093d,1],
  [0x0958,0x0961,1], [0x0985,0x098c,1], [0x098f,0x0990,1], [0x0993,0x09a8,1], [0x09aa,0x09b0,1],
  [0x09b2,0x09b2,1], [0x09b6,0x09b9,1], [0x09dc,0x09dd,1], [0x09df,0x09e1,1], [0x09f0,0x09f1,1],
  [0x0a05,0x0a0a,1], [0x0a0f,0x0a10,1], [0x0a13,0x0a28,1], [0x0a2a,0x0a30,1], [0x0a32,0x0a33,1],
  [0x0a35,0x0a36,1], [0x0a38,0x0a39,1], [0x0a59,0x0a5c,1], [0x0a5e,0x0a5e,1], [0x0a72,0x0a74,1],
  [0x0a85,0x0a8b,1], [0x0a8d,0x0a8d,1], [0x0a8f,0x0a91,1], [0x0a93,0x0aa8,1], [0x0aaa,0x0ab0,1],
  [0x0ab2,0x0ab3,1], [0x0ab5,0x0ab9,1], [0x0abd,0x0ae0,35], [0x0b05,0x0b0c,1], [0x0b0f,0x0b10,1],
  [0x0b13,0x0b28,1], [0x0b2a,0x0b30,1], [0x0b32,0x0b33,1], [0x0b36,0x0b39,1], [0x0b3d,0x0b3d,1],
  [0x0b5c,0x0b5d,1], [0x0b5f,0x0b61,1], [0x0b85,0x0b8a,1], [0x0b8e,0x0b90,1], [0x0b92,0x0b95,1],
  [0x0b99,0x0b9a,1], [0x0b9c,0x0b9c,1], [0x0b9e,0x0b9f,1], [0x0ba3,0x0ba4,1], [0x0ba8,0x0baa,1],
  [0x0bae,0x0bb5,1], [0x0bb7,0x0bb9,1], [0x0c05,0x0c0c,1], [0x0c0e,0x0c10,1], [0x0c12,0x0c28,1],
  [0x0c2a,0x0c33,1], [0x0c35,0x0c39,1], [0x0c60,0x0c61,1], [0x0c85,0x0c8c,1], [0x0c8e,0x0c90,1],
  [0x0c92,0x0ca8,1], [0x0caa,0x0cb3,1], [0x0cb5,0x0cb9,1], [0x0cde,0x0cde,1], [0x0ce0,0x0ce1,1],
  [0x0d05,0x0d0c,1], [0x0d0e,0x0d10,1], [0x0d12,0x0d28,1], [0x0d2a,0x0d39,1], [0x0d60,0x0d61,1],
  [0x0e01,0x0e2e,1], [0x0e30,0x0e30,1], [0x0e32,0x0e33,1], [0x0e40,0x0e45,1], [0x0e81,0x0e82,1],
  [0x0e84,0x0e84,1], [0x0e87,0x0e88,1], [0x0e8a,0x0e8d,3], [0x0e94,0x0e97,1], [0x0e99,0x0e9f,1],
  [0x0ea1,0x0ea3,1], [0x0ea5,0x0ea7,2], [0x0eaa,0x0eab,1], [0x0ead,0x0eae,1], [0x0eb0,0x0eb0,1],
  [0x0eb2,0x0eb3,1], [0x0ebd,0x0ebd,1], [0x0ec0,0x0ec4,1], [0x0f40,0x0f47,1], [0x0f49,0x0f69,1],
  [0x10a0,0x10c5,1], [0x10d0,0x10f6,1], [0x1100,0x1100,1], [0x1102,0x1103,1], [0x1105,0x1107,1],
  [0x1109,0x1109,1], [0x110b,0x110c,1], [0x110e,0x1112,1], [0x113c,0x1140,2], [0x114c,0x1150,2],
  [0x1154,0x1155,1], [0x1159,0x1159,1], [0x115f,0x1161,1], [0x1163,0x1169,2], [0x116d,0x116e,1],
  [0x1172,0x1173,1], [0x1175,0x119e,41], [0x11a8,0x11ab,3], [0x11ae,0x11af,1], [0x11b7,0x11b8,1],
  [0x11ba,0x11ba,1], [0x11bc,0x11c2,1], [0x11eb,0x11f0,5], [0x11f9,0x11f9,1], [0x1e00,0x1e9b,1],
  [0x1ea0,0x1ef9,1], [0x1f00,0x1f15,1], [0x1f18,0x1f1d,1], [0x1f20,0x1f45,1], [0x1f48,0x1f4d,1],
  [0x1f50,0x1f57,1], [0x1f59,0x1f5b,2], [0x1f5d,0x1f5d,1], [0x1f5f,0x1f7d,1], [0x1f80,0x1fb4,1],
  [0x1fb6,0x1fbc,1], [0x1fbe,0x1fbe,1], [0x1fc2,0x1fc4,1], [0x1fc6,0x1fcc,1], [0x1fd0,0x1fd3,1],
  [0x1fd6,0x1fdb,1], [0x1fe0,0x1fec,1], [0x1ff2,0x1ff4,1], [0x1ff6,0x1ffc,1], [0x2126,0x2126,1],
  [0x212a,0x212b,1], [0x212e,0x212e,1], [0x2180,0x2182,1], [0x3007,0x3007,1], [0x3021,0x3029,1],
  [0x3041,0x3094,1], [0x30a1,0x30fa,1], [0x3105,0x312c,1], [0x4e00,0x9fa5,1], [0xac00,0xd7a3,1],
]

const XML_NAME_SECOND: [number, number, number][] = [
  [0x002d,0x002e,1], [0x0030,0x0039,1], [0x00b7,0x00b7,1], [0x02d0,0x02d1,1], [0x0300,0x0345,1],
  [0x0360,0x0361,1], [0x0387,0x0387,1], [0x0483,0x0486,1], [0x0591,0x05a1,1], [0x05a3,0x05b9,1],
  [0x05bb,0x05bd,1], [0x05bf,0x05bf,1], [0x05c1,0x05c2,1], [0x05c4,0x0640,124], [0x064b,0x0652,1],
  [0x0660,0x0669,1], [0x0670,0x0670,1], [0x06d6,0x06dc,1], [0x06dd,0x06df,1], [0x06e0,0x06e4,1],
  [0x06e7,0x06e8,1], [0x06ea,0x06ed,1], [0x06f0,0x06f9,1], [0x0901,0x0903,1], [0x093c,0x093c,1],
  [0x093e,0x094c,1], [0x094d,0x094d,1], [0x0951,0x0954,1], [0x0962,0x0963,1], [0x0966,0x096f,1],
  [0x0981,0x0983,1], [0x09bc,0x09bc,1], [0x09be,0x09bf,1], [0x09c0,0x09c4,1], [0x09c7,0x09c8,1],
  [0x09cb,0x09cd,1], [0x09d7,0x09d7,1], [0x09e2,0x09e3,1], [0x09e6,0x09ef,1], [0x0a02,0x0a3c,58],
  [0x0a3e,0x0a3f,1], [0x0a40,0x0a42,1], [0x0a47,0x0a48,1], [0x0a4b,0x0a4d,1], [0x0a66,0x0a6f,1],
  [0x0a70,0x0a71,1], [0x0a81,0x0a83,1], [0x0abc,0x0abc,1], [0x0abe,0x0ac5,1], [0x0ac7,0x0ac9,1],
  [0x0acb,0x0acd,1], [0x0ae6,0x0aef,1], [0x0b01,0x0b03,1], [0x0b3c,0x0b3c,1], [0x0b3e,0x0b43,1],
  [0x0b47,0x0b48,1], [0x0b4b,0x0b4d,1], [0x0b56,0x0b57,1], [0x0b66,0x0b6f,1], [0x0b82,0x0b83,1],
  [0x0bbe,0x0bc2,1], [0x0bc6,0x0bc8,1], [0x0bca,0x0bcd,1], [0x0bd7,0x0bd7,1], [0x0be7,0x0bef,1],
  [0x0c01,0x0c03,1], [0x0c3e,0x0c44,1], [0x0c46,0x0c48,1], [0x0c4a,0x0c4d,1], [0x0c55,0x0c56,1],
  [0x0c66,0x0c6f,1], [0x0c82,0x0c83,1], [0x0cbe,0x0cc4,1], [0x0cc6,0x0cc8,1], [0x0cca,0x0ccd,1],
  [0x0cd5,0x0cd6,1], [0x0ce6,0x0cef,1], [0x0d02,0x0d03,1], [0x0d3e,0x0d43,1], [0x0d46,0x0d48,1],
  [0x0d4a,0x0d4d,1], [0x0d57,0x0d57,1], [0x0d66,0x0d6f,1], [0x0e31,0x0e31,1], [0x0e34,0x0e3a,1],
  [0x0e46,0x0e46,1], [0x0e47,0x0e4e,1], [0x0e50,0x0e59,1], [0x0eb1,0x0eb1,1], [0x0eb4,0x0eb9,1],
  [0x0ebb,0x0ebc,1], [0x0ec6,0x0ec6,1], [0x0ec8,0x0ecd,1], [0x0ed0,0x0ed9,1], [0x0f18,0x0f19,1],
  [0x0f20,0x0f29,1], [0x0f35,0x0f39,2], [0x0f3e,0x0f3f,1], [0x0f71,0x0f84,1], [0x0f86,0x0f8b,1],
  [0x0f90,0x0f95,1], [0x0f97,0x0f97,1], [0x0f99,0x0fad,1], [0x0fb1,0x0fb7,1], [0x0fb9,0x0fb9,1],
  [0x20d0,0x20dc,1], [0x20e1,0x3005,3876], [0x302a,0x302f,1], [0x3031,0x3035,1], [0x3099,0x309a,1],
  [0x309d,0x309e,1], [0x30fc,0x30fe,1],
]

function inRangeTable(table: [number, number, number][], code: number): boolean {
  for (const [lo, hi, stride] of table) {
    if (code < lo) {
      return false
    }
    if (code <= hi) {
      return stride === 1 || (code - lo) % stride === 0
    }
  }
  return false
}

// xml.isNameString
function isXmlName(name: string): boolean {
  if (name === '') {
    return false
  }
  const codes = Array.from(name, (char) => char.codePointAt(0) as number)
  const head = codes[0]
  if (head !== 0x5f && head !== 0x3a && !inRangeTable(XML_NAME_FIRST, head)) {
    return false
  }
  for (const code of codes.slice(1)) {
    if (
      code === 0x5f ||
      code === 0x3a ||
      code === 0x2e ||
      code === 0x2d ||
      inRangeTable(XML_NAME_FIRST, code) ||
      inRangeTable(XML_NAME_SECOND, code)
    ) {
      continue
    }
    return false
  }
  // nsname rejects a name with more than one colon
  return (name.match(/:/g) ?? []).length <= 1
}

// the leading XML name of a string, used for processing instruction targets
function xmlNamePrefix(value: string): string {
  let prefix = ''
  for (const char of value) {
    const code = char.codePointAt(0) as number
    const ok =
      prefix === ''
        ? code === 0x5f || code === 0x3a || inRangeTable(XML_NAME_FIRST, code)
        : code === 0x5f ||
          code === 0x3a ||
          code === 0x2e ||
          code === 0x2d ||
          inRangeTable(XML_NAME_FIRST, code) ||
          inRangeTable(XML_NAME_SECOND, code)
    if (!ok) {
      break
    }
    prefix += char
  }
  return prefix
}

// character data: the five predefined entities plus numeric references
function decodeXmlText(value: string): string {
  let out = ''
  let i = 0
  while (i < value.length) {
    const char = value[i]
    if (char === ']' && value.startsWith(']]>', i)) {
      throw xmlError('unescaped ]]> not in CDATA section')
    }
    if (char !== '&') {
      out += char
      i += 1
      continue
    }

    const semicolon = value.indexOf(';', i)
    const name = semicolon === -1 ? '' : value.slice(i + 1, semicolon)
    if (semicolon === -1 || name === '' || /[\s&<>]/.test(name)) {
      throw xmlError(`invalid character entity &${value.slice(i + 1, i + 12)} (no semicolon)`)
    }

    if (/^#[0-9]+$/.test(name) || /^#x[0-9a-fA-F]+$/.test(name)) {
      const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      if (code > 0x10ffff) {
        throw xmlError(`invalid character entity &${name};`)
      }
      // string(rune) turns an unpaired surrogate into U+FFFD
      out += code >= 0xd800 && code <= 0xdfff ? '�' : String.fromCodePoint(code)
      i = semicolon + 1
      continue
    }

    switch (name) {
      case 'lt':
        out += '<'
        break
      case 'gt':
        out += '>'
        break
      case 'amp':
        out += '&'
        break
      case 'quot':
        out += '"'
        break
      case 'apos':
        out += "'"
        break
      default:
        throw xmlError(`invalid character entity &${name};`)
    }
    i = semicolon + 1
  }

  assertXmlCharacters(out)
  return out
}

function assertXmlCharacters(text: string): void {
  for (const char of text) {
    const code = char.codePointAt(0) as number
    if (!isXmlCharacter(code)) {
      throw xmlError(`illegal character code U+${code.toString(16).toUpperCase().padStart(4, '0')}`)
    }
  }
}

// xml.isInCharacterRange
function isXmlCharacter(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  )
}

// the common encoding/json syntax error messages
function goJsonSyntaxError(raw: string): string {
  let i = 0
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) {
    i += 1
  }
  if (i >= raw.length) {
    return 'unexpected end of JSON input'
  }

  const first = raw[i]
  if (!/[{[\-0-9"tfn]/.test(first)) {
    return `invalid character '${first}' looking for beginning of value`
  }
  if (first === '{') {
    let j = i + 1
    while (j < raw.length && /\s/.test(raw[j])) {
      j += 1
    }
    if (j < raw.length && raw[j] !== '"' && raw[j] !== '}') {
      return `invalid character '${raw[j]}' looking for beginning of object key string`
    }
  }
  return 'unexpected end of JSON input'
}

const UNPROCESSABLE_ENTITY = 'Unprocessable Entity'

function unprocessableEntity(): Error {
  return new Error(UNPROCESSABLE_ENTITY)
}

function isUnprocessableEntity(err: unknown): boolean {
  return err instanceof Error && err.message === UNPROCESSABLE_ENTITY
}

// Fiber keeps UnescapePath disabled, so route params stay percent-encoded and
// only title/subtitle/body are unescaped, exactly once.
function extractUrlPathParams(c: AppContext, hasPathParams: boolean): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  if (!hasPathParams) {
    // POST /push declares no route params
    return params
  }
  const segments = rawPathSegments(c)

  const deviceKey = segments[0] ?? ''
  if (deviceKey !== '') {
    params.device_key = deviceKey
  }

  let subtitle = ''
  let title = ''
  let body = ''
  if (segments.length === 2) {
    body = segments[1]
  } else if (segments.length === 3) {
    title = segments[1]
    body = segments[2]
  } else if (segments.length === 4) {
    title = segments[1]
    subtitle = segments[2]
    body = segments[3]
  }

  if (subtitle !== '') {
    params.subtitle = goQueryUnescape(subtitle)
  }
  if (title !== '') {
    params.title = goQueryUnescape(title)
  }
  if (body !== '') {
    params.body = goQueryUnescape(body)
  }

  return params
}

function rawPathSegments(c: AppContext): string[] {
  const trimmed = trimTrailingSlashes(rawPath(c.req.url))
  if (trimmed === '/' || trimmed === '') {
    return []
  }
  return trimmed.slice(1).split('/')
}

// the request path, sliced out of the URL so percent-encoding, case and dot
// segments survive exactly as Fiber's pathOriginal does
function rawPath(url: string): string {
  const start = url.indexOf('/', 8)
  if (start === -1) {
    return '/'
  }
  let end = url.length
  const query = url.indexOf('?', start)
  if (query !== -1) {
    end = query
  }
  const hash = url.indexOf('#', start)
  if (hash !== -1 && hash < end) {
    end = hash
  }
  const path = url.slice(start, end)
  return path === '' ? '/' : path
}

function replaceRawPath(url: string, pathname: string): string {
  const start = url.indexOf('/', 8)
  if (start === -1) {
    return url + pathname
  }
  let end = url.length
  const query = url.indexOf('?', start)
  if (query !== -1) {
    end = query
  }
  const hash = url.indexOf('#', start)
  if (hash !== -1 && hash < end) {
    end = hash
  }
  return url.slice(0, start) + pathname + url.slice(end)
}

// StrictRouting is disabled, so every trailing slash is stripped for matching
function trimTrailingSlashes(pathname: string): string {
  if (pathname.length <= 1) {
    return pathname
  }
  let end = pathname.length
  while (end > 0 && pathname[end - 1] === '/') {
    end -= 1
  }
  return pathname.slice(0, end)
}

// net/url QueryUnescape: '+' becomes a space and invalid escapes are errors.
function goQueryUnescape(value: string): string {
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (let i = 0; i < value.length; ) {
    const char = value[i]
    if (char === '%') {
      const hex = value.slice(i + 1, i + 3)
      if (hex.length < 2 || !isHexPair(hex)) {
        throw new Error(`invalid URL escape "${value.slice(i, i + 3)}"`)
      }
      bytes.push(parseInt(hex, 16))
      i += 3
      continue
    }
    if (char === '+') {
      bytes.push(0x20)
      i += 1
      continue
    }
    for (const byte of encoder.encode(char)) {
      bytes.push(byte)
    }
    i += 1
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

function isHexPair(hex: string): boolean {
  return /^[0-9a-fA-F]{2}$/.test(hex)
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

// html.EscapeString
function htmlEscapeString(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&#34;')
}

// mime.ParseMediaType, including its parameter validation
function parseMediaType(contentType: string): string | null {
  if (contentType === '') {
    return null
  }

  const semicolon = contentType.indexOf(';')
  const rawType = semicolon === -1 ? contentType : contentType.slice(0, semicolon)
  const mediaType = rawType.trim().toLowerCase()
  if (!/^[^\s()<>@,;:\\"/[\]?=]+\/[^\s()<>@,;:\\"/[\]?=]+$/.test(mediaType)) {
    return null
  }
  if (semicolon !== -1 && !hasValidMediaTypeParams(contentType.slice(semicolon + 1))) {
    return null
  }
  return mediaType
}

function hasValidMediaTypeParams(rest: string): boolean {
  // ParseMediaType tolerates a repeated parameter with an identical value
  const seen = new Map<string, string>()
  let remaining = rest
  let expectSeparator = false

  for (;;) {
    if (expectSeparator) {
      const next = remaining.replace(/^\s+/, '')
      if (next === '') {
        return true
      }
      // parameters must be separated by a semicolon
      if (!next.startsWith(';')) {
        return false
      }
      remaining = next.slice(1)
      expectSeparator = false
    }

    remaining = remaining.replace(/^\s+/, '')
    if (remaining === '') {
      return true
    }
    if (remaining.startsWith(';')) {
      // an empty parameter is a syntax error
      return false
    }

    const equals = remaining.indexOf('=')
    if (equals <= 0) {
      return false
    }
    const attribute = remaining.slice(0, equals).trim().toLowerCase()
    if (!isMediaTypeToken(attribute)) {
      return false
    }

    remaining = remaining.slice(equals + 1).replace(/^[ \t]+/, '')
    if (remaining.startsWith('"')) {
      let i = 1
      let closed = false
      while (i < remaining.length) {
        if (remaining[i] === '\\') {
          i += 2
          continue
        }
        if (remaining[i] === '"') {
          closed = true
          i += 1
          break
        }
        i += 1
      }
      if (!closed) {
        return false
      }
      const quoted = unescapeMediaTypeValue(remaining.slice(1, i - 1))
      if (seen.has(attribute) && seen.get(attribute) !== quoted) {
        return false
      }
      seen.set(attribute, quoted)
      remaining = remaining.slice(i)
      expectSeparator = true
      continue
    }

    const value = /^[^\s;]*/.exec(remaining)?.[0] ?? ''
    if (!isMediaTypeToken(value)) {
      return false
    }
    if (seen.has(attribute) && seen.get(attribute) !== value) {
      return false
    }
    seen.set(attribute, value)
    remaining = remaining.slice(value.length)
    expectSeparator = true
  }
}

// consumeValue drops a backslash only before a tspecial, so a backslash before an
// ordinary character stays in the value
function unescapeMediaTypeValue(quoted: string): string {
  let out = ''
  for (let i = 0; i < quoted.length; i += 1) {
    if (quoted[i] === '\\' && i + 1 < quoted.length && isMediaTypeSpecial(quoted[i + 1])) {
      out += quoted[i + 1]
      i += 1
      continue
    }
    out += quoted[i]
  }
  return out
}

function isMediaTypeSpecial(char: string): boolean {
  return '()<>@,;:\\"/[]?='.includes(char)
}

function isMediaTypeToken(value: string): boolean {
  return value !== '' && !/[\s()<>@,;:\\"/[\]?=]/.test(value)
}

// utils.ParseVendorSpecificContentType
function parseVendorSpecificContentType(contentType: string): string {
  const plusIndex = contentType.indexOf('+')
  if (plusIndex === -1) {
    return contentType
  }

  let parsableType: string
  const semiColonIndex = contentType.indexOf(';')
  if (semiColonIndex === -1) {
    parsableType = contentType.slice(plusIndex + 1)
  } else if (plusIndex < semiColonIndex) {
    parsableType = contentType.slice(plusIndex + 1, semiColonIndex)
  } else {
    return contentType.slice(0, semiColonIndex)
  }

  const slashIndex = contentType.indexOf('/')
  if (slashIndex === -1) {
    return contentType
  }

  return contentType.slice(0, slashIndex + 1) + parsableType
}

// routeDoPush picks V2 when the parsed content type starts with application/json
function isJsonPushContentType(rawContentType: string): boolean {
  return parseVendorSpecificContentType(rawContentType.toLowerCase()).startsWith('application/json')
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
    data: payload,
    timestamp: nowSeconds(),
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

// Go maps have no prototype chain, so params are collected in null-prototype
// objects and copied key by key; assigning __proto__ must stay a plain key.
function nullObject(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

function assignParams(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(source)) {
    target[key] = source[key]
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// the encoding/json name for a decoded JSON value
function goJsonKind(value: unknown): string {
  if (Array.isArray(value)) {
    return 'array'
  }
  switch (typeof value) {
    case 'string':
      return 'string'
    case 'number':
      return 'number'
    case 'boolean':
      return 'bool'
    case 'object':
      return value === null ? 'null' : 'object'
    default:
      return 'object'
  }
}

// the Go dynamic type of a value decoded from JSON, as printed in panics
function goTypeName(value: unknown): string {
  if (value === null || value === undefined) {
    return 'nil'
  }
  if (Array.isArray(value)) {
    return '[]interface {}'
  }
  switch (typeof value) {
    case 'string':
      return 'string'
    case 'number':
      return 'float64'
    case 'boolean':
      return 'bool'
    default:
      return 'map[string]interface {}'
  }
}

// fmt.Sprintf("%v", value) for values decoded from JSON
function goFormatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '<nil>'
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (typeof value === 'number') {
    return goFormatFloat(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => goFormatValue(item)).join(' ')}]`
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `map[${keys.map((key) => `${key}:${goFormatValue(value[key])}`).join(' ')}]`
  }
  return String(value)
}

// strconv.FormatFloat(value, 'g', -1, 64)
function goFormatFloat(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN'
  }
  if (value === Infinity) {
    return '+Inf'
  }
  if (value === -Infinity) {
    return '-Inf'
  }

  const negative = value < 0 || Object.is(value, -0)
  const magnitude = Math.abs(value)
  const sign = negative ? '-' : ''

  if (magnitude === 0) {
    return `${sign}0`
  }

  // toExponential() without arguments yields the shortest round-trip digits
  const [mantissa, rawExponent] = magnitude.toExponential().split('e')
  const exponent = Number(rawExponent)
  const digits = mantissa.replace('.', '')

  // 'g' with shortest precision switches to 'e' below -4 and at 6 or above
  if (exponent < -4 || exponent >= 6) {
    const exponentSign = exponent < 0 ? '-' : '+'
    const exponentDigits = String(Math.abs(exponent)).padStart(2, '0')
    return `${sign}${mantissa}e${exponentSign}${exponentDigits}`
  }

  const pointPosition = exponent + 1
  if (pointPosition <= 0) {
    return `${sign}0.${'0'.repeat(-pointPosition)}${digits}`
  }
  if (pointPosition >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPosition - digits.length)}`
  }
  return `${sign}${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`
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

// Fiber matches routes against a detection path that is lowercased (CaseSensitive
// off) and stripped of trailing slashes (StrictRouting off), while route params
// keep the original path. Rewrite the request the same way, but only lowercase a
// fixed route's literal segment when that route exists for this method.
function canonicalPathname(pathname: string, method: string): string {
  const trimmed = trimTrailingSlashes(pathname)
  if (trimmed === '') {
    // slash-only paths match no route at all
    return pathname
  }
  if (trimmed === '/') {
    return '/'
  }

  const segments = trimmed.slice(1).split('/')
  const first = segments[0].toLowerCase()
  const isGet = method === 'GET' || method === 'HEAD'

  if (segments.length === 1) {
    if (isGet && (first === 'ping' || first === 'healthz' || first === 'info')) {
      return `/${first}`
    }
    if (first === 'register' && (isGet || method === 'POST')) {
      return '/register'
    }
    if (first === 'push' && method === 'POST') {
      return '/push'
    }
    if (first === 'mcp') {
      return '/mcp'
    }
  } else if (segments.length === 2) {
    if (isGet && first === 'register') {
      return `/register/${segments[1]}`
    }
    if (first === 'mcp') {
      return `/mcp/${segments[1]}`
    }
  }

  return trimmed
}

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    const path = rawPath(request.url)
    const canonical = canonicalPathname(path, request.method)

    let routed = request
    if (canonical !== path) {
      routed = new Request(replaceRawPath(request.url, canonical), request)
      originalPaths.set(routed, path)
    }

    return app.fetch(routed, env, ctx)
  },
}
