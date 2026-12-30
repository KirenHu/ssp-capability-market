// Node.js history entrypoint: re-exports history_core.js and registers tenant-scoped local filesystem store.

import { randomBytes, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { registerCryptoRuntime } from './crypto_pure.js'
import { LocalStoreError, readLocalJson, withLocalWriteLock, writeLocalJson } from './local_store.js'
import {
  HISTORY_FILE,
  HISTORY_SCHEMA,
  hydrateListStrict,
  registerHistoryPlatformAdapters,
  sortHistory,
} from './history_core.js'

registerCryptoRuntime({ randomBytes, randomUUID })

export * from './history_core.js'

export function getHistoryFilePath(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw new LocalStoreError('LOCAL_DATA_UNAVAILABLE', 'Explicit tenant dataDir is required for history store.')
  }
  return join(dataDir, HISTORY_FILE)
}

function loadHistoryFromPath(filePath) {
  const raw = readLocalJson(filePath)
  if (raw === undefined) return []
  const entries = Array.isArray(raw) ? raw : raw?.entries
  return hydrateListStrict(entries)
}

function persistHistoryToPath(filePath, list) {
  const history = sortHistory(list)
  writeLocalJson(filePath, { schema: HISTORY_SCHEMA, entries: history })
  return history
}

function buildFileStore(filePath) {
  return {
    kind: 'file',
    filePath,
    load: () => loadHistoryFromPath(filePath),
    withLock: (fn) => withLocalWriteLock(filePath, () => fn(() => loadHistoryFromPath(filePath), (list) => persistHistoryToPath(filePath, list))),
    clear: () => withLocalWriteLock(filePath, () => {
      loadHistoryFromPath(filePath)
      rmSync(filePath, { force: true })
    }),
  }
}

registerHistoryPlatformAdapters({
  defaultStore: () => {
    throw new LocalStoreError('LOCAL_DATA_UNAVAILABLE', 'Explicit tenant dataDir store is required; host homedir fallback is disabled.')
  },
  resolveFileStore: (filePath) => buildFileStore(filePath),
})

export function createHistoryStore({ filePath, dir, dataDir } = {}) {
  const resolvePath = () => filePath || getHistoryFilePath(dir || dataDir)
  return {
    get filePath() { return resolvePath() },
    load: () => loadHistoryFromPath(resolvePath()),
    withLock: (fn) => buildFileStore(resolvePath()).withLock(fn),
    clear: () => buildFileStore(resolvePath()).clear(),
    save: (entries) => withLocalWriteLock(resolvePath(), () => persistHistoryToPath(resolvePath(), entries)),
  }
}
