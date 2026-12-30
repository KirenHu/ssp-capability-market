/**
 * 稳定错误：调用方按 `code` 分支，人看 `message` + `hint`。
 *
 * 本插件完全不联网、不埋点，所以错误只有两类：
 *   1) 参数/输入不合法（`link` 的 URL 不合法、`report` 的事件格式不对）；
 *   2) 内部 bug（兜底成 `internal`）。
 * **「数据太少」「有渠道没数据」「除零」都不是错误**——它们是正常结论，进报告的 `warnings` /
 * `lowConfidence` / `null`，绝不抛异常、绝不编成 0 或 Infinity。
 */

/** 本插件错误基类。 */
export class AffiliateError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string, cause?:unknown, details?:object}} [init] 附加信息
   */
  constructor(code, message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'AffiliateError'
    this.code = code
    this.hint = init.hint
    this.details = init.details ?? {}
  }

  /** 便于 JSON 序列化的纯数据视图。 */
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint, details: this.details }
  }
}

/** 参数/输入不合法。 */
export class AffiliateInputError extends AffiliateError {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string, cause?:unknown, details?:object}} [init] 附加信息
   */
  constructor(code, message, init = {}) {
    super(code, message, init)
    this.name = 'AffiliateInputError'
  }
}

/**
 * 把任意异常收敛成 {code,message,hint}（工具与 CLI 共用口径）。
 * @param {unknown} error 异常
 * @returns {{code:string,message:string,hint?:string,details?:object}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof AffiliateError) return error.toJSON()
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}
