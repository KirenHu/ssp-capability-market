/**
 * 统一错误类型：稳定错误码 + 中文人话 + 可照做的 hint。
 */

/** 本包统一错误。 */
export class ContainerError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{cause?:unknown,hint?:string,details?:object}} [init] 附加信息
   */
  constructor(code, message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'ContainerError'
    this.code = code
    this.hint = init.hint
    if (init.details) this.details = init.details
  }
}

/**
 * 把任意异常转成给人看的结构。
 * @param {unknown} error 任意异常
 * @returns {{code:string,message:string,hint?:string}} 结构化错误
 */
export function describeError(error) {
  if (error instanceof ContainerError) return { code: error.code, message: error.message, hint: error.hint }
  if (error && typeof error === 'object' && typeof error.code === 'string') {
    return { code: error.code, message: error.message ?? String(error), hint: error.hint }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}
