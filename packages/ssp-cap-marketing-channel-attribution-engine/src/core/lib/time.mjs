/**
 * 时间处理：把调用方给的各种时间写法统一成毫秒时间戳。
 *
 * 为什么要专门一层：归因窗口全靠「点击时间」和「转化时间」的差，时间解析错一天，
 * 归因结果就整体错位。所以这里只做「明确认识」的格式，认不出来就返回 null 让上层标记跳过，
 * **不猜**（不把 `2026-13-45` 悄悄当成某个时间，也不按本机时区乱转）。
 */

/** 一天的毫秒数（归因窗口换算用）。 */
export const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 解析一个时间值为毫秒时间戳。
 *
 * 认这几种：
 * - 数字：>= 1e12 当毫秒；>= 1e9 且 < 1e12 当秒（Unix 秒）；其余视为不合法（防把 20260101 之类当时间）
 * - 字符串：纯数字按上面的数字规则；否则交给 `Date.parse`，只接受能解析出有限值的（ISO 8601 推荐）
 * - Date：直接取 getTime()
 *
 * @param {unknown} value 时间值
 * @returns {number|null} 毫秒时间戳，认不出来返回 null
 */
export function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    if (value >= 1e12) return Math.round(value)
    if (value >= 1e9) return Math.round(value * 1000)
    return null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (/^\d+$/.test(trimmed)) return parseTimestamp(Number(trimmed))
    const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/.exec(trimmed)
    if (isoDate) {
      const y = Number(isoDate[1]), m = Number(isoDate[2]), d = Number(isoDate[3])
      if (m < 1 || m > 12 || d < 1 || d > 31) return null
      const probe = new Date(Date.UTC(y, m - 1, d))
      if (probe.getUTCFullYear() !== y || probe.getUTCMonth() + 1 !== m || probe.getUTCDate() !== d) {
        return null
      }
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 毫秒时间戳 → ISO 字符串（报告里给人看）。
 * @param {number|null|undefined} ms 毫秒时间戳
 * @returns {string|null} ISO 字符串，空值返回 null
 */
export function isoOrNull(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

/**
 * 毫秒差 → 天数（保留两位）。
 * @param {number} ms 毫秒
 * @returns {number} 天数
 */
export function daysBetween(ms) {
  return Math.round((ms / DAY_MS) * 100) / 100
}
