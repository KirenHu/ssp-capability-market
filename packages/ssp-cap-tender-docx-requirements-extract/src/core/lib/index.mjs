import { ingestDocx, ingestToTable } from "./table-ingest-core/api.mjs";
import { inflateRawSync } from "node:zlib";
const MAX_DOCX_INFLATE_BYTES = 32 * 1024 * 1024;
//#region src/model.ts
/**
* Extraction from a tender document.
*
* This is a *finder*, not an adjudicator. Every item it looks for is reported in
* one of three states — found, not found, or found but ambiguous — and "not found"
* is never rendered as "does not exist". A tender document that says nothing about
* a deposit and one that says the deposit is zero are different documents, and a
* report that collapses them would be worse than no report.
*
* Nothing here is automated on a language model. The spec's finding is that a
* single keyword table is unusable (result-only words hit 12/24 on constructed
* data, trigger-only words hit 15/24 and were mostly the buyer's own obligations),
* so each item carries its own recogniser and its own confidence.
*/
/** Raised when the document cannot be read at all. */
var TenderError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "TenderError";
	}
};
/** Chinese numeral table, enough for the counts that appear in tender documents. */
const CN_DIGITS = {
	零: 0,
	〇: 0,
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9
};
/**
* Read a Chinese or Arabic numeral.
*
* @param text - e.g. `四`, `十`, `十二`, `4`.
* @returns the value, or null when it is not a numeral.
*/
function readCount(text) {
	const trimmed = text.trim();
	if (/^\d+$/u.test(trimmed)) return Number.parseInt(trimmed, 10);
	if (trimmed === "") return null;
	let total = 0;
	let current = 0;
	for (const character of trimmed) {
		if (character in CN_DIGITS) {
			current = CN_DIGITS[character] ?? 0;
			continue;
		}
		if (character === "十") {
			total += (current === 0 ? 1 : current) * 10;
			current = 0;
			continue;
		}
		return null;
	}
	return total + current;
}
/**
* Extract copy counts from a sentence.
*
* The spec's probe found that `正本一份，副本四份` is missed by the obvious regex,
* so the pattern must accept Chinese numerals and the comma-separated form.
*
* @param text - the sentence to read.
* @returns the counts and the raw text they came from.
*/
function readCopies(text) {
	const numeral = "([0-9]+|[零〇一二两三四五六七八九十]+)";
	const original = new RegExp(`正本\\s*${numeral}\\s*份`, "u").exec(text);
	const duplicate = new RegExp(`副本\\s*${numeral}\\s*份`, "u").exec(text);
	return {
		original: original === null ? null : readCount(original[1] ?? ""),
		duplicate: duplicate === null ? null : readCount(duplicate[1] ?? ""),
		raw: text.trim()
	};
}
/** Key phrases for the front appendix, each with its label and recogniser. */
const ITEMS = [
	{
		key: "deadline",
		label: "投标截止时间",
		test: /投标截止时间|递交投标文件截止时间|投标文件递交的截止时间/u
	},
	{
		key: "opening",
		label: "开标时间",
		test: /开标时间|开启时间/u
	},
	{
		key: "deposit",
		label: "投标保证金",
		test: /投标保证金/u
	},
	{
		key: "validity",
		label: "投标有效期",
		test: /投标有效期/u
	},
	{
		key: "ceiling",
		label: "最高限价",
		test: /最高限价|招标控制价|预算金额/u
	},
	{
		key: "copies",
		label: "份数（正本/副本）",
		test: /正本|副本/u
	},
	{
		key: "sealing",
		label: "密封要求",
		test: /密封/u
	},
	{
		key: "siteVisit",
		label: "踏勘现场",
		test: /踏勘|现场考察/u
	},
	{
		key: "clarify",
		label: "澄清/答疑截止",
		test: /澄清|答疑/u
	}
];
/**
* Whether a cell reads as a value rather than as a column label.
*
* A front appendix's header row is normally `条款号 | 编列内容` — two labels. When
* the second cell carries a date, an amount or a count instead, the row is data
* and the header detector has simply chosen the first data row of a table whose
* title row it scored too low to use. Treating that pair as a label pair would
* silently drop one requirement.
*
* @param text - the cell's text.
* @returns true when the text looks like a value.
*/
function looksLikeValue(text) {
	const trimmed = text.trim();
	if (trimmed === "") return false;
	if (/[0-9０-９]/u.test(trimmed)) return true;
	if (/[¥￥]/u.test(trimmed)) return true;
	if (/(?:年|月|日|时|分|天|份|元|万|个|套|册|页)/u.test(trimmed)) return true;
	return trimmed.length > 12;
}
/**
* Turn one table into key-value rows when it looks like a front appendix.
*
* A front appendix is a two-column table whose left column is a label. Requiring
* exactly two columns keeps an unrelated 4-column schedule from being read as one.
*
* @param table - the parsed table.
* @returns key-value rows, or an empty array when the shape does not fit.
*/
function frontRowsOf(table) {
	if (table.columns.length !== 2) return [];
	const [left, right] = table.columns;
	if (left === void 0 || right === void 0) return [];
	const rows = [];
	if (looksLikeValue(right) && left !== "") rows.push({
		key: left,
		value: right,
		row: 1
	});
	table.rows.forEach((row, index) => {
		const key = (row[left] ?? "").trim();
		const value = (row[right] ?? "").trim();
		if (key === "" || value === "") return;
		rows.push({
			key,
			value,
			row: index + 1
		});
	});
	return rows;
}
/**
* Lists whose entries start with a numbered or bracketed marker.
*
* The captured group is the entry's number, so the reader can require the numbering
* to run consecutively. Without that, a section heading like `3.7 投标文件的递交`
* inside a chapter reads as entry 3 and gets appended to the composition list of
* chapter 2.
*/
const LIST_MARKER = /^\s*(?:[（(]?(\d+)[)）.、]|[（(]([一二三四五六七八九十]+)[)）]|([一二三四五六七八九十]+)[、.])\s*/u;
/**
* Extract the bid-document composition list from paragraphs.
*
* @param paragraphs - document paragraphs in order.
* @returns the entries, in order, when a run of at least three is found.
*/
function compositionOf(paragraphs) {
	const entries = [];
	let started = false;
	let expected = 1;
	for (const paragraph of paragraphs) {
		const trimmed = paragraph.trim();
		if (!started) {
			if (/投标文件(?:的)?(?:组成|构成|内容)|投标文件应包括|投标文件应由以下/u.test(trimmed)) started = true;
			continue;
		}
		if (trimmed === "") {
			if (entries.length >= 3) break;
			continue;
		}
		const marker = LIST_MARKER.exec(trimmed);
		if (marker !== null) {
			const arabic = marker[1];
			if (arabic !== void 0 && Number.parseInt(arabic, 10) !== expected) {
				if (entries.length >= 3) break;
				entries.length = 0;
				started = false;
				expected = 1;
				continue;
			}
			expected++;
			entries.push(trimmed.replace(LIST_MARKER, "").trim());
			continue;
		}
		if (entries.length >= 3) break;
		entries.length = 0;
		started = false;
		expected = 1;
	}
	return entries.filter((entry) => entry !== "");
}
/**
* Read every table in a document.
*
* The ingest layer selects one table for a checker; a tender document has several
* and the front appendix is not necessarily the first, so each candidate is read
* by index and the two-column ones are kept.
*
* @param buffer - the docx bytes.
* @param filename - for the target and error messages.
* @returns every table the reader could parse.
*/
function allTablesOf(buffer, filename) {
	const probe = ingestToTable(buffer, filename);
	const count = probe.candidates.length;
	const tables = [];
	for (let index = 0; index < count; index++) try {
		const one = ingestToTable(buffer, filename, { tableIndex: index });
		if (one.ok && one.table !== void 0) tables.push(one.table);
	} catch {}
	if (tables.length === 0 && probe.table !== void 0) tables.push(probe.table);
	return tables;
}
/**
* Extract the items this version looks for.
*
* @param buffer - the docx bytes.
* @param filename - for the target and error messages.
* @returns the extraction with a coverage statement.
*/
function extract(buffer, filename) {
	const tables = allTablesOf(buffer, filename);
	if (tables.length === 0) throw new TenderError(`${filename} 中没有可读的表格；前附表通常是两列表格`);
	let paragraphs = [];
	try {
		paragraphs = ingestDocx(buffer, filename).paragraphs;
	} catch {
		paragraphs = [];
	}
	const frontRows = [];
	const frontTableIndexes = [];
	tables.forEach((table, index) => {
		const rows = frontRowsOf(table);
		if (rows.length > 0) {
			frontRows.push(...rows);
			frontTableIndexes.push(index);
		}
	});
	const haystack = `${frontRows.map((row) => `${row.key} ${row.value}`).join("\n")}\n${paragraphs.join("\n")}`;
	const items = ITEMS.map((item) => {
		const fromFront = frontRows.find((row) => item.test.test(row.key));
		if (fromFront !== void 0) return {
			key: item.key,
			label: item.label,
			value: fromFront.value,
			source: `前附表第 ${fromFront.row} 行`,
			confidence: "high",
			reason: "在前附表（两列表格）的键里命中"
		};
		const paragraph = paragraphs.find((text) => item.test.test(text));
		if (paragraph !== void 0) return {
			key: item.key,
			label: item.label,
			value: paragraph.trim().slice(0, 200),
			source: "正文段落",
			confidence: "medium",
			reason: "正文里命中关键词，但没有前附表的结构约束，可能不是最终口径"
		};
		const anywhere = haystack.includes(item.label);
		return {
			key: item.key,
			label: item.label,
			value: "",
			source: "",
			confidence: "low",
			reason: anywhere ? "只在一处出现，未能配对取值" : "本次未检索到，请人工确认；不表示文件里没有"
		};
	});
	const copiesText = frontRows.find((row) => /正本|副本|份数/u.test(row.key))?.value ?? paragraphs.find((text) => /正本|副本/u.test(text)) ?? "";
	const copies = copiesText === "" ? {
		original: null,
		duplicate: null,
		raw: ""
	} : readCopies(copiesText);
	const composition = compositionOf(paragraphs);
	const warnings = [];
	if (paragraphs.length === 0) warnings.push("没有读到正文段落，组成清单无法抽取；只做了表格抽取");
	if (frontRows.length === 0) warnings.push("没有识别出前附表（要求为两列表格）；关键值可能位于正文表格或正文中");
	if (composition.length === 0) warnings.push("没有识别出投标文件组成清单（要求为连续三条以上的编号条目）");
	const sections = tables.map((table, index) => `表${index}：${table.rows.length} 行 × ${table.columns.length} 列`);
	return {
		items,
		frontRows,
		composition,
		copies,
		paragraphs,
		coverage: {
			paragraphs: paragraphs.length,
			tables: tables.length,
			sections
		},
		warnings
	};
}
//#endregion
//#region src/report.ts
const CONFIDENCE_LABEL = {
	high: "高",
	medium: "中",
	low: "低"
};
/**
* Render the extraction as markdown.
*
* @param extraction - the extraction result.
* @param source - the document path.
* @returns markdown text.
*/
function renderMarkdown(extraction, source) {
	const lines = [];
	const found = extraction.items.filter((item) => item.value !== "");
	const missing = extraction.items.filter((item) => item.value === "");
	lines.push("# 招标文件关键信息抽取");
	lines.push("");
	lines.push(`- 检查对象：${source}`);
	lines.push(`- 扫描范围：${extraction.coverage.paragraphs} 个段落、${extraction.coverage.tables} 张表`);
	lines.push(`- 结果：检索到 ${found.length} 项 · 未检索到 ${missing.length} 项（共查 ${extraction.items.length} 项）`);
	lines.push("");
	lines.push("## 检索到");
	lines.push("");
	if (found.length === 0) lines.push("本次一项也没有检索到；请确认文件是否为招标文件正文，或前附表是否为两列表格。");
	else {
		lines.push("| 项目 | 值 | 出处 | 置信度 | 为什么是这个置信度 |");
		lines.push("|---|---|---|---|---|");
		for (const item of found) lines.push(`| ${item.label} | ${item.value.replace(/\|/gu, "\\|")} | ${item.source} | ${CONFIDENCE_LABEL[item.confidence] ?? item.confidence} | ${item.reason} |`);
	}
	if (extraction.frontRows.length > 0) {
		lines.push("");
		lines.push("## 前附表（识别为两列表格）");
		lines.push("");
		lines.push("| 行 | 键 | 值 |");
		lines.push("|---|---|---|");
		for (const row of extraction.frontRows.slice(0, 40)) lines.push(`| ${row.row} | ${row.key.replace(/\|/gu, "\\|")} | ${row.value.replace(/\|/gu, "\\|")} |`);
		if (extraction.frontRows.length > 40) lines.push(`| … | 另有 ${extraction.frontRows.length - 40} 行 | |`);
	}
	if (extraction.composition.length > 0) {
		lines.push("");
		lines.push("## 投标文件组成清单");
		lines.push("");
		extraction.composition.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`));
	}
	if (extraction.copies.raw !== "") {
		lines.push("");
		lines.push("## 份数");
		lines.push("");
		lines.push(`- 原文：${extraction.copies.raw}`);
		lines.push(`- 解析：正本 ${extraction.copies.original ?? "未解析"} 份 · 副本 ${extraction.copies.duplicate ?? "未解析"} 份`);
		if (extraction.copies.original === null && extraction.copies.duplicate === null) lines.push("- ⚠️ 两种份数都没解析出来；中文数字与「正本一份，副本四份」这类句式都试过了，请人工核对");
	}
	if (missing.length > 0) {
		lines.push("");
		lines.push("## 未检索到（请人工确认）");
		lines.push("");
		for (const item of missing) lines.push(`- **${item.label}**：${item.reason}`);
	}
	if (extraction.warnings.length > 0) {
		lines.push("");
		lines.push("## 提示");
		lines.push("");
		for (const warning of extraction.warnings) lines.push(`- ${warning}`);
	}
	lines.push("");
	lines.push("## 边界");
	lines.push("");
	lines.push("本报告只做信息抽取，不判断招标文件是否合规，也不判断投标人能否中标。");
	lines.push("「未检索到」不等于「文件里没有」：抽取基于关键词与结构，措辞不同就可能漏。请务必人工复核后再据此编制投标文件。");
	lines.push("只解析了主文件：澄清、修改、补遗、答疑纪要同样是招标文件的组成部分，本工具不覆盖，需人工合并。");
	lines.push("");
	return lines.join("\n");
}
//#endregion
//#region src/requirements.ts
/**
* The rejection families, each with the wording that marks it.
*
* The spec's probe is the reason this is a list of families rather than one
* keyword table: a result-word-only list hit 12 of 24 constructed clauses with two
* false positives, and a trigger-word-only list (不得/应当/必须) hit 15 of 24 where
* most were the buyer's own obligations. Splitting by family keeps `拒收` and
* `否决` from being flattened into one undifferentiated "reject" bucket.
*/
const FAMILIES = [
	{
		family: "refuse",
		words: [
			"拒收",
			"不予受理",
			"拒绝接收"
		]
	},
	{
		family: "invalid",
		words: [
			"无效投标",
			"投标无效",
			"按无效处理"
		]
	},
	{
		family: "reject",
		words: [
			"否决其投标",
			"否决投标",
			"作废标处理",
			"废标"
		]
	},
	{
		family: "disqualify",
		words: [
			"取消投标资格",
			"取消中标资格",
			"取消资格"
		]
	},
	{
		family: "deviation",
		words: [
			"重大偏差",
			"实质性偏离",
			"重大偏离"
		]
	},
	{
		family: "postAward",
		words: [
			"取消中标",
			"不予退还",
			"没收"
		]
	}
];
/** Words that make a clause conditional, and therefore queue B rather than A. */
const HEDGES = [
	"原则上",
	"一般",
	"可以",
	"视情况",
	"必要时",
	"酌情"
];
/** Sections where a reject clause is most likely to bind. */
const BINDING_SECTIONS = [
	"投标人须知",
	"评标办法",
	"资格",
	"废标",
	"无效"
];
/** The coverage net: topics a reader expects a tender document to address. */
const COVERAGE_TOPICS = [
	{
		id: "COV-01",
		topic: "未盖章 / 未签字",
		test: /未(?:加盖|盖).{0,6}章|未(?:签字|签署)|漏签/u
	},
	{
		id: "COV-02",
		topic: "密封不符合要求",
		test: /密封/u
	},
	{
		id: "COV-03",
		topic: "逾期送达",
		test: /逾期(?:送达|递交)|截止时间后(?:送达|递交)/u
	},
	{
		id: "COV-04",
		topic: "一标多投 / 联合体",
		test: /一标多投|联合体/u
	},
	{
		id: "COV-05",
		topic: "投标保证金",
		test: /投标保证金/u
	},
	{
		id: "COV-06",
		topic: "报价超过最高限价",
		test: /最高限价|招标控制价|超过预算/u
	},
	{
		id: "COV-07",
		topic: "资格条件不符",
		test: /资格(?:条件|要求)/u
	},
	{
		id: "COV-08",
		topic: "串通投标 / 弄虚作假",
		test: /串通|弄虚作假|提供虚假材料/u
	},
	{
		id: "COV-09",
		topic: "投标有效期不足",
		test: /投标有效期/u
	},
	{
		id: "COV-10",
		topic: "澄清与修改的效力",
		test: /澄清|修改|补遗|答疑/u
	}
];
/** Classify a front-appendix header label into the pack's category vocabulary. */
function headerCategory(key) {
	if (key.includes("保证金")) return {
		category: "deposit",
		reason: "标签含「保证金」"
	};
	if (/(截止|时间|有效期|日期)/u.test(key)) return {
		category: "timeline",
		reason: "标签含时间/期限词"
	};
	if (/(限价|控制价|预算)/u.test(key)) return {
		category: "qualification",
		reason: "标签含限价/预算词"
	};
	if (/(踏勘|现场|考察)/u.test(key)) return {
		category: "qualification",
		reason: "标签含现场/踏勘词"
	};
	if (/(份数|组成|密封|文件)/u.test(key)) return {
		category: "composition",
		reason: "标签含份数/组成词"
	};
	return {
		category: "composition",
		reason: "未命中专门类别关键词，按 composition 兜底"
	};
}
/** Split a paragraph into sentence-like units. */
function sentencesOf(paragraph) {
	return paragraph.split(/(?<=[。！？；])/u).map((part) => part.trim()).filter((part) => part.length >= 4);
}
/** Classify one sentence, or return null when it is not a reject clause. */
function clauseOf(sentence) {
	for (const entry of FAMILIES) for (const word of entry.words) {
		const index = sentence.indexOf(word);
		if (index !== -1) return {
			family: entry.family,
			word,
			index
		};
	}
	return null;
}
/**
* The title of a clause.
*
* The clause word is the anchor, not the first comma: taking the text before the
* first comma turns 「原则上，投标有效期不足的按无效投标处理。」 into the title
* 「原则上」, which says nothing about what the clause is about.
*
* @param sentence - the whole sentence.
* @param anchor - index of the clause word inside it.
* @returns the segment carrying the clause, trimmed to a readable length.
*/
function titleOf(sentence, anchor) {
	const body = sentence.replace(/[。；]$/u, "");
	const segments = [];
	let start = 0;
	for (const part of body.split(/(?<=[，,])/u)) {
		segments.push({
			text: part,
			start
		});
		start += part.length;
	}
	const text = (segments.find((segment) => anchor >= segment.start && anchor < segment.start + segment.text.length)?.text ?? body).replace(/[，,]$/u, "").trim();
	return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}
/**
* Build a RequirementsPack from the paragraphs of a tender document.
*
* @param paragraphs - document paragraphs in order.
* @param header - the front-appendix values already extracted.
* @param source - file name and role, for the pack's provenance.
* @param generator - plugin name and versions.
* @param rawText - optional text extracted independently from the .docx's word/document.xml;
*   when present, clause quotes are checked against it.
* @returns the pack, with the three queues already counted.
*/
function buildPack(paragraphs, header, source, generator, rawText) {
	const items = [];
	const notes = [];
	let sequence = 0;
	const normalise = (text) => text.replace(/\s+/gu, "");
	const rawNormalised = rawText === void 0 ? void 0 : normalise(rawText);
	paragraphs.forEach((paragraph, paragraphIndex) => {
		const heading = BINDING_SECTIONS.some((marker) => paragraph.includes(marker));
		for (const sentence of sentencesOf(paragraph)) {
			const clause = clauseOf(sentence);
			if (clause === null) continue;
			sequence++;
			const hedged = HEDGES.filter((hedge) => sentence.includes(hedge));
			const inBindingSection = heading || BINDING_SECTIONS.some((marker) => sentence.includes(marker));
			const reasons = [`命中「${clause.word}」族（${clause.family}）`];
			if (inBindingSection) reasons.push("位于投标人须知/评标办法一类章节");
			else reasons.push("未在章节标题里找到定位线索");
			if (hedged.length > 0) reasons.push(`含修饰词「${hedged.join("、")}」，非绝对表述`);
			const verified = rawNormalised === void 0 ? false : rawNormalised.includes(normalise(sentence));
			if (rawNormalised !== void 0 && !verified) reasons.push("未能在原始文档 XML 中逐字定位");
			const tier = hedged.length > 0 || rawNormalised !== void 0 && !verified ? "C" : inBindingSection ? "A" : "B";
			items.push({
				id: `TRQ-REJ-${String(sequence).padStart(3, "0")}`,
				category: "reject-clause",
				categoryReason: `命中废标措辞「${clause.word}」（${clause.family} 族）`,
				family: clause.family,
				title: titleOf(sentence, clause.index),
				quote: sentence,
				source: {
					file: source.path,
					paragraph: paragraphIndex + 1
				},
				verification: {
					matchMode: "exact",
					quoteSource: "extracted-paragraph",
					quoteVerified: verified
				},
				tier,
				reasons,
				whoseRisk: "bidder",
				flags: hedged.length > 0 ? ["hedged"] : [],
				review: { state: "pending" }
			});
		}
	});
	for (const [key, value] of Object.entries(header)) {
		if (typeof value !== "string" || value.trim() === "") continue;
		sequence++;
		const category = headerCategory(key);
		items.push({
			id: `TRQ-HDR-${String(sequence).padStart(3, "0")}`,
			category: category.category,
			categoryReason: category.reason,
			title: key,
			quote: `${key}：${value}`,
			source: {
				file: source.path,
				paragraph: 0
			},
			verification: {
				matchMode: "exact",
				quoteSource: "front-appendix-row",
				quoteVerified: false
			},
			tier: "A",
			reasons: ["前附表两列表格中的键值对：键与值分别取自表格两列，引文由两者拼接而成"],
			whoseRisk: "bidder",
			flags: [],
			review: { state: "pending" }
		});
	}
	const fullText = paragraphs.join("\n");
	const coverage = COVERAGE_TOPICS.map((topic) => {
		const hit = topic.test.test(fullText);
		const itemIds = hit ? items.filter((item) => topic.test.test(item.quote)).map((item) => item.id) : [];
		return {
			id: topic.id,
			topic: topic.topic,
			hit,
			itemIds,
			note: hit ? "" : "未检索到相关表述，请人工确认；这不表示文件里没有"
		};
	});
	const queues = {
		a: items.filter((item) => item.tier === "A").length,
		b: items.filter((item) => item.tier === "B").length,
		c: items.filter((item) => item.tier === "C").length
	};
	if (queues.c > 0) notes.push(`C 队列有 ${queues.c} 条：含非绝对表述或未通过原始文档 XML 回验的条款必须人工确认，在此之前本包不算完成体检`);
	const unhit = coverage.filter((topic) => !topic.hit);
	if (unhit.length > 0) notes.push(`覆盖网有 ${unhit.length} 个话题未命中，请在报告里逐条确认`);
	notes.push("只解析了主文件；澄清、补遗、答疑纪要是招标文件的组成部分，本包不合并");
	return {
		packVersion: 1,
		generator,
		source: {
			files: [source],
			paragraphsTotal: paragraphs.length,
			hasAmendments: /补遗|澄清|答疑/u.test(fullText)
		},
		header,
		items,
		coverage: { topics: coverage },
		queues,
		deliverable: queues.c === 0,
		notes
	};
}
//#endregion
//#region src/pack-report.ts
const TIER_TITLE = {
	A: "A 交付 · 正文原句、位于约束章节、无修饰词",
	B: "B 待确认 · 引文在，但证据弱一些",
	C: "C 必须处理 · 含非绝对表述或原文回验未通过，必须人工确认"
};
/**
* Render the pack as markdown.
*
* @param pack - the built pack.
* @param source - the document path, for the header.
* @returns markdown text.
*/
function renderPack(pack, source) {
	const lines = [];
	lines.push("# 招标要求清单（RequirementsPack）");
	lines.push("");
	lines.push(`- 检查对象：${source}`);
	lines.push(`- 生成器：${pack.generator.plugin} v${pack.generator.version}｜规则库 ${pack.generator.rulesVersion}`);
	lines.push(`- 扫描：${pack.source.paragraphsTotal} 个段落`);
	lines.push(`- 队列：A 交付 ${pack.queues.a} · B 待确认 ${pack.queues.b} · C 必须处理 ${pack.queues.c}`);
	lines.push(`- 交付状态：${pack.deliverable ? "可交付" : "**未完成体检**（C 队列非空）"}`);
	lines.push("");
	if (!pack.deliverable) {
		lines.push("> ⚠️ **C 队列非空，本包不得作为正式交付物。**");
		lines.push("> 下面 C 队列里的每一条都含非绝对表述（如「原则上」）或未通过原始 .docx XML 回验；引文来自正文原句，但必须人工确认其效力；");
		lines.push("> 请人工补录或提供更清晰的版本后重新生成。在此之前，本清单不能当作完整的废标条款清单使用。");
		lines.push("");
	}
	for (const tier of [
		"C",
		"A",
		"B"
	]) {
		const items = pack.items.filter((item) => item.tier === tier);
		if (items.length === 0) continue;
		lines.push(`## ${TIER_TITLE[tier]}`);
		lines.push("");
		for (const item of items) {
			lines.push(`- **${item.id}** ${item.title}${item.family === void 0 ? "" : `（${item.family} 族）`}`);
			lines.push(`  - 原文：${item.quote}`);
			lines.push(`  - 出处：${item.source.file}${item.source.paragraph === 0 ? "（前附表）" : ` 第 ${item.source.paragraph} 段`}`);
			lines.push(`  - 判定理由：${item.reasons.join("；")}`);
		}
		lines.push("");
	}
	if (pack.items.length === 0) {
		lines.push("## 未检索到废标条款");
		lines.push("");
		lines.push("本版本没有在正文里检索到拒收/无效/否决/取消资格一类的表述。**这不表示招标文件没有废标条款**：");
		lines.push("措辞不同、写在表格里、或只在补遗里出现，都会检索不到。请人工核对。");
		lines.push("");
	}
	lines.push("## 覆盖网");
	lines.push("");
	lines.push("逐话题说明有没有在文件里找到对应表述。**未命中不等于文件没写**，只说明本工具没检索到。");
	lines.push("");
	lines.push("| 话题 | 结果 | 关联条款 |");
	lines.push("|---|---|---|");
	for (const topic of pack.coverage.topics) lines.push(`| ${topic.topic} | ${topic.hit ? "命中" : `未检索到（${topic.note}）`} | ${topic.itemIds.join("、") || "—"} |`);
	lines.push("");
	lines.push("## 边界");
	lines.push("");
	lines.push("本清单是**抽取结果**，不是法律意见：它说明「文件里这样写了」，不说明「法律上这样有效」。");
	lines.push("只解析了主文件 —— 澄清、修改、补遗、答疑纪要依法是招标文件的组成部分，本工具不合并。");
	for (const note of pack.notes) lines.push(`- ${note}`);
	lines.push("");
	return lines.join("\n");
}
//#endregion
//#region src/version.ts
/** Package version, mirrored into the RequirementsPack generator block. */
const VERSION = "0.2.21";
/** Rule-pack version this build was written against. */
const RULES_VERSION = "2026.1";
//#endregion
//#region src/raw-docx.ts
/**
* Independent extraction of a .docx's visible text from its raw OOXML.
*
* The extraction pipeline gets paragraphs through table-ingest-core. This helper
* reads `word/document.xml` directly from the zip container so a quoted sentence
* can be checked against the original file instead of only against the reader's
* already-split paragraphs.
*/
const EOCD_SIGNATURE = 101010256;
const CENTRAL_SIGNATURE = 33639248;
function safeCodePoint(cp) {
	return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : "\uFFFD";
}
function decodeEntities(text) {
	return text.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeCodePoint(Number.parseInt(hex, 16))).replace(/&#([0-9]+);/g, (_, dec) => safeCodePoint(Number.parseInt(dec, 10))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function xmlText(xml) {
	return decodeEntities(xml.replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n").replace(/<w:tab\b[^>]*\/>/g, "	").replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, ""));
}
function findEntry(buffer, wanted) {
	let eocd = -1;
	for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65557); index--) if (buffer.readUInt32LE(index) === EOCD_SIGNATURE) {
		eocd = index;
		break;
	}
	if (eocd < 0) return void 0;
	const count = buffer.readUInt16LE(eocd + 10);
	let offset = buffer.readUInt32LE(eocd + 16);
	for (let entry = 0; entry < count; entry++) {
		if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) return void 0;
		const method = buffer.readUInt16LE(offset + 10);
		const compressedSize = buffer.readUInt32LE(offset + 20);
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		const localOffset = buffer.readUInt32LE(offset + 42);
		if (offset + 46 + nameLength > buffer.length) return void 0;
		if (buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8") === wanted) {
			if (localOffset + 30 > buffer.length) return void 0;
			const localNameLength = buffer.readUInt16LE(localOffset + 26);
			const localExtraLength = buffer.readUInt16LE(localOffset + 28);
			const start = localOffset + 30 + localNameLength + localExtraLength;
			if (start < 0 || start + compressedSize > buffer.length) return void 0;
			return {
				method,
				data: buffer.subarray(start, start + compressedSize)
			};
		}
		offset += 46 + nameLength + extraLength + commentLength;
	}
}
/**
* Extract visible text from a .docx by inflating word/document.xml directly.
* @param buffer - raw .docx bytes.
* @returns document text, or undefined when the container is not a readable docx.
*/
function rawDocxText(buffer) {
	const entry = findEntry(buffer, "word/document.xml");
	if (entry === void 0) return void 0;
	if (entry.method !== 0 && entry.method !== 8) return void 0;
	if (entry.method === 0 && entry.data.length > MAX_DOCX_INFLATE_BYTES) {
		throw new TenderError("DOCX_DECOMPRESSION_LIMIT: word/document.xml exceeds 32 MiB cap");
	}
	try {
		const xmlBuf = entry.method === 8
			? inflateRawSync(entry.data, { maxOutputLength: MAX_DOCX_INFLATE_BYTES })
			: entry.data;
		return xmlText(xmlBuf.toString("utf8"));
	} catch (err) {
		if (err && (err.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|too large|length/i.test(String(err.message)))) {
			throw new TenderError("DOCX_DECOMPRESSION_LIMIT: word/document.xml decompression exceeds 32 MiB cap");
		}
		return void 0;
	}
}
//#endregion

const PLUGIN_NAME = "tender-docx-requirements-extract";
export { PLUGIN_NAME, RULES_VERSION, TenderError, VERSION, buildPack, extract, rawDocxText, readCopies, readCount, renderMarkdown, renderPack };
