/**
 * lint 规则集：**写死、可列举、每条给 why + fix + 正反例**。
 *
 * 每条规则都是纯函数：输入解析后的 Dockerfile，输出命中行（物理行号 + 原文）。
 * 规则只描述「构建前就能看出来的问题」；不判断业务正确性，也不上网查 CVE。
 */

/** 严重度顺序。 */
export const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'medium', 'low'])

/** 严重度权重（排序用）。 */
export const SEVERITY_RANK = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 })

/** 编译器类包（用于 multi-stage-missing）。 */
const COMPILER_PACKAGES = /(?:build-essential|build-base|gcc|g\+\+|clang|make|cmake|cargo|rustc|golang|openjdk|maven|gradle)/i

/** 凭据形态（用于 secret-in-env）。 */
const SECRET_PATTERN = /(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential)/i

/** 依赖安装（用于 copy-before-deps）。 */
const INSTALL_PATTERN = /(?:apt-get|apt)\s+install|apk\s+add|pip3?\s+install|npm\s+(?:ci|install)|yarn\s+(?:install|add)|pnpm\s+install|go\s+(?:mod\s+download|install)|cargo\s+(?:build|install)|gem\s+install/i

/** 规则集版本（改规则就改它，报告里会带）。 */
export const RULE_SET_VERSION = '2026-11-11'

/**
 * 取 RUN 指令。
 * @param {object} parsed 解析结果
 * @returns {Array<object>} RUN 指令
 */
function runs(parsed) {
  return parsed.instructions.filter((record) => record.instruction === 'RUN')
}

/**
 * 取最后一个阶段。
 * @param {object} parsed 解析结果
 * @returns {object|null} 阶段
 */
function finalStage(parsed) {
  return parsed.stages.at(-1) ?? null
}

/**
 * 第一条「安装依赖」的 RUN 行号。
 * @param {object} parsed 解析结果
 * @returns {number|null} 行号
 */
function firstInstallLine(parsed) {
  const hit = runs(parsed).find((record) => INSTALL_PATTERN.test(record.args))
  return hit ? hit.line : null
}

/**
 * COPY 的源路径（去掉 --flags，去掉最后一个目标参数）。
 * @param {string} args COPY 参数
 * @returns {string[]} 源路径列表
 */
function copySources(args) {
  const parts = String(args ?? '').trim().split(/\s+/).filter((part) => !part.startsWith('--'))
  return parts.length > 1 ? parts.slice(0, -1) : parts
}

/** 规则集（16 条，写死可列举）。 */
export const RULES = Object.freeze([
  {
    id: 'apt-no-install-recommends',
    title: 'apt-get install 没加 --no-install-recommends',
    severity: 'medium',
    category: 'size',
    why: 'apt 默认会装 recommended 包，常常是「能跑就行」用不到的几十 MB；镜像变大、攻击面也变大。',
    fix: '写成 `apt-get install -y --no-install-recommends <包>`，需要的额外包显式列出来。',
    examples: {
      bad: 'RUN apt-get update && apt-get install -y curl',
      good: 'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /(?:apt-get|apt)\s+install/i.test(record.args) && !/--no-install-recommends/.test(record.args))
        .map((record) => ({ line: record.line, instruction: record.instruction, raw: record.raw }))
    },
  },
  {
    id: 'apt-no-cleanup',
    title: 'apt 装完没有清理 /var/lib/apt/lists',
    severity: 'medium',
    category: 'size',
    why: 'apt 的索引缓存留在同一层里就永远删不掉（后续层删除只是加一层白障），镜像白胖几十 MB。',
    fix: '同一个 RUN 末尾加 `&& rm -rf /var/lib/apt/lists/*`（或 `apt-get clean`）。',
    examples: {
      bad: 'RUN apt-get update && apt-get install -y --no-install-recommends curl',
      good: 'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /(?:apt-get|apt)\s+install/i.test(record.args)
          && !/rm\s+-rf\s+\/var\/lib\/apt\/lists|apt-get\s+clean/.test(record.args))
        .map((record) => ({ line: record.line, instruction: record.instruction, raw: record.raw }))
    },
  },
  {
    id: 'from-latest',
    title: 'FROM 没固定 tag/digest（latest 或裸镜像名）',
    severity: 'medium',
    category: 'reproducibility',
    why: '不固定基础镜像等于每次构建都可能换底层；今天能过的构建明天可能因为上游改包而挂。',
    fix: '固定到明确版本（`node:20.11.1-alpine3.19`），更严的做法是固定 digest（`@sha256:...`）。',
    examples: {
      bad: 'FROM node',
      good: 'FROM node:20.11.1-alpine3.19@sha256:0000000000000000000000000000000000000000000000000000000000000000',
    },
    run(ctx) {
      return ctx.parsed.stages
        .filter((stage) => !stage.digest && (!stage.tag || stage.tag === 'latest'))
        .map((stage) => ({
          line: stage.fromLine,
          instruction: 'FROM',
          raw: `FROM ${stage.base}${stage.tag ? `:${stage.tag}` : ''}`,
          note: stage.tag === 'latest' ? '用了 latest' : '没有 tag',
        }))
    },
  },
  {
    id: 'copy-before-deps',
    title: 'COPY . . 出现在依赖安装之前',
    severity: 'medium',
    category: 'cache',
    why: '把整个源码目录先拷进去再装依赖，任何源码改动都会让依赖安装这一层缓存失效，构建从几分钟变几十分钟。',
    fix: '先 `COPY package*.json ./`（或 requirements.txt/go.mod）→ 安装依赖 → 再 `COPY . .`。',
    examples: {
      bad: 'FROM node:20-alpine\nCOPY . .\nRUN npm ci',
      good: 'FROM node:20-alpine\nCOPY package*.json ./\nRUN npm ci\nCOPY . .',
    },
    run(ctx) {
      const installLine = firstInstallLine(ctx.parsed)
      if (installLine === null) return []
      return ctx.parsed.instructions
        .filter((record) => record.instruction === 'COPY' && record.line < installLine)
        .filter((record) => copySources(record.args).includes('.'))
        .map((record) => ({ line: record.line, instruction: 'COPY', raw: record.raw, note: `依赖安装在第 ${installLine} 行` }))
    },
  },
  {
    id: 'copy-no-chown',
    title: 'COPY 没有 --chown，文件归属可能不对',
    severity: 'low',
    category: 'correctness',
    why: '以非 root 用户运行时，COPY 进来的文件属于 root，进程可能写不了自己的目录（又要多一层 chown，层数+1）。',
    fix: '用 `COPY --chown=<user>:<group> <src> <dest>`；多阶段构建时在 COPY --from 上也写上。',
    examples: {
      bad: 'COPY app.js /app/app.js',
      good: 'COPY --chown=node:node app.js /app/app.js',
    },
    run(ctx) {
      return ctx.parsed.instructions
        .filter((record) => record.instruction === 'COPY' && !/--chown=/.test(record.args))
        .map((record) => ({ line: record.line, instruction: 'COPY', raw: record.raw }))
    },
  },
  {
    id: 'root-user',
    title: '最终镜像以 root 运行（没有 USER 或是 USER root）',
    severity: 'high',
    category: 'security',
    why: '容器里默认 root，逃逸后就是宿主 root；很多镜像的默认用户也还是 root。',
    fix: '建一个非 root 用户（`RUN adduser --system app`）并在最后 `USER app`；需要低端口就改端口或加 cap。',
    examples: {
      bad: 'FROM node:20-alpine\nCMD ["node", "server.js"]',
      good: 'FROM node:20-alpine\nUSER node\nCMD ["node", "server.js"]',
    },
    run(ctx) {
      const stage = finalStage(ctx.parsed)
      if (!stage) return []
      const users = stage.instructions.filter((record) => record.instruction === 'USER')
      if (users.length === 0) {
        return [{ line: stage.fromLine, instruction: 'FROM', raw: `FROM ${stage.base}${stage.tag ? `:${stage.tag}` : ''}`, note: '整个最终阶段没有 USER 指令' }]
      }
      const last = users.at(-1)
      if (/^(?:root|0)(?::0)?$/.test(last.args.trim())) {
        return [{ line: last.line, instruction: 'USER', raw: last.raw, note: '显式以 root 运行' }]
      }
      return []
    },
  },
  {
    id: 'run-cd',
    title: 'RUN 里用 cd 切目录（对下一条指令无效）',
    severity: 'medium',
    category: 'correctness',
    why: 'RUN 的 cd 只影响这一条命令，下一条指令又回到 WORKDIR；写多了会让人误以为工作目录已经变了。',
    fix: '用 `WORKDIR /path` 切目录；确实只在一条命令里切，就写在同一行（`cd /x && make`）。',
    examples: {
      bad: 'RUN cd /app && npm ci',
      good: 'WORKDIR /app\nRUN npm ci',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => record.args.split(/&&|;|\|\|/).some((segment) => /^\s*cd\s+\S+/.test(segment)))
        .map((record) => ({ line: record.line, instruction: 'RUN', raw: record.raw }))
    },
  },
  {
    id: 'add-remote-url',
    title: 'ADD 直接拉远程 URL',
    severity: 'high',
    category: 'security',
    why: 'ADD 远程 URL 会静默下载并解包，内容不经过校验、也不在构建上下文里；构建结果取决于对方服务器那一刻的内容。',
    fix: '改用 `curl -fsSL <url> -o /tmp/x` + 校验 sha256，再解包；或者把文件放进构建上下文用 COPY。',
    examples: {
      bad: 'ADD https://example.com/tool.tar.gz /tmp/tool.tar.gz',
      good: 'COPY tool.tar.gz /tmp/tool.tar.gz',
    },
    run(ctx) {
      return ctx.parsed.instructions
        .filter((record) => record.instruction === 'ADD'
          && /^https?:\/\//i.test(record.args.trim().split(/\s+/).filter((part) => !part.startsWith('--'))[0] ?? ''))
        .map((record) => ({ line: record.line, instruction: 'ADD', raw: record.raw }))
    },
  },
  {
    id: 'secret-in-env',
    title: 'ENV / ARG 里出现明文密钥形态',
    severity: 'critical',
    category: 'secrets',
    why: 'ENV 会写进镜像历史，ARG 会留在构建日志里；任何能拉到镜像的人都能看到。',
    fix: '构建期用 BuildKit secret（`RUN --mount=type=secret,id=...`），运行期用编排层的环境变量/密钥管理。',
    examples: {
      bad: "ENV API_KEY='fakevalue0000000001'",
      good: 'RUN --mount=type=secret,id=api_key cat /run/secrets/api_key > /dev/null',
    },
    run(ctx) {
      return ctx.parsed.instructions
        .filter((record) => record.instruction === 'ENV' || record.instruction === 'ARG')
        .filter((record) => SECRET_PATTERN.test(record.args) || /(=|:)\s*['"]?[A-Za-z0-9_\-]{16,}['"]?/.test(record.args))
        .map((record) => ({ line: record.line, instruction: record.instruction, raw: record.raw, secret: true }))
    },
  },
  {
    id: 'expose-mismatch',
    title: 'EXPOSE 与文档/配置声明的端口不一致',
    severity: 'medium',
    category: 'correctness',
    why: 'EXPOSE 写错不会让构建失败，但会让部署方、K8s Service 或反代指向空端口——上线才发现。',
    fix: '让 EXPOSE 与 README/部署清单里的端口一致；只写容器内端口，不要写宿主映射。',
    examples: {
      bad: 'FROM nginx:1.25-alpine\nEXPOSE 8080',
      good: 'FROM nginx:1.25-alpine\nEXPOSE 80',
    },
    run(ctx) {
      const expected = ctx.settings?.expectedExposePorts
      if (!Array.isArray(expected) || expected.length === 0) return []
      const exposed = ctx.parsed.instructions
        .filter((record) => record.instruction === 'EXPOSE')
        .flatMap((record) => record.args.split(/\s+/).map((token) => token.split('/')[0]).filter(Boolean))
        .map((port) => Number(port))
        .filter((port) => Number.isFinite(port))
      const want = expected.map((port) => Number(port)).filter((port) => Number.isFinite(port)).sort((a, b) => a - b)
      const got = [...new Set(exposed)].sort((a, b) => a - b)
      if (want.join(',') === got.join(',')) return []
      const exposeLines = ctx.parsed.instructions.filter((record) => record.instruction === 'EXPOSE')
      const line = exposeLines.at(-1)?.line ?? finalStage(ctx.parsed)?.fromLine ?? 1
      return [{
        line,
        instruction: 'EXPOSE',
        raw: got.length > 0 ? `EXPOSE ${got.join(' ')}` : '（没有 EXPOSE）',
        note: `期望 ${want.join(', ') || '（未配置）'}，实际 ${got.join(', ') || '（无）'}`,
        expected: want,
        actual: got,
      }]
    },
  },
  {
    id: 'multi-stage-missing',
    title: '装了编译器却只有单阶段构建',
    severity: 'medium',
    category: 'size',
    why: '编译工具链（gcc/make/build-essential…）会被打进最终镜像，通常几百 MB，而且只在构建时需要。',
    fix: '拆多阶段：`FROM golang:... AS build` 里编译，`FROM alpine` 里只 `COPY --from=build` 产物。',
    examples: {
      bad: 'FROM ubuntu:22.04\nRUN apt-get update && apt-get install -y build-essential',
      good: 'FROM ubuntu:22.04 AS build\nRUN apt-get update && apt-get install -y build-essential\nFROM ubuntu:22.04\nCOPY --from=build /app /app',
    },
    run(ctx) {
      if (ctx.parsed.stages.length !== 1) return []
      const stage = ctx.parsed.stages[0]
      const usesCompiler = runs(ctx.parsed).some((record) => COMPILER_PACKAGES.test(record.args))
        || COMPILER_PACKAGES.test(stage.base ?? '')
      if (!usesCompiler) return []
      return [{ line: stage.fromLine, instruction: 'FROM', raw: `FROM ${stage.base}${stage.tag ? `:${stage.tag}` : ''}`, note: '单阶段且装了编译器' }]
    },
  },
  {
    id: 'pip-no-cache-dir',
    title: 'pip install 没加 --no-cache-dir',
    severity: 'low',
    category: 'size',
    why: 'pip 默认把下载的 wheel 缓存在镜像里，多占几十 MB 且永远用不到。',
    fix: '写成 `pip install --no-cache-dir -r requirements.txt`，或设 `ENV PIP_NO_CACHE_DIR=1`。',
    examples: {
      bad: 'RUN pip install -r requirements.txt',
      good: 'RUN pip install --no-cache-dir -r requirements.txt',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /pip3?\s+install/i.test(record.args) && !/--no-cache-dir|PIP_NO_CACHE_DIR/.test(record.args))
        .map((record) => ({ line: record.line, instruction: 'RUN', raw: record.raw }))
    },
  },
  {
    id: 'curl-pipe-shell',
    title: 'curl/wget 直接把远程脚本喂给 shell',
    severity: 'critical',
    category: 'security',
    why: '远程脚本内容随时可变，且以 root 在构建里执行——这是供应链投毒最省事的一条路。',
    fix: '下载 → 校验 sha256 → 再执行；或者固定版本 tar 包并校验签名。',
    examples: {
      bad: 'RUN curl -fsSL https://example.com/install.sh | sh',
      good: 'RUN curl -fsSL https://example.com/tool.tar.gz -o /tmp/tool.tar.gz && echo "<sha256>  /tmp/tool.tar.gz" | sha256sum -c',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /(?:curl|wget)[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i.test(record.args))
        .map((record) => ({ line: record.line, instruction: 'RUN', raw: record.raw }))
    },
  },
  {
    id: 'apt-upgrade',
    title: '构建里跑 apt-get upgrade / dist-upgrade',
    severity: 'medium',
    category: 'reproducibility',
    why: 'upgrade 会把基础镜像里的包升级到当时最新，构建结果不可复现；也容易把镜像搞坏。',
    fix: '删掉 upgrade；要新版本就换更合适的基础镜像 tag。',
    examples: {
      bad: 'RUN apt-get update && apt-get upgrade -y',
      good: 'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /(?:apt-get|apt)\s+(?:dist-)?upgrade/i.test(record.args))
        .map((record) => ({ line: record.line, instruction: 'RUN', raw: record.raw }))
    },
  },
  {
    id: 'sudo-in-build',
    title: 'RUN 里用 sudo',
    severity: 'medium',
    category: 'correctness',
    why: '构建时通常已经是 root，sudo 多半没装（直接失败）；就算装了也是多余的层与依赖。',
    fix: '去掉 sudo；真的需要非 root 执行就用 `USER` 切过去。',
    examples: {
      bad: 'RUN sudo apt-get install -y --no-install-recommends curl',
      good: 'RUN apt-get install -y --no-install-recommends curl',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /(?:^|&&|;|\|)\s*sudo\s/.test(record.args))
        .map((record) => ({ line: record.line, instruction: 'RUN', raw: record.raw }))
    },
  },
  {
    id: 'chmod-777',
    title: 'chmod 777 放开所有权限',
    severity: 'medium',
    category: 'security',
    why: '777 让容器内任何进程都能改写这些文件；配合共享卷或逃逸会把风险放大。',
    fix: '按需给最小权限（如 755/644，或 `chown` 给运行用户）。',
    examples: {
      bad: 'RUN chmod 777 /app/start.sh',
      good: 'RUN chmod 755 /app/start.sh',
    },
    run(ctx) {
      return runs(ctx.parsed)
        .filter((record) => /\bchmod\s+(?:-R\s+)?777\b/.test(record.args))
        .map((record) => ({ line: record.line, instruction: record.instruction.toUpperCase(), raw: record.raw }))
    },
  },
])

/** 规则 id 列表。 */
export const RULE_IDS = Object.freeze(RULES.map((rule) => rule.id))

/**
 * 找规则。
 * @param {string} id 规则 id
 * @returns {object|undefined} 规则
 */
export function findRule(id) {
  return RULES.find((rule) => rule.id === id)
}

/**
 * 列出规则（不带实现）。
 * @returns {Array<object>} 规则摘要
 */
export function listRules() {
  return RULES.map((rule) => ({
    id: rule.id,
    title: rule.title,
    severity: rule.severity,
    category: rule.category,
  }))
}

/**
 * 规则的纯数据描述（explain 用，不泄漏实现函数）。
 * @param {object} rule 规则
 * @returns {object} 描述
 */
export function describeRule(rule) {
  return {
    id: rule.id,
    title: rule.title,
    severity: rule.severity,
    category: rule.category,
    why: rule.why,
    fix: rule.fix,
    examples: { bad: rule.examples.bad, good: rule.examples.good },
  }
}
