/**
 * 稳定错误：每个都能被调用方按 `code` 分支。
 *
 * 本插件只有「读不到 / 参数不对」这类错误；**发现冲突不是错误**，是正常的分析结果
 * （冲突进 `issues[].severity`，不进异常）。
 */

/** 本插件错误基类。 */
export class PkgError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string, cause?:unknown}} [init] 附加
   */
  constructor(code, message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'PkgError'
    this.code = code
    this.hint = init.hint
  }
}

/** 参数/输入不合法。 */
export class PkgInputError extends PkgError {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string, cause?:unknown}} [init] 附加
   */
  constructor(code, message, init = {}) {
    super(code, message, init)
    this.name = 'PkgInputError'
  }
}

/**
 * 把任意异常转成给人看的小对象（工具/CLI 共用口径）。
 * @param {unknown} error 异常
 * @returns {{code:string, message:string, hint?:string}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof PkgError) return { code: error.code, message: error.message, hint: error.hint }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}
