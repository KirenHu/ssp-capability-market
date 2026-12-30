import { parentPort, workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'
const _vreq = createRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))
const jsonata = _vreq('jsonata')

try {
  const expression = jsonata(workerData.script)
  const result = await expression.evaluate(workerData.input)
  parentPort.postMessage({ ok: true, result })
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      message: error && error.message ? String(error.message) : String(error),
      code: error && error.code ? String(error.code) : '',
      position: error && Number.isInteger(error.position) ? error.position : undefined,
    },
  })
}
