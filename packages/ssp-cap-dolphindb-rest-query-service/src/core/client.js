/**
 * Dependency-free DolphinDB REST API client.
 *
 * Uses `/api/login` to obtain a bearer token and `/api/execute` to run
 * scripts. Tokens are cached in process memory and refreshed once when the
 * server rejects them. No session id is sent, so every query is stateless.
 */

/** Default number of rows returned per query when the caller omits `limit`. */
export const DEFAULT_MAX_ROWS = 100

/** Hard upper bound for the configured rows per query. */
export const MAX_ROWS = 1000

/** Default per-request timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Minimum per-request timeout accepted by the plugin configuration. */
export const MIN_TIMEOUT_MS = 1_000

/** Hard upper bound for the per-request timeout in milliseconds. */
export const MAX_TIMEOUT_MS = 120_000

const ERROR_MESSAGE_MAX = 2000
const SAFE_INTEGER_MAX = 9007199254740991n
const SAFE_INTEGER_MIN = -9007199254740991n

/**
 * Server messages that mean the cached token is no longer usable. A successful
 * login is retried once when an execute response matches this pattern.
 */
const AUTH_FAILURE_PATTERN = new RegExp([
  'not\\s+log(?:ged)?\\s*in',
  'log(?:in)?\\s+(?:is\\s+)?required',
  'please\\s+log\\s*in',
  'token\\s+(?:is\\s+)?(?:invalid|expired)',
  'invalid\\s+token',
  'expired\\s+token',
  'session\\s+(?:is\\s+)?(?:invalid|expired)',
  'unauthori[sz]ed',
  'authentication\\s+(?:is\\s+)?required',
].join('|'), 'i')

/**
 * Validate and normalize a DolphinDB server address.
 * @param {unknown} raw - configured base URL.
 * @returns {string} base URL without trailing slashes.
 */
export function normalizeServerUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('DolphinDB url must be a non-empty http:// or https:// address')
  }
  const value = raw.trim()
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`Invalid DolphinDB url "${value}": expected an http:// or https:// address`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid DolphinDB url "${value}": only http:// and https:// are supported`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('DolphinDB url must not contain a username or password; use the username setting and password credential instead')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('DolphinDB url must not contain a query string or fragment')
  }
  return parsed.toString().replace(/\/+$/, '')
}

function isDigit(character) {
  return character >= '0' && character <= '9'
}

/**
 * Parse JSON while preserving integers outside the IEEE-754 safe range as
 * strings. DolphinDB LONG values can exceed 2^53-1; plain `JSON.parse` would
 * silently round them. Only integer tokens are changed; strings, fractions,
 * and exponents keep their exact JSON meaning.
 * @param {string} text - raw JSON text.
 * @returns {unknown} parsed value.
 */
export function parseJsonPreservingLargeIntegers(text) {
  const chunks = []
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (character === '"') {
      let end = index + 1
      while (end < text.length) {
        if (text[end] === '\\') {
          end += 2
          continue
        }
        if (text[end] === '"') {
          end += 1
          break
        }
        end += 1
      }
      if (end > text.length) end = text.length
      chunks.push(text.slice(index, end))
      index = end
      continue
    }
    if (character === '-' || isDigit(character)) {
      let end = index
      if (text[end] === '-') end += 1
      const digitsStart = end
      while (isDigit(text[end])) end += 1
      let integer = end > digitsStart
      if (text[end] === '.') {
        integer = false
        end += 1
        while (isDigit(text[end])) end += 1
      }
      if (text[end] === 'e' || text[end] === 'E') {
        integer = false
        end += 1
        if (text[end] === '+' || text[end] === '-') end += 1
        while (isDigit(text[end])) end += 1
      }
      const raw = text.slice(index, end)
      if (integer) {
        let outsideSafeRange = false
        try {
          const value = BigInt(raw)
          outsideSafeRange = value > SAFE_INTEGER_MAX || value < SAFE_INTEGER_MIN
        } catch {
          outsideSafeRange = false
        }
        if (outsideSafeRange) {
          chunks.push(`"${raw}"`)
          index = end
          continue
        }
      }
      chunks.push(raw)
      index = end
      continue
    }
    let end = index + 1
    while (end < text.length && text[end] !== '"' && text[end] !== '-' && !isDigit(text[end])) end += 1
    chunks.push(text.slice(index, end))
    index = end
  }
  return JSON.parse(chunks.join(''))
}

function truncate(text, maxLength) {
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength)}…`
}

function redact(text, secret) {
  if (typeof secret !== 'string' || secret === '') return text
  return text.split(secret).join('***')
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Turn one `/api/execute` envelope into the compact result the model sees.
 * Tables become `{ offset, returned, hasMore, nextOffset?, rows }`; vectors
 * become the same shape with `values`; scalars and dictionaries become
 * `{ value }`.
 * @param {object} body - parsed execute response.
 * @param {number} offset - requested row offset.
 * @param {number} limit - requested (final) page size.
 * @returns {object} normalized result.
 */
export function normalizeQueryResult(body, offset, limit) {
  const result = body?.result
  if (!Array.isArray(result)) return { value: result ?? null }
  if (result.length === 0) return { value: null }
  if (result.length > 1) return { result }
  const value = result[0]
  if (value === null || value === undefined) return { value: null }
  if (!Array.isArray(value)) return { value }

  const page = value.slice(0, limit)
  const hasMore = value.length > limit
  const normalized = { offset, returned: page.length, hasMore }
  if (hasMore) normalized.nextOffset = offset + page.length
  const containsOnlyRows = value.length === 0
    || value.every(item => item !== null && typeof item === 'object' && !Array.isArray(item))
  if (containsOnlyRows) normalized.rows = page
  else normalized.values = page
  return normalized
}

/**
 * Create a client bound to one DolphinDB server.
 * @param {object} options - client settings.
 * @param {string} options.url - server base URL.
 * @param {string} [options.username] - user to log in as; empty means guest.
 * @param {number} [options.maxRows] - maximum rows per query.
 * @param {number} [options.timeoutMs] - per-HTTP-request timeout.
 * @returns {{ url: string, maxRows: number, query: Function }} client.
 */
export function createDolphinDBClient(options = {}) {
  const url = normalizeServerUrl(options.url)
  const usernameValue = options.username ?? ''
  if (typeof usernameValue !== 'string') {
    throw new TypeError('DolphinDB username must be a string')
  }
  const username = usernameValue.trim()
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS) {
    throw new RangeError(`DolphinDB maxRows must be an integer between 1 and ${MAX_ROWS}`)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`DolphinDB timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`)
  }

  /** @type {{ password: string, token: string } | null} */
  let cachedToken = null

  async function postJson(path, payload, token, signal) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    }
    if (token !== undefined) headers.Authorization = `Bearer ${token}`

    let response
    try {
      response = await fetch(`${url}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combinedSignal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      if (timeoutSignal.aborted) {
        throw new Error(`DolphinDB request to ${url} timed out after ${timeoutMs} ms`)
      }
      const cause = error?.cause
      const detail = cause?.code ?? cause?.errno ?? cause?.name ?? (cause?.message || errorText(error))
      throw new Error(`Cannot reach DolphinDB at ${url} (${detail}). Check the plugin's url setting and that the server is running.`)
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      if (signal?.aborted) throw error
      if (timeoutSignal.aborted) {
        throw new Error(`DolphinDB request to ${url} timed out after ${timeoutMs} ms`)
      }
      throw new Error(`Failed to read the DolphinDB response from ${url}: ${errorText(error)}`)
    }

    let body
    try {
      body = parseJsonPreservingLargeIntegers(text)
    } catch {
      body = undefined
    }

    if (response.status === 401 || response.status === 403) {
      const message = typeof body?.message === 'string' && body.message.trim() !== ''
        ? body.message.trim()
        : `HTTP ${response.status}`
      return { authFailure: true, message }
    }
    if (!response.ok) {
      const message = typeof body?.message === 'string' && body.message.trim() !== ''
        ? body.message.trim()
        : (text.trim() === '' ? response.statusText : text.trim())
      throw new Error(`DolphinDB at ${url} returned HTTP ${response.status}: ${truncate(message, ERROR_MESSAGE_MAX)}`)
    }
    if (body === undefined) {
      throw new Error(`DolphinDB at ${url} returned a non-JSON response: ${truncate(text.trim() || '(empty body)', ERROR_MESSAGE_MAX)}`)
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`DolphinDB at ${url} returned an unexpected JSON response`)
    }
    return { authFailure: false, body }
  }

  async function login(password, signal) {
    let response
    try {
      response = await postJson('/api/login', { username, password }, undefined, signal)
    } catch (error) {
      // The only request that carries the password is this login request.
      // Keep the password out of every login diagnostic, including failures
      // that never produced a parsed server message (proxy pages, HTTP 5xx).
      throw new Error(redact(errorText(error), password))
    }
    const body = response.body
    if (response.authFailure || Number(body?.code) !== 0) {
      const rawMessage = response.authFailure ? response.message : body?.message
      const message = typeof rawMessage === 'string' && rawMessage.trim() !== ''
        ? rawMessage.trim()
        : `login rejected (code ${String(body?.code)})`
      throw new Error(`DolphinDB login failed for user "${username}": ${truncate(redact(message, password), ERROR_MESSAGE_MAX)}. Check the username and the password credential.`)
    }
    const rawToken = Array.isArray(body.result) ? body.result[0] : body.result
    if (typeof rawToken !== 'string') {
      throw new Error(`DolphinDB login for user "${username}" succeeded but returned no token`)
    }
    const token = rawToken.replace(/\s+/g, '')
    if (token === '') {
      throw new Error(`DolphinDB login for user "${username}" succeeded but returned an empty token`)
    }
    cachedToken = { password, token }
    return token
  }

  async function getToken(password, signal) {
    if (cachedToken?.password === password) return cachedToken.token
    return login(password, signal)
  }

  async function execute(script, offset, length, token, signal) {
    const response = await postJson('/api/execute', { script, offset, length }, token, signal)
    if (response.authFailure) return { authFailure: true, message: response.message }
    const body = response.body
    if (Number(body.code) !== 0) {
      const rawMessage = typeof body.message === 'string' ? body.message.trim() : ''
      if (AUTH_FAILURE_PATTERN.test(rawMessage)) return { authFailure: true, message: rawMessage }
      const message = rawMessage !== '' ? rawMessage : `unknown DolphinDB error (code ${String(body.code)})`
      throw new Error(`DolphinDB error: ${truncate(message, ERROR_MESSAGE_MAX)}`)
    }
    return { authFailure: false, body }
  }

  /**
   * Run a script and return one page of its result.
   * @param {string} script - DolphinDB script.
   * @param {object} [queryOptions] - request settings.
   * @param {number} [queryOptions.offset] - zero-based row offset.
   * @param {number} [queryOptions.limit] - rows in the returned page.
   * @param {string} [queryOptions.password] - password for the configured user.
   * @param {AbortSignal} [queryOptions.signal] - caller cancellation signal.
   * @returns {Promise<object>} normalized page.
   */
  async function query(script, queryOptions = {}) {
    if (typeof script !== 'string' || script.trim() === '') {
      throw new Error('script must be a non-empty DolphinDB script')
    }
    const offset = queryOptions.offset ?? 0
    const limit = queryOptions.limit ?? maxRows
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error('offset must be a non-negative integer')
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) {
      throw new Error(`limit must be an integer between 1 and ${maxRows}`)
    }
    const password = queryOptions.password
    if (username !== '' && (typeof password !== 'string' || password === '')) {
      throw new Error(`DolphinDB username "${username}" requires a password`)
    }
    const signal = queryOptions.signal
    const requestLength = limit + 1

    let token
    if (username !== '') token = await getToken(password, signal)
    let outcome = await execute(script, offset, requestLength, token, signal)
    if (outcome.authFailure) {
      if (username === '') {
        throw new Error(`DolphinDB requires authentication: ${truncate(outcome.message, ERROR_MESSAGE_MAX)}. Configure a username and its password credential for this plugin.`)
      }
      if (cachedToken?.token === token) cachedToken = null
      token = await getToken(password, signal)
      outcome = await execute(script, offset, requestLength, token, signal)
      if (outcome.authFailure) {
        throw new Error(`DolphinDB rejected the request even after a fresh login: ${truncate(outcome.message, ERROR_MESSAGE_MAX)}. Check that the account has permission for this script and that the username and password credential are correct.`)
      }
    }
    return normalizeQueryResult(outcome.body, offset, limit)
  }

  return { url, maxRows, query }
}
