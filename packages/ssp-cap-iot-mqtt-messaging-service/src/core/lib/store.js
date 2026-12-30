/**
 * Persistent tenant-scoped MQTT state file bound explicitly inside --data.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { oneLine } from './log.js'
import {
  MAX_PROFILES,
  defaultBroker,
  normalizeBroker,
  normalizeProfile,
  normalizeRetained,
} from './model.js'

export {
  BROKER_PROTOCOLS,
  MAX_PROFILES,
  MAX_STORED_RETAINED,
  defaultBroker,
  defaultProfile,
  normalizeBroker,
  normalizeProfile,
  normalizeQos,
  normalizeRetained,
} from './model.js'

const STATE_VERSION = 1

function log(...args) {
  try {
    console.error('[ssp-mqtt]', ...args)
  } catch {
    /* ignore */
  }
}

function normalizeState(raw) {
  const state = {
    version: STATE_VERSION,
    clients: [],
    broker: defaultBroker(),
    log: { showSystem: false },
    retained: [],
  }
  if (raw === null || typeof raw !== 'object') return state
  if (Array.isArray(raw.clients)) {
    const seen = new Set()
    for (const candidate of raw.clients.slice(0, MAX_PROFILES)) {
      const profile = normalizeProfile(candidate)
      if (profile === null || seen.has(profile.id)) continue
      seen.add(profile.id)
      state.clients.push(profile)
    }
  }
  state.broker = normalizeBroker(raw.broker)
  state.retained = normalizeRetained(raw.retained)
  if (raw.log !== null && typeof raw.log === 'object') {
    state.log.showSystem = typeof raw.log.showSystem === 'boolean' ? raw.log.showSystem : false
  }
  return state
}

/** Debounced atomic writer over one tenant-scoped JSON state file. */
export class Store {
  constructor(file) {
    if (typeof file !== 'string' || !file.trim()) {
      throw new Error('Explicit tenant state file path inside --data is required')
    }
    this.file = file
    this.data = normalizeState(undefined)
    this.timer = null
    this.pending = null
    this.ready = this.load()
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'))
      this.data = normalizeState(raw)
      return
    } catch (error) {
      if (error?.code === 'ENOENT') return
      await this.quarantine()
      log(`cannot read ${this.file}: ${oneLine(error)}; damaged state file quarantined`)
    }
  }

  async quarantine() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const aside = `${this.file}.corrupt-${stamp}`
    try {
      await fs.rename(this.file, aside)
      log(`the damaged state file was kept at ${aside}`)
    } catch (error) {
      log(`cannot set the damaged state file aside: ${oneLine(error)}`)
    }
  }

  snapshot() {
    return this.data
  }

  update(mutator) {
    mutator(this.data)
    this.saveSoon()
  }

  saveSoon() {
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush().catch((error) => log(`cannot save ${this.file}: ${oneLine(error)}`))
    }, 300)
    this.timer.unref?.()
  }

  async flush() {
    const write = async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true })
      const temporary = `${this.file}.${process.pid}.tmp`
      await fs.writeFile(temporary, JSON.stringify(this.data, null, 2), 'utf8')
      await fs.rename(temporary, this.file)
    }
    this.pending = (this.pending ?? Promise.resolve()).then(write, write)
    return this.pending
  }

  async dispose() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    try {
      await this.flush()
    } catch (error) {
      log(`cannot save ${this.file}: ${oneLine(error)}`)
    }
  }
}
