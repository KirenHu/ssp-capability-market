import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ingestToTable } from "./table-ingest-core/api.mjs";
import { deflateRawSync } from "node:zlib";
const Schema = (() => {
	const chain = () => {
		const fn = () => chain();
		return new Proxy(fn, { get: () => fn });
	};
	return chain();
})();
import { existsSync, readFileSync } from "node:fs";
//#region src/shared/yaml.ts
/**
* Minimal, dependency-free YAML reader for rule packs and check material.
*
* Rule packs are authored by hand and shipped inside each plugin, so the
* supported surface is deliberately small and strictly block-structured:
*
* ```yaml
* version: "2026.1"
* rules:
*   - id: R-001
*     severity: error
*     basis:
*       document: 《病历书写基本规范》
*       clause: 第二十二条（八）
*     params:
*       maxHours: 6
*     note: >-
*       Folded scalars join their lines with single spaces.
* ```
*
* Supported: nested block mappings, block sequences, `- key: value` items,
* plain / single- / double-quoted scalars, the empty collections `[]` and `{}`,
* literal `|` and folded `>` block scalars, `#` comments and blank lines.
*
* Rejected loudly rather than guessed: flow collections, anchors, aliases, tags
* and multi-document streams.
*/
/** Raised when a document uses syntax outside the supported subset. */
var YamlSubsetError = class extends Error {
	constructor(message, line) {
		super(line === void 0 ? message : `${message} (line ${line})`);
		this.name = "YamlSubsetError";
	}
};
function stripComment(raw, lineNum) {
	let quote = null;
	for (let index = 0; index < raw.length; index++) {
		const char = raw[index];
		if (quote !== null) {
			if (quote === "\"" && char === "\\") {
				index += 1;
				continue;
			}
			if (char === quote) quote = null;
			continue;
		}
		if (char === "\"" || char === "'") {
			quote = char;
			continue;
		}
		if (char === "#" && (index === 0 || /\s/.test(raw[index - 1]))) return raw.slice(0, index);
	}
	if (quote !== null) throw new YamlSubsetError("unterminated quoted scalar", lineNum);
	return raw;
}
function unescapeDouble(body, lineNum) {
	let out = "";
	for (let index = 0; index < body.length; index++) {
		const char = body[index];
		if (char !== "\\") {
			out += char;
			continue;
		}
		const next = body[index + 1];
		if (next === void 0) throw new YamlSubsetError("dangling escape in double-quoted scalar", lineNum);
		index += 1;
		switch (next) {
			case "n":
				out += "\n";
				break;
			case "t":
				out += "	";
				break;
			case "r":
				out += "\r";
				break;
			case "\"":
				out += "\"";
				break;
			case "\\":
				out += "\\";
				break;
			case "0":
				out += "\0";
				break;
			default: throw new YamlSubsetError(`unsupported escape "\\${next}"`, lineNum);
		}
	}
	return out;
}
/** Index of the `:` separating key from value, or -1 when the text is a scalar. */
function findKeySeparator(text) {
	let quote = null;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (quote !== null) {
			if (quote === "\"" && char === "\\") {
				index += 1;
				continue;
			}
			if (char === quote) quote = null;
			continue;
		}
		if (char === "\"" || char === "'") {
			quote = char;
			continue;
		}
		if (char === ":" && (index + 1 === text.length || /\s/.test(text[index + 1]))) return index;
	}
	return -1;
}
function isSequenceItem(text) {
	return text === "-" || text.startsWith("- ");
}
function parseScalar(raw, lineNum) {
	const text = raw.trim();
	if (text === "") return null;
	if (text.startsWith("[") || text.startsWith("{")) return parseFlow(text, lineNum);
	if (text.startsWith("&") || text.startsWith("*") || text.startsWith("!")) throw new YamlSubsetError("anchors, aliases and tags are not supported by this reader", lineNum);
	if (text.startsWith("\"")) {
		if (text.length < 2 || !text.endsWith("\"")) throw new YamlSubsetError("bad double-quoted scalar", lineNum);
		return unescapeDouble(text.slice(1, -1), lineNum);
	}
	if (text.startsWith("'")) {
		if (text.length < 2 || !text.endsWith("'")) throw new YamlSubsetError("bad single-quoted scalar", lineNum);
		return text.slice(1, -1).replace(/''/g, "'");
	}
	if (text === "null" || text === "~") return null;
	if (text === "true") return true;
	if (text === "false") return false;
	if (/^[+-]?\d+$/.test(text)) return Number.parseInt(text, 10);
	if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number.parseFloat(text);
	return text;
}
/**
* Parse a flow collection (`[a, b]` or `{k: v}`), including nesting.
*
* Hand-written packs use flow style for short lists — a rule's `aliases`, for
* example — so supporting it keeps those packs readable. Only the JSON-compatible
* subset is accepted: no anchors, no tags, no multi-line flow.
*/
function parseFlow(text, lineNum) {
	let index = 0;
	const skipSpace = () => {
		while (index < text.length && /\s/.test(text[index])) index += 1;
	};
	const readToken = (stopAtColon) => {
		skipSpace();
		const char = text[index];
		if (char === void 0) throw new YamlSubsetError("unexpected end of flow collection", lineNum);
		if (char === "[" || char === "{") return readCollection();
		if (char === "\"" || char === "'") {
			const quote = char;
			let body = "";
			index += 1;
			while (index < text.length) {
				const current = text[index];
				if (quote === "\"" && current === "\\") {
					body += current + (text[index + 1] ?? "");
					index += 2;
					continue;
				}
				if (current === quote) {
					if (quote === "'" && text[index + 1] === "'") {
						body += "'";
						index += 2;
						continue;
					}
					index += 1;
					return quote === "\"" ? unescapeDouble(body, lineNum) : body;
				}
				body += current;
				index += 1;
			}
			throw new YamlSubsetError("unterminated quoted scalar in flow collection", lineNum);
		}
		let plain = "";
		while (index < text.length) {
			const current = text[index];
			if (current === "," || current === "]" || current === "}") break;
			if (stopAtColon && current === ":") break;
			plain += current;
			index += 1;
		}
		return parseScalar(plain, lineNum);
	};
	const readCollection = () => {
		const open = text[index];
		const close = open === "[" ? "]" : "}";
		index += 1;
		if (open === "[") {
			const items = [];
			skipSpace();
			if (text[index] === close) {
				index += 1;
				return items;
			}
			for (;;) {
				items.push(readToken(false));
				skipSpace();
				const separator = text[index];
				if (separator === ",") {
					index += 1;
					continue;
				}
				if (separator === close) {
					index += 1;
					return items;
				}
				throw new YamlSubsetError(`expected "," or "${close}" in flow sequence`, lineNum);
			}
		}
		const out = {};
		skipSpace();
		if (text[index] === close) {
			index += 1;
			return out;
		}
		for (;;) {
			const key = readToken(true);
			skipSpace();
			if (text[index] !== ":") throw new YamlSubsetError("expected \":\" in flow mapping", lineNum);
			index += 1;
			const value = readToken(false);
			out[String(key)] = value;
			skipSpace();
			const separator = text[index];
			if (separator === ",") {
				index += 1;
				continue;
			}
			if (separator === close) {
				index += 1;
				return out;
			}
			throw new YamlSubsetError(`expected "," or "${close}" in flow mapping`, lineNum);
		}
	};
	const value = readCollection();
	skipSpace();
	if (index !== text.length) throw new YamlSubsetError(`trailing characters after flow collection: "${text.slice(index)}"`, lineNum);
	return value;
}
/**
* Recursive-descent reader over pre-tokenized content lines.
*
* The single invariant: every `parse*` method consumes only lines whose indent
* is at least the indent it was given for that collection, and stops at the
* first line that is shallower. A child may be indented by any amount deeper
* than its parent entry, because hand-written packs do not agree on a step.
*/
var Reader = class {
	index = 0;
	/** Content lines, in document order. */
	lines;
	constructor(lines) {
		this.lines = lines;
	}
	/** Current line, or undefined at end of document. */
	peek() {
		return this.lines[this.index];
	}
	/** Consume and return the current line. */
	take() {
		const line = this.lines[this.index];
		if (line === void 0) throw new YamlSubsetError("unexpected end of document");
		this.index += 1;
		return line;
	}
	/** Body of a `|` or `>` block scalar, stopping at the first line at or above `parentIndent`. */
	readBlockScalar(parentIndent, kind, startLine) {
		const collected = [];
		let blockIndent = null;
		while (true) {
			const next = this.peek();
			if (next === void 0 || next.indent <= parentIndent) break;
			this.index += 1;
			if (blockIndent === null) blockIndent = next.indent;
			collected.push(" ".repeat(Math.max(0, next.indent - blockIndent)) + next.text);
		}
		if (blockIndent === null) throw new YamlSubsetError("empty block scalar", startLine);
		if (kind === "|") return collected.join("\n");
		return collected.map((entry) => entry.trim()).filter((entry) => entry !== "").join(" ");
	}
	/**
	* Read the value of `key:` whose scalar part was empty.
	* @param keyIndent - column of the key, so a shallower sibling ends the value.
	*/
	readNested(keyIndent) {
		const next = this.peek();
		if (next === void 0 || next.indent <= keyIndent) return null;
		return this.readCollection(next.indent);
	}
	/**
	* Read a mapping or sequence starting at the current line.
	* @param indent - column at which the collection's entries must start.
	*/
	readCollection(indent) {
		const line = this.peek();
		if (line === void 0 || line.indent < indent) return null;
		return isSequenceItem(line.text) ? this.readSequence(line.indent) : this.readMapping(line.indent);
	}
	/**
	* Read a block mapping whose entries sit at `indent`.
	* @param indent - column the mapping entries occupy.
	* @param seed - first entry that shares a `- ` line and was already consumed.
	*/
	readMapping(indent, seed) {
		const out = {};
		let pending = seed;
		for (;;) {
			if (pending === void 0) {
				const line = this.peek();
				if (line === void 0 || line.indent < indent) break;
				if (line.indent > indent) throw new YamlSubsetError("unexpected indentation in block mapping", line.num);
				if (isSequenceItem(line.text)) break;
				this.index += 1;
				pending = {
					text: line.text,
					line: line.num
				};
			}
			const separator = findKeySeparator(pending.text);
			if (separator < 0) throw new YamlSubsetError(`expected "key: value", got "${pending.text}"`, pending.line);
			const key = pending.text.slice(0, separator).trim();
			if (key === "") throw new YamlSubsetError("empty mapping key", pending.line);
			if (Object.hasOwn(out, key)) throw new YamlSubsetError(`duplicate mapping key "${key}"`, pending.line);
			out[key] = this.readEntryValue(pending.text.slice(separator + 1).trim(), indent, pending.line);
			pending = void 0;
		}
		return out;
	}
	/** Value that follows `key:` on the same line, or the nested collection below it. */
	readEntryValue(rawValue, keyIndent, lineNum) {
		if (rawValue === "|" || rawValue === "|-" || rawValue === ">" || rawValue === ">-") return this.readBlockScalar(keyIndent, rawValue.startsWith("|") ? "|" : ">", lineNum);
		if (rawValue !== "") return parseScalar(rawValue, lineNum);
		return this.readNested(keyIndent);
	}
	/**
	* Read a block sequence whose dashes sit at `indent`. A `- key: value` line
	* opens a mapping whose first entry shares the dash line; the remaining entries
	* follow at the key column, which is two past the dash.
	*/
	readSequence(indent) {
		const items = [];
		for (;;) {
			const line = this.peek();
			if (line === void 0 || line.indent < indent) break;
			if (line.indent > indent) throw new YamlSubsetError("unexpected indentation in block sequence", line.num);
			if (!isSequenceItem(line.text)) break;
			this.index += 1;
			const rest = line.text === "-" ? "" : line.text.slice(2).trim();
			if (rest.startsWith("{") || rest.startsWith("[")) {
				items.push(parseScalar(rest, line.num));
				continue;
			}
			if ((rest === "" ? -1 : findKeySeparator(rest)) >= 0) {
				items.push(this.readMapping(indent + 2, {
					text: rest,
					line: line.num
				}));
				continue;
			}
			items.push(rest === "" ? this.readNested(indent) : parseScalar(rest, line.num));
		}
		return items;
	}
};
/**
* Turn raw YAML text into content lines, dropping comments and blank lines.
*
* Inside a `|` or `>` block scalar nothing is YAML syntax any more — quotes,
* hashes and colons are content — so the reader tracks the block's indentation
* and passes those lines through verbatim. Without this, a procurement clause
* quoted inside a rule's `note` would be read as an unterminated string.
*/
function tokenize(source) {
	const rawLines = source.split(/\r?\n/);
	const lines = [];
	let blockIndent = null;
	let blockParentIndent = -1;
	for (let index = 0; index < rawLines.length; index++) {
		const num = index + 1;
		const raw = rawLines[index];
		const expanded = raw.replace(/\t/g, "  ");
		const indent = expanded.length - expanded.trimStart().length;
		const body = expanded.trim();
		if (blockIndent !== null) {
			if (body === "") continue;
			if (indent <= blockParentIndent) blockIndent = null;
			else {
				lines.push({
					indent,
					text: body,
					num
				});
				continue;
			}
		}
		const withoutComment = stripComment(raw, num);
		if (withoutComment.trim() === "") continue;
		const text = withoutComment.replace(/\t/g, "  ").trim();
		const effectiveIndent = withoutComment.replace(/\t/g, "  ").length - withoutComment.replace(/\t/g, "  ").trimStart().length;
		lines.push({
			indent: effectiveIndent,
			text,
			num
		});
		if (/:\s*[|>][+-]?\s*$/.test(text)) {
			blockIndent = effectiveIndent + 1;
			blockParentIndent = effectiveIndent;
		}
	}
	return lines;
}
/**
* Parse one block-structured YAML document.
* @param source - YAML text.
* @returns the parsed value; an empty document yields `null`.
*/
function parseYaml(source) {
	const lines = tokenize(source);
	if (lines.length === 0) return null;
	const reader = new Reader(lines);
	const value = reader.readCollection(lines[0].indent);
	const leftover = reader.peek();
	if (leftover !== void 0) throw new YamlSubsetError("trailing content after document", leftover.num);
	return value;
}
//#endregion
//#region src/config.ts
const Config = Schema.object({
	timeoutMs: Schema.number().default(12e4).description("工具超时预算（毫秒）。"),
	scale: Schema.number().default(2).description("金额比较使用的小数位数。"),
	diffWorkbook: Schema.string().default("reconcile-diff.xlsx").description("差异工作簿的输出文件名；留空则只返回 base64，不落盘。")
});
//#endregion
//#region src/model.ts
/** Raised when the configuration or the input cannot be reconciled. */
var ReconcileError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "ReconcileError";
	}
};
/** Normalise a key cell: trim, collapse whitespace, upper-case, NFKC. */
function normaliseKey(value) {
	return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toUpperCase();
}
/**
* Parse a decimal string into integer minor units.
*
* @param text - e.g. `1,234.56`, `-0.005`, ``.
* @param scale - decimal places.
* @returns the minor-unit value, or `undefined` when the text is not a number.
*/
function cleanNumericString(text) {
	let s = String(text ?? "").replace(/[\s,，]/gu, "");
	// Strip optional currency prefix before or after leading minus sign
	s = s.replace(/^(-?)[¥￥$€£]+/u, "$1").replace(/^[¥￥$€£]+(-?)/u, "$1");
	if (s === "" || !/^-?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(s)) return null;
	return s;
}
function fracDigitsCount(cleaned) {
	const dot = cleaned.indexOf(".");
	return dot < 0 ? 0 : cleaned.length - dot - 1;
}
function parseMinor(text, scale) {
	const cleaned = cleanNumericString(text);
	if (cleaned === null) return void 0;
	const negative = cleaned.startsWith("-");
	const [whole = "0", frac = ""] = (negative ? cleaned.slice(1) : cleaned).split(".");
	const padded = (frac + "0".repeat(scale)).slice(0, scale);
	const digits = `${whole === "" ? "0" : whole}${padded}`;
	const value = BigInt(digits);
	return negative ? -value : value;
}
/** Render minor units back to a decimal string. */
function formatMinor(value, scale) {
	const negative = value < 0n;
	const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
	const whole = digits.slice(0, digits.length - scale);
	const frac = scale === 0 ? "" : `.${digits.slice(digits.length - scale)}`;
	return `${negative ? "-" : ""}${whole}${frac}`;
}
/** Tolerance in minor units, given an absolute and relative allowance. */
function tolerance(abs, rel, left, right, scale) {
	const absMinor = abs === void 0 ? 0n : parseMinor(abs.toFixed(scale), scale) ?? 0n;
	const magnitude = left < 0n ? -left : left;
	const other = right < 0n ? -right : right;
	const max = magnitude > other ? magnitude : other;
	const relScale = Math.max(scale, 4);
	const relMinor = rel === void 0 ? 0n : max * (parseMinor(rel.toFixed(relScale), relScale) ?? 0n) / 10n ** BigInt(relScale);
	return absMinor + (relMinor < 0n ? -relMinor : relMinor);
}
/** Render a row's key from the configured key fields. */
function keyOf(row, fields) {
	return fields.map((field) => normaliseKey(row[field] ?? "")).join("|");
}
/** Index rows by key, remembering every row under a key so duplicates surface. */
function indexByKey(rows, fields) {
	const index = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const key = keyOf(row, fields);
		const bucket = index.get(key);
		if (bucket === void 0) index.set(key, [row]);
		else bucket.push(row);
	}
	return index;
}
/** Compare one field between two rows, appending a finding when it differs. */
function compareField(field, key, left, right, scale) {
	const nameB = field.b ?? field.a;
	const rawA = (left[field.a] ?? "").trim();
	const rawB = (right[nameB] ?? "").trim();
	const label = field.label ?? field.a;
	const severity = field.severity ?? "error";
	if (field.kind === "number") {
		const cleanA = cleanNumericString(rawA);
		const cleanB = cleanNumericString(rawB);
		if (cleanA === null || cleanB === null) {
			if (rawA === "" && rawB === "") return void 0;
			return {
				type: "not-a-number",
				severity: "warn",
				key,
				field: label,
				a: rawA,
				b: rawB,
				delta: "",
				message: `「${label}」不是可比较的数字（A=${rawA === "" ? "空" : rawA}，B=${rawB === "" ? "空" : rawB}）`,
				suggestion: "确认该单元格是否被文本、单位或公式错误污染"
			};
		}
		const effScale = Math.max(scale, fracDigitsCount(cleanA), fracDigitsCount(cleanB));
		const leftMinor = parseMinor(cleanA, effScale);
		const rightMinor = parseMinor(cleanB, effScale);
		const delta = leftMinor - rightMinor;
		const magnitude = delta < 0n ? -delta : delta;
		const allowed = tolerance(field.abs, field.rel, leftMinor, rightMinor, effScale);
		if (magnitude <= allowed) return void 0;
		return {
			type: "number-diff",
			severity,
			key,
			field: label,
			a: formatMinor(leftMinor, effScale),
			b: formatMinor(rightMinor, effScale),
			delta: formatMinor(delta, effScale),
			message: `「${label}」A 与 B 相差 ${formatMinor(delta, effScale)}（容差 ${formatMinor(allowed, effScale)}）`,
			suggestion: "核对原始凭证；容差内的小差异通常是舍入"
		};
	}
	if (rawA === "" && rawB === "") return void 0;
	if (field.kind === "date" ? rawA === rawB : normaliseKey(rawA) === normaliseKey(rawB)) return void 0;
	return {
		type: field.kind === "date" ? "date-diff" : "text-diff",
		severity,
		key,
		field: label,
		a: rawA,
		b: rawB,
		delta: "",
		message: rawA === "" || rawB === "" ? `「${label}」只有一侧有值（A=${rawA === "" ? "空" : rawA}，B=${rawB === "" ? "空" : rawB}）` : `「${label}」不一致（A=${rawA}，B=${rawB}）`,
		suggestion: "确认以哪一侧为准，或补录缺失的一侧"
	};
}
/**
* Reconcile two tables.
*
* @param tables - parsed tables by name, as produced by the ingest layer.
* @param config - join and comparison configuration.
* @returns findings, counters and the rows needed to build the diff workbook.
* @throws ReconcileError when a named table or key field is missing.
*/
function reconcile(tables, config) {
	const left = tables[config.a.table];
	const right = tables[config.b.table];
	if (left === void 0) throw new ReconcileError(`找不到表「${config.a.table}」，实际有：${Object.keys(tables).join("、")}`);
	if (right === void 0) throw new ReconcileError(`找不到表「${config.b.table}」，实际有：${Object.keys(tables).join("、")}`);
	if (config.a.keys.length !== config.b.keys.length) throw new ReconcileError("两侧主键字段数量必须一致（按位置对应）");
	for (const field of config.a.keys) if (!(field in (left.rows[0] ?? {})) && left.rows.length > 0) throw new ReconcileError(`A 表没有主键列「${field}」，实际列：${Object.keys(left.rows[0] ?? {}).join("、")}`);
	for (const field of config.b.keys) if (!(field in (right.rows[0] ?? {})) && right.rows.length > 0) throw new ReconcileError(`B 表没有主键列「${field}」，实际列：${Object.keys(right.rows[0] ?? {}).join("、")}`);
	const scale = config.scale ?? 2;
	const join = config.join ?? "full";
	const warnings = [];
	const findings = [];
	const indexA = indexByKey(left.rows, config.a.keys);
	const indexB = indexByKey(right.rows, config.b.keys);
	let duplicateKeys = 0;
	const rejected = /* @__PURE__ */ new Set();
	if ((config.duplicates ?? "reject") === "reject") {
		for (const [key, bucket] of [...indexA, ...indexB]) if (bucket.length > 1 && !rejected.has(key)) {
			rejected.add(key);
			duplicateKeys++;
			findings.push({
				type: "duplicate-key",
				severity: "error",
				key,
				field: config.a.keys.join("+"),
				a: String(indexA.get(key)?.length ?? 0),
				b: String(indexB.get(key)?.length ?? 0),
				delta: "",
				message: `主键「${key}」在一侧出现多次（A=${indexA.get(key)?.length ?? 0}，B=${indexB.get(key)?.length ?? 0}），整键不比较`,
				suggestion: "先拆分或合并重复行；一对多场景请显式改用 aggregate"
			});
		}
	}
	const matches = [];
	const onlyA = [];
	const onlyB = [];
	const keys = /* @__PURE__ */ new Set([...indexA.keys(), ...indexB.keys()]);
	for (const key of keys) {
		const bucketA = indexA.get(key);
		const bucketB = indexB.get(key);
		if (key.split("|").every((part) => part === "")) {
			findings.push({
				type: "empty-key",
				severity: "warn",
				key: "(空)",
				field: config.a.keys.join("+"),
				a: String(bucketA?.length ?? 0),
				b: String(bucketB?.length ?? 0),
				delta: "",
				message: "主键为空，无法关联（空主键的行不会按位置配对）",
				suggestion: "补齐主键列；空主键通常是表尾的合计行"
			});
			continue;
		}
		if (rejected.has(key)) continue;
		const rowA = bucketA?.[0];
		const rowB = bucketB?.[0];
		if (rowA !== void 0 && rowB !== void 0) {
			matches.push({
				key,
				a: rowA,
				b: rowB
			});
			for (const field of config.compare) {
				const finding = compareField(field, key, rowA, rowB, scale);
				if (finding !== void 0) findings.push(finding);
			}
			continue;
		}
		if (rowA !== void 0) {
			if (join === "inner" || join === "right") continue;
			onlyA.push({
				key,
				row: rowA
			});
			findings.push({
				type: "missing-in-b",
				severity: join === "left" ? "error" : "warn",
				key,
				field: config.a.keys.join("+"),
				a: "有",
				b: "",
				delta: "",
				message: `A 有、B 没有（主键 ${key}）`,
				suggestion: "确认 B 侧是否漏记；若 B 是汇总表，说明该行未进入汇总"
			});
			continue;
		}
		if (rowB !== void 0) {
			if (join === "inner" || join === "left") continue;
			onlyB.push({
				key,
				row: rowB
			});
			findings.push({
				type: "missing-in-a",
				severity: "warn",
				key,
				field: config.b.keys.join("+"),
				a: "",
				b: "有",
				delta: "",
				message: `B 有、A 没有（主键 ${key}）`,
				suggestion: "确认 A 侧是否漏记；若 A 是明细表，说明 B 多出一笔"
			});
		}
	}
	const errors = findings.filter((f) => f.severity === "error").length;
	const warns = findings.filter((f) => f.severity === "warn").length;
	const infos = findings.filter((f) => f.severity === "info").length;
	if (left.rows.length === 0) warnings.push(`A 表「${config.a.table}」没有数据行`);
	if (right.rows.length === 0) warnings.push(`B 表「${config.b.table}」没有数据行`);
	return {
		summary: {
			rowsA: left.rows.length,
			rowsB: right.rows.length,
			matched: matches.length,
			onlyA: onlyA.length,
			onlyB: onlyB.length,
			duplicateKeys,
			compared: matches.length * config.compare.length,
			errors,
			warnings: warns,
			infos
		},
		findings,
		matchedRows: matches,
		onlyARows: onlyA,
		onlyBRows: onlyB,
		warnings
	};
}
//#endregion
//#region src/xlsx-write.ts
/**
* Minimal xlsx writer.
*
* A workbook is a ZIP of XML parts. Writing one by hand avoids carrying `exceljs`
* (20.8 MB unpacked) into a package whose whole budget is 3 MB — and the subset a
* reconciliation report needs is small: a header row, string and number cells,
* a frozen pane, an autofilter and a few fills.
*
* Two constraints shape the output:
*
*  - **A header row must be a single row.** Merged header cells disable
*    autofilter in Excel, so the writer never merges.
*  - **A value that looks like a number is still written as a number**, but an
*    identifier is written as a string, otherwise a 20-digit invoice number
*    becomes `2.61412E+19` and loses its last digits.
*/
/** Raised when the requested workbook cannot be represented. */
var XlsxWriteError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "XlsxWriteError";
	}
};
/** CRC-32 of a buffer, as required by the ZIP central directory. */
function crc32(buffer) {
	let table = CRC_TABLE;
	if (table === void 0) {
		table = /* @__PURE__ */ new Int32Array(256);
		for (let index = 0; index < 256; index++) {
			let value = index;
			for (let bit = 0; bit < 8; bit++) value = value & 1 ? 3988292384 ^ value >>> 1 : value >>> 1;
			table[index] = value;
		}
		CRC_TABLE = table;
	}
	let crc = -1;
	for (const byte of buffer) crc = crc >>> 8 ^ (table[(crc ^ byte) & 255] ?? 0);
	return (crc ^ -1) >>> 0;
}
let CRC_TABLE;
/**
* Build a ZIP archive with stored-then-deflated entries.
*
* Deflate is used only when it actually shrinks the payload; XML compresses well,
* and a stored entry avoids the round-trip cost for tiny parts.
*
* @param entries - files to include, in the order they should appear.
* @returns the archive bytes.
*/
function zip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBytes = Buffer.from(entry.name, "utf8");
		const deflated = deflateRawSync(entry.data, { level: 6 });
		const useDeflate = deflated.length < entry.data.length;
		const payload = useDeflate ? deflated : entry.data;
		const method = useDeflate ? 8 : 0;
		const crc = crc32(entry.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(67324752, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(2048, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(payload.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, nameBytes, payload);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(33639248, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(2048, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(payload.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBytes);
		offset += local.length + nameBytes.length + payload.length;
	}
	const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(101010256, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20);
	return Buffer.concat([
		...locals,
		...centrals,
		end
	]);
}
/** Escape the five XML metacharacters plus the control characters Excel rejects. */
function xmlEscape(text) {
	return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, "");
}
/**
* Convert a zero-based column index to letters (`0` → `A`, `26` → `AA`).
*
* @param index - zero-based column.
* @returns the column letters.
*/
function columnLetters(index) {
	let remaining = index + 1;
	let letters = "";
	while (remaining > 0) {
		const digit = (remaining - 1) % 26;
		letters = String.fromCharCode(65 + digit) + letters;
		remaining = Math.floor((remaining - 1) / 26);
	}
	return letters;
}
/** One cell rendered as `<c>`, choosing the string table or a numeric value. */
function cellXml(reference, value, styleIndex, sharedIndex, shared) {
	if (value === null || value === "") return `<c r="${reference}" s="${styleIndex}"/>`;
	if (typeof value === "number" && Number.isFinite(value)) return `<c r="${reference}" s="${styleIndex}"><v>${value}</v></c>`;
	const text = String(value);
	let index = sharedIndex.get(text);
	if (index === void 0) {
		index = shared.length;
		shared.push(text);
		sharedIndex.set(text, index);
	}
	return `<c r="${reference}" s="${styleIndex}" t="s"><v>${index}</v></c>`;
}
/** Inline styles: 0 default, 1 header (bold, filled), 2 wrap. */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
/**
* Render one worksheet part.
*
* @param sheet - the sheet to render.
* @param shared - the workbook's shared string table, appended to in place.
* @param sharedIndex - reverse index of `shared`.
* @returns the worksheet XML.
*/
function sheetXml(sheet, shared, sharedIndex) {
	const columns = sheet.header.length;
	const widths = sheet.widths ?? [];
	const cols = columns === 0 ? "" : `<cols>${Array.from({ length: columns }, (_, index) => {
		const width = widths[index] ?? 14;
		return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
	}).join("")}</cols>`;
	const headerRow = `<row r="1">${sheet.header.map((title, index) => cellXml(`${columnLetters(index)}1`, title, 1, sharedIndex, shared)).join("")}</row>`;
	const bodyRows = sheet.rows.map((row, rowIndex) => {
		const reference = rowIndex + 2;
		return `<row r="${reference}">${row.map((value, columnIndex) => cellXml(`${columnLetters(columnIndex)}${reference}`, value, 2, sharedIndex, shared)).join("")}</row>`;
	}).join("");
	const lastColumn = columnLetters(Math.max(columns - 1, 0));
	const lastRow = sheet.rows.length + 1;
	const freezeAfter = sheet.freezeAfterColumn ?? -1;
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetPr><outlinePr summaryBelow="1" summaryRight="1"/></sheetPr>
<dimension ref="A1:${lastColumn}${lastRow}"/>
<sheetViews><sheetView workbookViewId="0">${freezeAfter >= 0 ? `<pane xSplit="${freezeAfter + 1}" ySplit="1" topLeftCell="${columnLetters(freezeAfter + 1)}2" activePane="bottomRight" state="frozen"/>` : `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`}<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
${cols}
<sheetData>${headerRow}${bodyRows}</sheetData>
<autoFilter ref="A1:${lastColumn}${lastRow}"/>
</worksheet>`;
}
/**
* Build an `.xlsx` file from a list of sheets.
*
* @param sheets - sheets in tab order; at least one.
* @returns the workbook bytes.
* @throws XlsxWriteError when a sheet name is invalid or the list is empty.
*/
function writeWorkbook(sheets) {
	if (sheets.length === 0) throw new XlsxWriteError("工作簿至少要有一张表");
	const seen = /* @__PURE__ */ new Set();
	for (const sheet of sheets) {
		if (sheet.name === "") throw new XlsxWriteError("工作表名不能为空");
		if (sheet.name.length > 31) throw new XlsxWriteError(`工作表名「${sheet.name}」超过 31 字符`);
		if (/[[\]:*?/\\]/u.test(sheet.name)) throw new XlsxWriteError(`工作表名「${sheet.name}」含有 Excel 不允许的字符`);
		if (seen.has(sheet.name)) throw new XlsxWriteError(`工作表名「${sheet.name}」重复`);
		seen.add(sheet.name);
	}
	const shared = [];
	const sharedIndex = /* @__PURE__ */ new Map();
	const worksheets = sheets.map((sheet) => sheetXml(sheet, shared, sharedIndex));
	const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
${worksheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}
</Types>`;
	const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
	const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets>
</workbook>`;
	const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId${sheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;
	const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">
${shared.map((text) => `<si><t xml:space="preserve">${xmlEscape(text)}</t></si>`).join("")}
</sst>`;
	return zip([
		{
			name: "[Content_Types].xml",
			data: Buffer.from(contentTypes, "utf8")
		},
		{
			name: "_rels/.rels",
			data: Buffer.from(rootRels, "utf8")
		},
		{
			name: "xl/workbook.xml",
			data: Buffer.from(workbook, "utf8")
		},
		{
			name: "xl/_rels/workbook.xml.rels",
			data: Buffer.from(workbookRels, "utf8")
		},
		{
			name: "xl/styles.xml",
			data: Buffer.from(STYLES, "utf8")
		},
		{
			name: "xl/sharedStrings.xml",
			data: Buffer.from(sharedStrings, "utf8")
		},
		...worksheets.map((xml, index) => ({
			name: `xl/worksheets/sheet${index + 1}.xml`,
			data: Buffer.from(xml, "utf8")
		}))
	]);
}
//#endregion
//#region src/report.ts
/**
* Markdown report and diff workbook for a reconciliation.
*
* The workbook is the artifact a person actually works in: one row per difference,
* filterable, with the key and both values side by side. The markdown report is
* for reading and pasting into a message.
*/
/** Column order of the difference sheet; frozen here so consumers can rely on it. */
const DIFF_COLUMNS = [
	"序号",
	"问题类型",
	"严重程度",
	"主键",
	"字段",
	"A 侧",
	"B 侧",
	"差异",
	"说明",
	"建议处理",
	"处理状态"
];
/** Severity ordering used everywhere a list is sorted. */
const SEVERITY_ORDER = {
	error: 0,
	warn: 1,
	info: 2
};
/**
* Render the findings as a markdown report.
*
* @param result - reconciliation outcome.
* @param config - the configuration, echoed so the report is self-describing.
* @param sources - the two file paths.
* @returns markdown text.
*/
function renderMarkdown(result, config, sources) {
	const lines = [];
	const { summary } = result;
	lines.push("# 对账结果");
	lines.push("");
	lines.push(`- 检查对象：A = ${sources.a}｜B = ${sources.b}`);
	lines.push(`- 连接方式：${config.join ?? "full"}（全外连接）`);
	lines.push(`- 主键：A 的 ${config.a.keys.join(" + ")} ↔ B 的 ${config.b.keys.join(" + ")}`);
	lines.push(`- 结果统计：错误 ${summary.errors} · 提示 ${summary.warnings} · 参考 ${summary.infos} · 共 ${result.findings.length} 条`);
	lines.push("");
	lines.push("## 行数");
	lines.push("");
	lines.push("| 项 | 数量 |");
	lines.push("|---|---|");
	lines.push(`| A 表行数 | ${summary.rowsA} |`);
	lines.push(`| B 表行数 | ${summary.rowsB} |`);
	lines.push(`| 已匹配 | ${summary.matched} |`);
	lines.push(`| 只在 A | ${summary.onlyA} |`);
	lines.push(`| 只在 B | ${summary.onlyB} |`);
	lines.push(`| 主键重复（未比较） | ${summary.duplicateKeys} |`);
	lines.push(`| 比较字段次数 | ${summary.compared} |`);
	lines.push("");
	if (result.findings.length === 0) {
		lines.push("## 未发现差异");
		lines.push("");
		lines.push("两侧按声明的主键与容差逐字段一致。");
	} else {
		lines.push("## 差异清单");
		lines.push("");
		const sorted = [...result.findings].sort((left, right) => (SEVERITY_ORDER[left.severity] ?? 9) - (SEVERITY_ORDER[right.severity] ?? 9));
		for (const finding of sorted) {
			const label = finding.severity === "error" ? "错误" : finding.severity === "warn" ? "提示" : "参考";
			lines.push(`- **[${label}] ${finding.type}** — ${finding.message}`);
			lines.push(`  - 主键：\`${finding.key}\`｜字段：${finding.field}`);
			lines.push(`  - 建议：${finding.suggestion}`);
		}
	}
	if (result.warnings.length > 0) {
		lines.push("");
		lines.push("## 提示");
		lines.push("");
		for (const warning of result.warnings) lines.push(`- ${warning}`);
	}
	lines.push("");
	lines.push("## 边界");
	lines.push("");
	lines.push("本报告只报告两侧数值与文本的字面差异，不判断哪一侧正确，也不评价业务合规性。");
	lines.push("容差内的差异按配置放行；容差的取值是本工具配置，不是法规要求。");
	lines.push("");
	return lines.join("\n");
}
/** Build the diff workbook. */
function buildWorkbook(result, config) {
	const { summary } = result;
	const summarySheet = {
		name: "汇总",
		header: ["项", "数量"],
		rows: [
			["A 表行数", summary.rowsA],
			["B 表行数", summary.rowsB],
			["已匹配", summary.matched],
			["只在 A", summary.onlyA],
			["只在 B", summary.onlyB],
			["主键重复（未比较）", summary.duplicateKeys],
			["比较字段次数", summary.compared],
			["错误", summary.errors],
			["提示", summary.warnings],
			["参考", summary.infos],
			["连接方式", config.join ?? "full"],
			["主键（A）", config.a.keys.join(" + ")],
			["主键（B）", config.b.keys.join(" + ")]
		],
		widths: [24, 40]
	};
	const diffRows = result.findings.map((finding, index) => [
		index + 1,
		finding.type,
		finding.severity === "error" ? "错误" : finding.severity === "warn" ? "提示" : "参考",
		finding.key,
		finding.field,
		finding.a,
		finding.b,
		finding.delta,
		finding.message,
		finding.suggestion,
		""
	]);
	return writeWorkbook([
		summarySheet,
		{
			name: "差异明细",
			header: [...DIFF_COLUMNS],
			rows: diffRows,
			widths: [
				6,
				16,
				10,
				28,
				18,
				16,
				16,
				14,
				48,
				36,
				12
			],
			freezeAfterColumn: 3
		},
		{
			name: "仅A存在",
			header: ["主键", ...config.a.keys.map((key) => `键·${key}`)],
			rows: result.onlyARows.map((entry) => [entry.key, ...config.a.keys.map((key) => entry.row[key] ?? "")]),
			widths: [28, 18]
		},
		{
			name: "仅B存在",
			header: ["主键", ...config.b.keys.map((key) => `键·${key}`)],
			rows: result.onlyBRows.map((entry) => [entry.key, ...config.b.keys.map((key) => entry.row[key] ?? "")]),
			widths: [28, 18]
		},
		{
			name: "合并结果",
			header: [
				"主键",
				...config.a.keys.map((key) => `A·${key}`),
				...config.a.keys.map((key) => `B·${key}`)
			],
			rows: result.matchedRows.map((entry) => [
				entry.key,
				...config.a.keys.map((key) => entry.a[key] ?? ""),
				...config.b.keys.map((key) => entry.b[key] ?? "")
			]),
			widths: [
				28,
				18,
				18
			]
		}
	]);
}
//#endregion
//#region src/view.ts
/**
* Project a reconciliation into the keys the tool schema advertises.
*
* @param result - reconciliation outcome.
* @param markdown - rendered report.
* @param workbook - the diff workbook bytes.
* @param target - description of the two sources.
* @param plugin - plugin name, echoed for traceability.
* @param workbookPath - where the workbook was written, or empty.
* @returns the projection.
*/
function buildView(result, markdown, workbook, target, plugin, workbookPath) {
	return {
		plugin,
		target,
		summary: {
			rowsA: result.summary.rowsA,
			rowsB: result.summary.rowsB,
			matched: result.summary.matched,
			onlyA: result.summary.onlyA,
			onlyB: result.summary.onlyB,
			duplicateKeys: result.summary.duplicateKeys,
			errors: result.summary.errors,
			warnings: result.summary.warnings,
			infos: result.summary.infos
		},
		findingCount: result.findings.length,
		markdown,
		resultJson: JSON.stringify({
			summary: result.summary,
			findings: result.findings,
			warnings: result.warnings
		}),
		workbookPath,
		workbookBase64: workbook.toString("base64")
	};
}
//#endregion

export { parseYaml, YamlSubsetError, ReconcileError, reconcile, renderMarkdown, buildWorkbook, buildView, ingestToTable, parseMinor, formatMinor };
