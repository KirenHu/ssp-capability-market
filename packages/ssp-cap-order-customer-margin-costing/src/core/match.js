/**
 * Order-number matching for imported material/labor rows.
 *
 * Real workshops type the same order number in many shapes: `ORD-1001`,
 * `ord 1001`, `ORD1001`. We normalize first, then fall back to containment and
 * finally a small edit distance so a single typo still lands on the right order.
 * Anything that needs a human decision goes through `/margin-fix`.
 */

export function normalizeOrderId(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000\-_—–·.,，、/\\()（）【】\[\]{}:：;；'"“”‘’#№]+/g, '')
}

export function levenshtein(a, b) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  if (left === right) return 0
  if (!left.length) return right.length
  if (!right.length) return left.length
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i]
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution)
    }
    previous = current
  }
  return previous[right.length]
}

/** Follow a chain of manual corrections (wrong -> right), bounded to avoid loops. */
export function resolveCorrection(raw, corrections = []) {
  let current = String(raw ?? '').trim()
  if (!current) return { value: current, applied: false }
  let applied = false
  const seen = new Set()
  for (let step = 0; step < 5; step += 1) {
    const currentKey = normalizeOrderId(current)
    if (!currentKey || seen.has(currentKey)) break
    seen.add(currentKey)
    const hit = corrections.find((entry) => normalizeOrderId(entry?.from) === currentKey)
    if (!hit) break
    current = String(hit.to ?? '').trim()
    applied = true
  }
  return { value: current, applied }
}

/**
 * Resolve a raw order id against known order ids.
 * Returns `{ orderId, method, corrected }` or null. `method` is one of
 * exact / contains / fuzzy so reports can show how a row was attached.
 */
export function matchOrderId(raw, candidates = [], corrections = []) {
  const original = String(raw ?? '').trim()
  if (!original) return null
  const resolved = resolveCorrection(original, corrections)
  const input = resolved.value
  const target = normalizeOrderId(input)
  if (!target) return null
  const list = candidates
    .map((orderId) => ({ orderId: String(orderId), norm: normalizeOrderId(orderId) }))
    .filter((item) => item.norm)

  const exact = list.find((item) => item.norm === target)
  if (exact) {
    return { orderId: exact.orderId, method: 'exact', corrected: resolved.applied }
  }

  // Containment only makes sense once the fragment is long enough to be specific.
  if (target.length >= 3) {
    const contains = list.filter(
      (item) => item.norm.includes(target) || target.includes(item.norm),
    )
    if (contains.length) {
      contains.sort(
        (a, b) => Math.abs(a.norm.length - target.length) - Math.abs(b.norm.length - target.length),
      )
      return { orderId: contains[0].orderId, method: 'contains', corrected: resolved.applied }
    }
  }

  if (target.length < 3) return null
  // Long order numbers get one extra edit: humans typo more in long strings.
  const threshold = target.length >= 10 ? 2 : 1
  let best = null
  for (const item of list) {
    if (Math.abs(item.norm.length - target.length) > threshold) continue
    const distance = levenshtein(target, item.norm)
    if (distance > threshold) continue
    if (
      !best ||
      distance < best.distance ||
      (distance === best.distance && item.norm.length < best.norm.length)
    ) {
      best = { ...item, distance }
    }
  }
  if (!best) return null
  return { orderId: best.orderId, method: 'fuzzy', distance: best.distance, corrected: resolved.applied }
}
