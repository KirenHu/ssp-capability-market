/**
 * 统一的错误类型：解析失败要能带**行号**，输入/IO 失败要能带**稳定错误码**。
 * 报告里原样输出这些字段，调用方（含 AI）靠 code 判断，不靠匹配中文。
 */

/** 数据集层面的输入错误（文件不存在、格式不支持、输出目录缺失…）。 */
export class DatasetInputError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{hint?:string, details?:object}} [init] 附加
   */
  constructor(code, message, init = {}) {
    super(message)
    this.name = 'DatasetInputError'
    this.code = code
    this.hint = init.hint
    this.details = init.details ?? {}
  }

  /** 便于 JSON 序列化。 */
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint, details: this.details }
  }
}

/** 解析错误：**一定带行号**（CSV 的第几条记录 / JSONL 的第几行）。 */
export class ParseError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 中文人话
   * @param {{line?:number, column?:number, hint?:string}} [init] 位置
   */
  constructor(code, message, init = {}) {
    super(message)
    this.name = 'ParseError'
    this.code = code
    this.line = init.line
    this.column = init.column
    this.hint = init.hint
  }

  /** 便于 JSON 序列化。 */
  toJSON() {
    return { code: this.code, message: this.message, line: this.line, column: this.column, hint: this.hint }
  }
}

/**
 * 把任意异常压成报告能用的结构。
 * @param {unknown} error 异常
 * @returns {{code:string, message:string, line?:number, column?:number, hint?:string}} 结构
 */
export function describeError(error) {
  if (error instanceof ParseError || error instanceof DatasetInputError) return error.toJSON()
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}
