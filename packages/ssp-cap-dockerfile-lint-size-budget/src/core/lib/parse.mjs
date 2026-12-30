/**
 * Dockerfile 解析：**只读文本**，不构建、不调用 docker。
 *
 * 处理：注释、空行、行尾 `\` 续行、`# syntax=` 指令、heredoc（`<<EOF`）、多阶段 `FROM ... AS ...`。
 * 坏语法不猜：未知指令、`FROM` 缺失、heredoc 没闭合都进 `errors`，并带上**物理行号**。
 */

/** 认识的 Dockerfile 指令。 */
export const INSTRUCTIONS = Object.freeze([
  'ADD', 'ARG', 'CMD', 'COPY', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'FROM', 'HEALTHCHECK',
  'LABEL', 'MAINTAINER', 'ONBUILD', 'RUN', 'SHELL', 'STOPSIGNAL', 'USER', 'VOLUME', 'WORKDIR',
])

/** 会产生文件系统层的指令。 */
export const LAYER_INSTRUCTIONS = Object.freeze(['RUN', 'COPY', 'ADD'])

/** 依赖安装指令的识别（用于 copy-before-deps 与体积估算）。 */
export const DEP_INSTALL_RE = /(?:apt-get|apt)\s+install|apk\s+add|pip3?\s+install|npm\s+(?:ci|install)|yarn\s+(?:install|add)|pnpm\s+install|go\s+(?:mod\s+download|install)|cargo\s+(?:build|install)|gem\s+install/i

/**
 * 解析 Dockerfile。
 * @param {string} text 内容
 * @param {{file?:string}} [options] 选项
 * @returns {object} 解析结果
 */
export function parseDockerfile(text, options = {}) {
  const file = options.file ?? 'Dockerfile'
  const physical = String(text ?? '').split(/\r?\n/)
  const instructions = []
  const errors = []
  const stages = []

  let index = 0
  while (index < physical.length) {
    const rawLine = physical[index]
    const lineNumber = index + 1
    const trimmed = rawLine.trim()

    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1
      continue
    }

    // 本包的内联抑制注释（`# container-audit-ignore ...`）先剥掉再解析，
    // 否则它会污染 FROM 的 tag / RUN 的参数；evidence 里仍然保留原文。
    const stripDirective = (line) => line.replace(/\s*#\s*container-audit-ignore\b.*$/i, '')

    // 续行：以 `\` 结尾（允许行尾空白）
    const rawLines = [rawLine]
    let joined = stripDirective(rawLine)
    let endLine = lineNumber
    while (/\\\s*$/.test(joined) && index + 1 < physical.length) {
      joined = joined.replace(/\\\s*$/, '')
      index += 1
      rawLines.push(physical[index])
      joined += ` ${stripDirective(physical[index]).trim()}`
      endLine = index + 1
    }
    index += 1

    const instructionMatch = /^(\s*)([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(joined)
    if (!instructionMatch) {
      errors.push({ line: lineNumber, message: `这一行不是合法指令：${rawLine.trim().slice(0, 60)}` })
      continue
    }
    const name = instructionMatch[2].toUpperCase()
    const args = (instructionMatch[3] ?? '').trim()

    if (!INSTRUCTIONS.includes(name)) {
      errors.push({ line: lineNumber, message: `不认识的指令 ${name}（不会猜它的语义）` })
      instructions.push({ line: lineNumber, endLine, instruction: name, args, raw: rawLines.join('\n'), unknown: true })
      continue
    }

    const record = { line: lineNumber, endLine, instruction: name, args, raw: rawLines.join('\n'), unknown: false }

    // heredoc：`RUN <<EOF ... EOF`、`COPY <<EOF /dest`
    const heredoc = /<<-?\s*['"]?([A-Za-z0-9_]+)['"]?/.exec(args)
    if (heredoc) {
      const delimiter = heredoc[1]
      const body = []
      let closed = false
      while (index < physical.length) {
        const current = physical[index]
        index += 1
        if (current.trim() === delimiter) {
          closed = true
          break
        }
        body.push(current)
      }
      record.endLine = index
      record.heredoc = { delimiter, body: body.join('\n'), closed }
      if (!closed) errors.push({ line: lineNumber, message: `heredoc <<${delimiter} 没有闭合` })
    }

    instructions.push(record)
  }

  // 多阶段
  let current = null
  for (const record of instructions) {
    if (record.instruction === 'FROM') {
      const { base, tag, digest, alias } = parseFromArgs(record.args)
      current = { index: stages.length, alias, base, tag, digest, fromLine: record.line, instructions: [] }
      stages.push(current)
      continue
    }
    if (current) current.instructions.push(record)
  }
  if (stages.length === 0) errors.push({ line: 1, message: '没有 FROM 指令：这份文件不是可构建的 Dockerfile' })

  return {
    file,
    status: instructions.length === 0 ? 'empty' : stages.length === 0 ? 'unsupported' : 'parsed',
    instructions,
    stages,
    errors,
    lineCount: physical.length,
  }
}

/**
 * 解析 FROM 的参数：`--platform=$BUILDPLATFORM node:20-alpine AS build`。
 * @param {string} args 参数
 * @returns {{base:string,tag:string|null,digest:string|null,alias:string|null}} 拆解
 */
export function parseFromArgs(args) {
  let text = String(args ?? '').trim()
  const flags = []
  while (text.startsWith('--')) {
    const match = /^(--\S+)\s+/.exec(text)
    if (!match) break
    flags.push(match[1])
    text = text.slice(match[0].length)
  }
  const aliasMatch = /\s+[Aa][Ss]\s+([A-Za-z0-9_.-]+)\s*$/.exec(text)
  const alias = aliasMatch ? aliasMatch[1] : null
  if (aliasMatch) text = text.slice(0, aliasMatch.index).trim()

  let digest = null
  const digestIndex = text.indexOf('@')
  if (digestIndex !== -1) {
    digest = text.slice(digestIndex + 1)
    text = text.slice(0, digestIndex)
  }

  let base = text
  let tag = null
  const lastSlash = text.lastIndexOf('/')
  const lastColon = text.lastIndexOf(':')
  if (lastColon > lastSlash) {
    base = text.slice(0, lastColon)
    tag = text.slice(lastColon + 1)
  }
  return { base, tag, digest, alias, flags }
}

/**
 * 找某个阶段的 FROM 与指令。
 * @param {object} parsed 解析结果
 * @param {number} [stageIndex] 阶段序号（默认最后一个）
 * @returns {object|null} 阶段
 */
export function stageAt(parsed, stageIndex) {
  if (!parsed?.stages?.length) return null
  const index = stageIndex === undefined ? parsed.stages.length - 1 : stageIndex
  return parsed.stages[index] ?? null
}

/**
 * 某个阶段里是否有某条指令。
 * @param {object} stage 阶段
 * @param {string} instruction 指令名
 * @returns {Array<object>} 指令
 */
export function instructionsOf(stage, instruction) {
  return (stage?.instructions ?? []).filter((record) => record.instruction === instruction)
}
