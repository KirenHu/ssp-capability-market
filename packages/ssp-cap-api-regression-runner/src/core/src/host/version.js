import { readFileSync } from 'node:fs'

let version = '0.15.0'
try {
  version = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).version || version
} catch {}

export const VERSION = version
export const CLIENT_ID = 'http-request-visual'
export const ROUTE_PREFIX = '/api/ssp-api-regression-runner'
