import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
//#region lib/types/lib/config.js
/**
* 插件自包含配置路径。配置唯一来源是 ssp 用户目录下的 zentao.json
* （$SSP_DATA_DIR/zentao.json，默认 ~/.ssp/zentao.json）：CLI 调用统一携带
* ZENTAO_CONFIG_FILE 指向它；登录由侧栏面板发起，CLI 直接把凭证写入该文件。
* 本层只做路径计算与旧位置迁移，不读取、不解析凭证内容。
*
* 历史：早期版本配置放在插件安装目录（node_modules/ssp-zentao/zentao.json），
* 但 node_modules 会被 pnpm 更新/重装整体重建，登录态随之丢失（表现为"重启
* 后要重新登录"）；ssp 用户目录与 ssp 自身的 profiles/设置同级，重装插件
* 不影响，且跨 profile 共享登录态。
*/
/** 从 ssp 用户目录下的 zentao.json 中读取当前登录的账号与服务地址。 */
function readCurrentProfileInfo(root = pluginRoot()) {
	try {
		const stable = localConfigPath(root);
		if (!existsSync(stable)) return null;
		const raw = JSON.parse(readFileSync(stable, "utf8"));
		const profiles = raw.profiles ?? [];
		const current = profiles.find((p) => p.account && p.server && `${p.account}@${p.server}` === raw.currentProfile) ?? profiles[0];
		if (current?.account) return {
			account: current.account,
			server: current.server,
			token: current.token,
			realname: current.user?.realname
		};
		return null;
	} catch {
		return null;
	}
}
/** 从当前文件向上找 package.json 所在目录（兼容源码/构建两种形态）。 */
function pluginRoot() {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 6; i++) {
		if (existsSync(join(dir, "package.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return dir;
}
/** ssp 用户目录（与 ssp-sandbox 的 sspDataHome 对齐）。 */
function sspDataHome() {
	const d = process.env.SSP_DATA_DIR;
	if (!d) throw new Error("SSP_DATA_DIR (--data) is required");
	return d;
}
/**
* 配置文件路径：ssp 用户目录下的 zentao.json（稳定位置，不随插件重装丢失）。
* root 为旧版配置所在的插件目录：旧文件存在且新位置缺失时自动迁移一次；
* 迁移失败不阻塞（CLI 按未登录处理，面板重新登录即可）。
*/
function localConfigPath() {
	return process.env.ZENTAO_CONFIG_FILE || join(sspDataHome(), "zentao.json");
}
//#endregion
//#region lib/types/lib/cli.js
/**
* zentao CLI 调用层。所有禅道数据都通过 CLI 子进程获取，凭证由 CLI 内部
* 管理（配置唯一来源是 $SSP_DATA_DIR/zentao.json，经 ZENTAO_CONFIG_FILE 指向，
* 见 ./config.ts），本层不读取、不接触任何凭证。
* 适配 zentao-cli ≥ 0.5.0：JSON 信封 {ok, data|error, meta}，错误码无前缀
* （如 "1006"）。
*/
/**
* 针对禅道多应用架构（Project / Execution 等不同上下文）：
* 迭代/执行若归属于项目（Scrum sprint），需要 project 应用上下文（等同于 Web 端的 #app=project）
* 才能完整解析项目迭代与成员权限。通过为 CLI fetch 请求注入默认 Cookie，对齐 Web 端行为。
*/
const PRELOAD_SOURCE = `
if (typeof globalThis.fetch === "function") {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function(url, init = {}) {
    const headers = new Headers(init?.headers || {});
    const existingCookie = headers.get("cookie") || "";
    const extra = "tab=project; app=project";
    headers.set("cookie", existingCookie ? \`\${existingCookie}; \${extra}\` : extra);
    return origFetch(url, { ...init, headers });
  };
}
`;
function ensurePreloadScript() {
	const p = join(dirname(fileURLToPath(import.meta.url)), "preload.cjs");
	return existsSync(p) ? p : null;
}
function cliErrorOf(code, message, raw) {
	const err = new Error(message);
	err.code = code;
	if (raw !== void 0) err.raw = raw;
	return err;
}
/**
* 解析随插件安装的 zentao-cli bin（作为运行时依赖引入，无需全局安装）。
* 解析失败（如本地 dev 未装依赖）时返回 null，回退到 PATH 中的全局 zentao。
*/
function resolveBundledCliBin() {
	try {
		const req = createRequire(new URL("../../../vendor/_anchor.cjs", import.meta.url));
		const pkgJson = req.resolve("zentao-cli/package.json");
		const bin = join(dirname(pkgJson), "bin", "zentao.js");
		return existsSync(bin) ? bin : null;
	} catch {
		return null;
	}
}
const defaultExec = (cmd, args, cb) => {
	const preload = ensurePreloadScript();
	const cfgPath = localConfigPath();
	const env = {
		...process.env,
		HOME: dirname(cfgPath),
		ZENTAO_CONFIG_FILE: cfgPath
	};
	const bundledBin = resolveBundledCliBin();
	const [runCmd, runArgs] = bundledBin ? [process.execPath, preload ? [
		"--require",
		preload,
		bundledBin,
		...args
	] : [bundledBin, ...args]] : [cmd, args];
	execFile(runCmd, runArgs, {
		timeout: 6e4,
		maxBuffer: 8388608,
		env
	}, (error, stdout, stderr) => {
		cb(error, String(stdout).trim() !== "" ? String(stdout) : String(stderr));
	});
};
/** 解析 CLI JSON 输出；错误统一映射为 CliError。 */
function parseOutput(stdout, cliFailed) {
	let parsed;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw cliErrorOf("E5001", cliFailed ? `zentao CLI 执行失败：${stdout.slice(0, 200)}` : `zentao CLI 输出无法解析：${stdout.slice(0, 200)}`, stdout);
	}
	const obj = parsed;
	if (obj?.error !== void 0) throw cliErrorOf(String(obj.error.code ?? "E5001"), `zentao: ${String(obj.error.message ?? "zentao 请求失败")}`);
	if (cliFailed) throw cliErrorOf("E5001", `zentao CLI 退出码非 0：${stdout.slice(0, 200)}`, stdout);
	return {
		data: obj?.data,
		...obj?.meta !== void 0 ? { meta: obj.meta } : {}
	};
}
/**
* 执行 zentao CLI。args 不含 --format=json（自动追加）。
* @returns CLI JSON 输出的 data 与 meta（列表的完整性元数据：total/truncated/hasMore 等）。
*/
async function runZentao(args, exec = defaultExec) {
	const fullArgs = [...args, "--format=json"];
	return new Promise((resolve, reject) => {
		exec("zentao", fullArgs, (error, stdout) => {
			if (error !== null) {
				if (error.code === "ENOENT") {
					reject(cliErrorOf("ENOENT", "未找到 zentao CLI：插件依赖 zentao-cli 缺失且 PATH 中无全局命令，请重新安装插件（或 npm i -g zentao-cli）"));
					return;
				}
				try {
					resolve(parseOutput(stdout, true));
				} catch (parseErr) {
					reject(parseErr);
				}
				return;
			}
			try {
				resolve(parseOutput(stdout, false));
			} catch (parseErr) {
				reject(parseErr);
			}
		});
	});
}
/**
* 执行 zentao CLI 但不强制 JSON 解析（用于 login 等成功时输出纯文本、
* --format=json 不生效的命令）。进程退出码 0 即成功，返回原始输出；失败时
* 优先从输出中提取 error.code/message（错误 JSON 由 CLI 写到 stderr，已在
* defaultExec 合并回退）。
*/
async function runZentaoLoose(args, exec = defaultExec) {
	const fullArgs = [...args, "--format=json"];
	return new Promise((resolve, reject) => {
		exec("zentao", fullArgs, (error, stdout) => {
			if (error === null) {
				resolve(stdout);
				return;
			}
			if (error.code === "ENOENT") {
				reject(cliErrorOf("ENOENT", "未找到 zentao CLI：插件依赖 zentao-cli 缺失且 PATH 中无全局命令，请重新安装插件（或 npm i -g zentao-cli）"));
				return;
			}
			try {
				const parsed = JSON.parse(stdout);
				if (parsed?.error !== void 0) {
					reject(cliErrorOf(String(parsed.error.code ?? "E5001"), `zentao: ${String(parsed.error.message ?? "zentao 请求失败")}`, stdout));
					return;
				}
			} catch {}
			reject(cliErrorOf("E5001", `zentao CLI 执行失败：${stdout.slice(0, 200)}`, stdout));
		});
	});
}
/** 将未知错误规范化为 CliError（无 code 时给 E5001）。 */
function asCliError(error) {
	if (error instanceof Error && "code" in error) return error;
	return cliErrorOf("E5001", error instanceof Error ? error.message : String(error));
}
//#endregion
//#region lib/types/schema.js
/**
* zentao 工具的模块/动作白名单与 CLI 参数构造（适配 zentao-cli ≥ 0.5.0：
* - 列表/详情必须显式子命令：`bug list` / `bug get <id>`（0.3.x 的默认动作已移除）
* - `--recPerPage=200` 已移除，列表统一 `--all` 显式遍历全部页面
* - task 列表 scope 为 `--execution-id`（kebab-case）
* - 写操作字段经 `--data <json>` 透传（camelCase 字段名原样保留，CLI 按
*   schema 校验类型）；scope 字段（product/executionID…）不是请求体字段，
*   create 时按模块映射为 `--product-id` / `--execution-id` 等独立 flag
* - file create 走 multipart formdata 不支持 JSON，字段转 kebab-case flag
*/
const set = (...xs) => new Set(xs);
const MODULE_INFO = {
	program: {
		label: "项目集",
		scopeFlags: [],
		actions: set("list", "get", "create", "update", "delete")
	},
	product: {
		label: "产品",
		scopeFlags: [],
		actions: set("list", "get", "create", "update", "delete")
	},
	project: {
		label: "项目",
		scopeFlags: [],
		actions: set("list", "get", "create", "update", "delete")
	},
	execution: {
		label: "执行",
		scopeFlags: [],
		scopeOptional: true,
		createScope: { project: "--project" },
		actions: set("list", "get", "create", "update", "delete")
	},
	story: {
		label: "需求",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close", "change")
	},
	epic: {
		label: "业务需求",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close", "change")
	},
	requirement: {
		label: "用户需求",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close", "change")
	},
	bug: {
		label: "Bug",
		scopeFlags: [
			"--product",
			"--project",
			"--execution"
		],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close", "resolve", "confirm")
	},
	task: {
		label: "任务",
		scopeFlags: ["--execution-id"],
		createScope: { executionID: "--execution-id" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close", "start", "finish")
	},
	testcase: {
		label: "测试用例",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	testtask: {
		label: "测试单",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	productplan: {
		label: "产品计划",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	build: {
		label: "版本",
		scopeFlags: ["--project"],
		createScope: {
			executionID: "--execution-id",
			product: "--product"
		},
		actions: set("list", "get", "create", "update", "delete")
	},
	release: {
		label: "发布",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	feedback: {
		label: "反馈",
		scopeFlags: ["--product"],
		createScope: { product: "--product" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close")
	},
	ticket: {
		label: "工单",
		scopeFlags: ["--product"],
		createScope: { product: "--product" },
		actions: set("list", "get", "create", "update", "delete", "activate", "close")
	},
	system: {
		label: "应用",
		scopeFlags: ["--product"],
		createScope: { product: "--product-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	user: {
		label: "用户",
		scopeFlags: [],
		actions: set("list", "get", "create", "update", "delete")
	},
	file: {
		label: "附件",
		scopeFlags: [],
		actions: set("create", "delete", "get", "read")
	},
	knowledge: {
		label: "AI 知识库",
		scopeFlags: [],
		actions: set("list", "get", "search", "embeddingsSearch")
	},
	doc: {
		label: "文档",
		scopeFlags: [],
		actions: set("mySpaces", "teamSpaces", "productSpaces", "projectSpaces", "myLibs", "teamLibs", "productLibs", "projectLibs", "myDocs", "teamDocs", "productDocs", "projectDocs", "get")
	},
	weekly: {
		label: "项目周报",
		scopeFlags: ["--project"],
		createScope: { project: "--project-id" },
		actions: set("list", "get", "create", "update", "delete")
	},
	relation: {
		label: "对象关联",
		scopeFlags: [],
		actions: set("list", "candidates")
	},
	my: {
		label: "地盘（指派给我的）",
		scopeFlags: [],
		actions: set("todos", "tasks", "bugs", "stories", "epics", "requirements", "testtasks", "projects", "feedbacks", "tickets", "testcases", "meetings", "issues", "risks")
	}
};
const MODULES = Object.keys(MODULE_INFO);
/** resolve 隐含必填 4 字段（服务端硬性要求，缺一个报 2003）。 */
const RESOLVE_REQUIRED = [
	"resolution",
	"assignedTo",
	"resolvedBuild",
	"comment"
];
/**
* 从入参解析首个已提供的范围参数（--execution 与 --execution-id 均读
* executionID 入参；返回 flag+value 供拼 CLI 参数）。
*/
function scopeValueOf(args, flags) {
	for (const flag of flags) {
		const value = flag === "--product" ? args.product : flag === "--project" ? args.project : flag === "--execution" || flag === "--execution-id" ? args.executionID : void 0;
		if (value !== void 0) return {
			flag,
			value
		};
	}
}
/**
* camelCase → kebab-case（按词切分）：大写连续段（含尾随 s，如 IDs/URLs）整体
* 为一个词——objectID → object-id、libIDs → lib-ids、realStarted → real-started、
* XMLHttp → xml-http。无缩写清单的特判，缩写自然按「连续大写」分组。
*/
function kebab(key) {
	return (key.match(/[A-Z]{2,}s?(?=[A-Z][a-z]|$)|[A-Z][a-z0-9]*|[a-z0-9]+/g) ?? [key]).map((w) => w.toLowerCase()).join("-");
}
/** file 模块专用：fields → kebab-case flag 列表（multipart formdata 不支持 --data）。 */
function flagArgs(fields) {
	if (fields === void 0) return [];
	return Object.entries(fields).map(([k, v]) => `--${kebab(k)}=${String(v)}`);
}
/** 非 scope 字段经 --data JSON 透传（camelCase 原样保留，CLI 按 schema 校验）。 */
function dataArgs(fields) {
	if (fields === void 0 || Object.keys(fields).length === 0) return [];
	return ["--data", JSON.stringify(fields)];
}
/** 列表查询参数（browseType/filter/search/sort/pick/maxItems/htmlToMarkdown）→ CLI flags。filterOverride 用于合并后的过滤表达式（如 execution 的 project scope）。 */
function queryArgs(args, filterOverride) {
	const filter = filterOverride ?? args.filter;
	const out = [];
	if (args.browseType !== void 0) out.push(`--browse-type=${args.browseType}`);
	if (filter !== void 0) out.push(`--filter=${filter}`);
	if (args.search !== void 0) out.push(`--search=${args.search}`);
	if (args.searchFields !== void 0) out.push(`--search-fields=${args.searchFields}`);
	if (args.sort !== void 0) out.push(`--sort=${args.sort}`);
	if (args.pick !== void 0) out.push(`--fields=${args.pick}`);
	if (args.maxItems !== void 0) out.push(`--max-items=${args.maxItems}`);
	if (args.htmlToMarkdown === true) out.push("--html-to-markdown");
	return out;
}
/** 是否携带了仅列表可用的查询参数（用于非 list 动作的误用拦截）。 */
function hasQueryArgs(args) {
	return args.browseType !== void 0 || args.filter !== void 0 || args.search !== void 0 || args.searchFields !== void 0 || args.sort !== void 0 || args.pick !== void 0 || args.maxItems !== void 0 || args.htmlToMarkdown !== void 0;
}
/** 列表式动作（查询参数生效）：list、my 全部动作、doc 的非 get 动作、relation 全部动作。 */
function isListLike(module, action) {
	if (module === "my" || module === "relation") return true;
	if (module === "doc") return action !== "get";
	return action === "list";
}
/**
* create 参数构造：fields 中的 scope 字段（按模块 createScope 映射表）提为
* 独立 flag，其余经 --data 透传。模型在 fields 里写 execution 或 executionID
* 均可（统一归一为 executionID 查表）。
*/
function createArgs(info, module, fields) {
	const scopeMap = info.createScope ?? {};
	const scopeArgs = [];
	const rest = {};
	const unmappedScope = [];
	for (const [k, v] of Object.entries(fields ?? {})) {
		const flag = scopeMap[k] ?? (k === "execution" ? scopeMap.executionID : void 0);
		if (flag !== void 0) scopeArgs.push(`${flag}=${String(v)}`);
		else {
			if (k === "product" || k === "project" || k === "executionID" || k === "execution") unmappedScope.push(k);
			rest[k] = v;
		}
	}
	if (unmappedScope.length > 0 && Object.keys(scopeMap).length > 0) throw new Error(`${info.label}(${module}) create 的范围字段应为 ${Object.entries(scopeMap).map(([k, f]) => `${k}→${f}`).join("、")}，不支持 ${unmappedScope.join("、")}`);
	return [...scopeArgs, ...dataArgs(rest)];
}
/**
* 把工具入参构造成 CLI 参数数组（不含 --format=json，由调用层追加）。
* 校验失败抛 Error（message 面向模型，含中文提示）。
*/
function buildCliArgs(args) {
	const info = MODULE_INFO[args.module];
	if (info === void 0) throw new Error(`未知模块 ${String(args.module)}，可选：${MODULES.join("/")}`);
	const { module, action, id, fields } = args;
	if (!info.actions.has(action)) throw new Error(`${info.label}(${module}) 不支持动作 ${action}，可选：${[...info.actions].join("/")}`);
	if (!isListLike(module, action) && hasQueryArgs(args)) throw new Error(`browseType/filter/search/searchFields/sort/pick/maxItems/htmlToMarkdown 仅在列表式动作上生效（当前 ${module} ${action}）`);
	if (module === "my") return [
		module,
		action,
		...queryArgs(args),
		"--all"
	];
	if (module === "doc") {
		if (action === "get") {
			if (id === void 0) throw new Error(`${info.label}(doc) get 需要 id`);
			return [
				"doc",
				"get",
				String(id)
			];
		}
		const docArgs = ["doc", kebab(action)];
		if (fields?.spaceID !== void 0) docArgs.push(`--space-id=${fields.spaceID}`);
		if (fields?.libID !== void 0) docArgs.push(`--lib-id=${fields.libID}`);
		docArgs.push(...queryArgs(args));
		return docArgs;
	}
	if (module === "knowledge") {
		if (action === "list") {
			const libID = id ?? fields?.libID;
			if (libID === void 0) throw new Error(`${info.label}(knowledge) list 需要 id（知识库 libID）或 fields.libID`);
			return [
				"knowledge",
				"list",
				String(libID),
				...queryArgs(args),
				"--all"
			];
		}
		if (action === "get") {
			if (id === void 0) throw new Error(`${info.label}(knowledge) get 需要 id`);
			return [
				"knowledge",
				"get",
				String(id)
			];
		}
		return [
			"knowledge",
			kebab(action),
			...dataArgs(fields)
		];
	}
	if (module === "relation") {
		const objectType = fields?.objectType;
		if (objectType === void 0 || id === void 0) throw new Error(`${info.label}(relation) ${action} 需要 fields.objectType 与 id（objectID），如 fields={objectType:"bug"} id=123`);
		const rest = { ...fields };
		delete rest.objectType;
		const relArgs = [
			"relation",
			action,
			String(objectType),
			`--object-id=${id}`
		];
		if (action === "candidates") {
			const related = rest.relatedObjectType;
			if (related === void 0) throw new Error(`relation candidates 需要 fields.relatedObjectType（候选对象类型，如 task/bug）`);
			relArgs.push(`--related-object-type=${String(related)}`);
			delete rest.relatedObjectType;
		}
		if (Object.keys(rest).length > 0) throw new Error(`relation ${action} 不支持字段：${Object.keys(rest).join("、")}（仅 objectType/relatedObjectType + 查询参数）`);
		relArgs.push(...queryArgs(args));
		if (action === "candidates") relArgs.push("--all");
		return relArgs;
	}
	if (module === "file" && action === "read") {
		if (id === void 0) throw new Error(`${info.label}(file) read 需要 id（附件 ID）`);
		const saveTo = fields?.saveTo !== void 0 ? String(fields.saveTo) : `.ssp-zentao/attachments/file-${id}`;
		if (/^([a-zA-Z]:|\\|\/)/.test(saveTo) || saveTo.split(/[\\/]/).includes("..")) throw new Error(`saveTo 必须是相对路径且不得包含 .. 上跳（默认基于 ssp 宿主工作目录），收到：${saveTo}`);
		return [
			"file",
			"read",
			String(id),
			"--output",
			saveTo
		];
	}
	if (action === "list") {
		const listArgs = [module, "list"];
		let filter = args.filter;
		if (module === "execution") {
			if (args.project !== void 0) filter = filter === void 0 ? `project=${args.project}` : `project=${args.project},${filter}`;
		} else if (info.scopeFlags.length > 0) {
			const provided = scopeValueOf(args, info.scopeFlags);
			if (provided === void 0 && info.scopeOptional !== true) throw new Error(`${info.label}(${module}) 列表需要 ${info.scopeFlags.map((f) => f.replace(/^--/, "")).join(" / ")} 参数`);
			if (provided !== void 0) listArgs.push(`${provided.flag}=${provided.value}`);
		}
		listArgs.push(...filter === args.filter ? queryArgs(args) : queryArgs(args, filter), "--all");
		return listArgs;
	}
	if (action === "get") {
		if (id === void 0) throw new Error(`${info.label}(${module}) get 需要 id`);
		return [
			module,
			"get",
			String(id)
		];
	}
	if (action === "create") {
		if (module === "file") return [
			module,
			"create",
			...flagArgs(fields)
		];
		return [
			module,
			"create",
			...createArgs(info, module, fields)
		];
	}
	if (action === "update") {
		if (id === void 0) throw new Error(`${info.label}(${module}) update 需要 id`);
		return [
			module,
			"update",
			String(id),
			...dataArgs(fields)
		];
	}
	if (action === "delete") {
		if (id === void 0) throw new Error(`${info.label}(${module}) delete 需要 id`);
		return [
			module,
			"delete",
			String(id),
			"--yes"
		];
	}
	if (action === "resolve") {
		if (id === void 0) throw new Error(`${info.label}(${module}) resolve 需要 id`);
		const missing = RESOLVE_REQUIRED.filter((k) => fields?.[k] === void 0);
		if (missing.length > 0) throw new Error(`bug resolve 必须提供 ${missing.join("、")}（resolution/assignedTo/resolvedBuild/comment 四项）`);
		return [
			module,
			"resolve",
			String(id),
			...dataArgs(fields)
		];
	}
	if (action === "start" && module === "task") {
		if (id === void 0) throw new Error(`${info.label}(${module}) start 需要 id`);
		const missing = ["realStarted"].filter((k) => fields?.[k] === void 0);
		if (missing.length > 0) throw new Error(`task start 必须提供 ${missing.join("、")}（realStarted 实际开始，必填）`);
		return [
			module,
			"start",
			String(id),
			...dataArgs(fields)
		];
	}
	if (action === "finish" && module === "task") {
		if (id === void 0) throw new Error(`${info.label}(${module}) finish 需要 id`);
		const missing = [
			"currentConsumed",
			"realStarted",
			"finishedDate"
		].filter((k) => fields?.[k] === void 0);
		if (missing.length > 0) throw new Error(`task finish 必须提供 ${missing.join("、")}（currentConsumed/realStarted/finishedDate，必填）`);
		return [
			module,
			"finish",
			String(id),
			...dataArgs(fields)
		];
	}
	if (id === void 0) throw new Error(`${info.label}(${module}) ${action} 需要 id`);
	return [
		module,
		action,
		String(id),
		...dataArgs(fields)
	];
}
//#endregion
//#region lib/types/tools.js
const DESCRIPTION = `Query or operate ZenTao (禅道) project data through the installed \`zentao\` CLI.

Usage: pick a \`module\` (story/bug/task/project/execution/product/my/...) and an \`action\`:
- list: fetch rows across all pages (pass the module's scope param, e.g. bug -> product, release -> product, task -> executionID)
- get <id>: fetch one object
- create: pass \`fields\` (e.g. title, assignedTo, pri; scope fields like product/executionID go in fields too — the plugin maps them to the right CLI flags)
- update <id>: pass changed \`fields\` only
- delete <id>
- status actions per module: bug -> activate/close/confirm/resolve; task -> activate/close/start/finish; story -> activate/close/change
- my module (assigned-to-me lists, no scope needed): action = tasks / bugs / stories / epics / requirements / todos / projects / testtasks / testcases / feedbacks / tickets / meetings / issues / risks

Special modules:
- file: get (attachment info) / read (download attachment to local disk; fields.saveTo sets the path, default .ssp-zentao/attachments/file-<id>; needs server 23.0+) / create (upload local file: fields={file, objectType, objectID}) / delete
- knowledge (AI 知识库, 22.7+): list (id = libID) / get / search (fields={keywords:[...], libIDs:[...]}) / embeddingsSearch (fields={keyword, libIDs:[...], minSimilarity?, limit?})
- doc (文档, 22.5+): action = mySpaces / teamSpaces / productSpaces / projectSpaces / myLibs / teamLibs / productLibs / projectLibs / myDocs / teamDocs / productDocs / projectDocs (fields.spaceID / fields.libID as required) / get <id>
- weekly (项目周报, 22.7+): list (project) / get / create / update / delete
- relation (对象关联, 22.7+): list / candidates — fields.objectType (e.g. "story") + id (objectID); candidates also needs fields.relatedObjectType (e.g. "task")

Scope params by module family:
- \`product\`: story / bug / testcase / epic / requirement / testtask / productplan / release / feedback / ticket / system
- \`project\`: execution / build
- \`executionID\`: task
- bug list also accepts \`project\` or \`executionID\` instead of \`product\` (any one)

Notes:
- bug resolve requires resolution + assignedTo + resolvedBuild + comment (server-enforced).
- Lists fetch ALL pages by default. Use query params to narrow: browseType (status), filter (conditions, comma = AND), search (keywords), sort (e.g. id:desc), maxItems (cap; result carries truncated + total when capped), pick (comma-separated field whitelist — STRONGLY recommended for large lists to save tokens, e.g. pick="id,title,status,assignedTo"), htmlToMarkdown (rich text -> Markdown).
- Field names in \`fields\` are camelCase API field names (e.g. realStarted, resolvedBuild); the plugin passes them through to the CLI as JSON.
- zentao-cli ships as a plugin runtime dependency (no global install needed); login must be done once beforehand (zentao login, credentials managed by the CLI)`;
const ZENTAO_PARAMETERS = {
	module: {
		type: "string",
		required: true,
		enum: MODULES,
		description: "禅道模块：program/product/project/execution/story/epic/requirement/bug/task/testcase/testtask/productplan/build/release/feedback/ticket/system/user/file（附件，read 下载需服务端 23.0+）/knowledge（AI 知识库，22.7+）/doc（文档，22.5+）/weekly（项目周报，22.7+）/relation（对象关联，22.7+）/my（地盘，指派给我的，22.5+）"
	},
	action: {
		type: "string",
		required: true,
		enum: [
			"list",
			"get",
			"create",
			"update",
			"delete",
			"activate",
			"close",
			"resolve",
			"confirm",
			"start",
			"finish",
			"change",
			"read",
			"search",
			"candidates",
			"embeddingsSearch",
			"mySpaces",
			"teamSpaces",
			"productSpaces",
			"projectSpaces",
			"myLibs",
			"teamLibs",
			"productLibs",
			"projectLibs",
			"myDocs",
			"teamDocs",
			"productDocs",
			"projectDocs",
			"todos",
			"tasks",
			"bugs",
			"stories",
			"epics",
			"requirements",
			"testtasks",
			"projects",
			"feedbacks",
			"tickets",
			"testcases",
			"meetings",
			"issues",
			"risks"
		],
		description: "动作：list 列表 / get 详情 / create 创建 / update 更新 / delete 删除 / 状态流转（activate/close/resolve/confirm/start/finish/change，按模块校验）；file 模块另有 read（下载附件到本地，fields.saveTo 指定路径）；knowledge 模块有 search/embeddingsSearch；relation 模块有 list/candidates；doc 模块动作即资源名（myDocs/productLibs…）；模块为 my 时动作即资源名（tasks/bugs/stories… 指派给我的）"
	},
	id: {
		type: "number",
		description: "对象 ID（get/update/delete/状态动作需要）。"
	},
	product: {
		type: "number",
		description: "产品 ID（列表范围参数）。story/bug/testcase/epic/requirement/testtask/productplan/release/feedback/ticket/system 的列表用此参数。"
	},
	project: {
		type: "number",
		description: "项目 ID（列表范围参数，execution/build 需要；bug 列表也可用它作范围）。"
	},
	executionID: {
		type: "number",
		description: "执行 ID（task 列表的范围参数；bug 列表也可用它作范围）。"
	},
	fields: {
		type: "object",
		description: "字段键值对（create/update/状态动作），camelCase API 字段名，如 { title, assignedTo, pri, severity }；数组字段直接给数组（如 bug 的 openedBuild: [\"trunk\"]）；create 时 scope 字段（product/executionID/project）也放这里，插件自动映射为对应 CLI flag。",
		additionalProperties: true
	},
	maxItems: {
		type: "number",
		description: "最多返回条数（list/my 生效）；不给则 --all 拉全量。给定时结果带 truncated=true 表示截断（total 为全集条数）。"
	},
	browseType: {
		type: "string",
		description: "列表状态过滤（list/my 生效），取值随模块：task 默认 unclosed，还有 doing/done/all 等；bug 有 unclosed/unresolved/all 等。"
	},
	filter: {
		type: "string",
		description: "条件过滤表达式（list/my 生效，拉取范围内过滤），逗号分隔为 AND，如 status=active,pri=1。"
	},
	search: {
		type: "string",
		description: "关键词搜索（list/my 生效，拉取范围内），逗号分隔关键词为 AND。"
	},
	searchFields: {
		type: "string",
		description: "限定 search 的字段（list/my 生效，逗号分隔），缺省搜全部字段。"
	},
	sort: {
		type: "string",
		description: "排序（list/my 生效），如 id:desc、pri:asc。"
	},
	pick: {
		type: "string",
		description: "返回字段裁剪（list/my 生效，逗号分隔）——大列表先用它只拿需要的列（如 id,title,status,assignedTo），显著省 token。"
	},
	htmlToMarkdown: {
		type: "boolean",
		description: "把富文本字段（desc/steps 等）转为 Markdown（list/my 生效），默认 false 原样返回 HTML。"
	}
};

export { MODULE_INFO, MODULES, buildCliArgs, runZentao, runZentaoLoose, resolveBundledCliBin, localConfigPath, readCurrentProfileInfo, asCliError };
