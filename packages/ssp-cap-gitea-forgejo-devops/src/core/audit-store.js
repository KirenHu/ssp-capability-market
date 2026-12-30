import { bestEffort } from './best-effort.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * audit-store (issue #396): durable jsonl persistence for the hub mutation
 * audit trail. The ring lives in memory (fast reads); every append is
 * mirrored to a jsonl file so restarts keep the history.
 */

export const AUDIT_LIMIT = 100
const entries = []
let loaded = false

let configuredAuditFile = ""
export function setAuditFile(filePath) {
  configuredAuditFile = filePath ? path.resolve(filePath) : ""
  loaded = false
  entries.length = 0
}
export function auditFile() {
  if (configuredAuditFile) return configuredAuditFile
  if (process.env.SSP_GITEA_AUDIT) return path.resolve(process.env.SSP_GITEA_AUDIT)
  if (process.env.SSP_DATA_DIR) return path.join(path.resolve(process.env.SSP_DATA_DIR), "hub-audit.jsonl")
  return ""
}

function ensureLoaded() {
  if (loaded) return
  loaded = true
  const file = auditFile()
  if (!file) return
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line))
      } catch (error) { bestEffort('audit-store.read-line', error) }
    }
    if (entries.length > AUDIT_LIMIT) entries.splice(0, entries.length - AUDIT_LIMIT)
  } catch (error) { bestEffort('audit-store.read', error) }
}

export function appendAuditEntry(entry) {
  ensureLoaded()
  const record = { at: new Date().toISOString(), ...entry }
  entries.push(record)
  if (entries.length > AUDIT_LIMIT) entries.splice(0, entries.length - AUDIT_LIMIT)
  saveSyncSafe()
  return record
}

export function loadAuditEntries(limit = AUDIT_LIMIT) {
  ensureLoaded()
  return entries.slice(-Math.max(1, limit))
}

// Test-only hook: resets the in-memory audit ring between tests.
export function resetAuditEntriesForTests() {
  entries.length = 0
  loaded = false
}

function saveSyncSafe() {
  const file = auditFile()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  } catch (error) { bestEffort('audit-store.write', error) }
}
