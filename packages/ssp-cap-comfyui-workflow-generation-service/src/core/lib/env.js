import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
export const MCP_MARK = 'ssp_comfyui_control'
export const CACHE_TTL_DAYS = 30

export function getDataRoot() {
  const root = (process.env.SSP_DATA_DIR || '').trim()
  if (!root) throw new Error('E_SANDBOX_VIOLATION: SSP_DATA_DIR (--data) is required.')
  return join(resolve(root), 'comfyui')
}

export function getComfyuiUrl() {
  return (process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/+$/, '')
}

export const COMFYUI_URL = getComfyuiUrl()
export const COMFYUI_ROOT = PLUGIN_DIR
export const DEFAULT_PIPELINE = ''
export const STATE_DIR = ''
export const CACHE_DIR = ''
export const COMPARE_DIR = ''
export const VIEW_BASE = ''

export function modelsDir() { return join(getDataRoot(), 'models') }
export function outputDir() { return join(getDataRoot(), 'output') }
export function inputDir() { return join(getDataRoot(), 'input') }
export function ensureDir(dir) { mkdirSync(dir, { recursive: true }); return dir }
export function readJsonFile(p) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return undefined } }
export function writeJsonFile(p, value) { ensureDir(dirname(p)); writeFileSync(p, JSON.stringify(value, null, 2), 'utf8') }
export function cacheAgeMs(p) { try { return Date.now() - statSync(p).mtimeMs } catch { return Infinity } }
export function listFiles(dir) { try { return readdirSync(dir) } catch { return [] } }
export function resolveUserPath(p) { return resolve(getDataRoot(), p) }
