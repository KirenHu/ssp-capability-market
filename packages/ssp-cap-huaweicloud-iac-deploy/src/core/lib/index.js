import { access, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";

const __hwDir = dirname(fileURLToPath(import.meta.url));
const vendorRequire = createRequire(resolve(__hwDir, "../../../vendor/index.cjs"));
const _zodMod = vendorRequire("zod");
const z = _zodMod.z || _zodMod.default?.z || _zodMod;
const _jpMod = vendorRequire("jsonpath-plus");
const JSONPath = _jpMod.JSONPath || _jpMod.default?.JSONPath || _jpMod;
const _admMod = vendorRequire("adm-zip");
const AdmZip = _admMod.default || _admMod;

let _sspDataRoot = process.env.SSP_DATA_DIR || "";
function setSspDataDir(dir) {
  _sspDataRoot = String(dir || "");
}
function sspHome() {
  if (!_sspDataRoot) throw new Error("SSP_DATA_DIR is required for IaC workspace operations");
  return _sspDataRoot;
}
function createCredentialsStore() {
  return { kind: "ssp-env-credentials" };
}
function readStoredPair() {
  const ak = (process.env.HUAWEICLOUD_AK || "").trim();
  const sk = (process.env.HUAWEICLOUD_SK || "").trim();
  if (!ak || !sk) return undefined;
  return { ak, sk, securityToken: (process.env.HUAWEICLOUD_SECURITY_TOKEN || "").trim() || undefined };
}
function clearCredentials() {
  return true;
}
async function verifyCredentials(credentials) {
  if (!credentials?.ak || !credentials?.sk) return { ok: false, reason: "missing_credentials" };
  return { ok: true, domainId: process.env.HUAWEICLOUD_DOMAIN_ID || "ssp-tenant" };
}
function homedir() { return sspHome(); }
function tmpdir() { return join(sspHome(), ".tmp"); }

//#region bundled-helper
/** Return true when a value is `null` or `undefined`. */
function isNullable(value) {
	return value === null || value === void 0;
}
/** Return true for non-array object values. */
function isPlainObject(data) {
	return data && typeof data === "object" && !Array.isArray(data);
}
/** Filter object entries and return a new object. */
function filterKeys(object, filter) {
	return Object.fromEntries(Object.entries(object).filter(([key, value]) => filter(key, value)));
}
/** Map object values while preserving the original key set. */
function mapValues(object, transform) {
	return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, transform(value, key)]));
}
/** Pick selected keys from an object, optionally including `undefined` values. */
function pick(source$1, keys, forced) {
	if (!keys) return { ...source$1 };
	const result = {};
	for (const key of keys) if (forced || source$1[key] !== void 0) result[key] = source$1[key];
	return result;
}
/** Shared config references used by schema validators and plugin runtimes. */
const write = Symbol.for("cosmokit.volatile.write");
function snapshot(value, ancestors = /* @__PURE__ */ new Set()) {
	if (typeof value === "function") throw new TypeError("volatile config cannot contain functions");
	if (value === null || typeof value !== "object") return value;
	if (ancestors.has(value)) throw new TypeError("volatile config cannot contain cycles");
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return Object.freeze(value.map((item) => snapshot(item, ancestors)));
		if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("volatile config objects must be plain objects or arrays");
		return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item, ancestors)])));
	} finally {
		ancestors.delete(value);
	}
}
/**
* Create a detached reference containing an immutable copy of the supplied data.
* @param value - validated config data; class instances and functions are unsupported.
* @returns a reference whose value is updated only by its owning runtime.
*/
function createVolatile(value) {
	let current = snapshot(value);
	return Object.freeze({
		get: () => current,
		[write]: (value$1) => {
			current = value$1;
		}
	});
}
/**
* Identify references across ESM/CJS copies of the shared library.
* @param value - a parsed config value.
* @returns whether the value implements the shared reference protocol.
*/
function isVolatile(value) {
	return typeof value === "object" && value !== null && write in value;
}
/** Test values using `instanceof` with a `toStringTag` fallback. */
function is(type, value) {
	if (arguments.length === 1) return (value$1) => is(type, value$1);
	return type in globalThis && value instanceof globalThis[type] || Object.prototype.toString.call(value).slice(8, -1) === type;
}
function isArrayBufferLike(value) {
	return is("ArrayBuffer", value) || is("SharedArrayBuffer", value);
}
function isArrayBufferSource(value) {
	return isArrayBufferLike(value) || ArrayBuffer.isView(value);
}
/** Binary source detection and base64/hex conversion helpers. */
var Binary;
(function(Binary$1) {
	Binary$1.is = isArrayBufferLike;
	Binary$1.isSource = isArrayBufferSource;
	function fromSource(source$1) {
		if (ArrayBuffer.isView(source$1)) return source$1.buffer.slice(source$1.byteOffset, source$1.byteOffset + source$1.byteLength);
		else return source$1;
	}
	Binary$1.fromSource = fromSource;
	function toBase64(source$1) {
		source$1 = fromSource(source$1);
		if (typeof Buffer !== "undefined") return Buffer.from(source$1).toString("base64");
		let binary = "";
		const bytes = new Uint8Array(source$1);
		for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
		return btoa(binary);
	}
	Binary$1.toBase64 = toBase64;
	function fromBase64(source$1) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source$1, "base64"));
		return Uint8Array.from(atob(source$1), (c) => c.charCodeAt(0));
	}
	Binary$1.fromBase64 = fromBase64;
	function toHex(source$1) {
		source$1 = fromSource(source$1);
		if (typeof Buffer !== "undefined") return Buffer.from(source$1).toString("hex");
		return Array.from(new Uint8Array(source$1), (byte) => byte.toString(16).padStart(2, "0")).join("");
	}
	Binary$1.toHex = toHex;
	function fromHex(source$1) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source$1, "hex"));
		const hex = source$1.length % 2 === 0 ? source$1 : source$1.slice(0, source$1.length - 1);
		const buffer = [];
		for (let i = 0; i < hex.length; i += 2) buffer.push(parseInt(`${hex[i]}${hex[i + 1]}`, 16));
		return Uint8Array.from(buffer).buffer;
	}
	Binary$1.fromHex = fromHex;
})(Binary || (Binary = {}));
/** Decode a base64 string into binary data. */
const base64ToArrayBuffer = Binary.fromBase64;
/** Encode binary data as base64. */
const arrayBufferToBase64 = Binary.toBase64;
/** Decode a hex string into binary data. */
const hexToArrayBuffer = Binary.fromHex;
/** Encode binary data as hex. */
const arrayBufferToHex = Binary.toHex;
/** Deep-clone common JavaScript values while preserving prototypes and cycles. */
function clone(source$1, refs = /* @__PURE__ */ new Map()) {
	if (!source$1 || typeof source$1 !== "object") return source$1;
	if (is("Date", source$1)) return new Date(source$1.valueOf());
	if (is("RegExp", source$1)) return new RegExp(source$1.source, source$1.flags);
	if (isArrayBufferLike(source$1)) return source$1.slice(0);
	if (ArrayBuffer.isView(source$1)) return source$1.buffer.slice(source$1.byteOffset, source$1.byteOffset + source$1.byteLength);
	const cached = refs.get(source$1);
	if (cached) return cached;
	if (Array.isArray(source$1)) {
		const result$1 = [];
		refs.set(source$1, result$1);
		source$1.forEach((value, index) => {
			result$1[index] = Reflect.apply(clone, null, [value, refs]);
		});
		return result$1;
	}
	const result = Object.create(Object.getPrototypeOf(source$1));
	refs.set(source$1, result);
	for (const key of Reflect.ownKeys(source$1)) {
		const descriptor = { ...Reflect.getOwnPropertyDescriptor(source$1, key) };
		if ("value" in descriptor) descriptor.value = Reflect.apply(clone, null, [descriptor.value, refs]);
		Reflect.defineProperty(result, key, descriptor);
	}
	return result;
}
/**
* Compare values recursively, treating two volatile references as equal regardless of value.
* Strict comparison distinguishes null/undefined, treats opaque objects by identity,
* compares URLs by normalized href, treats array holes as undefined, and considers distinct cyclic structures unequal.
* @param a - first value.
* @param b - second value.
* @param strict - whether to require strict data equality outside volatile references.
* @returns whether the values compare equal.
*/
function deepEqual(a, b, strict) {
	const ancestors = /* @__PURE__ */ new Set();
	function compare(a$1, b$1) {
		if (a$1 === b$1) return true;
		if (isVolatile(a$1) || isVolatile(b$1)) return isVolatile(a$1) && isVolatile(b$1);
		if (!strict && isNullable(a$1) && isNullable(b$1)) return true;
		if (typeof a$1 !== typeof b$1 || typeof a$1 !== "object" || !a$1 || !b$1) return false;
		if (ancestors.has(a$1)) return false;
		function check(test, then) {
			return test(a$1) ? test(b$1) ? then(a$1, b$1) : false : test(b$1) ? false : void 0;
		}
		ancestors.add(a$1);
		try {
			return check(Array.isArray, (a$2, b$2) => {
				if (a$2.length !== b$2.length) return false;
				for (let index = 0; index < a$2.length; index++) if (!compare(a$2[index], b$2[index])) return false;
				return true;
			}) ?? check(is("Date"), (a$2, b$2) => a$2.valueOf() === b$2.valueOf()) ?? check(is("URL"), (a$2, b$2) => a$2.href === b$2.href) ?? check(is("RegExp"), (a$2, b$2) => a$2.source === b$2.source && a$2.flags === b$2.flags) ?? check(isArrayBufferLike, (a$2, b$2) => {
				if (a$2.byteLength !== b$2.byteLength) return false;
				const viewA = new Uint8Array(a$2);
				const viewB = new Uint8Array(b$2);
				for (let i = 0; i < viewA.length; i++) if (viewA[i] !== viewB[i]) return false;
				return true;
			}) ?? ((!strict || [a$1, b$1].every((value) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) && Object.keys({
				...a$1,
				...b$1
			}).every((key) => compare(a$1[key], b$1[key])));
		} finally {
			ancestors.delete(a$1);
		}
	}
	return compare(a, b);
}
/** Time constants plus parsing and formatting helpers. */
var Time;
(function(Time$1) {
	Time$1.millisecond = 1;
	Time$1.second = 1e3;
	Time$1.minute = Time$1.second * 60;
	Time$1.hour = Time$1.minute * 60;
	Time$1.day = Time$1.hour * 24;
	Time$1.week = Time$1.day * 7;
	let timezoneOffset = (/* @__PURE__ */ new Date()).getTimezoneOffset();
	function setTimezoneOffset(offset) {
		timezoneOffset = offset;
	}
	Time$1.setTimezoneOffset = setTimezoneOffset;
	function getTimezoneOffset() {
		return timezoneOffset;
	}
	Time$1.getTimezoneOffset = getTimezoneOffset;
	function getDateNumber(date = /* @__PURE__ */ new Date(), offset) {
		if (typeof date === "number") date = new Date(date);
		if (offset === void 0) offset = timezoneOffset;
		return Math.floor((date.valueOf() / Time$1.minute - offset) / 1440);
	}
	Time$1.getDateNumber = getDateNumber;
	function fromDateNumber(value, offset) {
		const date = new Date(value * Time$1.day);
		if (offset === void 0) offset = timezoneOffset;
		return new Date(+date + offset * Time$1.minute);
	}
	Time$1.fromDateNumber = fromDateNumber;
	const numeric = /\d+(?:\.\d+)?/.source;
	const timeRegExp = new RegExp(`^${[
		"w(?:eek(?:s)?)?",
		"d(?:ay(?:s)?)?",
		"h(?:our(?:s)?)?",
		"m(?:in(?:ute)?(?:s)?)?",
		"s(?:ec(?:ond)?(?:s)?)?"
	].map((unit) => `(${numeric}${unit})?`).join("")}$`);
	function parseTime(source$1) {
		const capture = timeRegExp.exec(source$1);
		if (!capture) return 0;
		return (parseFloat(capture[1]) * Time$1.week || 0) + (parseFloat(capture[2]) * Time$1.day || 0) + (parseFloat(capture[3]) * Time$1.hour || 0) + (parseFloat(capture[4]) * Time$1.minute || 0) + (parseFloat(capture[5]) * Time$1.second || 0);
	}
	Time$1.parseTime = parseTime;
	function parseDate(date) {
		const parsed = parseTime(date);
		if (parsed) date = Date.now() + parsed;
		else if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).toLocaleDateString()}-${date}`;
		else if (/^\d{1,2}-\d{1,2}-\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).getFullYear()}-${date}`;
		return date ? new Date(date) : /* @__PURE__ */ new Date();
	}
	Time$1.parseDate = parseDate;
	function format(ms) {
		const abs = Math.abs(ms);
		if (abs >= Time$1.day - Time$1.hour / 2) return Math.round(ms / Time$1.day) + "d";
		else if (abs >= Time$1.hour - Time$1.minute / 2) return Math.round(ms / Time$1.hour) + "h";
		else if (abs >= Time$1.minute - Time$1.second / 2) return Math.round(ms / Time$1.minute) + "m";
		else if (abs >= Time$1.second) return Math.round(ms / Time$1.second) + "s";
		return ms + "ms";
	}
	Time$1.format = format;
	function toDigits(source$1, length = 2) {
		return source$1.toString().padStart(length, "0");
	}
	Time$1.toDigits = toDigits;
	function template(template$1, time = /* @__PURE__ */ new Date()) {
		return template$1.replace("yyyy", time.getFullYear().toString()).replace("yy", time.getFullYear().toString().slice(2)).replace("MM", toDigits(time.getMonth() + 1)).replace("dd", toDigits(time.getDate())).replace("hh", toDigits(time.getHours())).replace("mm", toDigits(time.getMinutes())).replace("ss", toDigits(time.getSeconds())).replace("SSS", toDigits(time.getMilliseconds(), 3));
	}
	Time$1.template = template;
})(Time || (Time = {}));

//#endregion
//#region bundled-helper
const kSchema = Symbol.for("schemastery");
const kValidationError = Symbol.for("ValidationError");
globalThis.__schemastery_index__ ??= 0;
globalThis.__schemastery_refs__ = void 0;
var ValidationError = class extends TypeError {
	options;
	name = "ValidationError";
	constructor(message, options) {
		let prefix = "$";
		for (const segment of options.path || []) if (typeof segment === "string") prefix += "." + segment;
		else if (typeof segment === "number") prefix += "[" + segment + "]";
		else if (typeof segment === "symbol") prefix += `[Symbol(${segment.toString()})]`;
		if (prefix.startsWith(".")) prefix = prefix.slice(1);
		super((prefix === "$" ? "" : `${prefix} `) + message);
		this.options = options;
	}
	static is(error) {
		return !!error?.[kValidationError];
	}
};
Object.defineProperty(ValidationError.prototype, kValidationError, { value: true });
const Schema = function(options) {
	const schema = function(data, options$1 = {}) {
		return Schema.resolve(data, schema, options$1)[0];
	};
	if (options.refs) {
		const refs = mapValues(options.refs, (options$1) => new Schema(options$1));
		const getRef = (uid) => refs[uid];
		for (const key in refs) {
			const options$1 = refs[key];
			options$1.sKey = getRef(options$1.sKey);
			options$1.inner = getRef(options$1.inner);
			options$1.list = options$1.list && options$1.list.map(getRef);
			options$1.dict = options$1.dict && mapValues(options$1.dict, getRef);
		}
		return refs[options.uid];
	}
	Object.assign(schema, options);
	if (typeof schema.callback === "string") try {
		schema.callback = new Function("return " + schema.callback)();
	} catch {}
	Object.defineProperty(schema, "uid", { value: globalThis.__schemastery_index__++ });
	Object.setPrototypeOf(schema, Schema.prototype);
	schema.meta ||= {};
	schema.toString = schema.toString.bind(schema);
	return schema;
};
Schema.prototype = Object.create(Function.prototype);
Schema.prototype[kSchema] = true;
Object.defineProperty(Schema.prototype, "~standard", { get() {
	return {
		version: 1,
		vendor: "schemastery",
		validate: (value) => {
			try {
				return { value: Schema.resolve(value, this, {})[0] };
			} catch (error) {
				if (ValidationError.is(error)) return { issues: [{
					message: error.message,
					path: error.options.path
				}] };
				throw error;
			}
		}
	};
} });
Schema.ValidationError = ValidationError;
Schema.prototype.toJSON = function toJSON() {
	if (globalThis.__schemastery_refs__) {
		globalThis.__schemastery_refs__[this.uid] ??= JSON.parse(JSON.stringify({ ...this }));
		return this.uid;
	}
	globalThis.__schemastery_refs__ = { [this.uid]: { ...this } };
	globalThis.__schemastery_refs__[this.uid] = JSON.parse(JSON.stringify({ ...this }));
	const result = {
		uid: this.uid,
		refs: globalThis.__schemastery_refs__
	};
	globalThis.__schemastery_refs__ = void 0;
	return result;
};
Schema.prototype.set = function set(key, value) {
	this.dict[key] = value;
	return this;
};
Schema.prototype.push = function push(value) {
	this.list.push(value);
	return this;
};
function mergeDesc(original, messages) {
	const result = typeof original === "string" ? { "": original } : { ...original };
	for (const locale in messages) {
		const value = messages[locale];
		if (value?.$description || value?.$desc) result[locale] = value.$description || value.$desc;
		else if (typeof value === "string") result[locale] = value;
	}
	return result;
}
function getInner(value) {
	return value?.$value ?? value?.$inner;
}
function extractKeys(data) {
	return filterKeys(data ?? {}, (key) => !key.startsWith("$"));
}
Schema.prototype.i18n = function i18n(messages) {
	const schema = Schema(this);
	const desc = mergeDesc(schema.meta.description, messages);
	if (Object.keys(desc).length) schema.meta.description = desc;
	if (schema.dict) schema.dict = mapValues(schema.dict, (inner, key) => {
		return inner.i18n(mapValues(messages, (data) => getInner(data)?.[key] ?? data?.[key]));
	});
	if (schema.list) schema.list = schema.list.map((inner, index) => {
		return inner.i18n(mapValues(messages, (data = {}) => {
			if (Array.isArray(getInner(data))) return getInner(data)[index];
			if (Array.isArray(data)) return data[index];
			return extractKeys(data);
		}));
	});
	if (schema.inner) schema.inner = schema.inner.i18n(mapValues(messages, (data) => {
		if (getInner(data)) return getInner(data);
		return extractKeys(data);
	}));
	if (schema.sKey) schema.sKey = schema.sKey.i18n(mapValues(messages, (data) => data?.$key));
	return schema;
};
Schema.prototype.extra = function extra(key, value) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
};
for (const key of [
	"required",
	"disabled",
	"collapse",
	"hidden",
	"loose"
]) Object.assign(Schema.prototype, { [key](value = true) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
} });
Schema.prototype.deprecated = function deprecated() {
	const schema = Schema(this);
	schema.meta.badges ||= [];
	schema.meta.badges.push({
		text: "deprecated",
		type: "danger"
	});
	return schema;
};
Schema.prototype.experimental = function experimental() {
	const schema = Schema(this);
	schema.meta.badges ||= [];
	schema.meta.badges.push({
		text: "experimental",
		type: "warning"
	});
	return schema;
};
Schema.prototype.pattern = function pattern(regexp) {
	const schema = Schema(this);
	const pattern$1 = pick(regexp, ["source", "flags"]);
	schema.meta = {
		...schema.meta,
		pattern: pattern$1
	};
	return schema;
};
Schema.prototype.simplify = function simplify(value) {
	if (isVolatile(value)) value = value.get();
	if (deepEqual(value, this.meta.default, this.type === "dict")) return null;
	if (isNullable(value)) return value;
	if (this.type === "object" || this.type === "dict") {
		const result = {};
		for (const key in value) {
			const item = (this.type === "object" ? this.dict[key] : this.inner)?.simplify(value[key]);
			if (this.type === "dict" || !isNullable(item)) result[key] = item;
		}
		if (deepEqual(result, this.meta.default, this.type === "dict")) return null;
		return result;
	} else if (this.type === "array" || this.type === "tuple") {
		const result = [];
		value.forEach((value$1, index) => {
			const schema = this.type === "array" ? this.inner : this.list[index];
			const item = schema ? schema.simplify(value$1) : value$1;
			result.push(item);
		});
		return result;
	} else if (this.type === "intersect") {
		const result = {};
		for (const item of this.list) Object.assign(result, item.simplify(value));
		return result;
	} else if (this.type === "union") for (const schema of this.list) try {
		Schema.resolve(value, schema, {});
		return schema.simplify(value);
	} catch {}
	return value;
};
Schema.prototype.toString = function toString(inline) {
	return formatters[this.type]?.(this, inline) ?? `Schema<${this.type}>`;
};
Schema.prototype.role = function role(role$1, extra) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		role: role$1,
		extra
	};
	return schema;
};
for (const key of [
	"default",
	"link",
	"comment",
	"description",
	"max",
	"min",
	"step"
]) Object.assign(Schema.prototype, { [key](value) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
} });
Schema.prototype.volatile = function volatile() {
	if (this.meta.volatile) throw new TypeError("volatile schema is already wrapped");
	return this.extra("volatile", true);
};
const resolvers = {};
const checkedVolatile = Symbol("checked-volatile-schema");
function validateVolatileSchema(schema, path = [], blocked = false, seen = /* @__PURE__ */ new Map()) {
	const states = seen.get(schema) ?? /* @__PURE__ */ new Set();
	if (states.has(blocked)) return;
	states.add(blocked);
	seen.set(schema, states);
	if (schema.meta?.volatile && blocked) throw new ValidationError("volatile fields require a fixed object path without an enclosing volatile field", { path });
	const nested = blocked || !!schema.meta?.volatile;
	if (schema.dict) for (const [key, child] of Object.entries(schema.dict)) validateVolatileSchema(child, [...path, key], nested, seen);
	if (schema.sKey) validateVolatileSchema(schema.sKey, [...path, "<key>"], true, seen);
	if (schema.inner && (schema.type !== "lazy" || schema.inner[kSchema])) validateVolatileSchema(schema.inner, [...path, "*"], true, seen);
	if (schema.list) for (let index = 0; index < schema.list.length; index++) validateVolatileSchema(schema.list[index], [...path, String(index)], true, seen);
}
Schema.extend = function extend(type, resolve$1) {
	resolvers[type] = resolve$1;
};
Schema.resolve = function resolve$1(data, schema, options = {}, strict = false) {
	if (!schema) return [data];
	if (!options[checkedVolatile]) {
		validateVolatileSchema(schema, options.path);
		options = {
			...options,
			[checkedVolatile]: true
		};
	}
	if (schema.meta?.volatile) {
		const inner = Schema(schema);
		inner.meta = {
			...schema.meta,
			volatile: false
		};
		const [value, adapted] = Schema.resolve(data, inner, options, strict);
		try {
			return [createVolatile(value), adapted];
		} catch (error) {
			throw new ValidationError(error instanceof Error ? error.message : String(error), options);
		}
	}
	if (options.ignore?.(data, schema)) return [data];
	if (isNullable(data) && schema.type !== "lazy") {
		if (schema.meta.required) throw new ValidationError(`missing required value`, options);
		let current = schema;
		let fallback = schema.meta.default;
		while (current?.type === "intersect" && isNullable(fallback)) {
			current = current.list[0];
			fallback = current?.meta.default;
		}
		if (isNullable(fallback)) return [data];
		data = clone(fallback);
	}
	const callback = resolvers[schema.type];
	if (!callback) throw new ValidationError(`unsupported type "${schema.type}"`, options);
	try {
		return callback(data, schema, options, strict);
	} catch (error) {
		if (!schema.meta.loose) throw error;
		return [schema.meta.default];
	}
};
Schema.from = function from(source$1) {
	if (isNullable(source$1)) return Schema.any();
	else if ([
		"string",
		"number",
		"boolean"
	].includes(typeof source$1)) return Schema.const(source$1).required();
	else if (source$1[kSchema]) return source$1;
	else if (typeof source$1 === "function") switch (source$1) {
		case String: return Schema.string().required();
		case Number: return Schema.number().required();
		case Boolean: return Schema.boolean().required();
		case Function: return Schema.function().required();
		default: return Schema.is(source$1).required();
	}
	else throw new TypeError(`cannot infer schema from ${source$1}`);
};
Schema.lazy = function lazy(builder) {
	const toJSON = () => {
		if (!schema.inner[kSchema]) {
			schema.inner = schema.builder();
			schema.inner.meta = {
				...schema.meta,
				...schema.inner.meta
			};
		}
		return schema.inner.toJSON();
	};
	const schema = new Schema({
		type: "lazy",
		builder,
		inner: { toJSON }
	});
	return schema;
};
Schema.natural = function natural() {
	return Schema.number().step(1).min(0);
};
Schema.percent = function percent() {
	return Schema.number().step(.01).min(0).max(1).role("slider");
};
Schema.date = function date() {
	return Schema.union([Schema.is(Date), Schema.transform(Schema.string().role("datetime"), (value, options) => {
		const date$1 = new Date(value);
		if (isNaN(+date$1)) throw new ValidationError(`invalid date "${value}"`, options);
		return date$1;
	}, true)]);
};
Schema.regExp = function regExp(flag = "") {
	return Schema.union([Schema.is(RegExp), Schema.transform(Schema.string().role("regexp", { flag }), (value, options) => {
		try {
			return new RegExp(value, flag);
		} catch (e) {
			throw new ValidationError(e.message, options);
		}
	}, true)]);
};
Schema.arrayBuffer = function arrayBuffer(encoding) {
	return Schema.union([
		Schema.is(ArrayBuffer),
		Schema.is(SharedArrayBuffer),
		Schema.transform(Schema.any(), (value, options) => {
			if (Binary.isSource(value)) return Binary.fromSource(value);
			throw new ValidationError(`expected ArrayBufferSource but got ${value}`, options);
		}, true),
		...encoding ? [Schema.transform(Schema.string(), (value, options) => {
			try {
				return encoding === "base64" ? Binary.fromBase64(value) : Binary.fromHex(value);
			} catch (e) {
				throw new ValidationError(e.message, options);
			}
		}, true)] : []
	]);
};
Schema.extend("lazy", (data, schema, options, strict) => {
	if (!schema.inner[kSchema]) {
		schema.inner = schema.builder();
		schema.inner.meta = {
			...schema.meta,
			...schema.inner.meta
		};
		validateVolatileSchema(schema.inner, options.path, true);
	}
	return Schema.resolve(data, schema.inner, options, strict);
});
Schema.extend("any", (data) => {
	return [data];
});
Schema.extend("never", (data, _, options) => {
	throw new ValidationError(`expected nullable but got ${data}`, options);
});
Schema.extend("const", (data, { value }, options) => {
	if (deepEqual(data, value)) return [value];
	throw new ValidationError(`expected ${value} but got ${data}`, options);
});
function checkWithinRange(data, meta, description, options, skipMin = false) {
	const { max = Infinity, min = -Infinity } = meta;
	if (data > max) throw new ValidationError(`expected ${description} <= ${max} but got ${data}`, options);
	if (data < min && !skipMin) throw new ValidationError(`expected ${description} >= ${min} but got ${data}`, options);
}
Schema.extend("string", (data, { meta }, options) => {
	if (typeof data !== "string") throw new ValidationError(`expected string but got ${data}`, options);
	if (meta.pattern) {
		const regexp = new RegExp(meta.pattern.source, meta.pattern.flags);
		if (!regexp.test(data)) throw new ValidationError(`expect string to match regexp ${regexp}`, options);
	}
	checkWithinRange(data.length, meta, "string length", options);
	return [data];
});
function decimalShift(data, digits) {
	const str = data.toString();
	if (str.includes("e")) return data * Math.pow(10, digits);
	const index = str.indexOf(".");
	if (index === -1) return data * Math.pow(10, digits);
	const frac = str.slice(index + 1);
	const integer = str.slice(0, index);
	if (frac.length <= digits) return +(integer + frac.padEnd(digits, "0"));
	return +(integer + frac.slice(0, digits) + "." + frac.slice(digits));
}
function isMultipleOf(data, min, step) {
	step = Math.abs(step);
	if (!/^\d+\.\d+$/.test(step.toString())) return (data - min) % step === 0;
	const index = step.toString().indexOf(".");
	const digits = step.toString().slice(index + 1).length;
	return Math.abs(decimalShift(data, digits) - decimalShift(min, digits)) % decimalShift(step, digits) === 0;
}
Schema.extend("number", (data, { meta }, options) => {
	if (typeof data !== "number") throw new ValidationError(`expected number but got ${data}`, options);
	checkWithinRange(data, meta, "number", options);
	const { step } = meta;
	if (step && !isMultipleOf(data, meta.min ?? 0, step)) throw new ValidationError(`expected number multiple of ${step} but got ${data}`, options);
	return [data];
});
Schema.extend("boolean", (data, _, options) => {
	if (typeof data === "boolean") return [data];
	throw new ValidationError(`expected boolean but got ${data}`, options);
});
Schema.extend("bitset", (data, { bits, meta }, options) => {
	let value = 0, keys = [];
	if (typeof data === "number") {
		value = data;
		for (const key in bits) if (data & bits[key]) keys.push(key);
	} else if (Array.isArray(data)) {
		keys = data;
		for (const key of keys) {
			if (typeof key !== "string") throw new ValidationError(`expected string but got ${key}`, options);
			if (key in bits) value |= bits[key];
		}
	} else throw new ValidationError(`expected number or array but got ${data}`, options);
	if (value === meta.default) return [value];
	return [value, keys];
});
Schema.extend("function", (data, _, options) => {
	if (typeof data === "function") return [data];
	throw new ValidationError(`expected function but got ${data}`, options);
});
Schema.extend("is", (data, { constructor }, options) => {
	if (typeof constructor === "function") {
		if (data instanceof constructor) return [data];
		throw new ValidationError(`expected ${constructor.name} but got ${data}`, options);
	} else {
		if (isNullable(data)) throw new ValidationError(`expected ${constructor} but got ${data}`, options);
		let prototype = Object.getPrototypeOf(data);
		while (prototype) {
			if (prototype.constructor?.name === constructor) return [data];
			prototype = Object.getPrototypeOf(prototype);
		}
		throw new ValidationError(`expected ${constructor} but got ${data}`, options);
	}
});
function property(data, key, schema, options) {
	try {
		const [value, adapted] = Schema.resolve(data[key], schema, {
			...options,
			path: [...options.path || [], key]
		});
		if (adapted !== void 0) data[key] = adapted;
		return value;
	} catch (e) {
		if (!options?.autofix) throw e;
		delete data[key];
		return schema.meta.volatile ? createVolatile(schema.meta.default) : schema.meta.default;
	}
}
Schema.extend("array", (data, { inner, meta }, options) => {
	if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
	checkWithinRange(data.length, meta, "array length", options, !isNullable(inner.meta.default));
	return [data.map((_, index) => property(data, index, inner, options))];
});
Schema.extend("dict", (data, { inner, sKey }, options, strict) => {
	if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
	const result = {};
	for (const key in data) {
		let rKey;
		try {
			rKey = Schema.resolve(key, sKey, options)[0];
		} catch (error) {
			if (strict) continue;
			throw error;
		}
		result[rKey] = property(data, key, inner, options);
		data[rKey] = data[key];
		if (key !== rKey) delete data[key];
	}
	return [result];
});
Schema.extend("tuple", (data, { list }, options, strict) => {
	if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
	const result = list.map((inner, index) => property(data, index, inner, options));
	if (strict) return [result];
	result.push(...data.slice(list.length));
	return [result];
});
function merge(result, data) {
	for (const key in data) {
		if (key in result) continue;
		result[key] = data[key];
	}
}
Schema.extend("object", (data, { dict }, options, strict) => {
	if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
	const result = {};
	for (const key in dict) {
		const value = property(data, key, dict[key], options);
		if (!isNullable(value) || key in data) result[key] = value;
	}
	if (!strict) merge(result, data);
	return [result];
});
Schema.extend("union", (data, { list, toString }, options, strict) => {
	const messages = [];
	for (const inner of list) try {
		return Schema.resolve(data, inner, options, strict);
	} catch (error) {
		messages.push(error);
	}
	throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
});
Schema.extend("intersect", (data, { list, toString }, options, strict) => {
	if (!list.length) return [data];
	let result;
	for (const inner of list) {
		const value = Schema.resolve(data, inner, options, true)[0];
		if (isNullable(value)) continue;
		if (isNullable(result)) result = value;
		else if (typeof result !== typeof value) throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
		else if (typeof value === "object") merge(result ??= {}, value);
		else if (result !== value) throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
	}
	if (!strict && isPlainObject(data)) merge(result, data);
	return [result];
});
Schema.extend("transform", (data, { inner, callback, preserve }, options) => {
	const [result, adapted = data] = Schema.resolve(data, inner, options, true);
	if (preserve) return [callback(result)];
	else return [callback(result), callback(adapted)];
});
const formatters = {};
function defineMethod(name$1, keys, format) {
	formatters[name$1] = format;
	Object.assign(Schema, { [name$1](...args) {
		const schema = new Schema({ type: name$1 });
		keys.forEach((key, index) => {
			switch (key) {
				case "sKey":
					schema.sKey = args[index] ?? Schema.string();
					break;
				case "inner":
					schema.inner = Schema.from(args[index]);
					break;
				case "list":
					schema.list = args[index].map(Schema.from);
					break;
				case "dict":
					schema.dict = mapValues(args[index], Schema.from);
					break;
				case "bits":
					schema.bits = {};
					for (const key$1 in args[index]) {
						if (typeof args[index][key$1] !== "number") continue;
						schema.bits[key$1] = args[index][key$1];
					}
					break;
				case "callback": {
					const callback = schema.callback = args[index];
					callback["toJSON"] ||= () => callback.toString();
					break;
				}
				case "constructor": {
					const constructor = schema.constructor = args[index];
					if (typeof constructor === "function") constructor["toJSON"] ||= () => constructor["name"];
					break;
				}
				default: schema[key] = args[index];
			}
		});
		if (name$1 === "object" || name$1 === "dict") schema.meta.default = {};
		else if (name$1 === "array" || name$1 === "tuple") schema.meta.default = [];
		else if (name$1 === "bitset") schema.meta.default = 0;
		return schema;
	} });
}
defineMethod("is", ["constructor"], ({ constructor }) => {
	if (typeof constructor === "function") return constructor.name;
	else return constructor;
});
defineMethod("any", [], () => "any");
defineMethod("never", [], () => "never");
defineMethod("const", ["value"], ({ value }) => typeof value === "string" ? JSON.stringify(value) : value);
defineMethod("string", [], () => "string");
defineMethod("number", [], () => "number");
defineMethod("boolean", [], () => "boolean");
defineMethod("bitset", ["bits"], () => "bitset");
defineMethod("function", [], () => "function");
defineMethod("array", ["inner"], ({ inner }) => `${inner.toString(true)}[]`);
defineMethod("dict", ["inner", "sKey"], ({ inner, sKey }) => `{ [key: ${sKey.toString()}]: ${inner.toString()} }`);
defineMethod("tuple", ["list"], ({ list }) => `[${list.map((inner) => inner.toString()).join(", ")}]`);
defineMethod("object", ["dict"], ({ dict }) => {
	if (Object.keys(dict).length === 0) return "{}";
	return `{ ${Object.entries(dict).map(([key, inner]) => {
		return `${key}${inner.meta.required ? "" : "?"}: ${inner.toString()}`;
	}).join(", ")} }`;
});
defineMethod("union", ["list"], ({ list }, inline) => {
	const result = list.map(({ toString: format }) => format()).join(" | ");
	return inline ? `(${result})` : result;
});
defineMethod("intersect", ["list"], ({ list }) => {
	return `${list.map((inner) => inner.toString(true)).join(" & ")}`;
});
defineMethod("transform", [
	"inner",
	"callback",
	"preserve"
], ({ inner }, isInner) => inner.toString(isInner));

//#endregion
//#region src/bridge.ts
/**
* Collect the tools the `register*()` functions register.
*
* @returns the registrar the tool modules write into, and the list it fills.
*/
function createRegistrar() {
	const captured = [];
	const registrar = { registerTool(name$1, config, handler) {
		captured.push({
			name: name$1,
			config,
			handler
		});
	} };
	return {
		registrar,
		captured
	};
}
/**
* The model-facing name for one tool.
*
* Registered as `aishell__<name>`. The prefix exists because this plugin is not
* the only source of cloud tools in a deployment, and a bare `terraform_apply`
* in a shared namespace is one collision away from calling someone else's tool.
*
* @param rawName - the tool's own name.
*/
function publicToolName(rawName) {
	return `aishell__${rawName}`;
}
/**
* Convert one registration into a SSP tool definition.
*
* @param tool - the captured registration.
* @param timeoutMs - per-call budget handed to the harness.
* @param workingDirectory - the host's session-directory service, when mounted.
* @returns the definition to hand to `ctx.tools.register`.
*/
function toToolDefinition(tool$1, timeoutMs, workingDirectory) {
	const name$1 = publicToolName(tool$1.name);
	const description = tool$1.config.description ?? "";
	const parameters = toJsonSchema(tool$1.config.inputSchema, tool$1.name);
	const validate = argumentValidator(tool$1.config.inputSchema);
	return {
		name: name$1,
		description,
		parameters,
		output: {
			schema: {
				type: "object",
				properties: {
					content: { type: "array" },
					structuredContent: { type: "object" },
					isError: { type: "boolean" }
				},
				required: ["content"],
				additionalProperties: false
			},
			render: (_args, value) => renderResult(value)
		},
		timeoutMs,
		async execute(args, exec) {
			const violations = validate(args);
			if (violations.length > 0) throw new Error(`aishell-deploy: ${name$1}: ${violations.join("; ")}`);
			const result = await tool$1.handler(args, await contextFor(exec, workingDirectory));
			return unwrapOrThrow(result);
		}
	};
}
/**
* A function that checks one call's arguments against the declared schema.
*
* The zod schema is the declaration, so it is also the check: `safeParse` runs
* the same rules the JSON Schema was generated from, including the refinements
* JSON Schema cannot express. The result is a list of readable violations,
* empty when the arguments are acceptable.
*
* @param schema - the tool's declared input schema.
* @returns the validator.
*/
function argumentValidator(schema) {
	if (!isZodType(schema)) return () => [];
	return (args) => {
		const parsed = schema.safeParse(args);
		if (parsed.success) return [];
		return parsed.error.issues.map((issue) => {
			const path = issue.path.map(String).join(".");
			return path === "" ? issue.message : `${path}: ${issue.message}`;
		});
	};
}
/**
* The handler context for one execution.
*
* ## Why this resolves a directory
*
* The tools take a `deployment` path that the model may give relatively, and a
* relative path means nothing until something anchors it. Node would anchor it
* at `process.cwd()` — the directory the host was launched from, which has
* nothing to do with the session a person is working in. Every filesystem tool
* in the product anchors at the session, so a relative path means the same
* thing here as it does there.
*
* `ensure` rather than `get`: it returns an absolute directory and validates
* that it still exists. `get` is cheaper but is a pure read, so a deleted
* directory would be handed back and every operation under it would fail with
* the wrong reason.
*
* The service may be absent — a deployment without it, or a call outside an
* agent. That is not permission to fall back to `process.cwd()`: the context
* then carries no directory, and a tool that needs one to resolve a relative
* path says so rather than writing somewhere nobody chose.
*
* @param exec - the harness execution context.
* @param workingDirectory - the host's service, when mounted.
* @returns the handler context.
*/
async function contextFor(exec, workingDirectory) {
	const agent = exec.agent;
	const sessionId = typeof agent?.id === "string" && agent.id.length > 0 ? agent.id : void 0;
	const withSession = sessionId === void 0 ? {} : { sessionId };
	if (workingDirectory === void 0 || agent === void 0) return withSession;
	try {
		return {
			...withSession,
			sessionDirectory: await workingDirectory.ensure(agent, exec.signal)
		};
	} catch {
		return withSession;
	}
}
/**
* Turn a handler's return into the canonical value, or throw on failure.
*
* @param result - what the handler returned.
* @returns the canonical value (the result itself).
* @throws when the handler reported an error, with the diagnostic as the message.
*/
function unwrapOrThrow(result) {
	if (result.isError === true) throw new Error(textOf(result.content));
	return result;
}
/**
* Project a canonical value into the blocks the model reads.
*
* ## One value, one serialization
*
* A handler that produced a JSON value carries it as `structuredContent`, and
* this is the place it becomes text. The handler does not also serialize it:
* the same bytes in `content[]` would never be read, since this branch decides
* what the model sees, and the harness snapshots the returned result — so a
* second copy costs memory and shows nobody anything.
*
* A handler with no structured value produced text directly — a diagnostic, a
* short status — and that text is the answer.
*
* ## Why a non-text block is reported rather than dropped
*
* SSP's content vocabulary is text/reasoning/image-with-attachment; these
* handlers only ever produce text. Dropping an unexpected block would render a
* successful call as empty, which reads like a broken tool — so anything that is
* not text is reported instead of silently discarded.
*
* @param value - the tool result.
* @returns its content blocks.
*/
function renderResult(value) {
	if (value.structuredContent !== void 0) return [{
		type: "text",
		text: JSON.stringify(value.structuredContent)
	}];
	const blocks = [];
	for (const block of value.content) if (block.type === "text") blocks.push({
		type: "text",
		text: block.text
	});
	else blocks.push({
		type: "text",
		text: "[content unavailable: this tool produced a block type this deployment cannot render]"
	});
	return blocks.length === 0 ? [{
		type: "text",
		text: "(no output)"
	}] : blocks;
}
/** Concatenate a result's text blocks, for use as an error message. */
function textOf(content) {
	const text = content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	return text === "" ? "the tool reported an error without a message" : text;
}
/**
* Convert a tool's declared `inputSchema` into JSON Schema.
*
* The tools declare zod objects. `z.toJSONSchema` is exact for every shape they
* use (objects, arrays, enums, optional fields, `describe`) and drops only the
* runtime refinements — `superRefine` cannot be expressed in JSON Schema at
* all. That is not a gap: {@link argumentValidator} runs the zod schema itself
* before the handler, so the refinements still apply where they matter.
*
* @param schema - whatever the tool declared.
* @param toolName - for the failure message.
* @returns a JSON Schema object SSP can hand the model.
*/
function toJsonSchema(schema, toolName) {
	if (!isZodType(schema)) throw new Error(`aishell-deploy: tool "${toolName}" declared an input schema that is not a zod type`);
	const json$1 = z.toJSONSchema(schema, {
		io: "input",
		reused: "inline"
	});
	delete json$1.$schema;
	return json$1;
}
/**
* Whether a value is a zod type.
*
* Structural rather than `instanceof`: there is exactly one zod copy in this
* package's tree, but a structural check keeps this module independent of that
* fact — and `instanceof` across two copies fails in the least legible way. The
* `_zod` brand is what zod 4 puts on every schema.
*/
function isZodType(value) {
	return typeof value === "object" && value !== null && "_zod" in value && value._zod?.def !== void 0;
}

//#endregion
//#region src/tools/annotations.ts
/**
* Reads HuaweiCloud / the local filesystem, changes nothing.
* e.g. apiexplorer, list_existing_resources.
*/
const READ_ONLY_CLOUD = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true
};
/**
* Reads only local state, no external system, changes nothing.
* e.g. provider_schema, terraform_state.
*/
const READ_ONLY_LOCAL = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false
};
/**
* Writes files inside the deployment workspace only; creates nothing, destroys
* nothing, no external system. Re-running with the same input converges.
* e.g. create_deployment, validate_design, price_resources.
*/
const LOCAL_WRITE = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false
};
/**
* Removes local data and cannot be undone (delete_deployment `rm -rf`).
* Re-running is safe (a second delete finds nothing) but the first is final.
*/
const LOCAL_DESTRUCTIVE = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: false
};
/**
* Writes remote state / downloads artifacts; does not create or destroy cloud
* resources. e.g. terraform_init, terraform_install.
*/
const CLOUD_WRITE = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true
};
/**
* Creates, changes, or destroys cloud resources, and *converges* — a retry
* with the same input is a no-op. e.g. terraform_apply (re-apply converges),
* terraform_destroy (re-destroy finds nothing).
*/
const CLOUD_DESTRUCTIVE = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: true
};
/**
* A raw API call whose effect depends on the argument: `openapi_request` is
* safe as a GET and destructive as a DELETE.
*
* Tool-level annotations cannot vary by argument, so **every** field reflects
* the worst case:
*   - readOnlyHint false — it can DELETE. Marking it read-only would let a
*     client skip confirmation for a call that destroys a resource, the exact
*     failure this file exists to avoid.
*   - idempotentHint false — it can POST, and a retried POST may create a
*     second resource. (Not idempotent even though GET/HEAD are.)
*   - destructiveHint true — a DELETE is never recoverable.
*
* The per-argument nuance cannot live in the annotation; it belongs in the
* tool description and the gates above.
*/
const CLOUD_MUTABLE_API = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: true
};

//#endregion
//#region src/permission/mode.ts
/**
* Records one change; installed by the plugin, which owns the audit service.
*
* A module-level hook rather than an import of the audit service: this module is
* pure state with no context, so it cannot reach `ctx.audit` itself. The plugin
* installs the recorder at startup, and an uninstalled recorder is silent —
* `setMode` runs in tests and before the plugin is applied, neither of which is
* a reason for a mode change to fail.
*/
let recordChange;
/**
* Install the recorder for mode changes.
*
* One recorder at a time: a second install replaces the first rather than
* joining it. A trail must not depend on how many times a plugin was loaded,
* and two recorders would write every change twice.
*
* @param record - receives every real change, or `undefined` to stop recording.
* @returns the disposer, which stops recording only if this is still the
*   installed recorder — a late dispose cannot uninstall a successor.
*/
function installPermissionRecorder(record) {
	recordChange = record;
	return () => {
		if (recordChange === record) recordChange = void 0;
	};
}
/**
* What a module answers before any deployment statement is applied.
*
* Read-only, and the value {@link resetMode} restores: a restart must come back
* to a state the process can defend without having been told anything, not to
* whatever a caller happened to set last.
*/
const DEFAULT_POSTURE = "read_only";
/**
* The posture new Sessions are pinned to.
*
* Starts at {@link DEFAULT_POSTURE} and is set from the deployment's
* `startupPosture` once the plugin mounts, then by a running override
* afterwards. Not retroactive — see the module header.
*/
let posture = DEFAULT_POSTURE;
/** Modes by Session. Every created Session has an entry; `posture` covers the rest. */
const modes = new Map();
/** The mode one Session may act under. */
function getMode(session) {
	if (session === void 0) return posture;
	return modes.get(session) ?? posture;
}
/**
* The posture new Sessions start in.
*
* Read through a function rather than exported as a value: the route and the
* client both report it, and a snapshot taken at import time would go stale the
* first time a deployment sets it.
*/
function defaultPosture() {
	return posture;
}
/**
* Set one Session's mode.
*
* ## Why the notification lives here
*
* Every change passes through this function, so notifying here is what makes
* the record gapless. A separate call each caller has to remember would leave a
* change unrecorded the first time someone added a caller and forgot — and a
* trail with a gap is worse than none, because it reads as complete.
*
* A re-assertion of the mode already in force is not a change and is not
* notified: the chip re-reads the state after every call, and recording those
* would fill the trail with actions nobody took.
*
* A mode is stored under its Session for as long as that Session lives, whatever
* its value. Only a Session that has never been given one follows the posture;
* once a conversation has an answer of its own, that answer is the one it keeps,
* so a later posture change cannot revise a decision already made about it.
*
* @param session - the Session the mode applies to.
* @param mode - the mode to apply.
* @param actor - who is setting it; the route is the only production caller, so
*   the default is the person at the console.
* @returns the mode the Session was in, for a change log.
*/
function setMode(session, mode, actor = "user") {
	const previous = getMode(session);
	modes.set(session, mode);
	if (previous !== mode) recordChange?.({
		session,
		previous,
		mode,
		actor
	});
	return previous;
}
/**
* Whether one Session may mutate the cloud.
*
* `undefined` is "no Session" — a call outside a conversation, which answers
* with the posture. Every production tool call carries a Session, so that arm
* describes a call this plugin does not place in any conversation; it is not a
* separate policy, and a deployment that widened the posture widened it too.
*/
function writesAllowed(session) {
	return getMode(session) === "read_write";
}
/**
* Give one Session its own mode, decided by the posture in force at that moment.
*
* Every Session carries an entry from the moment it starts, which is what makes
* a posture change reach only Sessions that have not started. A Session that
* already has an entry keeps it, so a conversation on screen is never widened
* from underneath the person reading it — and a restored one re-enters with no
* entry, taking the posture the process started with.
*
* @param session - the Session being started.
*/
function pinSession(session) {
	if (!modes.has(session)) modes.set(session, posture);
}
/**
* Apply the posture a deployment configured, before anything else runs.
*
* Separate from {@link setDefaultPosture} because it describes two different
* acts: this is the value the process starts in, which the plugin records once
* as the trail's first entry under the `startup` actor; that one is a switch a
* person makes, recorded under `user`. One record per act, and the trail names
* who acted.
*
* Called before Sessions are pinned, so the Sessions already open when the
* plugin mounts (and every one created afterwards) start under the value the
* deployment declared.
*
* @param mode - the configured posture.
*/
function applyStartupPosture(mode) {
	posture = mode;
}
/**
* Set the posture new Sessions start in.
*
* Every Session already has an entry of its own, so this decides what Sessions
* created from now on begin with and leaves existing conversations as they are.
* It is an override of the deployment's `startupPosture` for this process: the
* next start reads the configured value again.
*
* @param mode - the posture to apply.
* @returns the posture it replaced.
*/
function setDefaultPosture(mode) {
	const previous = posture;
	posture = mode;
	if (previous !== mode) recordChange?.({
		session: void 0,
		previous,
		mode,
		actor: "user"
	});
	return previous;
}
/**
* Forget one Session's mode.
*
* Called when the Session is disposed: the map is keyed by an identity that
* will not be seen again, and a long-running process opens sessions for as long
* as it runs.
*/
function forgetSession(session) {
	modes.delete(session);
}

//#endregion
//#region src/permission/call-context.ts
/** One call's Session, as read inside the asynchronous chain serving it. */
const storage = new AsyncLocalStorage();
/**
* Run one call with its Session in scope.
*
* @param session - the Session the call is made for.
* @param body - the work; anything it awaits reads the same Session.
* @returns whatever `body` returns.
*/
function runForSession(session, body) {
	return storage.run(session, body);
}
/**
* Run one call that belongs to no Session.
*
* The store would otherwise be inherited from whatever call is already in
* scope, which would credit this call to a conversation it is not part of. A
* call the harness gave no Session belongs to no conversation, and the gates
* judge it by the posture — the same answer as a call made outside any tool
* execution.
*
* @param body - the work.
* @returns whatever `body` returns.
*/
function runWithoutSession(body) {
	return storage.exit(body);
}
/**
* The Session the current call serves, if any.
*
* `undefined` outside any call this plugin placed in scope: at module level, on
* work detached from the process, or inside a call the harness gave no Session.
* The gate treats that as a call with no Session rather than inventing one.
*
* @returns the Session key, or `undefined`.
*/
function currentSession() {
	return storage.getStore();
}

//#endregion
//#region src/data-paths.ts
/**
* The directory holding the shipped data files.
*
* Resolved from this module's own URL. Because the bundle is flat, this file
* and `lib/index.js` share a directory once compiled, so the result is
* `<package>/lib/data` in the installed package; the test run exercises the
* same resolution through the source tree.
*/
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "data");
/**
* Path of one data file.
*
* @param name - file name inside the data directory.
* @returns its absolute path.
*/
function dataFile(name$1) {
	return join(DATA_DIR, name$1);
}
/**
* The terraform directory: binary cache and provider plugins.
*
* Created on demand by the caller that writes into it. Kept as one root rather
* than a bare `bin`/`plugins` pair so every path under it resolves through
* `join`, and so a future artifact has an obvious home.
*
* @returns `<SSP_DATA_DIR>/terraform`; not created here.
*/
function terraformRoot() {
	return join(sspHome(), "terraform");
}
/** The terraform binary cache: `<SSP_DATA_DIR>/terraform/bin`. */
function terraformBinDir() {
	return join(terraformRoot(), "bin");
}
/** The terraform provider-plugin cache: `<SSP_DATA_DIR>/terraform/plugins`. */
function terraformPluginDir() {
	return join(terraformRoot(), "plugins");
}
/**
* Where a user-supplied terraform binary path is recorded.
*
* `terraform_install` accepts a `terraform_path` the user picked, and every
* later call has to find that same binary. Passing it per-call was not an
* option — the path belongs to the deployment, not to one tool invocation — so
* it is written here and read by `resolveTerraformEnv`, which makes a
* subsequent `terraform_plan` use the binary `terraform_install` reported.
*/
function terraformPathRecord() {
	return join(terraformRoot(), "binary-path");
}

//#endregion
//#region src/permission/registry.ts
/** Lazily-loaded compiled registry, or the failure that prevented loading. */
let compiled;
let loadError;
/** Number of patterns loaded, for diagnostics. */
let patternCount = 0;
/**
* Locate the registry artifact.
*
* Resolved through `../data-paths`, because the bundle is flat: a path written
* relative to this module would point outside the package once everything
* compiles into `lib/index.js`. See that module.
*
* @returns absolute path to the registry artifact.
*/
function artifactPath() {
	return dataFile("permission-registry.json");
}
/**
* Load and compile the registry.
*
* Called once. A failure is recorded, not thrown: the caller denies, which is
* the correct behaviour for an unusable registry in read-only mode.
*
* @returns the compiled registry, or `undefined` when it could not be loaded.
*/
function load() {
	if (compiled !== void 0) return compiled;
	if (loadError !== void 0) return void 0;
	let raw;
	try {
		raw = readFileSync(artifactPath(), "utf8");
	} catch (err) {
		loadError = `permission registry not found at ${artifactPath()} (${err instanceof Error ? err.message : String(err)}) — run \`npm run build-permission-registry\``;
		return void 0;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		loadError = `permission registry is not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
		return void 0;
	}
	if (parsed === null || typeof parsed !== "object" || parsed.methods === null || typeof parsed.methods !== "object") {
		loadError = "permission registry has an unexpected shape (no `methods`)";
		return void 0;
	}
	const result = new Map();
	let count = 0;
	for (const [method, labels] of Object.entries(parsed.methods)) {
		const byLabel = new Map();
		for (const [label, sources] of Object.entries(labels)) {
			const patterns = [];
			for (const source$1 of sources) try {
				patterns.push(new RegExp(source$1));
			} catch (err) {
				loadError = `permission registry pattern ${JSON.stringify(source$1)} did not compile: ${err instanceof Error ? err.message : String(err)}`;
				return void 0;
			}
			byLabel.set(label, patterns);
			count += patterns.length;
		}
		result.set(method, byLabel);
	}
	compiled = result;
	patternCount = count;
	return compiled;
}
/**
* Host's first label — the registry's service key.
*
* The edition suffix is not part of a service's identity. `bss` and `bss-intl`
* are the China-site and international-site endpoints of one product, and
* whether an operation reads or writes does not change with the site, so both
* normalize to the same key. The cached metadata carries only one edition for
* most such services (it holds `bss-intl` and no `bss`), which is why the
* normalization matters: without it a request to the other edition lands in a
* bucket that does not exist.
*
* `scripts/build-permission-registry.ts` applies the same rule, so the
* artifact's buckets and the runtime's lookups agree.
*
* The limit of what this rests on: the metadata cannot confirm that an
* operation registered under one edition exists and behaves the same under the
* other. APIExplorer returns no per-operation detail for the products where
* this matters most (`ListApis?productshort=BSS` and `=BSSINTL` both answer
* with zero entries), and `smn` against `smnglobal` shows the two editions can
* carry entirely different operation sets — disjoint, 44 against 2. Those
* cases overlap in nothing, so nothing is admitted twice; but the general
* claim is a statement about how HuaweiCloud versions these products, not
* something this repository measured.
*
* @param hostname - URL hostname.
* @returns the first label with any edition suffix removed.
*/
function serviceLabel(hostname) {
	const label = hostname.split(".")[0] ?? hostname;
	if (label === "") return hostname;
	for (const suffix of EDITION_SUFFIXES) if (label.endsWith(suffix) && label.length > suffix.length) return label.slice(0, -suffix.length);
	return label;
}
/** Suffixes naming a service's international or global endpoint. */
const EDITION_SUFFIXES = ["-intl", "-global"];
/** Methods admitted without a lookup — HTTP defines them as safe. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);
/**
* Decide whether a request may proceed in read-only mode.
*
* @param method - HTTP method, any case.
* @param url - the full request URL.
* @returns the decision, with the reason for it.
*/
function isReadOnlyPermitted(method, url) {
	const upper = method.toUpperCase();
	if (SAFE_METHODS.has(upper)) return {
		allowed: true,
		reason: "safe-method"
	};
	const registry = load();
	if (registry === void 0) return {
		allowed: false,
		reason: "registry-unavailable"
	};
	const patterns = registry.get(upper)?.get(serviceLabel(url.hostname));
	if (patterns === void 0 || patterns.length === 0) return {
		allowed: false,
		reason: "registry-miss"
	};
	for (const pattern of patterns) if (pattern.test(url.pathname)) return {
		allowed: true,
		reason: "registry-match"
	};
	return {
		allowed: false,
		reason: "registry-miss"
	};
}

//#endregion
//#region src/permission/gate.ts
/**
* Tools that change cloud state without going through `signedHttp`.
*
* Anything reached by `signedHttp` is covered by gate 1 and must NOT be listed
* here — listing it would refuse reads that gate 1 already admits. A new tool
* that mutates cloud state by some other route (a new binary, a direct fetch)
* must be added.
*/
const CLOUD_MUTATING_TOOLS = new Set(["terraform_apply", "terraform_destroy"]);
/** Prefix for every diagnostic this module writes. */
const LOG_PREFIX = "permission:";
/**
* A refusal from the read-only gate.
*
* Its own type so callers can tell a policy decision from a transport failure:
* tool code that wraps errors would otherwise report a refusal as
* "request failed", which reads like a bug rather than a rule. `openapi.ts`
* checks for this and returns the message verbatim.
*/
var PermissionRefusalError = class extends Error {
	constructor(..._args) {
		super(..._args);
		this.name = "PermissionRefusalError";
	}
};
/**
* Write a denial diagnostic to stderr.
*
* stderr, never a tool result: the model reads tool results, and the mode is
* out of band. What the operator needs is the URL that was refused and the
* reason — that is how a registry gap gets noticed and fixed.
*
* @param detail - what was denied and why.
*/
function logDenial(detail) {
	process.stderr.write(`${LOG_PREFIX} ${detail}\n`);
}
/**
* Check a tool call against read-only mode.
*
* @param toolName - the tool about to run.
* @param session - the Session it runs for; the executor has it, so it is passed
*   rather than read from the call context.
* @returns a message to return as a failed tool result, or `undefined` to proceed.
*/
function denyTool(toolName, session) {
	if (writesAllowed(session)) return void 0;
	if (!CLOUD_MUTATING_TOOLS.has(toolName)) return void 0;
	logDenial(`refused tool ${toolName} (session=${session ?? "none"}, mode=${getMode(session)})`);
	return `Refused: ${toolName} changes HuaweiCloud resources, and this session is in read-only mode.\n\nRead-only mode is controlled outside this conversation — a person switches it in the client UI, and no tool or argument can change it. To run ${toolName}, ask the user to switch the session to read-write mode.\n\nOperations that only inspect state remain available: terraform_plan, terraform_state, terraform_refresh, apiexplorer, existing_resources, balance_summary, and read-only openapi_request calls.`;
}
/**
* Check a signed HTTP request against read-only mode.
*
* The Session comes from the call context: every signed request is made inside a
* tool execution, and the context carries that tool's Session down to this
* funnel. See `./call-context.ts` for why it travels with the call rather than
* as an argument.
*
* @param method - HTTP method.
* @param url - the full request URL.
* @returns a message describing the refusal, or `undefined` to proceed.
*/
function denyHttp(method, url) {
	const session = currentSession();
	if (writesAllowed(session)) return void 0;
	const decision = isReadOnlyPermitted(method, url);
	if (decision.allowed) return void 0;
	logDenial(`refused ${method.toUpperCase()} ${url.hostname}${url.pathname} (session=${session ?? "none"}, mode=${getMode(session)}, reason=${decision.reason})`);
	switch (decision.reason) {
		case "registry-unavailable": return "Refused: this session is in read-only mode and the permission registry could not be loaded, so the request cannot be cleared. GET and HEAD requests still work.\n\nReinstall this plugin; the packaged build is missing its registry artifact.";
		case "registry-miss":
		default: return `Refused: ${method.toUpperCase()} ${url.hostname}${url.pathname} is not a known read-only operation, and this session is in read-only mode.\n\nRead-only mode permits GET and HEAD, plus operations the API catalog marks as queries. It is controlled outside this conversation — a person switches it in the client UI, and no tool or argument can change it. If this operation only reads data, ask the user to switch the session to read-write mode; if it modifies or deletes resources, it must stay refused.`;
	}
}

//#endregion
//#region src/paths.ts
/**
* The absolute directory a directory argument names.
*
* @param given - the path the caller gave, relative or absolute.
* @param context - the call's context, carrying the session directory when the
*   host provides one.
* @returns the absolute path.
* @throws when the path is relative and there is no session directory to anchor
*   it — the caller gets a remedy, not a directory chosen for them.
*/
function anchorPath(given, context) {
	if (isAbsolute(given)) return given;
	const base = context?.sessionDirectory;
	if (base === void 0) throw new Error(`"${given}" is a relative path, and this call has no session working directory to resolve it against — so it names no directory in particular. Pass an absolute path instead. (Resolving it against the host process's own directory would put the workspace somewhere the session is not.)`);
	return resolve(base, given);
}

//#endregion
//#region src/tools/errors.ts
/**
* A successful tool result carrying a JSON value.
*
* ## Where the text goes
*
* Only `structuredContent` is set here. The model reads what `bridge.ts`
* renders, and that renderer serializes this value — so writing the same JSON
* into `content[0].text` as well would put one copy in the result that nothing
* ever reads, and pay for it twice: once in the handler, once in the harness's
* snapshot of the returned value.
*
* `content` is therefore empty on this path. It stays a required field because
* `fail()` fills it — a diagnostic has no structure to carry and is read
* straight from the text — and because the type is the harness's shape, not
* this module's.
*
* The parameter is `object` rather than `Record<string, unknown>` so a typed
* result — a contract interface, a summary — passes without a cast to an index
* signature it does not have. Every such value is JSON-serializable, which is
* the only property this needs.
*
* @param value - the tool's output, already structured.
* @returns the result that carries it.
*/
function okJson(value) {
	return {
		content: [],
		structuredContent: value
	};
}
/**
* A failed tool result: `isError: true` + text content.
*
* All tool failures return this shape. The model
* checks `isError`, reads `content[0].text` for the diagnostic.
*/
function fail(message) {
	return {
		content: [{
			type: "text",
			text: message
		}],
		isError: true
	};
}
/**
* Wrap an async tool handler so thrown errors become `fail()` results
* instead of propagating as JSON-RPC internal errors.
*
* Tool handlers throw for unexpected failures (network, filesystem, bugs).
* The message belongs in `content[0].text`, where the model reads and acts on
* it — a thrown stack trace that never reaches the result tells the model
* nothing it can use.
*
* The read-only gate runs first, before the handler body: a refused call must
* not reach any part of its implementation, including argument validation that
* might touch the filesystem. A tool declared in `CLOUD_MUTATING_TOOLS` is
* refused here in read-only mode and never starts.
*
* The handler then runs inside the Session's call context, so the signed-HTTP
* funnel — several layers down, with no Session parameter to pass — refuses
* against the same Session this gate just read.
*/
function guard(fn, toolName) {
	return async (args, ctx) => {
		if (toolName !== void 0) {
			const refusal = denyTool(toolName, ctx.sessionId);
			if (refusal !== void 0) return fail(refusal);
		}
		try {
			const body = () => fn(withAnchoredPaths(args, ctx), ctx);
			return await (ctx.sessionId === void 0 ? runWithoutSession(body) : runForSession(ctx.sessionId, body));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return fail(msg);
		}
	};
}
/**
* The directory-valued arguments every tool declares.
*
* Both are the same kind of value and were both relative-path bugs: `deployment`
* is the workspace, `dest` is where reference data is exported. Handling only
* `deployment` left `terraform_examples_export` resolving its target against the
* host's launch directory, which is the same defect one tool over.
*/
const DIRECTORY_ARGUMENTS = ["deployment", "dest"];
/**
* The arguments with every directory argument made absolute.
*
* A handler that takes neither passes through untouched, so this is not a
* parameter every tool has to declare. A relative path with no session
* directory throws here, inside the guard's `try`, which turns it into the
* failure a caller can act on.
*
* @param args - the call's arguments.
* @param ctx - the call's context.
* @returns the same arguments, with directory arguments resolved.
*/
function withAnchoredPaths(args, ctx) {
	if (args === void 0 || args === null || typeof args !== "object") return args;
	const candidate = args;
	let resolved;
	for (const key of DIRECTORY_ARGUMENTS) {
		const value = candidate[key];
		if (typeof value !== "string" || value === "") continue;
		resolved ??= { ...candidate };
		resolved[key] = anchorPath(value, ctx);
	}
	return resolved ?? candidate;
}

//#endregion
//#region src/version.ts
/**
* The version recorded in a deployment's `.deployment.json`.
*
* GENERATED by `scripts/write-deploy-version.mjs` — do not edit. It is
* rewritten on every build from the package manifest, so the two cannot
* disagree; a hand-written value here would drift from the version that
* actually ships, and the field exists to make that traceable.
*
* A deployment snapshot names the code that wrote it, so an old workspace can be
* traced to the release that produced it.
*
* @module huaweicloud-iac-deploy/version
*/
/**
* What a snapshot records as `server_version`.
*
* The field name is fixed by `.deployment.json`'s published shape — workspaces
* written by earlier releases carry it — so it is kept even though there is no
* server.
*/
const SERVER_VERSION = "aishell-deploy 0.0.40";

//#endregion
//#region src/deployment-state.ts
const DEPLOYMENT_STATE_FILE = ".deployment.json";
/** Check whether a directory is a deployment (has .deployment.json). */
async function isDeploymentDir(dir) {
	try {
		await readFile(join(dir, DEPLOYMENT_STATE_FILE), "utf8");
		return true;
	} catch {
		return false;
	}
}
/**
* Read the deployment snapshot, when the directory has one.
*
* `undefined` rather than a throw: a directory that is not a deployment
* workspace is a normal thing to point at (the user named one directly, or
* `create_deployment` was skipped), and the tools that write into the
* workspace work there too. Each caller decides whether a missing snapshot is
* interesting — the design gate treats it as "never checked", `updateSnapshot`
* as "nothing to update".
*
* @param dir - the directory that may hold a deployment.
* @returns the snapshot, or `undefined`.
*/
async function readSnapshot(dir) {
	try {
		const raw = await readFile(join(dir, DEPLOYMENT_STATE_FILE), "utf8");
		return JSON.parse(raw);
	} catch {
		return void 0;
	}
}
/** Create a deployment directory + initial .deployment.json. Refuse if non-empty. */
async function ensureDeployment(dir) {
	let entries = [];
	try {
		entries = await readdir(dir);
	} catch {}
	if (entries.length > 0) {
		if (entries.includes(DEPLOYMENT_STATE_FILE)) {
			const existing = await readSnapshot(dir);
			if (existing !== void 0) return existing;
			throw new Error(`${DEPLOYMENT_STATE_FILE} is present but unreadable, so this deployment's state cannot be loaded. Check the file, or delete the directory and create it again.`);
		}
		throw new Error("directory is not empty and not a deployment — it holds files that are not this plugin's. Point create_deployment at an empty or non-existent directory.");
	}
	await mkdir(dir, { recursive: true });
	const now = new Date().toISOString();
	const snapshot$1 = {
		created_at: now,
		created_with: "aishell-deploy",
		server_version: SERVER_VERSION,
		status: {
			cost_written: false,
			applied: false,
			destroyed: false,
			last_operation: "create_deployment",
			last_operation_at: now
		}
	};
	await writeFile(join(dir, DEPLOYMENT_STATE_FILE), JSON.stringify(snapshot$1, null, 2));
	return snapshot$1;
}
/** Update the status snapshot (called by other modules after state changes). */
async function updateSnapshot(dir, patch) {
	const snap = await readSnapshot(dir) ?? emptySnapshot();
	snap.status = {
		...snap.status,
		...patch,
		last_operation_at: new Date().toISOString()
	};
	await writeFile(join(dir, DEPLOYMENT_STATE_FILE), JSON.stringify(snap, null, 2));
}
/**
* A snapshot for a directory that is not a deployment workspace yet.
*
* `updateSnapshot` creates one rather than throwing when the file is absent: a
* tool that records a fact the gates later rely on must be able to record it,
* and a user who pointed at a directory instead of running `create_deployment`
* should not silently lose the record. `ensureDeployment` remains the path that
* REFUSES a non-empty directory, which is the check that protects user data;
* this one only fills in state.
*
* @returns a snapshot with every status field unset.
*/
function emptySnapshot() {
	const now = new Date().toISOString();
	return {
		created_at: now,
		created_with: "aishell-deploy",
		server_version: SERVER_VERSION,
		status: {
			cost_written: false,
			applied: false,
			destroyed: false,
			last_operation: "update_snapshot",
			last_operation_at: now
		}
	};
}
/**
* Backfill the account field in .deployment.json if it's empty and the
* server is now authenticated, so a workspace created before the first
* sign-in still ends up naming the account it belongs to.
*
* Called by runTerraform after resolveTerraformEnv succeeds. The account
* identity was resolved at auth time (GET /v3/projects → domain_id + name)
* and stored alongside the credentials; runTerraform reads it via
* loadAccount() — no IAM re-query here. This is a stateless write: the
* account is only backfilled once (idempotent — already-filled is a no-op).
*
* This is intentionally a no-op when:
*   - the deployment has no .deployment.json (not a deployment dir)
*   - account is already filled (idempotent)
*   - loadAccount returns null (not authenticated, or payload predates
*     IAM verification wiring)
*/
async function backfillAccount(dir, account) {
	let snap;
	try {
		const raw = await readFile(join(dir, DEPLOYMENT_STATE_FILE), "utf8");
		snap = JSON.parse(raw);
	} catch {
		return;
	}
	if (snap.account) return;
	snap.account = account;
	await writeFile(join(dir, DEPLOYMENT_STATE_FILE), JSON.stringify(snap, null, 2));
}
/**
* Count the resources this deployment manages, by asking terraform.
*
* ## Why not read `terraform.tfstate`
*
* A deployment may configure a backend (`backend "obs"`, `backend "s3"`), in
* which case terraform writes state to the bucket and leaves no
* `terraform.tfstate` in the workspace. Reading that file as a proxy for "does
* this deployment own anything" then answers 0 for a deployment that owns
* everything — and both callers of this function act on the answer:
* `terraform_destroy` refuses ("nothing to destroy"), and `delete_deployment`
* proceeds to delete the workspace while the cloud resources stay up and
* unmanaged.
*
* So the count is asked of the backend that is actually configured. The
* subprocess is injected rather than imported: this module is the snapshot
* store, and reaching into the terraform runner would make the import graph
* cyclic — the runner already reads this module to backfill the account.
*
* @param dir - the deployment workspace directory.
* @param listState - runs `terraform state list` and returns its stdout and
*   exit code; injected so this module stays testable without a binary.
* @returns how many resources the configured backend holds.
*/
async function stateRecordedResourceCount(dir, listState) {
	const listed = await listState(dir, ["state", "list"]);
	if (listed.exitCode === 0) return listed.stdout.split("\n").filter((line) => line.trim() !== "").length;
	return localStateResourceCount(dir);
}
/**
* Resources recorded in a local `terraform.tfstate`.
*
* Only consulted when `terraform state list` cannot run. Counts top-level
* entries, which is what a local state file holds: modules contribute one entry
* per module, not one per resource.
*
* @param dir - the deployment workspace directory.
* @returns the count, or 0 when there is no local state file.
*/
async function localStateResourceCount(dir) {
	try {
		const raw = await readFile(join(dir, "terraform.tfstate"), "utf8");
		const state = JSON.parse(raw);
		return state.resources?.length ?? 0;
	} catch {
		return 0;
	}
}
/**
* Forget what was planned and previewed, after the run those records authorised.
*
* ## Why this is not housekeeping
*
* A saved plan is a one-shot artifact. terraform refuses to apply the same plan
* file twice — "the given plan file can no longer be applied because the state
* was changed by another operation after the plan was created" (verified) —
* while every record this module keeps still matches, because a successful
* apply does not change the `.tf`. So a second `terraform_apply` would pass all
* the gates, run, and fail on terraform's own error, which names neither the
* gate nor the remedy.
*
* Clearing the records moves that case onto the gate that has the remedy: with
* no `plan_check`, `assertPlanApproved` says "call terraform_plan first", which
* is exactly what the next deployment change needs anyway.
*
* The destroy record goes with it for the same reason: a teardown previewed
* before an apply describes state that no longer exists.
*
* @param dir - the deployment workspace directory.
*/
async function clearPlanRecords(dir) {
	const snap = await readSnapshot(dir);
	if (snap === void 0) return;
	const status = { ...snap.status };
	delete status.plan_check;
	delete status.destroy_check;
	status.last_operation_at = new Date().toISOString();
	snap.status = status;
	await writeFile(join(dir, DEPLOYMENT_STATE_FILE), JSON.stringify(snap, null, 2));
}
/** Remove the deployment directory. */
async function removeDeploymentDir(dir) {
	await rm(dir, {
		recursive: true,
		force: true
	});
}

//#endregion
//#region src/credentials.ts
let source;
/**
* Bind the credential source. Called once from the plugin's `apply()`.
*
* A module-level setter carries a real hazard worth naming: it is
* process-wide, so two mounts of this plugin in one process would share the
* last-configured reader. That cannot happen under SSP — a loader row mounts
* once — and the alternative (threading a reader through 18 tool registrars)
* would touch every file for a case that does not exist.
*
* @param next - the store, and the region an operator configured if any.
*/
function configureCredentials(next) {
	source = next;
}
/** The bound source, or an error naming the wiring bug. */
function requireSource() {
	if (source === void 0) throw new Error("aishell-deploy: credential source not configured — the plugin must call configureCredentials() during activation");
	return source;
}
/**
* Read the current credentials.
*
* @returns the AK/SK pair, or `undefined` when it is incomplete.
*/
function readStoredCredentials() {
	return readStoredPair(requireSource().store);
}
/**
* The region an operator configured, when one was.
*
* Not a credential and not guessed: see {@link CredentialSource.region} for
* what reads it. A caller that needs a region for one resource takes it from
* the plan; this is only the fallback for a plan that names none, and for the
* `HW_REGION_NAME` terraform runs under.
*
* Unlike the credential read, an unbound source is not an error here. This
* answers "was a region configured", and the honest answer for a process that
* configured none is `undefined` — the same answer as an operator who left it
* unset. Raising the wiring error instead would turn a supported configuration
* (no default region) into a startup fault.
*
* @returns the configured region, or `undefined`.
*/
function configuredRegion() {
	const region = source?.region;
	return region === "" ? void 0 : region;
}
/**
* Load credentials or fail with the remedy the model can act on.
*
* The message names the condition and stops: which control opens the credential
* form is the UI's business, and a tool message naming a button would be a
* second copy of that path to keep in step.
*
* @returns the credentials in hand.
* @throws when nothing usable is stored.
*/
async function loadCredentials() {
	const found = readStoredCredentials();
	if (found === void 0) throw new Error("Not authenticated with Huawei Cloud IAM. Please authenticate, then retry.");
	return found;
}
/**
* The account identity, resolved from IAM and cached for this process.
*
* @see loadAccount for the contract.
*/
let cachedAccount;
/**
* Resolve and cache the account identity.
*
* Verification goes through the shared `verifyCredentials`, so "is this
* account" is answered by the same call the credential form uses — no second
* notion of validity.
*
* It is routed through `'global'`, which is IAM's own spelling for the
* non-regional endpoint: the question is about the credential, not about any
* one region, and a regional replica would add a region to a call that does
* not have one to give.
*
* ## Why the failure is thrown rather than folded into `undefined`
*
* The two reasons verification can fail call for opposite responses, and
* folding them into one `undefined` would send the reader to the wrong one. A
* credential IAM *rejected* is the person's to
* fix: re-authenticate. A credential IAM never saw — a timeout, DNS, a proxy —
* is nobody's mistake, and telling the person to re-authenticate sends them to
* re-enter a credential that was already correct.
*
* So the rejected case returns `undefined`, which is the "not authenticated"
* condition callers already handle, and every other failure throws with IAM's
* own words. A transient fault then surfaces as a transient fault.
*
* @returns the identity, or `undefined` when IAM rejected the credentials.
*   Also `undefined` when none are stored.
* @throws when IAM could not be reached, or answered something unusable — the
*   distinction `status === 0` and a 5xx draw from a rejection.
*/
async function loadAccount() {
	if (cachedAccount !== void 0) return cachedAccount;
	const credentials = readStoredCredentials();
	if (credentials === void 0) return void 0;
	const result = await verifyCredentials(credentials, { region: "global" });
	if (!result.ok) {
		if (result.status === 0 || result.status >= 500) throw new Error(`${result.message} The stored credentials were not rejected — retry.`);
		source?.onRejected?.();
		return void 0;
	}
	cachedAccount = {
		account_id: result.account.accountId,
		account_name: result.account.name
	};
	return cachedAccount;
}
/**
* Drop the cached identity, so the next read resolves it again.
*
* Called when the stored credentials change: the account a deployment is
* recorded under must follow the credentials in hand, not the ones this
* process started with.
*/
function forgetAccount() {
	cachedAccount = void 0;
}

//#endregion
//#region src/gates/terraform_env.ts
/**
* Resolve the terraform binary path + env for a deployment.
* Throws if no binary can be found.
*/
async function resolveTerraformEnv(deployment, extraEnv = []) {
	const binary = await resolveBinary();
	const env = {};
	await resolveTerraformrc(deployment, env);
	await resolvePluginCache(env);
	try {
		const creds = await loadCredentials();
		env["HW_ACCESS_KEY"] = creds.ak;
		env["HW_SECRET_KEY"] = creds.sk;
		if (creds.securityToken) env["HW_SECURITY_TOKEN"] = creds.securityToken;
	} catch {}
	const configured = configuredRegion();
	if (configured !== void 0 && configured !== "") env["HW_REGION_NAME"] = configured;
	for (const entry of extraEnv) {
		const eq = entry.indexOf("=");
		if (eq >= 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return {
		binary,
		env
	};
}
/**
* Binary priority: HW_TERRAFORM_PATH env > PATH > recorded path > global cache
* > deployment fallback.
*
* The recorded path sits after PATH and before the cache: it is the binary the
* user named in `terraform_install`, so it outranks an unexplored cache, but an
* environment variable set by the operator still wins over it — the same
* precedence the rest of this module gives to explicit configuration.
*/
async function resolveBinary() {
	const envPath = process.env["HW_TERRAFORM_PATH"];
	if (envPath && await fileExists(envPath)) return envPath;
	const pathBinary = await findInPath("terraform");
	if (pathBinary) return pathBinary;
	const recorded = await recordedBinaryPath();
	if (recorded !== void 0 && await fileExists(recorded)) return recorded;
	const globalBin = await findGlobalCacheBinary();
	if (globalBin) return globalBin;
	const temporaryBin = await findTemporaryCacheBinary();
	if (temporaryBin) return temporaryBin;
	throw new Error("terraform not found — call terraform_install first");
}
/**
* Record the binary path `terraform_install` was given.
*
* Without this, the path is validated, reported in the tool result, and
* forgotten — and the very next `terraform_plan` fails with "terraform not
* found", which is the least useful answer to a call that just succeeded.
*
* A failure to write is swallowed by the caller: the install itself worked, and
* losing the record only means the next call falls back to the search order.
*
* @param path - an absolute path to a terraform binary the user supplied.
*/
async function recordBinaryPath(path) {
	const record = terraformPathRecord();
	await mkdir(join(record, ".."), { recursive: true });
	await writeFile(record, path, "utf8");
}
/**
* The recorded binary path, when there is one.
*
* @returns the path, or `undefined` when nothing was recorded or it is unusable.
*/
async function recordedBinaryPath() {
	try {
		const raw = await readFile(terraformPathRecord(), "utf8");
		const trimmed = raw.trim();
		return trimmed === "" ? void 0 : trimmed;
	} catch {
		return void 0;
	}
}
/**
* Where terraform's CLI configuration comes from: deployment file > user env >
* user home > none.
*
* ## Why the deployment file is absolute
*
* The subprocess runs with `cwd` set to the deployment, and `TF_CLI_CONFIG_FILE`
* is resolved by terraform against THAT directory, not against the process that
* spawned it. A deployment given as a relative path therefore produced
* `<deployment>/<deployment>/.terraformrc`: a file that cannot exist, a warning
* on every run, and — the part that matters — a provider mirror that silently
* never applied.
*
* `resolve(deployment)` is what makes the value mean the same thing to both
* processes. The caller may hand this module a relative path; nothing
* downstream can.
*
* @param deployment - the deployment directory, relative or absolute.
* @param env - the subprocess env being assembled.
*/
async function resolveTerraformrc(deployment, env) {
	if (deployment !== void 0) {
		const depRc = join(resolve(deployment), ".terraformrc");
		if (await fileExists(depRc)) {
			env["TF_CLI_CONFIG_FILE"] = depRc;
			return;
		}
	}
	const fromEnv = process.env["TF_CLI_CONFIG_FILE"];
	if (fromEnv !== void 0 && fromEnv !== "") {
		env["TF_CLI_CONFIG_FILE"] = resolve(fromEnv);
		return;
	}
	const homeRc = join(homedir(), ".terraformrc");
	if (await fileExists(homeRc)) return;
}
/** TF_PLUGIN_CACHE_DIR — global cache when HOME is writable. */
async function resolvePluginCache(env) {
	if (process.env["TF_PLUGIN_CACHE_DIR"]) return;
	const pluginDir = terraformPluginDir();
	try {
		await mkdir(pluginDir, { recursive: true });
		env["TF_PLUGIN_CACHE_DIR"] = pluginDir;
	} catch {}
}
/**
* Find terraform in PATH by running `terraform version`.
*
* This is the only reliable probe. `which`/`where` confirm a file exists on
* PATH, not that it is a working terraform binary: a same-named empty file, a
* corrupt download and an architecture mismatch all pass those and fail this.
* `which` has portability problems of its own too — Alpine lacks it by default,
* busybox's behaves differently, and Windows `where` emits several lines.
* `terraform version` succeeding means the binary genuinely runs.
*
* The extra spawn is negligible: each terraform tool call already spawns a
* subprocess that runs for seconds-to-minutes (init/plan/apply); a
* `terraform version` probe takes tens of milliseconds.
*/
async function findInPath(_name) {
	return new Promise((resolve$1) => {
		const child = spawn("terraform", ["version"], { stdio: [
			"ignore",
			"pipe",
			"pipe"
		] });
		child.on("error", () => resolve$1(null));
		child.on("close", (code) => resolve$1(code === 0 ? "terraform" : null));
	});
}
/** Find a cached binary in `<SSP_DATA_DIR>/terraform/bin` (terraform-<ver>). */
/**
* Find a binary downloaded into the temporary cache.
*
* This is where `terraform_install` puts one when the host's data directory is
* read-only — a container with a read-only home, a sandboxed runner. The
* search order has to know about it or the install would report success and
* every later call would report no terraform.
*
* @returns the binary's path, or `null` when there is none.
*/
async function findTemporaryCacheBinary() {
	try {
		const { readdir: readdir$1 } = await import("node:fs/promises");
		const dir = join(tmpdir(), "aishell-terraform");
		const entries = await readdir$1(dir);
		const versioned = entries.filter((entry) => entry.startsWith("terraform-"));
		if (versioned.length > 0) {
			versioned.sort().reverse();
			const path = join(dir, versioned[0]);
			if (await fileExists(path)) return path;
		}
		const plain = join(dir, "terraform");
		if (await fileExists(plain)) return plain;
		return null;
	} catch {
		return null;
	}
}
async function findGlobalCacheBinary() {
	try {
		const { readdir: readdir$1 } = await import("node:fs/promises");
		const binDir = terraformBinDir();
		const entries = await readdir$1(binDir);
		const versioned = entries.filter((e) => e.startsWith("terraform-"));
		if (versioned.length > 0) {
			versioned.sort().reverse();
			const path = join(binDir, versioned[0]);
			if (await fileExists(path)) return path;
		}
		const plain = join(binDir, "terraform");
		if (await fileExists(plain)) return plain;
		return null;
	} catch {
		return null;
	}
}
async function fileExists(path) {
	try {
		const info = await stat(path);
		return info.isFile();
	} catch {
		return false;
	}
}

//#endregion
//#region src/terraform-run.ts
/**
* Refuse a cloud-mutating `terraform apply` in read-only mode, at the funnel.
*
* The tool-level gate in `guard` names `terraform_apply` explicitly, which
* covers today's call sites. This check covers tomorrow's: every terraform
* invocation in this module goes through `runTerraform`, so deciding here
* means a future call site cannot introduce a mutation that the read-only
* switch silently fails to see.
*
* The subject is the `apply` subcommand specifically. `terraform_apply` runs
* `apply -auto-approve`; `terraform_refresh` runs
* `apply -refresh-only -auto-approve`, which reconciles local state against
* the cloud and changes nothing in the account — the same "reads are fine"
* rule the HTTP gate applies to GET. Testing for `-refresh-only` rather than
* allowing a fixed set of argument vectors keeps that distinction exact: drop
* the flag from the refresh path and this refuses it, which is precisely the
* edit that would otherwise turn a read into a write unnoticed.
*
* @param args - argv passed to the terraform binary.
* @returns a refusal message, or `undefined` to proceed.
*/
function denyTerraformMutation(args) {
	if (writesAllowed(currentSession())) return void 0;
	const subcommand = args[0];
	if (subcommand !== "apply" && subcommand !== "destroy") return void 0;
	if (args.includes("-refresh-only")) return void 0;
	return `Refused: \`terraform ${subcommand}\` changes HuaweiCloud resources, and this session is in read-only mode. Ask the user to switch the session to read-write mode. Read-only alternatives: terraform_plan, terraform_state, terraform_refresh.`;
}
/** Max stdout/stderr size per subprocess — 50MB. Prevents OOM on huge plans. */
const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
/** Default timeout for terraform commands (30 min — apply can be long). */
const TERRAFORM_TIMEOUT_MS = 30 * 60 * 1e3;
async function runTerraform(cwd, args, extraEnv = []) {
	const refusal = denyTerraformMutation(args);
	if (refusal !== void 0) throw new Error(refusal);
	const { binary, env } = await resolveTerraformEnv(cwd, extraEnv);
	if (env["HW_ACCESS_KEY"]) {
		const account = await loadAccount().catch(() => void 0);
		if (account) await backfillAccount(cwd, {
			name: account.account_name,
			account_id: account.account_id
		}).catch(() => {});
	}
	return new Promise((resolve$1) => {
		const child = spawn(binary, args, {
			cwd,
			env: {
				...process.env,
				...env
			},
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			]
		});
		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let stderrTruncated = false;
		/** Why this process was killed by this module, when it was. */
		let killedBy = "";
		child.stdout.on("data", (d) => {
			if (!stdoutTruncated && stdout.length + d.length > MAX_OUTPUT_BYTES) {
				stdout += d.toString().slice(0, MAX_OUTPUT_BYTES - stdout.length);
				stdoutTruncated = true;
				killedBy = `output reached ${MAX_OUTPUT_BYTES} bytes`;
				child.kill("SIGTERM");
			} else if (!stdoutTruncated) stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			if (!stderrTruncated && stderr.length + d.length > MAX_OUTPUT_BYTES) {
				stderr += d.toString().slice(0, MAX_OUTPUT_BYTES - stderr.length);
				stderrTruncated = true;
			} else if (!stderrTruncated) stderr += d.toString();
		});
		const timer = setTimeout(() => {
			killedBy = `the ${TERRAFORM_TIMEOUT_MS / 6e4} minute timeout elapsed`;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5e3);
		}, TERRAFORM_TIMEOUT_MS);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const killed = signal !== null;
			resolve$1({
				exitCode: code ?? (killed ? -1 : 0),
				stdout,
				stderr: killed && stderr === "" ? `terraform was terminated by ${signal}${killedBy === "" ? "" : `: ${killedBy}`}` : stderr,
				stdoutTruncated,
				stderrTruncated
			});
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			resolve$1({
				exitCode: -1,
				stdout,
				stderr: err.message,
				stdoutTruncated,
				stderrTruncated
			});
		});
	});
}

//#endregion
//#region src/tools/deployment.ts
/**
* create_deployment + delete_deployment.
*
* create: create or reuse a deployment workspace directory, writing
* .deployment.json (state snapshot). If the dir exists and is a deployment,
* return existing info + status. If it exists but is non-empty and not a
* deployment, refuse.
*
* delete: refuse if the deployment still has live cloud resources (checks
* the configured terraform backend); if clean, remove the directory.
*/
function registerDeploymentTools(registrar) {
	registrar.registerTool("create_deployment", {
		title: "Create deployment",
		description: "Create or reuse a deployment workspace directory. The only file it writes is .deployment.json, the state snapshot the gates later read — no .tf, no plan. If the directory already holds a deployment, it returns that snapshot instead of touching it. If the directory is non-empty and is not a deployment, it refuses rather than writing into someone else's files.",
		annotations: LOCAL_WRITE,
		inputSchema: z.object({ deployment: deploymentParam })
	}, guard(async (args) => handleCreate(args.deployment)));
	registrar.registerTool("delete_deployment", {
		title: "Delete deployment",
		description: "Delete a deployment workspace directory. Refuses if the deployment still manages cloud resources — asks the configured terraform backend; if there are none, removes the directory. Deleting the workspace does not delete the resources.",
		annotations: LOCAL_DESTRUCTIVE,
		inputSchema: z.object({ deployment: deploymentParam })
	}, guard(async (args) => handleDelete(args.deployment)));
}
async function handleCreate(dir) {
	if (await isDeploymentDir(dir)) {
		const statePath = `${dir}/${DEPLOYMENT_STATE_FILE}`;
		try {
			const raw = await readFile(statePath, "utf8");
			const snapshot$1 = JSON.parse(raw);
			return okJson({
				deployment: dir,
				status: "existing",
				snapshot: snapshot$1
			});
		} catch {
			return fail(`failed to read ${statePath}`);
		}
	}
	try {
		const snapshot$1 = await ensureDeployment(dir);
		return okJson({
			deployment: dir,
			status: "created",
			snapshot: snapshot$1
		});
	} catch (err) {
		return fail(`create_deployment failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
async function handleDelete(dir) {
	if (!await isDeploymentDir(dir)) return fail("not a deployment directory (no .deployment.json)");
	const recordedCount = await stateRecordedResourceCount(dir, runTerraform);
	if (recordedCount > 0) return fail(`deployment has ${recordedCount} resources recorded in tfstate — run terraform_destroy first`);
	try {
		await removeDeploymentDir(dir);
		return okJson({
			deployment: dir,
			status: "deleted"
		});
	} catch (err) {
		return fail(`delete_deployment failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

//#endregion
//#region src/auth-signer.ts
/**
* Sign a HuaweiCloud API request. Mutates headers in place to add
* Authorization, X-Sdk-Date, and (if STS) X-Security-Token.
*
* @see https://support.huaweicloud.com/api-iam/iam_30_0001.html
*/
function signRequest(params) {
	const { method, url, headers, body, ak, sk } = params;
	const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
	const sdkDate = timestamp.replace(/[-:]/g, "");
	headers["X-Sdk-Date"] = sdkDate;
	const bodyHash = sha256Hex(body);
	const headerEntries = Object.entries(headers).map(([k, v]) => [k.toLowerCase().trim(), v.trim()]).sort(([a], [b]) => a.localeCompare(b));
	const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v}\n`).join("");
	const signedHeaders = headerEntries.map(([k]) => k).join(";");
	const trimmed = url.pathname.replace(/^\/+|\/+$/g, "");
	const canonicalUri = trimmed === "" ? "/" : "/" + trimmed.split("/").map(encodeRfc3986).join("/") + "/";
	const canonicalQueryString = canonicalQuery(url.searchParams);
	const canonicalRequest = [
		method.toUpperCase(),
		canonicalUri,
		canonicalQueryString,
		canonicalHeaders,
		signedHeaders,
		bodyHash
	].join("\n");
	const stringToSign = [
		"SDK-HMAC-SHA256",
		sdkDate,
		sha256Hex(canonicalRequest)
	].join("\n");
	const signature = createHmac("sha256", sk).update(stringToSign).digest("hex");
	const auth = [
		`SDK-HMAC-SHA256 Access=${ak}`,
		`SignedHeaders=${signedHeaders}`,
		`Signature=${signature}`
	].join(", ");
	headers["Authorization"] = auth;
	if (params.securityToken) headers["X-Security-Token"] = params.securityToken;
	return {
		method,
		url,
		headers,
		body
	};
}
/** SHA-256 hex digest of a string. */
function sha256Hex(s) {
	return createHash("sha256").update(s, "utf8").digest("hex");
}
/** Canonical query string: keys sorted, RFC 3986 encoded, key=value joined by &. */
function canonicalQuery(params) {
	const pairs = [];
	for (const [k, v] of params.entries()) pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
	pairs.sort(([a], [b]) => a.localeCompare(b));
	return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}
function encodeRfc3986(s) {
	return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

//#endregion
//#region src/auth-obs-signer.ts
/**
* Sub-resources that participate in CanonicalizedResource.
*
* Only query params in this whitelist enter the signature; all others are
* ignored by the OBS server's canonical-resource construction. This is NOT
* optional — including a non-whitelisted param would mismatch the service's
* own StringToSign and produce 403 SignatureDoesNotMatch.
*
* The names come from esdk-obs-nodejs `utils.js` (the
* `allowedResourceParameterNames` array) with one deliberate departure: every
* entry here is lowercase, because {@link canonicalizedResource} lowercases the
* param before testing it. The SDK's list spells one entry `requestPayment`,
* and copying that spelling would put a member in this set that no lookup can
* ever reach — the lookup always asks with a lowercased key, so `requestPayment`
* would sit beside `requestpayment` and never be consulted. The SDK's list also
* names `requestpayment` and `position` twice each; they appear once here,
* which is all a set can hold.
*/
const ALLOWED_RESOURCE_PARAMETER_NAMES = new Set([
	"acl",
	"backtosource",
	"policy",
	"torrent",
	"logging",
	"location",
	"storageinfo",
	"quota",
	"storageclass",
	"storagepolicy",
	"requestpayment",
	"versions",
	"versioning",
	"versionid",
	"uploads",
	"uploadid",
	"partnumber",
	"website",
	"notification",
	"replication",
	"lifecycle",
	"deletebucket",
	"delete",
	"cors",
	"restore",
	"tagging",
	"append",
	"position",
	"response-content-type",
	"response-content-language",
	"response-expires",
	"response-cache-control",
	"response-content-disposition",
	"response-content-encoding",
	"x-image-process",
	"x-oss-process",
	"x-image-save-object",
	"x-image-save-bucket",
	"encryption",
	"directcoldaccess",
	"rename",
	"name",
	"metadata",
	"modify",
	"attname",
	"truncate",
	"x-obs-security-token",
	"x-workflow-prefix",
	"x-workflow-start",
	"x-workflow-limit",
	"x-workflow-template-name",
	"x-workflow-graph-name",
	"x-workflow-execution-state",
	"x-workflow-execution-type",
	"x-workflow-next-marker",
	"obsworkflowtriggerpolicy",
	"obsbucketalias",
	"obsalias",
	"publicaccessblock",
	"bucketstatus",
	"policystatus",
	"customdomain",
	"inventory",
	"object-lock",
	"retention",
	"mirrorbacktosource",
	"obscompresspolicy",
	"length"
]);
/** Header prefix for OBS custom headers (x-obs-). */
const HEADER_PREFIX = "x-obs-";
/** Header prefix for OBS user-metadata headers (x-obs-meta-). Values are trimmed. */
const HEADER_META_PREFIX = "x-obs-meta-";
/**
* Sign a HuaweiCloud OBS API request. Mutates `params.headers` to add:
*   - `Date` (RFC 1123 GMT) — if not already set by the caller
*   - `x-obs-security-token` — if `securityToken` is provided
*   - `Authorization` — `OBS <AK>:<base64 signature>`
*
* The caller must set Content-Type and Content-MD5 (when applicable) BEFORE
* calling this — they participate in the signature.
*
* @see https://support.huaweicloud.com/api-obs/obs_04_0010.html
*/
function signObsRequest(params) {
	const { method, url, headers, ak, sk } = params;
	if (params.securityToken) headers["x-obs-security-token"] = params.securityToken;
	if (!headers["Date"]) headers["Date"] = new Date().toUTCString();
	let stringToSign = method.toUpperCase() + "\n";
	const md5 = findHeader(headers, "content-md5");
	const contentType = findHeader(headers, "content-type");
	const date = findHeader(headers, "date");
	stringToSign += (md5 ?? "") + "\n";
	stringToSign += (contentType ?? "") + "\n";
	stringToSign += (date ?? "") + "\n";
	const obsHeaders = [];
	for (const [key, value] of Object.entries(headers)) {
		const lowerKey = key.toLowerCase();
		if (lowerKey.startsWith(HEADER_PREFIX)) {
			const isMeta = lowerKey.startsWith(HEADER_META_PREFIX);
			obsHeaders.push({
				key: lowerKey,
				value: isMeta ? value.trim() : value
			});
		}
	}
	obsHeaders.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
	for (const h of obsHeaders) stringToSign += h.key + ":" + h.value + "\n";
	stringToSign += canonicalizedResource(url);
	const signature = createHmac("sha1", sk).update(stringToSign, "utf8").digest("base64");
	headers["Authorization"] = "OBS " + ak + ":" + signature;
}
/**
* Case-insensitive header lookup. HTTP headers are case-insensitive (RFC 7230);
* our http.ts uses canonical case but callers via openapi_request may not.
*/
function findHeader(headers, name$1) {
	const lower = name$1.toLowerCase();
	for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
	return void 0;
}
/**
* CanonicalizedResource: bucket/object path + whitelisted sub-resources.
*
* OBS supports two addressing styles:
*   - Virtual-hosted:  https://<bucket>.obs.<region>.myhuaweicloud.com/<object>
*                      → host carries the bucket name; pathname is /<object>
*   - Path-style:      https://obs.<region>.myhuaweicloud.com/<bucket>/<object>
*                      → pathname carries the bucket name
*
* The canonical resource must ALWAYS be `/<bucket>/<object>` regardless of
* addressing style — the OBS server extracts the bucket from host (virtual-
* hosted) or path (path-style) when verifying. For virtual-hosted style we
* must pull the bucket out of the host and prepend it to the pathname,
* because url.pathname alone would be `/<object>` (missing the bucket).
*
* Global endpoints (no bucket in host, e.g. ListAllMyBuckets): canonical
* resource is just `/` + sub-resources.
*
* Sub-resources: query params whose key is in ALLOWED_RESOURCE_PARAMETER_NAMES
* (case-insensitive), sorted by key, joined as `key=value` with `&`. If a
* param has no value, it's just `key`. Prefixed with `?` when non-empty.
* Non-whitelisted query params do NOT enter the canonical resource.
*/
function canonicalizedResource(url) {
	let path = url.pathname || "/";
	const host = url.host;
	const obsIdx = host.indexOf(".obs.");
	if (obsIdx > 0) {
		const bucket = host.slice(0, obsIdx);
		path = "/" + bucket + (path === "/" ? "/" : path);
	}
	const subResources = [];
	for (const [key, value] of url.searchParams.entries()) if (ALLOWED_RESOURCE_PARAMETER_NAMES.has(key.toLowerCase())) subResources.push({
		key,
		value: value || null
	});
	if (subResources.length > 0) {
		subResources.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
		const parts = subResources.map((s) => s.value === null ? s.key : s.key + "=" + s.value);
		path += "?" + parts.join("&");
	}
	return path;
}

//#endregion
//#region src/auth-http.ts
/**
* Whether a host targets OBS (Object Storage Service).
*
* OBS endpoints take two forms:
*   - Global:  obs.<region>.myhuaweicloud.com
*   - Bucket:  <bucket>.obs.<region>.myhuaweicloud.com  (virtual-hosted style)
*
* The rule `startsWith("obs.") || includes(".obs.")` matches both and does not
* match other services (ecs/rds/bss/iam never contain ".obs.").
*/
function isObsHost(host) {
	return host.startsWith("obs.") || host.includes(".obs.");
}
/**
* The only domains this client will sign a request for.
*
* ## Why this is a allowlist and not a warning
*
* `openapi_request` takes a URL straight from the model, and every request
* through it carries an `Authorization` header containing the account's access
* key id. Without this check, a URL naming any host at all sends that header
* there — a typo, a hallucinated endpoint, or a prompt-injected instruction is
* enough to hand the AK to a third party. The same absence of a check lets the
* request reach anything the process can reach: a loopback service, a cloud
* metadata endpoint, an internal address.
*
* So the domain is checked here, at the one funnel every signed call passes
* through, rather than being trusted to each caller. A caller that could opt
* out would be the way this gets bypassed.
*
* `myhuaweicloud.com` is the public-cloud API domain; `.myhuaweicloud.com`
* (with the leading dot) is what makes it match a subdomain only, so
* `evilmyhuaweicloud.com` does not pass. The corporate/HCS domains are not
* listed because no endpoint this plugin knows serves from them.
*/
const ALLOWED_DOMAINS = [".myhuaweicloud.com"];
/**
* Whether a URL may be signed for.
*
* The scheme is checked as strictly as the host. An `http://` URL would put the
* access key on the wire in cleartext, and HMAC signing offers no protection
* when the signature itself travels unprotected alongside the key id it was
* derived from.
*
* @param url - the request URL.
* @returns a message naming the refusal, or `undefined` to proceed.
*/
function denyUnsignedTarget(url) {
	if (url.protocol !== "https:") return `Refused: ${url.protocol}//${url.host} is not https, so the request would put the access key on the wire in cleartext. HuaweiCloud API endpoints are all https.`;
	const host = url.hostname.toLowerCase();
	const allowed = ALLOWED_DOMAINS.some((domain) => host.endsWith(domain) && host.length > domain.length);
	if (!allowed) return `Refused: ${url.host} is not a HuaweiCloud endpoint. This client signs requests with the account's access key, so it will only send them to ${ALLOWED_DOMAINS.join(", ")}. Check the URL; if the endpoint is on another HuaweiCloud domain, that domain has to be added to this allowlist.`;
	return void 0;
}
/**
* How much of a response body is kept.
*
* The 30-second timeout bounds how long an API may take, not how much it may
* return: a listing endpoint answers a very large document quickly, and
* `openapi_request` hands its result straight to the model. Unbounded, one
* `GET` of an account's whole inventory could fill the conversation with data
* nobody asked to read.
*
* 4 MB is well above every response this plugin's own tools consume — a
* catalogue page is a few hundred KB — and well below what would crowd out a
* conversation. When a body is cut, `truncated` says so, so the caller reports
* a partial answer rather than presenting one as complete.
*/
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/**
* Send a signed HTTP request to a HuaweiCloud API endpoint.
*
* The request is signed with SDK-HMAC-SHA256 (signer.ts). Host header is set
* automatically; caller-provided headers are merged on top.
*
* @param creds optional explicit credentials. Omit to read the plugin store
*        (the normal path).
* @throws if not authenticated (call auth first) — only when `creds` is
*         omitted and no credentials are stored.
* @throws if read-only mode is in effect and the request is not a permitted
*         read. The gate is unconditional — see permission/gate.ts.
*/
async function signedHttp(method, url, body, extraHeaders = {}, creds) {
	const refusal = denyHttp(method, url);
	if (refusal !== void 0) throw new PermissionRefusalError(refusal);
	const untrusted = denyUnsignedTarget(url);
	if (untrusted !== void 0) throw new PermissionRefusalError(untrusted);
	const resolved = creds ?? await loadCredentials();
	const isObs = isObsHost(url.host);
	const headers = {
		Host: url.host,
		...isObs ? {} : { "Content-Type": "application/json" },
		...extraHeaders
	};
	if (isObs) signObsRequest({
		method,
		url,
		headers,
		body,
		ak: resolved.ak,
		sk: resolved.sk,
		securityToken: resolved.securityToken
	});
	else signRequest({
		method,
		url,
		headers,
		body,
		ak: resolved.ak,
		sk: resolved.sk,
		securityToken: resolved.securityToken
	});
	const init = {
		method,
		headers
	};
	if (body) init.body = body;
	init.signal = AbortSignal.timeout(3e4);
	const r = await fetch(url, init);
	const respHeaders = {};
	r.headers.forEach((v, k) => {
		respHeaders[k] = v;
	});
	const { body: received, truncated } = await readCapped(r);
	return {
		status: r.status,
		headers: respHeaders,
		body: received,
		...truncated ? { truncated: true } : {}
	};
}
/**
* Read a response body, stopping at {@link MAX_RESPONSE_BYTES}.
*
* Streamed rather than `response.text()`, so the cap stops the read instead of
* being applied to a string that has already cost the memory it was meant to
* save. Exported because it IS the policy and should be testable on its own —
* a test that re-implemented this loop would verify a copy.
*
* @param response - the response to drain.
* @returns the body kept, and whether it was cut.
*/
async function readCapped(response) {
	const decoder = new TextDecoder();
	let received = "";
	let truncated = false;
	if (response.body !== null) {
		for await (const chunk of response.body) {
			const text = decoder.decode(chunk, { stream: true });
			if (received.length + text.length >= MAX_RESPONSE_BYTES) {
				received += text.slice(0, MAX_RESPONSE_BYTES - received.length);
				truncated = true;
				await response.body.cancel().catch(() => {});
				break;
			}
			received += text;
		}
		if (!truncated) received += decoder.decode();
	}
	return {
		body: received,
		truncated
	};
}

//#endregion
//#region src/hcl.ts
/**
* The HCL parser, loaded through `createRequire`.
*
* `hcl2-parser` ships CommonJS with a hand-written `declare module` that
* exports no types, so an ESM `import` would be a type error at the binding
* and `any` at every call. Requiring it explicitly puts the untyped boundary
* in one place, behind {@link parseHcl}, instead of spreading it to callers.
*/
const hclRequire = vendorRequire;
/**
* Names that look like references but are not resources.
*
* HCL spells several different things with the same `a.b` shape: a variable
* (`var.region`), a local (`local.prefix`), a data source (`data.x.y`), a
* module output (`module.x.y`), and a few meta-arguments. Treating them as
* resources would draw edges to boxes that will never exist, so they are
* excluded by their leading keyword.
*/
const NON_RESOURCE_ROOTS = new Set([
	"var",
	"local",
	"data",
	"module",
	"each",
	"count",
	"path",
	"terraform",
	"self"
]);
/**
* A reference written in a body, e.g. `${huaweicloud_vpc.prod.id}`.
*
* ## Why the identifier class is Unicode, not ASCII
*
* HCL identifiers admit any letter, and this provider's users write Chinese
* labels constantly — `resource "huaweicloud_vpc" "生产网络"`. Matching only
* `[a-zA-Z_]` silently missed every such reference, so a subnet written as
* `vpc_id = huaweicloud_vpc.生产网络.id` was drawn at the root, outside the VPC
* it belongs to. Verified: the block parsed, the reference did not.
*
* `\p{L}` is the letter category of any script, and `\p{N}` joins it inside the
* body of a name because HCL allows digits there. The `u` flag is what makes
* `\p{...}` meaningful.
*/
const IDENTIFIER = String.raw`[\p{L}_][\p{L}\p{N}_-]*`;
const REFERENCE_RE = new RegExp(String.raw`\$\{\s*(${IDENTIFIER})\.(${IDENTIFIER})(?:\.[\p{L}\p{N}_.-]*)?\s*\}`, "gu");
/**
* Pull every resource block out of one configuration file.
*
* Two syntaxes, both of which terraform reads:
*
*   - **HCL** (`.tf`) — parsed by the Go grammar.
*   - **JSON** (`.tf.json`) — the same configuration in JSON form, which
*     terraform validates and plans identically (verified: a `.tf.json` with a
*     resource and a `.tf` with the provider block plan together).
*
* The JSON form uses the same shape the HCL parser produces, which is why one
* extractor handles both: a resource is `{resource: {<type>: {<name>: <body>}}}`
* with the body possibly wrapped in an array.
*
* Both syntaxes must be read, because terraform treats them as the same
* configuration: it validates and plans a `.tf.json` identically, so a
* deployment written that way is a design like any other and has to reach the
* same readers. A reader that accepted only HCL would answer "nothing declared"
* about a file terraform has just planned successfully.
*
* @param source - the text of one `.tf` or `.tf.json` file.
* @returns the resource blocks it declares, in file order.
* @throws when the text is not parseable, with a message about the
*   configuration's syntax rather than about a byte offset in a string.
*/
function parseResources(source$1) {
	return resourcesOf(parseHcl(source$1));
}
/**
* Pull every resource block out of JSON configuration text.
*
* Separate from {@link parseResources} because the failure mode differs: JSON
* says where it broke, and a reader fixing it needs the file and the offset,
* which the HCL parser cannot give.
*
* @param source - the text of one `.tf.json` file.
* @returns the resource blocks it declares.
* @throws when the text is not valid JSON.
*/
function parseJsonResources(source$1) {
	let parsed;
	try {
		parsed = JSON.parse(source$1);
	} catch (error) {
		throw new Error(`the configuration is not valid JSON (${error instanceof Error ? error.message : String(error)}).`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the configuration is not a JSON object, so it declares no resources.");
	return resourcesOf(parsed);
}
/**
* The resource blocks of a parsed configuration tree, in either syntax.
*
* @param tree - the top-level block map.
* @returns the blocks.
*/
function resourcesOf(tree) {
	const blocks = [];
	const resource = tree.resource;
	if (resource !== null && typeof resource === "object") for (const [type, byName] of Object.entries(resource)) {
		if (byName === null || typeof byName !== "object") continue;
		for (const [name$1, bodies] of Object.entries(byName)) {
			const body = Array.isArray(bodies) ? bodies[0] : bodies;
			if (body === null || typeof body !== "object") continue;
			blocks.push({
				type,
				name: name$1,
				body
			});
		}
	}
	return blocks;
}
/**
* Call the HCL parser, turning its failure mode into a message about the file.
*
* The parser returns `[tree, error]`. On success `tree` is the single top-level
* object and `error` is `null`; on failure `tree` is `null` and `error` is an
* object — an EMPTY one for every syntax error tried (unclosed brace, stray
* semicolon, dangling operator), so it carries nothing worth reporting.
*
* What that means for the message: a null tree is a syntax error, and the
* parser cannot say where. Saying so plainly is more useful than passing on an
* empty object or a byte offset that points into a string with no filename.
*
* @param source - HCL text.
* @returns the top-level block map.
*/
function parseHcl(source$1) {
	const parser = hclRequire("hcl2-parser");
	let parsed;
	try {
		parsed = parser.parseToObject(source$1);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`the configuration could not be parsed (${detail.trim()}).`);
	}
	const [tree] = parsed;
	if (tree === null || typeof tree !== "object" || Array.isArray(tree)) throw new Error("the configuration is not valid HCL. Check the braces, the quoting and any trailing operators, then try again — nothing was derived from a file that does not parse.");
	return tree;
}
/**
* Every reference one body makes to another resource.
*
* @param body - one resource block's body.
* @returns referenced `type.name` addresses, deduplicated, in first-seen order.
*/
function referencesOf(body) {
	const seen = new Set();
	for (const text of stringsIn(body)) for (const address of addressesIn(text)) seen.add(address);
	return [...seen];
}
/**
* The first `type.name` written in a string, if any.
*
* @param text - one attribute value.
* @returns the referenced address, or `undefined`.
*/
function firstReference(text) {
	return addressesIn(text)[0];
}
/**
* Every `type.name` address written in one string.
*
* The regex is stateful (`/g`), so `matchAll` is used rather than `exec`: it
* iterates without leaving `lastIndex` set for the next caller.
*
* @param text - one attribute value.
* @returns the addresses, in order of appearance.
*/
function addressesIn(text) {
	const addresses = [];
	for (const match of text.matchAll(REFERENCE_RE)) {
		const [, type, name$1] = match;
		if (type === void 0 || name$1 === void 0) continue;
		if (NON_RESOURCE_ROOTS.has(type)) continue;
		addresses.push(`${type}.${name$1}`);
	}
	return addresses;
}
/**
* The value of one body attribute, if it is a plain string.
*
* Only plain strings are returned. An expression (`${...}`, `var.x`,
* `local.y`) has no value this module can know — terraform has not run — so it
* is reported as `undefined` rather than rendered as the expression text, which
* a reader would mistake for the deployed value.
*
* @param body - one resource block's body.
* @param key - the attribute name.
* @returns the literal value, or `undefined`.
*/
function literalOf(body, key) {
	const raw = body[key];
	if (typeof raw === "string" && !raw.includes("${") && raw !== "") return raw;
	return void 0;
}
/**
* Every string contained anywhere in a value, including nested collections.
*
* @param value - any parsed body value.
* @returns the strings it contains, in traversal order.
*/
function stringsIn(value) {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(stringsIn);
	if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsIn);
	return [];
}
/**
* Every resource block a directory's `.tf` files declare, including its modules.
*
* ## What counts as this deployment's configuration
*
* A `.tf` file directly in the workspace, and any file under a **local module
* directory** that the configuration calls. Nothing else.
*
* That boundary is not a guess: terraform records its own resolution in
* `<dir>/.terraform/modules/modules.json`, which names each module's `Source`
* and the `Dir` it was unpacked into. A local module (`source = "./modules/net"`)
* unpacks to a directory that is part of the workspace — editing it changes the
* plan, verified — so its resources belong to the design. A remote module
* unpacks under `.terraform/modules/`, which is where terraform keeps
* downloaded artifacts, and its content is a dependency rather than part of
* what this deployment wrote.
*
* Reading only `modules.json`'s local entries also settles the case a recursive
* directory walk gets wrong: a `modules/` folder holding something nothing
* references is not part of the configuration, and neither is a vendored copy
* of an unrelated module.
*
* ## Why all callers share it
*
* The design tool, the design gate, the spec check, the configuration digest and
* the plaintext-credential scan each ask "what does this deployment declare",
* for their own reasons. When they answer differently the disagreement is
* silent: a design gate that sees no network in a configuration whose resources
* live in a module refuses an apply that `terraform validate` has already
* passed. So the boundary is decided once, here.
*
* ## What it does NOT recurse into
*
* `.terraform/` is skipped wholesale. That is where providers, downloaded
* modules and the state live — none of it is authored configuration, and the
* digest already excludes it.
*
* @param directory - the deployment workspace directory.
* @returns every parsed block, and the files that could not be parsed.
*/
async function parseConfiguration(directory) {
	const blocks = [];
	const unparsed = [];
	for (const rel of await configurationFiles(directory)) {
		let source$1;
		try {
			source$1 = await readFile(join(directory, rel), "utf8");
		} catch {
			unparsed.push(rel);
			continue;
		}
		try {
			blocks.push(...rel.endsWith(".tf.json") ? parseJsonResources(source$1) : parseResources(source$1));
		} catch {
			unparsed.push(rel);
		}
	}
	return {
		blocks,
		unparsed
	};
}
/**
* Every `.tf` file that belongs to a deployment, as paths relative to it.
*
* Sorted, so two runs agree on order. A directory that does not exist yields an
* empty list rather than throwing: callers treat "nothing declared" as a normal
* answer, and an absent directory is the state before `create_deployment`.
*
* @param directory - the deployment workspace directory.
* @returns the relative paths, workspace files first, then local modules'.
*/
async function configurationFiles(directory) {
	let entries;
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const files = entries.filter((entry) => entry.isFile() && isConfigurationFile(entry.name)).map((entry) => entry.name);
	for (const moduleDir of await localModuleDirs(directory)) {
		let inner;
		try {
			inner = await readdir(join(directory, moduleDir), { withFileTypes: true });
		} catch {
			continue;
		}
		files.push(...inner.filter((entry) => entry.isFile() && isConfigurationFile(entry.name)).map((entry) => `${moduleDir}/${entry.name}`));
	}
	return files.sort();
}
/**
* The directories terraform unpacked LOCAL modules into.
*
* Read from `.terraform/modules/modules.json`, which is terraform's own record
* of what it resolved — see the note on {@link parseConfiguration}. When that
* file is absent (no `terraform_init` yet) the answer is empty: an
* uninitialised deployment has no modules to read, and guessing paths from
* `source = "..."` strings would be a second, disagreeing resolver.
*
* A remote module's `Dir` points under `.terraform/`, and is excluded here by
* construction rather than by name: anything outside the workspace is not this
* deployment's configuration.
*
* @param directory - the deployment workspace directory.
* @returns workspace-relative directory names, deduplicated.
*/
async function localModuleDirs(directory) {
	let raw;
	try {
		raw = await readFile(join(directory, ".terraform", "modules", "modules.json"), "utf8");
	} catch {
		return [];
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (parsed === null || typeof parsed !== "object") return [];
	const modules = parsed.Modules;
	if (!Array.isArray(modules)) return [];
	const dirs = new Set();
	for (const entry of modules) {
		if (entry === null || typeof entry !== "object") continue;
		const dir = entry.Dir;
		if (typeof dir !== "string" || dir === "" || dir === ".") continue;
		const normalised = dir.replace(/\\/g, "/").replace(/^\.\//, "");
		if (normalised.startsWith("../") || normalised.startsWith("/")) continue;
		if (normalised === ".terraform" || normalised.startsWith(".terraform/")) continue;
		dirs.add(normalised);
	}
	return [...dirs].sort();
}
/**
* Whether a file name is terraform configuration.
*
* Both syntaxes terraform reads: `.tf` (HCL) and `.tf.json` (the JSON form). A
* `.tfvars` or `.tfvars.json` is NOT — those carry values for variables, not
* resources, and reading them as configuration would put their contents into
* the digest and the credential scan as if they were authored resources.
*
* @param name - a file's base name.
* @returns whether it declares configuration.
*/
function isConfigurationFile(name$1) {
	return name$1.endsWith(".tf") || name$1.endsWith(".tf.json");
}

//#endregion
//#region src/utils/hash.ts
/**
* Hash a deployment's configuration files.
*
* The reads run together: a deployment is a handful of files whose sizes are
* independent, and hashing them one at a time made the wait their sum. The
* digest itself is unchanged — each file is hashed on its own and the parts are
* concatenated in path order, so concurrency only changes when the bytes are
* read, never how they are combined.
*
* @param dir - the deployment directory.
* @returns the `sha256:` digest of its configuration.
*/
async function computeTfHash(dir) {
	const tfFiles = await configurationFiles(dir);
	const parts = await Promise.all(tfFiles.map(async (name$1) => {
		const content = await readFile(join(dir, name$1), "utf8");
		return `${name$1}${createHash("sha256").update(content, "utf8").digest("hex")}`;
	}));
	const hash = createHash("sha256").update(parts.join(""), "utf8").digest("hex");
	return `sha256:${hash}`;
}

//#endregion
//#region src/gates/plan_gate.ts
/** Where `terraform_plan` writes the plan it computes. */
const PLAN_FILE = "plan.tfplan";
/**
* Refuse an apply that has no approved plan, or whose plan is for a
* configuration that has since changed.
*
* @param directory - the deployment workspace directory.
* @param readState - reader for the deployment snapshot.
* @param hashConfiguration - digest of the configuration on disk.
* @throws when there is no plan, no record of it, or the record is stale.
*/
async function assertPlanApproved(directory, readState, hashConfiguration) {
	const planExists = await access(join(directory, PLAN_FILE)).then(() => true, () => false);
	if (!planExists) throw new Error(`no ${PLAN_FILE} in this deployment. Call terraform_plan first: it computes the changes and saves them, and terraform_apply runs THAT plan. Applying without one would compute the changes at apply time — possibly different from what the user agreed to.`);
	const state = await readState(directory);
	const record = state?.status.plan_check;
	if (record === void 0) throw new Error(`this deployment has a ${PLAN_FILE} but no record of which configuration produced it. Call terraform_plan again — it records the digest of the configuration it planned.`);
	const current = await hashConfiguration(directory);
	if (current !== record.tf_hash) throw new Error("the .tf files changed after the plan was computed. The saved plan describes a different configuration from the one on disk, so applying it would make changes nobody reviewed. Call terraform_plan again and show the user the new changes.");
}
/** Where `terraform_plan({ destroy: true })` writes the destruction it previewed. */
const DESTROY_PLAN_FILE = "destroy.plan.tfplan";
/**
* Refuse a destroy with no preview, or one that passes for a different teardown.
*
* `terraform destroy -auto-approve` computes its own plan, so the list the user
* approved and the resources that disappear are two separate computations —
* and anything can change between them: a refresh, a console edit, a failed
* apply. Applying the previewed plan file instead makes the destruction
* exactly what was shown, and terraform refuses a plan whose state has moved
* on since. Verified: `plan -destroy -target=A -out=f` followed by `apply f`
* removes A and leaves B.
*
* Three questions, each one a way the preview and the request can disagree:
* does a preview exist, does it cover the same targets, and was it computed
* from the configuration still on disk.
*
* @param directory - the deployment workspace directory.
* @param readState - reader for the deployment snapshot.
* @param hashConfiguration - digest of the configuration on disk.
* @param targets - the addresses this call intends to destroy; empty for all.
* @throws when there is no preview, it covers a different set, or it is stale.
*/
async function assertDestroyPreviewed(directory, readState, hashConfiguration, targets) {
	const previewExists = await access(join(directory, DESTROY_PLAN_FILE)).then(() => true, () => false);
	if (!previewExists) throw new Error(`no ${DESTROY_PLAN_FILE} in this deployment. Call terraform_plan with destroy: true first, show the user the list of resources it would remove, and then call terraform_destroy with the same targets. Destroying without a preview computes the list at destroy time, which need not be the list they agreed to.`);
	const state = await readState(directory);
	const record = state?.status.destroy_check;
	if (record === void 0) throw new Error(`this deployment has a ${DESTROY_PLAN_FILE} but no record of what was previewed. Call terraform_plan with destroy: true again — it records the change set it computed.`);
	const previewed = [...record.targets].sort();
	const requested = [...targets].sort();
	if (previewed.join("\0") !== requested.join("\0")) {
		const described = (list) => list.length === 0 ? "the whole deployment" : `only ${list.join(", ")}`;
		throw new Error(`the teardown previewed ${described(previewed)}, but this call asks to destroy ${described(requested)}. That is a different set of resources from the one the user approved. Call terraform_plan with destroy: true and the targets you intend to destroy, show that list, and then call terraform_destroy with the same targets.`);
	}
	const current = await hashConfiguration(directory);
	if (current !== record.tf_hash) throw new Error("the .tf files changed after the teardown was previewed. The saved destroy plan describes a different configuration. Call terraform_plan with destroy: true again and show the new list before destroying.");
}

//#endregion
//#region src/gates/cost_gate.ts
/** The file `price_resources` writes. */
const COST_FILE$1 = "cost.json";
/**
* Whether a value is a confirmation `recordCostConfirmation` could have
* written.
*
* Anything else — a bare `true`, a string, an object without both fields — is
* not a confirmation, and the gate treats it as absent. That is the safe
* direction: the confirmation is the one thing that can pass an unpriced
* record, so a shape the writer would never produce cannot pass it either.
*
* @param value - whatever the record carries under `cost_confirmation`.
* @returns whether the value is a written confirmation.
*/
function isCostConfirmation(value) {
	if (value === null || typeof value !== "object") return false;
	const confirmation = value;
	return typeof confirmation.confirmed_at === "string" && confirmation.confirmed_at !== "" && typeof confirmation.source === "string" && confirmation.source !== "";
}
/**
* Read the cost record, or say why it is not usable.
*
* @param dir - the deployment workspace directory.
* @returns the record, or a message naming the remedy.
*/
async function readCostRecord(dir) {
	let raw;
	try {
		raw = await readFile(join(dir, COST_FILE$1), "utf8");
	} catch {
		throw new Error(`no ${COST_FILE$1} in this deployment. Call price_resources — it reads the .tf and quotes each priceable resource against this account's own on-demand prices. Applying without a quote spends money nobody approved.`);
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`${COST_FILE$1} is not valid JSON, so the recorded cost cannot be read. Call price_resources again; it rewrites the file from a fresh inquiry.`);
	}
	if (parsed === null || typeof parsed !== "object") throw new Error(`${COST_FILE$1} does not hold a cost record. Call price_resources to write one.`);
	return parsed;
}
/**
* Refuse an apply whose cost record is absent, empty, or stale.
*
* @param dir - the deployment workspace directory.
* @throws when the record is unusable.
*/
async function runCostGate(dir, hashConfiguration = computeTfHash) {
	const record = await readCostRecord(dir);
	const items = Array.isArray(record.items) ? record.items : [];
	if (items.length === 0 && record.nothing_billable !== true) {
		if (!isCostConfirmation(record.cost_confirmation)) throw new Error(`${COST_FILE$1} records no priced resource. price_resources found nothing it could quote — read the unpriced entries it reported and act on the reason: a spec from a variable is a configuration gap to fix, an unreadable catalogue is a call failure to retry. When the failure is on the catalogue side and the user has explicitly agreed to figures from a source they trust (a manual BSS inquiry, the official price page), call terraform_apply with cost_confirmation naming that source — that records their approval and is the only way this record passes. An empty cost is not an approved one.`);
	}
	if (record.priced_at === void 0) throw new Error(`${COST_FILE$1} carries no inquiry timestamp, so there is no telling when its figures were true. Call price_resources to record a dated quote.`);
	const recorded = typeof record.tf_hash === "string" ? record.tf_hash : void 0;
	if (recorded === void 0) throw new Error(`${COST_FILE$1} does not record which configuration it priced. Call price_resources to re-quote the current .tf.`);
	const current = await hashConfiguration(dir);
	if (current !== recorded) throw new Error("the .tf files changed after they were priced. The recorded total describes a configuration that will not be built. Call price_resources again and show the user the new figure before applying.");
}
/**
* Write the user's cost confirmation into the record.
*
* Called by `terraform_apply` when its `cost_confirmation` parameter is
* present — the tool is the writer, which is the same discipline the rest of
* the record follows: the gate trusts `price_resources` because the model
* cannot write `cost.json`, and it trusts a confirmation because only this
* function, reached only through the apply tool, writes one.
*
* ## What it refuses
*
* A record that already holds priced items needs no confirmation — the gate
* passes it on the quotes — and writing one there would let a manual source
* read as the basis of figures the API itself produced. A record that states
* `nothing_billable` needs none either. Both refusals keep the confirmation
* meaning exactly one thing: the user agreed to figures nothing else could
* establish.
*
* @param dir - the deployment workspace directory.
* @param source - the source the user agreed to, quoted in their terms.
* @throws when there is no record to confirm, or one a confirmation cannot
*   apply to.
*/
async function recordCostConfirmation(dir, source$1) {
	const record = await readCostRecord(dir);
	const items = Array.isArray(record.items) ? record.items : [];
	if (items.length > 0) throw new Error(`${COST_FILE$1} already holds ${items.length} priced resource(s), so the cost gate passes on those quotes and no confirmation is needed. cost_confirmation is only for a record where every billable resource is unpriced.`);
	if (record.nothing_billable === true) throw new Error(`${COST_FILE$1} states the plan holds nothing billable, so the cost gate passes it as a free deployment and no confirmation is needed.`);
	const unpriced = Array.isArray(record.unpriced) ? record.unpriced : [];
	if (unpriced.length === 0) throw new Error(`${COST_FILE$1} holds no priced item and no unpriced entry either — it is not a record price_resources would write for this plan. Call price_resources before confirming.`);
	await writeFile(join(dir, COST_FILE$1), JSON.stringify({
		...record,
		cost_confirmation: {
			confirmed_at: new Date().toISOString(),
			source: source$1
		}
	}, null, 2));
}

//#endregion
//#region src/projects.ts
/**
* Every project the account has, keyed by region name.
*
* @param credentials - the pair to sign with.
* @returns region name → project id.
* @throws when IAM cannot answer, with its own reason.
*/
async function projectMap(credentials) {
	const response = await signedHttp("GET", new URL("https://iam.myhuaweicloud.com/v3/projects"), "", {}, credentials);
	if (response.status !== 200) throw new Error(`could not read the project list from IAM (HTTP ${response.status}): ${response.body.slice(0, 300)}`);
	const parsed = JSON.parse(response.body);
	const byRegion = new Map();
	for (const project of parsed.projects ?? []) if (typeof project.name === "string" && typeof project.id === "string") byRegion.set(project.name, project.id);
	return byRegion;
}
/**
* The project id for one region, or a message naming what the account does have.
*
* @param projects - the map from {@link projectMap}.
* @param region - the region a request is going to.
* @returns the project id.
* @throws when the account has no project there, listing the regions it does.
*/
function projectIn(projects, region) {
	const known = projects.get(region);
	if (known !== void 0) return known;
	throw new Error(`the account has no project in ${region}. Its projects are in: ${[...projects.keys()].sort().join(", ")}.`);
}

//#endregion
//#region src/rating-map.ts
/**
* The services this module can price.
*
* Each entry was established against the live catalogue and rating API — the
* service code, the resource type it resolves to, and a priced response for a
* real spec. A type absent here is reported as unpriced, never guessed: a wrong
* classification attaches a number to the wrong product, and a wrong number is
* worse than a stated gap.
*/
const RULES = {
	huaweicloud_compute_instance: {
		serviceType: "hws.service.type.ec2",
		specAttributes: ["flavor_id", "flavor_name"],
		platformSuffix: true,
		resourceTypeHint: "vm"
	},
	huaweicloud_rds_instance: {
		serviceType: "hws.service.type.rds",
		specAttributes: ["flavor"],
		resourceTypeHint: "rds.vm"
	},
	huaweicloud_nat_gateway: {
		serviceType: "hws.service.type.natgateway",
		specAttributes: ["spec"],
		resourceTypeHint: "natgateway"
	},
	huaweicloud_elb_loadbalancer: {
		serviceType: "hws.service.type.elb",
		specAttributes: [],
		fixedSpec: "elbv2.basic.default",
		resourceTypeHint: "elbv2"
	},
	huaweicloud_apig_instance: {
		serviceType: "hws.service.type.apig",
		specAttributes: ["edition"],
		upperCaseSpec: true,
		resourceTypeHint: "apig.instance"
	},
	huaweicloud_vpcep_endpoint: {
		serviceType: "hws.service.type.vpc",
		specAttributes: [],
		fixedSpec: "vpcep.basic",
		resourceTypeHint: "vpcep"
	},
	huaweicloud_dcs_instance: {
		serviceType: "hws.service.type.dcs",
		specAttributes: ["flavor"],
		capacityAttribute: "capacity",
		resourceTypeHint: "dcs"
	},
	huaweicloud_vpc_eip: {
		serviceType: "hws.service.type.vpc",
		specAttributes: [],
		specAttribute: "type",
		attributeBlock: "publicip",
		capacityBlock: "bandwidth",
		capacityAttribute: "size",
		resourceTypeHint: "ip"
	},
	huaweicloud_evs_volume: {
		serviceType: "hws.service.type.ebs",
		specAttributes: ["type"],
		capacityAttribute: "size",
		resourceTypeHint: "volume"
	}
};
/**
* The rating rule for one terraform type.
*
* @param type - the terraform resource type.
* @returns the rule, or `undefined` when this module cannot price that type.
*/
function ratingRuleFor(type) {
	return RULES[type];
}
/** The measure unit the API uses for GB. */
const SIZE_MEASURE_GB = 17;
/** The usage factor every hourly-priced product bills on. */
const DURATION_FACTOR = "Duration";
/** Hours in the month a quote is computed for. */
const HOURS_PER_MONTH = 730;
/**
* The BSS resource type to bill one resource under, from what the service sells.
*
* The catalogue answers with several codes per service — `ec2` sells `vm`,
* `vm.image`, `vm.offline` and more — so the hint picks among them. A service
* whose own code is the answer (`dcs`) needs no hint: the plain code is one of
* the entries.
*
* @param rule - the resource's rating rule.
* @param catalogueCodes - every `resource_type` code the service sells.
* @returns the code, or `undefined` when the catalogue does not carry it.
*/
function chooseResourceType(rule, catalogueCodes) {
	const hint = rule.resourceTypeHint;
	if (hint === void 0) {
		const suffix = rule.serviceType.replace("hws.service.type.", "");
		return catalogueCodes.find((code) => code === `hws.resource.type.${suffix}`);
	}
	return catalogueCodes.find((code) => code === `hws.resource.type.${hint}`) ?? catalogueCodes.find((code) => code.endsWith(`.${hint}`) && !code.startsWith(`hws.resource.type.${hint}.`)) ?? catalogueCodes.find((code) => code.endsWith(`.${hint}`));
}
/**
* The platform a boot image implies, for the OS suffix.
*
* The variant is part of the price, and the API contract states the rule
* plainly: append `.linux` or `.win` to the flavour id. The platform comes from
* the image, which the plan names by id.
*
* @param imageName - the image's OS description, when the catalogue knows it.
* @returns the suffix, or `undefined` when the image cannot be classified.
*/
function platformSuffixOf(imageName) {
	if (imageName === void 0) return void 0;
	const lowered = imageName.toLowerCase();
	if (lowered.includes("windows")) return "windows";
	for (const marker of [
		"euler",
		"ubuntu",
		"centos",
		"debian",
		"suse",
		"fedora",
		"alpine",
		"kylin",
		"openeuler"
	]) if (lowered.includes(marker)) return "linux";
	return void 0;
}

//#endregion
//#region src/bss-endpoint.ts
/** The China-site BSS endpoint. */
const CHINA_ENDPOINT = "https://bss.myhuaweicloud.com";
/** The international-site BSS endpoint. */
const INTL_ENDPOINT = "https://bss-intl.myhuaweicloud.com";
/** The endpoint a call resolved to, so failures name where they came from. */
const endpointByAk = new Map();
/**
* Send one signed request to whichever BSS endpoint this account is served by.
*
* The path is BSS's own (`/v2/bills/ratings/on-demand-resources`); the host is
* chosen here, which is the whole point — callers state WHAT they ask, never
* WHERE it goes, so there is no second hardcoded host to drift.
*
* @param method - the HTTP method.
* @param path - the BSS API path, starting with `/`.
* @param body - the request body ('' for a GET).
* @param credentials - the pair to sign with; omitted to read the store.
* @returns the response, with `status` 0 when no endpoint was reached.
* @throws PermissionRefusalError — a policy refusal is a decision, not a
*   transport failure, and folding it into `status` 0 would report a rule as a
*   network blip.
*/
async function signedBssHttp(method, path, body, credentials) {
	const resolved = credentials ?? await loadCredentials();
	const first = endpointByAk.get(resolved.ak) ?? CHINA_ENDPOINT;
	const firstResponse = await callBss(method, path, body, resolved, first);
	if (!isAuthRefusal(firstResponse.status)) {
		if (firstResponse.status === 200) endpointByAk.set(resolved.ak, first);
		return firstResponse;
	}
	const second = first === CHINA_ENDPOINT ? INTL_ENDPOINT : CHINA_ENDPOINT;
	const secondResponse = await callBss(method, path, body, resolved, second);
	if (!isAuthRefusal(secondResponse.status)) {
		endpointByAk.set(resolved.ak, second);
		return secondResponse;
	}
	return secondResponse;
}
/**
* Whether a status is the account being refused, as against the request being
* refused.
*
* Only 401 and 403 say the endpoint does not serve this credential. A 400 is a
* malformed request the other endpoint would repeat, a 5xx an endpoint failing
* that retrying elsewhere would mask — neither is site evidence, so neither
* triggers the fallback.
*
* @param status - the HTTP status.
* @returns whether the status refuses the account.
*/
function isAuthRefusal(status) {
	return status === 401 || status === 403;
}
/**
* Send one request to one named endpoint.
*
* @param method - the HTTP method.
* @param path - the BSS API path.
* @param body - the request body.
* @param credentials - the pair to sign with.
* @param endpoint - the BSS endpoint to call.
* @returns the response, with `status` 0 when the endpoint was not reached.
*/
async function callBss(method, path, body, credentials, endpoint) {
	try {
		const response = await signedHttp(method, new URL(`${endpoint}${path}`), body, {}, credentials);
		return {
			status: response.status,
			body: response.body,
			endpoint
		};
	} catch (error) {
		if (error instanceof PermissionRefusalError) throw error;
		return {
			status: 0,
			body: error instanceof Error ? error.message : String(error),
			endpoint
		};
	}
}

//#endregion
//#region src/bss.ts
/**
* The measure unit each usage factor is billed in, learned at runtime.
*
* Keyed by usage factor (`Duration`, `upflow`, …) rather than by service,
* because the unit belongs to the factor: every `Duration`-priced product is
* measured in the same unit. Populated by {@link rateProduct}'s correction pass
* and never shipped as a literal — a value this module has not been told is a
* guess, whatever it looks like.
*/
const measureUnits = new Map();
/**
* The unit a factor falls back on before it has been learned.
*
* Four is the unit for `Duration` as the API reports it, and `Duration` is the
* factor for every hourly-priced product. It is a starting point chosen to make
* the common case one call instead of two; a wrong starting point costs one
* extra round trip, and the correction pass replaces it.
*/
const FIRST_ATTEMPT_UNIT = 4;
/**
* Price a batch of products in one inquiry.
*
* One call, many products: the API prices each entry independently and echoes
* the caller's `id`, so a batch is atomic — one project, one currency, one
* moment. A product whose classification turns out to need a different usage
* unit is retried once on its own, because the batch has already been refused.
*
* @param projectId - the region's project id.
* @param products - the products to price.
* @returns one answer per product, in input order.
*/
async function rateProducts(projectId, products) {
	const answers = new Map();
	if (products.length === 0) return answers;
	const batch = await post(projectId, products);
	if (batch.ok) {
		for (const product of products) answers.set(product.id, batch);
		return answers;
	}
	const correction = readMeasureCorrection(batch.failure);
	if (correction !== void 0 && products.every((product) => product.usageFactor === products[0]?.usageFactor)) {
		const factor = products[0]?.usageFactor ?? "Duration";
		measureUnits.set(factor, correction);
		const retry = await post(projectId, products);
		if (retry.ok) {
			for (const product of products) answers.set(product.id, retry);
			return answers;
		}
		for (const product of products) answers.set(product.id, retry);
		return answers;
	}
	for (const product of products) answers.set(product.id, await rateAlone(projectId, product));
	return answers;
}
/**
* Price one product, correcting the usage unit when the API names it.
*
* @param projectId - the region's project id.
* @param product - the product.
* @returns the answer.
*/
async function rateAlone(projectId, product) {
	const first = await post(projectId, [product]);
	if (first.ok) return first;
	const correction = readMeasureCorrection(first.failure);
	if (correction === void 0) return first;
	measureUnits.set(product.usageFactor, correction);
	return post(projectId, [product]);
}
/**
* The unit the API said it wanted, when it said so.
*
* The body nests the useful part: `…[msg]:{"error_code":"CBC.6050","error_msg":
* "Convert from value measure(9) to measure unit(4) error"}` — a JSON object
* inside a string inside JSON. The number after "measure unit" is the one to
* resubmit.
*
* @param failure - the failure the API reported.
* @returns the corrective unit, or `undefined` when this was not that error.
*/
function readMeasureCorrection(failure) {
	if (failure === void 0) return void 0;
	const match = /measure unit\((\d+)\)/.exec(failure.detail);
	if (match?.[1] === void 0) return void 0;
	const unit = Number(match[1]);
	return Number.isSafeInteger(unit) ? unit : void 0;
}
/**
* Send one inquiry.
*
* @param projectId - the region's project id.
* @param products - the products.
* @returns the answer.
*/
async function post(projectId, products) {
	const body = JSON.stringify({
		project_id: projectId,
		inquiry_precision: 1,
		product_infos: products.map((product) => toWire(product))
	});
	const response = await signedBssHttp("POST", "/v2/bills/ratings/on-demand-resources", body);
	if (response.status === 0) return {
		ok: false,
		failure: {
			kind: "unknown",
			detail: `the inquiry could not be sent: ${response.body}`
		}
	};
	if (response.status === 200) try {
		return {
			ok: true,
			body: JSON.parse(response.body)
		};
	} catch {
		return {
			ok: false,
			failure: {
				kind: "unknown",
				detail: `the response was not JSON: ${response.body.slice(0, 200)}`
			}
		};
	}
	return {
		ok: false,
		failure: classify(response.status, response.body)
	};
}
/**
* One product as the API's own vocabulary.
*
* @param product - the product.
* @returns the request entry.
*/
function toWire(product) {
	return {
		id: product.id,
		cloud_service_type: product.cloudServiceType,
		resource_type: product.resourceType,
		resource_spec: product.resourceSpec,
		region: product.region,
		...product.availabilityZone === void 0 ? {} : { available_zone: product.availabilityZone },
		...product.resourceSize === void 0 ? {} : { resource_size: product.resourceSize },
		...product.sizeMeasureId === void 0 ? {} : { size_measure_id: product.sizeMeasureId },
		usage_factor: product.usageFactor,
		usage_value: product.usageValue,
		usage_measure_id: measureUnits.get(product.usageFactor) ?? FIRST_ATTEMPT_UNIT,
		subscription_num: 1
	};
}
/**
* Read a rejection into the kind of problem it is.
*
* @param status - the HTTP status.
* @param body - the response body.
* @returns the failure.
*/
function classify(status, body) {
	if (body.includes("CBC.6074") || body.includes("billing item does not exist")) return {
		kind: "not-offered",
		detail: "The account has no billing item for this product. That is not a request-shape problem: the product is not sold on-demand in this region, or not enabled on the account. Retrying the same resource answers the same way, and so does every other spec listed under it — a service can expose resource types whose on-demand billing does not exist. If a different resource type under the same service is sold on-demand, that one prices; otherwise this is a regional or account gap."
	};
	if (body.includes("CBC.99006006") || body.includes("Product not found")) return {
		kind: "malformed",
		detail: "The API does not recognise this product, which usually means the spec or the resource type is not one it sells. Check the catalogue at `/v2/products/service-resources` for this service before retrying."
	};
	return {
		kind: "unknown",
		detail: `HTTP ${status}: ${body.slice(0, 400)}`
	};
}
/**
* The price of one product out of a successful batch.
*
* `amount` is what this account pays; `official_website_amount` is the list
* price. The account's own is the figure to quote — the list price would
* overstate the bill by the account's discount.
*
* @param body - the parsed response.
* @param productId - the caller's id for that product.
* @returns the amounts, or `undefined` when the response carries none for it.
*/
function readPrice(body, productId) {
	if (body === null || typeof body !== "object") return void 0;
	const response = body;
	const results = Array.isArray(response.product_rating_results) ? response.product_rating_results : [];
	for (const raw of results) {
		if (raw === null || typeof raw !== "object") continue;
		const entry = raw;
		if (entry.id !== productId) continue;
		const amount = toNumber$1(entry.amount) ?? toNumber$1(entry.official_website_amount);
		if (amount === void 0) return void 0;
		return {
			amount,
			listAmount: toNumber$1(entry.official_website_amount) ?? amount,
			currency: typeof response.currency === "string" ? response.currency : "CNY"
		};
	}
	return void 0;
}
/**
* A number the API sent as a string or a number.
*
* @param value - whatever the field held.
* @returns the number, or `undefined`.
*/
function toNumber$1(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return void 0;
}
/**
* The spec codes one resource type is sold under, from the catalogue.
*
* ## Why this exists
*
* The rating API takes a `resource_spec`, and nothing publishes that
* vocabulary: a caller that guesses answers `CBC.99006006 Product not found`,
* which reads as "this product does not exist" about a product that is sold.
* The guess is the problem, so the catalogue is asked instead.
*
* `POST /v2/products/resource-specs-query` takes the service, the resource
* type, the region and a charge mode, and lists every spec sold that way. Both
* axes matter: the list is per REGION — the same service offers different specs
* in different regions — and per CHARGE MODE, so a product sold only on
* subscription returns an empty on-demand list.
*
* ## What an empty list does and does not mean
*
* Empty means "nothing under this resource type is sold that way here". It does
* NOT mean the resource type is unpriceable in general, and a NON-empty list
* does not promise the rating call will accept an entry: a service can list
* specs whose billing item does not exist. The rating call remains the authority
* on whether a price comes back; this answers only what the catalogue offers.
*
* @param credentials - the pair to sign with.
* @param query - the service, resource type, region and charge mode to ask about.
* @returns the spec codes in catalogue order, or the failure that prevented
*   reading — an empty list is "nothing sold that way here", a failure is a
*   call that did not land, and the two never share a shape.
*/
async function listResourceSpecs(credentials, query) {
	const body = JSON.stringify({
		cloud_service_type: query.serviceType,
		resource_type: query.resourceType,
		region_code: query.region,
		charge_mode: query.chargeMode ?? "3"
	});
	const response = await signedBssHttp("POST", "/v2/products/resource-specs-query", body, credentials);
	if (response.status !== 200) return {
		ok: false,
		failure: describeRefusal(response)
	};
	let parsed;
	try {
		parsed = JSON.parse(response.body);
	} catch {
		return {
			ok: false,
			failure: `the response was not JSON: ${response.body.slice(0, 200)}`
		};
	}
	const basics = parsed.cloud_service_basics;
	if (!Array.isArray(basics)) return {
		ok: true,
		codes: []
	};
	const specs = [];
	for (const entry of basics) {
		if (entry === null || typeof entry !== "object") continue;
		const spec = entry.resource_spec;
		if (typeof spec === "string" && spec !== "") specs.push(spec);
	}
	return {
		ok: true,
		codes: specs
	};
}
/**
* The resource types one service sells, from the global product catalogue.
*
* ## Why a failure is reported and not folded into an empty list
*
* The catalogue is the vocabulary of the rating API (see `rating-map`), so a
* caller that receives `[]` concludes "this service sells nothing here" and
* reports the resources under it as regionally unavailable. A catalogue that
* could not be read must not produce that conclusion: the products may exist
* and be priced, and the failure belongs to the call, not to the region.
* `ok: false` keeps "could not read" and "holds nothing" apart, and the
* caller reports the first as a call failure — never as a fact about the
* region.
*
* @param credentials - the pair to sign with.
* @param serviceType - the BSS service code.
* @returns the resource type codes, or the failure that prevented reading.
*/
async function listServiceResourceTypes(credentials, serviceType) {
	const response = await signedBssHttp("GET", `/v2/products/service-resources?service_type_code=${encodeURIComponent(serviceType)}&limit=100`, "", credentials);
	if (response.status !== 200) return {
		ok: false,
		failure: describeRefusal(response)
	};
	let parsed;
	try {
		parsed = JSON.parse(response.body);
	} catch {
		return {
			ok: false,
			failure: `the response was not JSON: ${response.body.slice(0, 200)}`
		};
	}
	const infos = parsed.infos;
	if (!Array.isArray(infos)) return {
		ok: true,
		codes: []
	};
	const codes = [];
	for (const info of infos) {
		const code = info.basic_info?.resource_type_code;
		if (typeof code === "string" && code !== "") codes.push(code);
	}
	return {
		ok: true,
		codes
	};
}
/**
* What a non-200 BSS answer says, for a caller's unpriced reason.
*
* The endpoint is part of the message because it is the fact that decides the
* remedy: `bss` and `bss-intl` serve different account systems, and a refusal
* from one says nothing about the other.
*
* @param response - the refused response.
* @returns the failure, in the caller's own vocabulary.
*/
function describeRefusal(response) {
	if (response.status === 0) return `the request could not be sent (${response.body})`;
	return `HTTP ${response.status} from ${response.endpoint}: ${response.body.slice(0, 200)}`;
}

//#endregion
//#region src/tools/pricing.ts
/** The record this tool writes. */
const COST_FILE = "cost.json";
/**
* Register `price_resources`.
*
* @param registrar - the capture surface this plugin's tools register into.
*/
function registerPricingTool(registrar) {
	registrar.registerTool("price_resources", {
		title: "Price the resources in the saved plan",
		description: "Read the plan terraform_plan saved and quote each priceable resource against this account's own on-demand prices, then write cost.json. It prices the PLAN, not the .tf: a block with count = 3 is three priced instances, for_each is one per key, and a module's resources are visible — none of which the .tf files show. Each figure is one month (730 hours) of the resource, with the list price it was discounted from and the moment of the inquiry. It prices compute instances (Linux and Windows bill separately), RDS, DCS, EVS volumes, EIPs, NAT gateways, ELB load balancers, APIG instances and VPCEP endpoints. Anything else — a bucket, a resource whose spec came from a variable — is listed as UNPRICED with the reason, never estimated. Read that list rather than assuming a type is covered: a total that silently omits the unpriced ones understates the bill, so say which they are. Each resource is priced in the region its provider block names, so a deployment spanning several regions gets a price for each — but a region written as a variable cannot be read from the plan, and those resources are reported unpriced rather than priced against a guess. Write the region as a literal in the provider block. It reads the saved plan, so a deployment that has not been planned has nothing to price.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({ deployment: deploymentParam })
	}, guard(async (args) => handlePrice(args.deployment)));
}
/**
* Price the saved plan and record the result.
*
* @param deployment - the deployment workspace directory.
* @returns the tool result.
*/
async function handlePrice(deployment) {
	const plan = await readPlan(deployment);
	if ("failure" in plan) return fail(plan.failure);
	const ruleful = plan.resources.filter(carriesNewCost);
	const credentials = await loadCredentials();
	const projects = await projectMap(credentials);
	const subscribed = [...projects.keys()].sort();
	const fallbackRegion = configuredRegion() ?? "";
	const imageCache = new Map();
	const imagesFor = async (zone) => {
		const cached = imageCache.get(zone);
		if (cached !== void 0) return cached;
		const fetched = await imagePlatforms(zone, credentials);
		imageCache.set(zone, fetched);
		return fetched;
	};
	const projectFor = async (zone) => {
		const known = projects.get(zone);
		if (known !== void 0) return known;
		throw new Error(`the account has no project in ${zone}. Its projects are in: ${subscribed.join(", ")}.`);
	};
	const catalogues = new Map();
	const specsCache = new Map();
	const unpriced = [];
	const knownFree = [];
	const quotable = [];
	/** Record a resource whose cost this run could not establish, and why. */
	const report = (resource, reason) => {
		unpriced.push({
			address: resource.address,
			type: resource.type,
			reason,
			class: "unknown"
		});
	};
	for (const [index, resource] of ruleful.entries()) {
		const rule = ratingRuleFor(resource.type);
		if (rule === void 0) {
			if (looksBillable(resource)) report(resource, "this module has no billing classification for that resource type, and guessing one attaches a price to the wrong product. Quote it through aishell__openapi_request if you know its cloud_service_type and resource_type.");
			else knownFree.push({
				address: resource.address,
				type: resource.type
			});
			continue;
		}
		const body = rule.attributeBlock === void 0 ? resource.after : blockBody(resource.after, rule.attributeBlock);
		const readSpec = rule.fixedSpec ?? (rule.specAttribute === void 0 ? firstString(body, rule.specAttributes) : firstString(body, [rule.specAttribute]));
		const spec = readSpec !== void 0 && rule.upperCaseSpec === true ? readSpec.toUpperCase() : readSpec;
		if (spec === void 0) {
			const names = rule.fixedSpec ?? rule.specAttribute ?? rule.specAttributes.join("/");
			report(resource, `the plan holds no concrete value for ${names}${rule.attributeBlock === void 0 ? "" : ` inside ${rule.attributeBlock}`} — it is a value terraform only knows at apply time, so nothing can be priced now. Write it as a literal in the .tf and plan again.`);
			continue;
		}
		const resourceRegion = resource.region === "" ? fallbackRegion : resource.region;
		if (resourceRegion === "") {
			report(resource, `the plan does not say which region this resource is provisioned in, and a price is per region. Its provider block sets \`region\` from an expression, so terraform has not resolved it yet. Write the region as a literal in the provider block (provider "huaweicloud" { region = "cn-north-4" }) and plan again. This account is subscribed to: ${subscribed.join(", ")}.`);
			continue;
		}
		let resourceSpec = spec;
		if (rule.platformSuffix === true) {
			const images = await imagesFor(resourceRegion);
			const image = firstString(resource.after, ["image_id", "image_name"]);
			const suffix = platformSuffixOf(image === void 0 ? void 0 : images.get(image));
			if (suffix === void 0) {
				report(resource, image === void 0 ? "the plan names no image, so the platform is unknown — and Linux and Windows bill at different rates for one flavour. A price for the wrong one is a wrong number rather than a missing one." : `image "${image}" is not a public image in this region, so its platform is unknown. Ask aishell__lookup_specs for the ids this region offers.`);
				continue;
			}
			resourceSpec = `${spec}.${suffix}`;
		}
		const catalogue = await catalogueFor(rule.serviceType, catalogues, credentials);
		if (!catalogue.ok) {
			report(resource, `the price catalogue could not be read: ${catalogue.failure}. That is a failure of the call, not a fact about the region — this resource's price was not established either way. Retry price_resources; if the failure persists, the user can agree to a figure from a source they trust and terraform_apply's cost_confirmation records that agreement for the cost gate.`);
			continue;
		}
		const resourceType = chooseResourceType(rule, catalogue.codes);
		if (resourceType === void 0) {
			report(resource, `the catalogue lists nothing under ${rule.serviceType} that matches what this resource is (${rule.resourceTypeHint ?? "its own service code"}). The product may not be sold in this region.`);
			continue;
		}
		const capacityBody = rule.capacityBlock === void 0 ? resource.after : blockBody(resource.after, rule.capacityBlock);
		const capacity = rule.capacityAttribute === void 0 ? void 0 : numberFrom(capacityBody, rule.capacityAttribute);
		if (rule.capacityAttribute !== void 0 && capacity === void 0) {
			report(resource, `this resource is sold by capacity, and the plan holds no concrete value for ${rule.capacityBlock === void 0 ? "" : `${rule.capacityBlock}.`}${rule.capacityAttribute}. Write it as a literal in the .tf and plan again.`);
			continue;
		}
		if (rule.fixedSpec !== void 0) {
			const sold = await specsFor(rule, resourceType, resourceRegion, specsCache, credentials);
			if (!sold.ok) {
				report(resource, `the on-demand spec list for ${rule.serviceType} in ${resourceRegion} could not be read: ${sold.failure}. That is a failure of the call, not a fact about the region. Retry price_resources, or let the user confirm a figure from a source they trust via terraform_apply's cost_confirmation.`);
				continue;
			}
			if (sold.codes.length === 0) {
				report(resource, `nothing under ${rule.serviceType} is sold on demand in ${resourceRegion}, so this resource has no on-demand price here. That is a fact about the region, not about the configuration — the same resource is priced in a region that sells it.`);
				continue;
			}
			if (!sold.codes.includes(rule.fixedSpec)) {
				report(resource, `${rule.fixedSpec} is not among the specs sold on demand in ${resourceRegion}. The region offers: ${sold.codes.slice(0, 8).join(", ")}${sold.codes.length > 8 ? `, and ${sold.codes.length - 8} more` : ""}. `);
				continue;
			}
		}
		const zone = availabilityZoneOf(resource);
		quotable.push({
			resource,
			product: {
				id: String(index + 1),
				cloudServiceType: rule.serviceType,
				resourceType,
				resourceSpec,
				region: resourceRegion,
				...zone === void 0 ? {} : { availabilityZone: zone },
				...capacity === void 0 ? {} : {
					resourceSize: capacity,
					sizeMeasureId: SIZE_MEASURE_GB
				},
				usageFactor: DURATION_FACTOR,
				usageValue: HOURS_PER_MONTH
			}
		});
	}
	const answers = new Map();
	const byRegion = new Map();
	for (const entry of quotable) {
		const list = byRegion.get(entry.product.region) ?? [];
		list.push(entry.product);
		byRegion.set(entry.product.region, list);
	}
	for (const [productRegion, products] of byRegion) {
		const projectOfRegion = await projectFor(productRegion);
		const answered = await rateProducts(projectOfRegion, products);
		for (const [id, answer] of answered) answers.set(id, answer);
	}
	const quotes = [];
	for (const entry of quotable) {
		const answer = answers.get(entry.product.id);
		if (answer === void 0 || !answer.ok) {
			report(entry.resource, answer?.failure?.detail ?? "the rating API returned no answer for this product.");
			continue;
		}
		const price = readPrice(answer.body, entry.product.id);
		if (price === void 0) {
			report(entry.resource, "the rating API answered without a price for this product.");
			continue;
		}
		quotes.push({
			address: entry.resource.address,
			type: entry.resource.type,
			spec: entry.product.resourceSpec,
			region: entry.product.region,
			monthly: round(price.amount),
			listMonthly: round(price.listAmount),
			currency: price.currency,
			class: "billable"
		});
	}
	const pricedAt = new Date().toISOString();
	const amounts = quoteTotal(quotes);
	const singleCurrency = amounts.currencies.length <= 1;
	const currency = amounts.currencies[0] ?? "CNY";
	const total = amounts.total;
	const nothingBillable = statesNothingBillable(quotes.length, unpriced.length);
	const tfHash = await computeTfHash(deployment);
	let carriedConfirmation;
	if (quotes.length === 0) try {
		carriedConfirmation = confirmationToCarry(JSON.parse(await readFile(join(deployment, COST_FILE), "utf8")), tfHash);
	} catch {}
	try {
		await writeFile(join(deployment, COST_FILE), JSON.stringify({
			currency,
			...singleCurrency ? {} : { currencies: amounts.currencies },
			period: "month",
			hours: HOURS_PER_MONTH,
			priced_at: pricedAt,
			regions: [...new Set(quotes.map((quote) => quote.region))].sort(),
			tf_hash: tfHash,
			plan_file: PLAN_FILE,
			nothing_billable: nothingBillable,
			items: quotes,
			known_free: knownFree,
			unpriced,
			total_monthly: total,
			...carriedConfirmation === void 0 ? {} : { cost_confirmation: carriedConfirmation }
		}, null, 2));
		await updateSnapshot(deployment, {
			cost_written: true,
			last_operation: "price_resources"
		}).catch(() => {});
	} catch (error) {
		return fail(`the quotes could not be written to ${COST_FILE}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return okJson({
		deployment,
		currency,
		...singleCurrency ? {} : { currencies: amounts.currencies },
		priced_at: pricedAt,
		items: quotes,
		known_free: knownFree,
		unpriced,
		total_monthly: total,
		...nothingBillable ? { nothing_billable: true } : {},
		...carriedConfirmation === void 0 ? {} : { cost_confirmation: carriedConfirmation },
		summary: {
			priced: quotes.length,
			known_free: knownFree.length,
			unpriced: unpriced.length,
			total_monthly: total
		},
		next: [
			nothingBillable ? "Nothing in this plan carries a charge of its own — a network of VPCs, subnets and security groups costs nothing to create. Say that plainly rather than presenting a total of zero, and confirm the resources listed instead." : `Show these with their basis: on-demand, 730 hours, from the plan, quoted ${pricedAt}.`,
			singleCurrency ? "" : `The quotes are in more than one currency (${amounts.currencies.join(", ")}), so there is no single total. Report each figure with its own currency and say plainly that they cannot be added — a summed number would be denominated in one of them.`,
			unpriced.length > 0 ? `Say plainly that ${unpriced.length} resource(s) are NOT priced and why — a total that silently omits them understates the bill.` : "",
			quotes.length === 0 && unpriced.length > 0 ? "Every billable resource came back unpriced (class unknown — the cost was not established, which is never the same as free). If the reasons name unreadable catalogues rather than fixable configuration gaps, the user can agree to figures from a source they trust; terraform_apply's cost_confirmation records that agreement and is the only way this record passes the cost gate." : "",
			"Get the user's agreement on the specification and the cost before applying."
		].filter((line) => line !== "").join(" ")
	});
}
/**
* Read the saved plan into the resources this module can look at.
*
* `change.after` is what terraform computed; a value it could not compute yet
* (one that depends on a not-yet-created resource's id) appears in
* `after_unknown` instead and is simply absent here — which is exactly the case
* an unpriced entry reports.
*
* @param deployment - the deployment workspace directory.
* @returns the resources and the region, or a failure message.
*/
async function readPlan(deployment) {
	const shown = await runTerraform(deployment, [
		"show",
		"-json",
		PLAN_FILE
	]);
	if (shown.exitCode !== 0) return { failure: `no readable ${PLAN_FILE} in ${deployment}. Call terraform_plan first — it computes what will be built, and this tool prices that. terraform said: ${(shown.stderr || shown.stdout).trim().slice(0, 300)}` };
	let document;
	try {
		document = JSON.parse(shown.stdout);
	} catch {
		return { failure: `terraform show produced output that is not JSON, so the plan could not be read.` };
	}
	if (document === null || typeof document !== "object") return { failure: `the plan document was empty.` };
	const plan = document;
	if (!Array.isArray(plan.resource_changes)) return { failure: `the plan document carries no resource_changes, so there is nothing to price.` };
	const providerKeys = resourceProviderKeys(plan.configuration);
	const regions = providerRegions(plan.configuration);
	const resources = [];
	for (const raw of plan.resource_changes) {
		if (raw === null || typeof raw !== "object") continue;
		const entry = raw;
		if (typeof entry.address !== "string" || typeof entry.type !== "string") continue;
		const actions = Array.isArray(entry.change?.actions) ? entry.change.actions : [];
		const after = entry.change?.after;
		resources.push({
			address: entry.address,
			type: entry.type,
			action: typeof actions[0] === "string" ? actions[0] : "no-op",
			after: after !== null && typeof after === "object" ? after : {},
			region: providerRegionOf(entry.address, providerKeys, regions)
		});
	}
	return { resources };
}
/**
* The region one planned resource is provisioned in.
*
* The two address vocabularies differ, and the difference is not cosmetic: a
* block with `count = 2` appears in `configuration` as `type.name` and in
* `resource_changes` as `type.name[0]` and `type.name[1]`; a module called with
* `for_each` is `module.m["a"].type.name` there against `module.m.type.name`
* here. Verified against a real plan. A lookup keyed on the change address
* alone therefore misses every repeated resource — which is exactly the shape
* where a wrong region matters most, since a fleet is what a deployment is
* usually made of.
*
* So the exact address is tried first, then the same address with its index
* suffixes removed. Anything still unmatched keeps the empty string, and the
* caller falls back to the configured region rather than guessing.
*
* @param address - the address from `resource_changes`.
* @param keys - resource address → provider block, from the configuration.
* @param regions - provider block → region.
* @returns the region, or `''` when it cannot be resolved.
*/
function providerRegionOf(address, keys, regions) {
	for (const candidate of [address, unindexedAddress(address)]) {
		const key = keys.get(candidate);
		if (key !== void 0) return regions.get(key) ?? "";
	}
	return "";
}
/**
* An address with every `[...]` index removed.
*
* `module.m["a"].huaweicloud_compute_instance.web[0]` becomes
* `module.m.huaweicloud_compute_instance.web`.
*
* @param address - a resource address.
* @returns the address the configuration block is keyed by.
*/
function unindexedAddress(address) {
	return address.replace(/\[[^\]]*\]/g, "");
}
/**
* Which provider block each resource uses, by resource address.
*
* A module's resources are nested under that module in `root_module`, so the
* walk recurses — a deployment that puts its resources in modules would
* otherwise lose every region.
*
* @param configuration - the plan's `configuration` section.
* @returns resource address → `provider_config_key`.
*/
function resourceProviderKeys(configuration) {
	const keys = new Map();
	if (configuration === null || typeof configuration !== "object") return keys;
	const root = configuration.root_module;
	walkModule(root, "", keys);
	return keys;
}
/**
* Collect one module's `provider_config_key`s, and its children's.
*
* @param module - one module block.
* @param prefix - the module's address prefix, for a nested resource's address.
* @param keys - the map being filled.
*/
function walkModule(module, prefix, keys) {
	if (module === null || typeof module !== "object") return;
	const resources = module.resources;
	if (Array.isArray(resources)) for (const raw of resources) {
		if (raw === null || typeof raw !== "object") continue;
		const entry = raw;
		if (typeof entry.address !== "string" || typeof entry.provider_config_key !== "string") continue;
		keys.set(`${prefix}${entry.address}`, entry.provider_config_key);
	}
	const children = module.module_calls;
	if (children !== null && typeof children === "object") for (const [name$1, call] of Object.entries(children)) {
		if (call === null || typeof call !== "object") continue;
		const inner = call.module;
		walkModule(inner, `${prefix}module.${name$1}.`, keys);
	}
}
/**
* The region each provider configuration declares, keyed by its block name.
*
* A plan does not put a region on the resources — `after.region` is always
* pending, and `provider_name` is the same for every alias. What it DOES carry
* is `configuration`: one entry per provider block, with that block's `region`
* as a constant, and one `provider` reference on each resource naming which
* block it uses. Joining the two is how a resource's own region is recovered.
*
* A `region` given as an expression rather than a constant is left out: it
* resolves only when terraform runs, so the resource keeps the deployment's
* configured region instead of a guess.
*
* @param configuration - the plan's `configuration` section.
* @returns full provider name → region, for the blocks that name one.
*/
function providerRegions(configuration) {
	const regions = new Map();
	if (configuration === null || typeof configuration !== "object") return regions;
	const providerConfig = configuration.provider_config;
	if (providerConfig === null || typeof providerConfig !== "object") return regions;
	for (const [key, raw] of Object.entries(providerConfig)) {
		if (raw === null || typeof raw !== "object") continue;
		const region = readConstantRegion(raw);
		if (region !== void 0) regions.set(key, region);
	}
	return regions;
}
/**
* One provider block's region, when the plan has it as a constant.
*
* The block is keyed by its configured name (`huaweicloud`, `huaweicloud.east3`)
* while a resource's `provider_name` is the registry address, so the caller
* matches on whichever form the plan used — both are tried.
*
* @param block - one `provider_config` entry.
* @returns the region, or `undefined`.
*/
function readConstantRegion(block) {
	if (block === null || typeof block !== "object") return void 0;
	const expressions = block.expressions;
	if (expressions === null || typeof expressions !== "object") return void 0;
	const region = expressions.region;
	if (region === null || typeof region !== "object") return void 0;
	const constant = region.constant_value;
	return typeof constant === "string" && constant !== "" ? constant : void 0;
}
/**
* Whether a resource's action adds a monthly cost worth quoting.
*
* A `create` does, and so does a `replace` — terraform builds the new one, and
* the monthly figure is the price of what will exist. A `destroy` does not: the
* resource stops costing the moment it completes, and quoting it would add a
* recurring charge for something the plan removes. A `no-op` is already there
* and already in the user's bill, so quoting it double-counts.
*
* @param resource - one entry from the plan.
* @returns whether the resource will add a monthly cost.
*/
function carriesNewCost(resource) {
	return resource.action === "create" || resource.action === "update" || resource.action === "replace";
}
/**
* Whether a resource without a rating rule would plausibly cost money.
*
* The question decides only whether to REPORT it as unpriced. A VPC, a subnet
* and a security group are free; a cluster, a database or a bucket is not.
*
* ## Why the free list is enumerated rather than matched by prefix
*
* `huaweicloud_vpc` is the prefix of `huaweicloud_vpc_bandwidth` (dedicated
* bandwidth) and of `huaweicloud_vpc_eip`, both of which are billed monthly.
* A prefix test on `huaweicloud_vpc` therefore classifies paid resources as
* free and drops them from BOTH the quote and the unpriced report — a total
* that silently understates the bill, which is the one thing this tool is for.
* Verified against the provider's own type list.
*
* So the free types are written out. A type not listed here is reported as
* unpriced, which costs the reader one sentence and never a missing number.
*
* @param resource - the planned resource.
* @returns whether a missing price is worth reporting.
*/
function looksBillable(resource) {
	return !FREE_TYPES.has(resource.type);
}
/**
* Resource types that carry no charge of their own.
*
* A type absent from this set is assumed billable: reporting a free resource as
* unpriced is noise, while omitting a paid one understates the total. The
* asymmetry decides the default.
*/
const FREE_TYPES = new Set([
	"huaweicloud_vpc",
	"huaweicloud_vpc_v1",
	"huaweicloud_vpc_subnet",
	"huaweicloud_vpc_subnet_v1",
	"huaweicloud_vpc_route",
	"huaweicloud_vpc_route_table",
	"huaweicloud_vpc_peering_connection",
	"huaweicloud_vpc_eip_associate",
	"huaweicloud_networking_secgroup",
	"huaweicloud_networking_secgroup_rule",
	"huaweicloud_networking_secgroup_rules",
	"huaweicloud_networking_port",
	"huaweicloud_vpc_sub_network_interface"
]);
/** The first literal string among several attribute names. */
function firstString(after, keys) {
	for (const key of keys) {
		const value = after[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return void 0;
}
/**
* One nested block's body from a plan's attribute map.
*
* A repeatable block appears as a list of bodies, and a single one as the body
* itself — the same two shapes the HCL parser produces, because both read
* terraform's own JSON.
*
* @param after - the resource's attribute map.
* @param name - the block's name.
* @returns the first body, or an empty map when the block is absent.
*/
function blockBody(after, name$1) {
	const raw = after[name$1];
	const first = Array.isArray(raw) ? raw[0] : raw;
	return first !== null && typeof first === "object" ? first : {};
}
/** A number that may have arrived as a string. */
function numberFrom(after, key) {
	const raw = after[key];
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string" && raw.trim() !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return void 0;
}
/** The availability zone a resource sits in, from its own attributes. */
function availabilityZoneOf(resource) {
	const direct = firstString(resource.after, ["availability_zone"]);
	if (direct !== void 0) return direct;
	const zones = resource.after.available_zones ?? resource.after.availability_zones;
	if (Array.isArray(zones)) {
		const first = zones.find((zone) => typeof zone === "string");
		if (typeof first === "string") return first;
	}
	return void 0;
}
/**
* The resource types a service sells, from the catalogue.
*
* Cached per service for the life of one call: a deployment with four instances
* asks once, not four times. The cache holds the failure too — a catalogue one
* resource could not read, the next resource cannot either, and asking again
* per resource would spend one round trip per resource on the same answer.
*
* @param serviceType - the BSS service code.
* @param cache - the per-call cache.
* @param credentials - the pair to sign with.
* @returns the codes, or the failure that prevented reading them.
*/
async function catalogueFor(serviceType, cache, credentials) {
	const cached = cache.get(serviceType);
	if (cached !== void 0) return cached;
	const fetched = await listServiceResourceTypes(credentials, serviceType);
	cache.set(serviceType, fetched);
	return fetched;
}
/**
* The platform each public image in the region implies, by image id.
*
* A failure to read the catalogue leaves every instance unpriced rather than
* priced as the wrong platform, which is the safe direction: a gap says nobody
* knows, a wrong number says somebody checked.
*
* @param region - the region.
* @param credentials - the region's credentials.
* @returns image id → OS description.
*/
async function imagePlatforms(region, credentials) {
	const url = new URL(`https://ims.${region}.myhuaweicloud.com/v2/cloudimages?__imagetype=gold&limit=500`);
	const response = await signedHttp("GET", url, "", {}, credentials);
	const platforms = new Map();
	if (response.status !== 200) return platforms;
	const parsed = JSON.parse(response.body);
	for (const image of parsed.images ?? []) {
		if (typeof image.id !== "string") continue;
		const label = typeof image.__os_version === "string" ? image.__os_version : typeof image.name === "string" ? image.name : "";
		if (label !== "") platforms.set(image.id, label);
	}
	return platforms;
}
/** Round to the cent, which is what a price is quoted in. */
function round(amount) {
	return Math.round(amount * 100) / 100;
}
/**
* Whether a cost record says "nothing to charge for" rather than "nothing was
* priced".
*
* The two look identical: both have an empty `items`. The apply gate has to
* tell them apart, because one is an approval and the other is a gap —
*
*   - a network of VPCs, subnets, routes and security groups has no charge of
*     its own, so an empty total is the correct figure and the deployment may
*     proceed;
*   - a deployment of databases whose specs came from variables has no quote
*     either, and applying it spends money nobody has established a figure for.
*
* The discriminator is `unpriced`: every resource this tool could not answer is
* recorded there, with its reason. So an empty quote list with nothing
* unpriced is a plan that genuinely costs nothing.
*
* @param quoted - how many resources were priced.
* @param unpriced - how many could not be.
* @returns whether the record should carry `nothing_billable`.
*/
function statesNothingBillable(quoted, unpriced) {
	return quoted === 0 && unpriced === 0;
}
/**
* The confirmation a prior record of THIS configuration carried, when a
* re-price still quotes nothing.
*
* The digest is the whole test: an agreement the user gave was to figures for
* one configuration, and a record of a different configuration carries no
* agreement of theirs — carrying it would let a stale "I agree" stand behind a
* design they never saw. The shape check is {@link isCostConfirmation}, so a
* hand-planted field of any other shape does not carry either.
*
* @param prior - the parsed previous `cost.json`, when one exists.
* @param tfHash - the digest of the configuration this run priced.
* @returns the confirmation to keep, or `undefined` when there is none.
*/
function confirmationToCarry(prior, tfHash) {
	if (prior === null || typeof prior !== "object") return void 0;
	const record = prior;
	if (record.tf_hash !== tfHash) return void 0;
	return isCostConfirmation(record.cost_confirmation) ? record.cost_confirmation : void 0;
}
/**
* The monthly total of a set of quotes, and the currencies it spans.
*
* A total is only meaningful inside one currency. The rating API answers in the
* currency of the region's price list, and a deployment spanning regions can in
* principle draw from two — adding those figures would produce a number
* denominated in whichever came first, which reads exactly like a checked one.
*
* So the currencies are collected first, and a mixed set yields `total: null`
* rather than a sum. The caller reports the per-item figures with their own
* currencies and says they cannot be added.
*
* @param quotes - the priced resources.
* @returns the currencies present (sorted, so the report is stable) and the
*   total, which is `null` when there is none to compute.
*/
function quoteTotal(quotes) {
	const currencies = [...new Set(quotes.map((quote) => quote.currency))].sort();
	if (quotes.length === 0 || currencies.length > 1) return {
		currencies,
		total: null
	};
	return {
		currencies,
		total: round(quotes.reduce((sum, quote) => sum + quote.monthly, 0))
	};
}
/**
* The specs a region sells on demand for one product.
*
* Cached per (service, resource type, region): a deployment with several load
* balancers asks once. The catalogue behind this is region-scoped, which is why
* the region is part of the key — one region sells a different set of specs
* from another.
*
* @param rule - the rating rule, for its service code.
* @param resourceType - the code the service catalogue resolved for this
*   product. Passed in rather than derived, so the spec query asks about the
*   same product the price inquiry will bill against; a second derivation could
*   disagree and report "not sold here" about a product that is.
* @param region - the region to ask about.
* @param cache - the per-call cache.
* @param credentials - the pair to sign with.
* @returns the spec codes, or the failure that prevented reading them.
*/
async function specsFor(rule, resourceType, region, cache, credentials) {
	const key = `${rule.serviceType}\u0000${resourceType}\u0000${region}`;
	const cached = cache.get(key);
	if (cached !== void 0) return cached;
	const fetched = await listResourceSpecs(credentials, {
		serviceType: rule.serviceType,
		resourceType,
		region
	});
	cache.set(key, fetched);
	return fetched;
}

//#endregion
//#region src/catalog.ts
/**
* The flavours an ECS response lists.
*
* `ram` is MiB and arrives as a number; `vcpus` and `disk` arrive as strings
* (`"48"`, `"0"`). The whole list is returned rather than a subset because the
* caller decides what to show — and a filter here would hide the very flavour
* a `.tf` names and turn "not offered" into "not found".
*
* @param body - the parsed `cloudservers/flavors` response.
* @returns the flavours, in the order the API gave them.
*/
function readFlavors(body) {
	const list = childArray(body, "flavors");
	return list.flatMap((raw) => {
		const entry = raw;
		if (typeof entry.id !== "string") return [];
		return [{
			id: entry.id,
			name: typeof entry.name === "string" ? entry.name : entry.id,
			vcpus: toNumber(entry.vcpus) ?? 0,
			ramMb: toNumber(entry.ram) ?? 0,
			diskGb: toNumber(entry.disk) ?? 0
		}];
	});
}
/**
* The images an IMS response lists.
*
* `min_disk` and `min_ram` are what the image needs from the flavour it boots
* on, which is the constraint a reader has to check against the chosen flavour
* — so they are kept rather than dropped.
*
* @param body - the parsed `cloudimages` response.
* @returns the images.
*/
function readImages(body) {
	const list = childArray(body, "images");
	return list.flatMap((raw) => {
		const entry = raw;
		if (typeof entry.id !== "string") return [];
		const os = typeof entry.__os_version === "string" ? entry.__os_version : typeof entry.os_type === "string" ? entry.os_type : "";
		return [{
			id: entry.id,
			name: typeof entry.name === "string" ? entry.name : entry.id,
			os,
			minDiskGb: toNumber(entry.min_disk) ?? 0,
			minRamMb: toNumber(entry.min_ram) ?? 0
		}];
	});
}
/**
* A named array from a response object.
*
* @param body - the parsed response.
* @param key - the field holding the array.
* @returns its entries, or an empty list when the field is absent or not an array.
*/
function childArray(body, key) {
	if (body === null || typeof body !== "object") return [];
	const value = body[key];
	return Array.isArray(value) ? value : [];
}
/**
* The database specs an RDS `flavors/<engine>` response lists.
*
* `az_status` is the field that makes the list usable for a design: a spec
* exists region-wide but not in every zone, so a design that names a spec has
* to be checked against the zone it placed the instance in. Reporting a spec as
* available without its zones would approve a combination the cloud refuses.
*
* @param body - the parsed `flavors/<engine>` response.
* @returns the specs, in the order the API gave them.
*/
function readDatabaseFlavors(body) {
	const list = childArray(body, "flavors");
	return list.flatMap((raw) => {
		const entry = raw;
		const specCode = typeof entry.spec_code === "string" ? entry.spec_code : void 0;
		if (specCode === void 0) return [];
		const zones = {};
		if (entry.az_status !== null && typeof entry.az_status === "object") {
			for (const [zone, status] of Object.entries(entry.az_status)) if (typeof status === "string") zones[zone] = status;
		}
		return [{
			id: typeof entry.id === "string" ? entry.id : specCode,
			specCode,
			vcpus: toNumber(entry.vcpus) ?? 0,
			ramGb: toNumber(entry.ram) ?? 0,
			instanceMode: typeof entry.instance_mode === "string" ? entry.instance_mode : "",
			zones
		}];
	});
}
/**
* Whether a spec is deployable in one zone.
*
* The API reports `normal` for an available zone and `unsupported` for one it
* does not serve. Anything else — an unexpected status — counts as unavailable,
* because the safe reading of "I do not understand this" is "do not approve it".
*
* @param flavor - the spec.
* @param zone - the zone to ask about.
* @returns whether the spec can be deployed there.
*/
function deployableInZone(flavor, zone) {
	return flavor.zones[zone] === "normal";
}
/**
* A number the API sent as a string or a number.
*
* `vcpus` and `disk` arrive as strings (`"48"`, `"0"`) while `ram` and
* `min_disk` arrive as numbers, so every numeric field is read through this.
*
* @param value - whatever the field held.
* @returns the number, or `undefined`.
*/
function toNumber(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return void 0;
}

//#endregion
//#region src/tools/specs.ts
/** The ECS host for one region. */
function ecsHost(region) {
	return `https://ecs.${region}.myhuaweicloud.com`;
}
/** The IMS host for one region. */
function imsHost(region) {
	return `https://ims.${region}.myhuaweicloud.com`;
}
/** How many catalogue entries one response may carry. */
const CATALOGUE_LIMIT = 500;
/**
* Every flavour the region sells in one availability zone.
*
* Scoped to an AZ because that is how availability works: a flavour exists in
* a zone or it does not, and an instance placed in cn-north-4a cannot use a
* flavour that only cn-north-4b carries. Asking without the zone would return
* a union and turn "not in this zone" into a false pass.
*
* @param project - the region's project.
* @param availabilityZone - the zone to ask about.
* @returns the flavours.
*/
async function listFlavors(project, availabilityZone) {
	const url = new URL(`${ecsHost(project.region)}/v1/${project.id}/cloudservers/flavors?availability_zone=${encodeURIComponent(availabilityZone)}`);
	const response = await signedHttp("GET", url, "");
	if (response.status !== 200) throw new Error(`could not list compute flavours (HTTP ${response.status}): ${response.body.slice(0, 300)}`);
	return readFlavors(JSON.parse(response.body));
}
/**
* The public images available in the region.
*
* Gold images only — the marketplace's private and shared images are not what
* a new design should start from, and including them would bury the ones that
* matter under a model's own uploads.
*
* @param project - the region's project.
* @returns the images.
*/
async function listImages(project) {
	const url = new URL(`${imsHost(project.region)}/v2/cloudimages?__imagetype=gold&limit=${CATALOGUE_LIMIT}`);
	const response = await signedHttp("GET", url, "");
	if (response.status !== 200) throw new Error(`could not list images (HTTP ${response.status}): ${response.body.slice(0, 300)}`);
	return readImages(JSON.parse(response.body));
}
/**
* Register `lookup_specs`.
*
* @param registrar - the capture surface this plugin's tools register into.
*/
function registerSpecsTool(registrar) {
	registrar.registerTool("lookup_specs", {
		title: "Look up compute flavours and images, and check a design against them",
		description: "Two uses. WITHOUT `deployment`: list the compute flavours and images this region offers in one availability zone, with each flavour vCPUs, memory and disk, and each image OS, minimum disk and minimum memory. `flavor_id` and `image_id` are values only the region knows — an invented one passes terraform validate, which checks only that the value is a string, and fails at apply. WITH `deployment`: read the .tf files and check every flavor_id, flavor_name, image_id and image_name they name against the catalogue, reporting any that the region does not offer in that zone, plus images whose minimum disk or memory the chosen flavour cannot meet. terraform validate cannot see any of this: it checks only that the value is a string. The numbers are returned so the user can judge suitability; this tool does not judge it.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			availability_zone: z.string().describe("The zone to ask about, e.g. \"cn-north-4a\". A flavour exists per zone, so this is required — asking without it would report a flavour as available when only another zone carries it."),
			region: z.string().min(1).describe("The region to ask about, e.g. \"cn-north-4\". A flavour, an image and a price all exist per region, so this is required and is not defaulted: a flavour listed for one region says nothing about another. Pass the region the resources will be created in — the one written in the provider block of the .tf."),
			deployment: deploymentParam.optional().describe("When given, also check the .tf files in this deployment against the catalogue.")
		})
	}, guard(async (args) => handleLookup(args.availability_zone, args.region, args.deployment)));
}
/**
* Answer the lookup, with or without a design to check.
*
* @param availabilityZone - the zone to ask about.
* @param region - the region to ask about; a required choice, not a default.
* @param deployment - the deployment to check, or `undefined` to only list.
* @returns the tool result.
*/
async function handleLookup(availabilityZone, region, deployment) {
	const resolvedRegion = region;
	try {
		const credentials = await loadCredentials();
		const projects = await projectMap(credentials);
		const project = {
			id: projectIn(projects, resolvedRegion),
			region: resolvedRegion
		};
		const [flavors, images] = await Promise.all([listFlavors(project, availabilityZone), listImages(project)]);
		const engines = deployment === void 0 ? [] : await databaseEngines(deployment);
		const databaseFlavors = new Map();
		for (const engine of engines) databaseFlavors.set(engine, await listDatabaseFlavors(project, engine));
		if (deployment === void 0) return okJson({
			region: resolvedRegion,
			availability_zone: availabilityZone,
			flavors: flavors.map((flavor) => ({
				id: flavor.id,
				name: flavor.name,
				vcpus: flavor.vcpus,
				memory_gb: flavor.ramMb / 1024,
				disk_gb: flavor.diskGb
			})),
			images: images.map((image) => ({
				id: image.id,
				name: image.name,
				os: image.os,
				min_disk_gb: image.minDiskGb,
				min_memory_gb: image.minRamMb / 1024
			})),
			note: "Use these values for flavor_id and image_id in the .tf. An image whose min_disk_gb or min_memory_gb the chosen flavour cannot meet will not boot."
		});
		const check = await checkDeployment(deployment, flavors, images, databaseFlavors, availabilityZone);
		return okJson({
			region: resolvedRegion,
			availability_zone: availabilityZone,
			deployment,
			catalogue: {
				flavors: flavors.length,
				images: images.length
			},
			specs: check.specs,
			problems: check.problems,
			...check.unparsed.length === 0 ? {} : { unparsed: check.unparsed },
			summary: {
				checked: check.specs.length,
				problems: check.problems.length,
				complete: check.unparsed.length === 0
			},
			note: specNote(check)
		});
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}
/**
* What to tell the model about a catalogue check.
*
* The `complete` flag is the part that matters. A configuration with a file
* that did not parse has had only part of its specs checked, so a clean result
* would be a false assurance: "no problems" would mean "no problems in the
* files I could read". Saying that plainly is the difference between a check
* and the appearance of one.
*
* @param check - what the catalogue comparison found.
* @returns the note to attach to the result.
*/
function specNote(check) {
	const incomplete = check.unparsed.length > 0 ? ` ${check.unparsed.join(", ")} did not parse, so their resources were NOT checked — this result is incomplete and must not be described as a clean design.` : "";
	if (check.problems.length > 0) return `These problems are invisible to terraform validate. Fix them before pricing and applying — each one fails at apply, after the design is approved.${incomplete}`;
	return incomplete === "" ? "Every flavour and image this configuration names exists in this zone." : `No problems in the files that parsed.${incomplete}`;
}
/**
* Every flavour and image the configuration names, in resource order.
*
* Both spellings are read: the provider accepts `flavor_id` or `flavor_name`,
* and `image_id` or `image_name`, and a design may use either. A value that is
* an expression is skipped — it resolves only when terraform runs, and
* checking the expression text against the catalogue would report a false
* problem.
*
* @param deployment - the deployment workspace directory.
* @returns the spec uses, and the files that could not be parsed.
*/
async function readSpecUses(deployment) {
	const { blocks, unparsed } = await parseConfiguration(deployment);
	const uses = [];
	for (const block of blocks) {
		const flavor = literalOfEither(block.body, "flavor_id", "flavor_name");
		const image = literalOfEither(block.body, "image_id", "image_name");
		const databaseFlavor = block.type === "huaweicloud_rds_instance" ? literalOfEither(block.body, "flavor", "flavor") : void 0;
		const engine = engineOf(block.body);
		if (flavor === void 0 && image === void 0 && databaseFlavor === void 0) continue;
		uses.push({
			address: `${block.type}.${block.name}`,
			...flavor === void 0 ? {} : { flavor },
			...image === void 0 ? {} : { image },
			...databaseFlavor === void 0 ? {} : { databaseFlavor },
			...engine === void 0 ? {} : { engine }
		});
	}
	return {
		uses,
		unparsed
	};
}
/**
* The first literal string among two attribute names.
*
* @param body - a resource body.
* @param first - the preferred attribute.
* @param second - the alternative spelling.
* @returns the value, or `undefined` when both are absent or non-literal.
*/
function literalOfEither(body, first, second) {
	for (const key of [first, second]) {
		const value = body[key];
		if (typeof value === "string" && value !== "" && !value.includes("${")) return value;
	}
	return void 0;
}
/**
* Check the design's named flavours and images against the catalogue.
*
* Two kinds of problem, both invisible to `terraform validate`:
*
*   - a value the region does not offer in this zone;
*   - an image whose minimum disk or memory the chosen flavour cannot meet,
*     which produces an instance that never boots.
*
* Matching is by id OR name: the API reports both, and a `.tf` may use either.
*
* @param deployment - the deployment workspace directory.
* @param flavors - the catalogue.
* @param images - the catalogue.
* @returns the checked uses and the problems found.
*/
async function checkDeployment(deployment, flavors, images, databaseFlavors, availabilityZone) {
	const { uses, unparsed } = await readSpecUses(deployment);
	const problems = [];
	const flavorByValue = new Map();
	for (const flavor of flavors) {
		flavorByValue.set(flavor.id, flavor);
		flavorByValue.set(flavor.name, flavor);
	}
	const imageByValue = new Map();
	for (const image of images) {
		imageByValue.set(image.id, image);
		imageByValue.set(image.name, image);
	}
	for (const use of uses) {
		const flavor = use.flavor === void 0 ? void 0 : flavorByValue.get(use.flavor);
		if (use.flavor !== void 0 && flavor === void 0) problems.push({
			address: use.address,
			summary: `flavour "${use.flavor}" is not offered in this zone`,
			detail: "terraform validate accepts any string here, so the design looks correct and fails at apply. Choose one of the flavour ids this tool listed, or a zone that carries it."
		});
		const image = use.image === void 0 ? void 0 : imageByValue.get(use.image);
		if (use.image !== void 0 && image === void 0) problems.push({
			address: use.address,
			summary: `image "${use.image}" is not a public image in this region`,
			detail: "Only gold images are checked. An image id copied from another region, or a private image belonging to another account, will not resolve at apply."
		});
		if (flavor !== void 0 && image !== void 0) {
			if (flavor.diskGb > 0 && image.minDiskGb > flavor.diskGb) problems.push({
				address: use.address,
				summary: `image needs ${image.minDiskGb} GiB but flavour "${flavor.name}" has only ${flavor.diskGb} GiB of local disk`,
				detail: "This flavour carries its own disk and it is smaller than the image minimum. A flavour with no local disk (disk 0) boots from a system disk sized by `system_disk_size` instead, which is the usual arrangement."
			});
			if (image.minRamMb > flavor.ramMb) problems.push({
				address: use.address,
				summary: `image needs ${Math.round(image.minRamMb / 1024)} GiB but flavour "${flavor.name}" has ${Math.round(flavor.ramMb / 1024)} GiB`,
				detail: "The instance will not boot: the image requires more memory than the flavour provides."
			});
		}
	}
	for (const use of uses) {
		if (use.databaseFlavor === void 0) continue;
		if (use.engine === void 0) {
			problems.push({
				address: use.address,
				summary: "the db block names no engine",
				detail: "The engine decides which catalogue the spec belongs to, so a database without one cannot be checked or priced. Set `db { type = \"...\" }`."
			});
			continue;
		}
		const catalogue = databaseFlavors.get(use.engine) ?? [];
		if (catalogue.length === 0) {
			problems.push({
				address: use.address,
				summary: `RDS offers no ${use.engine} catalogue in this region`,
				detail: "The engine name must be the one RDS lists (MySQL, PostgreSQL, SQLServer, …). An unrecognised name returns nothing, which is indistinguishable from a region that does not carry the engine."
			});
			continue;
		}
		const spec = catalogue.find((entry) => entry.specCode === use.databaseFlavor);
		if (spec === void 0) {
			problems.push({
				address: use.address,
				summary: `spec "${use.databaseFlavor}" is not in the ${use.engine} catalogue`,
				detail: "terraform validate accepts any string for `flavor`, so the design looks correct and fails at apply. Choose a spec_code this tool listed."
			});
			continue;
		}
		if (!deployableInZone(spec, availabilityZone)) problems.push({
			address: use.address,
			summary: `spec "${use.databaseFlavor}" is not deployable in ${availabilityZone}`,
			detail: `The catalogue lists it for this region but marks ${availabilityZone} as unsupported. Place the instance in a zone the spec serves, or pick a spec that the zone carries.`
		});
	}
	return {
		specs: uses,
		problems,
		unparsed
	};
}
/**
* The database engine one block declares.
*
* It sits in a nested `db` block (`db { type = "MySQL" }`), which the parser
* reports as a list because the block may repeat.
*
* @param body - the resource body.
* @returns the engine, or `undefined`.
*/
function engineOf(body) {
	const db = body.db;
	const first = Array.isArray(db) ? db[0] : db;
	if (first === null || typeof first !== "object") return void 0;
	const type = first.type;
	return typeof type === "string" && !type.includes("${") ? type : void 0;
}
/**
* The database engines a deployment's configuration names.
*
* Read from the `db` blocks, so only the engines a design actually uses get
* queried.
*
* @param deployment - the deployment workspace directory.
* @returns the engine names, deduplicated.
*/
async function databaseEngines(deployment) {
	const { blocks } = await parseConfiguration(deployment);
	const engines = new Set();
	for (const block of blocks) {
		if (block.type !== "huaweicloud_rds_instance") continue;
		const engine = engineOf(block.body);
		if (engine !== void 0) engines.add(engine);
	}
	return [...engines];
}
/**
* The specs RDS offers for one engine.
*
* @param project - the region's project.
* @param engine - the engine name, e.g. `MySQL`.
* @returns the specs, empty when the region does not carry that engine.
*/
async function listDatabaseFlavors(project, engine) {
	const url = new URL(`https://rds.${project.region}.myhuaweicloud.com/v3/${project.id}/flavors/${encodeURIComponent(engine)}`);
	const response = await signedHttp("GET", url, "");
	if (response.status !== 200) return [];
	return readDatabaseFlavors(JSON.parse(response.body));
}

//#endregion
//#region src/existing.ts
/**
* The shape a caller sends for one existing resource.
*
* `type` is accepted in either spelling — the terraform type
* (`huaweicloud_vpc`) or RMS's short name (`vpc`) — because both are what a
* caller has to hand. RMS is the likelier source: it is the tool that lists
* what exists, and it answers with short names.
*
* `parent` is the containing resource's ID, which is how a caller says "this
* ECS is in that subnet". It is optional: a caller that does not know the
* placement still gets the box, at the root.
*/
const ExistingResourceSchema = z.object({
	id: z.string().min(1).describe("The cloud resource ID."),
	type: z.string().min(1).describe("The resource type as whoever reported it spelled it. From list_existing_resources that is the RMS `type` (\"vpcs\", \"securityGroups\", \"cloudservers\"); from a .tf it is the terraform type (\"huaweicloud_vpc\"). Do not translate between the two vocabularies — pass `provider` alongside an RMS type and this resolves it."),
	provider: z.string().optional().describe("The RMS provider the resource came from (\"vpc\", \"ecs\", \"rds\"). Needed when `type` is an RMS name and this tool has to resolve it: \"instances\" is a database under rds and an API gateway under apig, and the pair is what tells them apart."),
	properties: z.record(z.string(), z.unknown()).optional().describe("The `properties` object from list_existing_resources, copied verbatim. This is where the relationships live: when one property holds another resource's id, the two are connected. Pass it and the diagram is derived from the account itself, with no per-service knowledge."),
	name: z.string().optional().describe("Display name, when the cloud id is not the name."),
	parent: z.string().optional().describe("The containing resource's cloud ID, when known. An ECS's subnet, a subnet's VPC. Resources with no parent are drawn at the root."),
	cidr: z.string().optional().describe("Address range, for a VPC or subnet."),
	region: z.string().optional().describe("Region, when it is worth showing."),
	flavor: z.string().optional().describe("Specification, for a compute or database resource."),
	address: z.string().optional().describe("The terraform address this resource stands for, when the configuration references it — `huaweicloud_vpc.prod` for a VPC whose `.tf` block is omitted because it already exists. A `.tf` reference resolves only through this: the cloud name and the terraform label are independent, so no rule can derive one from the other.")
});
/**
* Terraform types, mapped to the node kinds a design diagram has.
*
* One vocabulary only, and that matters: this table answers for a `.tf` block.
* RMS answers with its own plurals (`vpcs`, `cloudservers`, `securityGroups`),
* which are a different vocabulary and are resolved by
* {@link resolveRmsType} from the provider/type pair instead. Mixing the two
* here produced entries that could never match anything the inventory sends.
*
* Terraform types lose the `huaweicloud_` prefix and any `_vN` suffix before
* lookup. Spelled out rather than assumed: `huaweicloud_vpc_subnet` reduces to
* `vpc_subnet`, not `subnet`, and a table written from the service names alone
* silently fails on every subnet.
*
* ## Why this table is small, and why that is not a coverage problem
*
* The provider has over a thousand resource types; this lists the ones a
* network topology is made of. Measured against the provider's own example
* corpus — 1368 resource instances of 438 distinct types — these kinds are 46%
* of the instances, and what they leave out is mostly resources the picture is
* not about: alarm rules, backups, parameter templates, key pairs,
* subscriptions.
*
* A wider table would draw those too. That is the trade this table refuses: a
* diagram is read by comparing boxes, and a box that represents nothing the
* reader is comparing against is noise in the place where signal has to fit.
* What is left out is reported by name instead, so nothing is hidden.
*/
const KIND_BY_SHORT_NAME = {
	vpc: "vpc",
	vpc_subnet: "subnet",
	networking_secgroup: "security-group",
	networking_secgroup_rule: "security-group-rule",
	compute_secgroup: "security-group",
	compute_instance: "compute",
	rds_instance: "database",
	dcs_instance: "database",
	dds_instance: "database",
	gaussdb_instance: "database",
	gaussdb_cassandra_instance: "database",
	gaussdb_mysql_instance: "database",
	gaussdb_opengauss_instance: "database",
	taurusdb_instance: "database",
	geminidb_instance: "database",
	dws_cluster: "database",
	nat_gateway: "gateway",
	nat_snat_rule: "gateway",
	vpc_eip: "gateway",
	elb_loadbalancer: "load-balancer",
	cce_cluster: "compute",
	cce_node: "compute",
	fgs_function: "compute",
	obs_bucket: "database",
	sfs_turbo: "database",
	evs_volume: "database"
};
/**
* What one configured resource is.
*
* This answers for a `.tf` block, whose type is the provider's own spelling. An
* account's resources do not come through here: the inventory already knows
* what each one is, and a table of its vocabulary would grow with every service
* — see `existing-topology.ts` for how that case is derived instead.
*
* @param type - a terraform type (`huaweicloud_vpc`) or the short name the
*   provider's own docs use (`vpc`).
* @returns the node kind, or `undefined` when the picture has none for it.
*/
function kindOfExisting(type) {
	const stripped = type.replace(/^huaweicloud_/, "").replace(/_v\d+$/, "");
	return KIND_BY_SHORT_NAME[stripped];
}
/** Every kind a node may take. */
const KINDS = new Set([
	"vpc",
	"subnet",
	"security-group",
	"security-group-rule",
	"gateway",
	"load-balancer",
	"compute",
	"database"
]);
/**
* What one described resource is.
*
* `type` is resolved on its own, which is the whole answer for a caller that
* sent a terraform type. A caller that copied an RMS `type` has a plural
* vocabulary ("vpcs", "cloudservers") that says nothing about what the resource
* IS — and `instances` is both a database and an API gateway, depending on the
* provider. So when `provider` is present it is used to disambiguate, and when
* the pair resolves to nothing the answer is `undefined`: the resource is real
* but this picture has no box for it.
*
* @param resource - the described resource.
* @returns the kind, or `undefined` when the picture has none for it.
*/
function kindOfResource(resource) {
	const stripped = resource.type.replace(/^huaweicloud_/, "").replace(/_v\d+$/, "");
	const direct = KIND_BY_SHORT_NAME[stripped] ?? resolveRmsType(resource.provider, stripped);
	return direct !== void 0 && KINDS.has(direct) ? direct : void 0;
}
/**
* The kind an RMS plural type takes, given the provider that reported it.
*
* RMS names resources in the plural and per service, which is a second
* vocabulary — not a translation of the first, and not derivable from it. It
* exists because the inventory is the likeliest thing a caller has to hand, and
* a caller should not have to translate what it was given.
*
* The provider is what makes it unambiguous: `instances` is an RDS database and
* an APIG gateway, and the same word means neither thing on its own. That is
* the reason the pair is required rather than either half.
*
* A service absent from this table draws nothing, which is the correct failure:
* the caller is told the resource is outside the picture rather than shown a
* box whose shape was guessed.
*
* @param provider - the RMS provider, or undefined when the caller omitted it.
* @param type - the RMS type with the terraform prefix already stripped.
* @returns the kind, or `undefined` when the pair has no box.
*/
function resolveRmsType(provider, type) {
	if (provider === void 0) return void 0;
	switch (`${provider}/${type}`) {
		case "vpc/vpcs": return "vpc";
		case "vpc/subnets": return "subnet";
		case "vpc/securityGroups": return "security-group";
		case "ecs/cloudservers": return "compute";
		case "elb/loadbalancers": return "load-balancer";
		case "nat/natGateways": return "gateway";
		case "cce/clusters": return "compute";
		case "cce/nodes": return "compute";
		case "rds/instances": return "database";
		default: return void 0;
	}
}

//#endregion
//#region src/network-checks.ts
/**
* Parse a dotted-quad CIDR into its network number and prefix length.
*
* @param text - a value such as `10.0.1.0/24`.
* @returns the parsed CIDR, or `undefined` when the text is not one.
*/
function parseCidr(text) {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(text.trim());
	if (match === null) return void 0;
	const octets = match.slice(1, 5).map((part) => Number(part));
	if (octets.some((octet) => octet > 255)) return void 0;
	const prefix = Number(match[5]);
	if (prefix > 32) return void 0;
	const base = octets.reduce((acc, octet) => acc * 256 + octet, 0);
	return {
		base: base >>> 0,
		prefix
	};
}
/** The first and last address a CIDR denotes, both inclusive. */
function range(cidr) {
	const mask = cidr.prefix === 0 ? 0 : 4294967295 << 32 - cidr.prefix >>> 0;
	const first = (cidr.base & mask) >>> 0;
	const size = 2 ** (32 - cidr.prefix);
	return {
		first,
		last: first + size - 1 >>> 0
	};
}
/** Whether two CIDRs share any address. */
function overlaps(a, b) {
	const left = range(a);
	const right = range(b);
	return left.first <= right.last && right.first <= left.last;
}
/** Whether `inner` is fully inside `outer`. */
function contains(outer, inner) {
	const a = range(outer);
	const b = range(inner);
	return b.first >= a.first && b.last <= a.last;
}
/** Render an address and prefix back as text, for a finding. */
function formatCidr(cidr) {
	const mask = cidr.prefix === 0 ? 0 : 4294967295 << 32 - cidr.prefix >>> 0;
	const base = (cidr.base & mask) >>> 0;
	const octets = [
		24,
		16,
		8,
		0
	].map((shift) => base >>> shift & 255);
	return `${octets.join(".")}/${cidr.prefix}`;
}
/** Ports a rule opens that should not face the whole internet. */
const SENSITIVE_PORTS = new Map([
	["22", "SSH"],
	["23", "Telnet"],
	["3389", "RDP (Windows remote desktop)"],
	["3306", "MySQL"],
	["5432", "PostgreSQL"],
	["6379", "Redis"],
	["27017", "MongoDB"],
	["9200", "Elasticsearch"]
]);
/**
* Every design problem the configuration contains, most severe first.
*
* Two families, and they need different inputs. The security-group checks read
* the configuration alone — a rule's exposure is a fact about that rule. The
* address-plan checks need the account too: whether a new subnet collides with
* one already deployed cannot be answered from the file that does not mention
* it.
*
* @param blocks - the deployment's resource blocks.
* @param existing - the resources the caller reported as already present.
* @param byAddress - every known node, by terraform address, as the topology
*   derived it. Only its keys are read, so the node ids a finding names agree
*   with the ones a reader can find in the recorded deployment.
* @returns the findings, most severe first, each naming its resources.
*/
function findProblems(blocks, byAddress, existing = []) {
	const findings = [];
	findings.push(...checkSubnets(blocks, byAddress, existing));
	findings.push(...checkSecurityGroups(blocks));
	return findings.sort((a, b) => a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1);
}
/**
* The subnets an existing-resource list contributes, already placed.
*
* Only what the caller supplied: a CIDR it did not give is a subnet whose range
* this module cannot know, and it takes no part in the overlap comparison —
* reporting a collision against an unknown range would be an invention.
*
* The `vpc` is the cloud ID of the parent, which is also the node address the
* topology gives an existing VPC. A new subnet's reference is normalised to the
* same address before the comparison, so both sides name one thing one way.
*
* @param existing - the resources the caller reported.
* @returns one entry per subnet with a CIDR.
*/
function existingSubnets(existing) {
	const placed = [];
	for (const resource of existing) {
		if (kindOfResource(resource) !== "subnet") continue;
		const cidr = resource.cidr === void 0 ? void 0 : parseCidr(resource.cidr);
		if (cidr === void 0) continue;
		placed.push({
			address: `${resource.name ?? resource.id} (existing)`,
			cidr,
			vpc: resource.parent,
			existing: true
		});
	}
	return placed;
}
function checkSubnets(blocks, byAddress, existing = []) {
	/**
	* The terraform address a VPC reference resolved to, when the VPC is not in
	* this configuration. An existing VPC is keyed in `vpcCidr` under both its
	* cloud id and the address the caller assigned, so a subnet written to reuse
	* one can be compared against it AND against existing subnets that name the
	* same VPC by cloud id.
	*/
	const existingVpcByAddress = new Map();
	for (const resource of existing) {
		if (kindOfResource(resource) !== "vpc" || resource.address === void 0) continue;
		existingVpcByAddress.set(resource.address, resource.id);
	}
	const findings = [];
	const vpcCidr = new Map();
	for (const block of blocks) {
		if (block.type !== "huaweicloud_vpc" && block.type !== "huaweicloud_vpc_v1") continue;
		const cidr = literalOf(block.body, "cidr");
		const parsed = cidr === void 0 ? void 0 : parseCidr(cidr);
		if (parsed !== void 0) vpcCidr.set(`${block.type}.${block.name}`, parsed);
	}
	for (const resource of existing) {
		if (kindOfResource(resource) !== "vpc" || resource.cidr === void 0) continue;
		const parsed = parseCidr(resource.cidr);
		if (parsed === void 0) continue;
		for (const key of [resource.address, resource.id]) if (key !== void 0) vpcCidr.set(key, parsed);
	}
	/** Subnets that resolved to a concrete CIDR, for the overlap comparison. */
	const placed = [];
	for (const block of blocks) {
		if (block.type !== "huaweicloud_vpc_subnet" && block.type !== "huaweicloud_vpc_subnet_v1") continue;
		const address = `${block.type}.${block.name}`;
		const cidrText = literalOf(block.body, "cidr");
		const cidr = cidrText === void 0 ? void 0 : parseCidr(cidrText);
		if (cidr === void 0) continue;
		const referenced = referencesOf(block.body).find((ref) => vpcCidr.has(ref));
		const vpc = referenced === void 0 ? void 0 : existingVpcByAddress.get(referenced) ?? referenced;
		if (vpc !== void 0) {
			const parent = vpcCidr.get(vpc);
			if (parent !== void 0 && !contains(parent, cidr)) findings.push({
				severity: "error",
				summary: `${address} (${formatCidr(cidr)}) is outside its VPC ${vpc} (${formatCidr(parent)})`,
				detail: "A subnet must lie entirely inside its VPC address range. Terraform accepts this because it never compares the two, and the cloud refuses it at apply time with a message about the VPC rather than the subnet.",
				addresses: [address, vpc]
			});
		}
		const gateway = literalOf(block.body, "gateway_ip");
		const gatewayCidr = gateway === void 0 ? void 0 : parseCidr(`${gateway}/32`);
		if (gatewayCidr !== void 0 && !contains(cidr, gatewayCidr)) findings.push({
			severity: "error",
			summary: `${address} has a gateway_ip (${gateway}) outside its own CIDR (${formatCidr(cidr)})`,
			detail: "Every host in the subnet reaches the network through this address. Outside the subnet range there is nothing to route through, and the subnet is unusable.",
			addresses: [address]
		});
		placed.push({
			address,
			cidr,
			vpc
		});
	}
	placed.push(...existingSubnets(existing));
	for (let i = 0; i < placed.length; i += 1) for (let j = i + 1; j < placed.length; j += 1) {
		const a = placed[i];
		const b = placed[j];
		if (a === void 0 || b === void 0) continue;
		if (!overlaps(a.cidr, b.cidr)) continue;
		const sameVpc = a.vpc !== void 0 && a.vpc === b.vpc;
		if (!sameVpc) continue;
		const involvesExisting = a.existing === true || b.existing === true;
		findings.push({
			severity: "error",
			summary: `${a.address} (${formatCidr(a.cidr)}) overlaps ${b.address} (${formatCidr(b.cidr)})`,
			detail: involvesExisting ? "One of these subnets already exists, so its range is not this design's to choose. Two subnets in one VPC cannot share addresses: move the new subnet to a free range inside the VPC, or reuse the existing one instead of cutting another." : "Two subnets in one VPC cannot share addresses. This is the failure that costs the most: the first apply succeeds, and the second fails once the first subnet exists and cannot be moved.",
			addresses: [a.address, b.address].filter((address) => !address.endsWith(" (existing)"))
		});
	}
	return findings;
}
/**
* Rules that expose a service to the whole internet.
*
* Only `ingress` is considered. `egress` to `0.0.0.0/0` is the default that
* every working subnet needs, so reporting it would bury the real findings.
*
* `ports` is a string in this provider (`"22"`, `"80,443"`, `"1-1024"`), so a
* range is expanded only when it is small enough to be worth listing; a rule
* that opens a wide range is reported by the range itself.
*
* @param blocks - the deployment's resource blocks.
* @returns findings for world-open rules.
*/
function checkSecurityGroups(blocks) {
	const findings = [];
	for (const block of blocks) {
		if (!block.type.startsWith("huaweicloud_networking_secgroup_rule")) continue;
		const address = `${block.type}.${block.name}`;
		const direction = literalOf(block.body, "direction");
		if (direction !== "ingress") continue;
		const remote = literalOf(block.body, "remote_ip_prefix");
		if (remote !== "0.0.0.0/0" && remote !== "::/0") continue;
		const ports = literalOf(block.body, "ports");
		if (ports === void 0) {
			findings.push({
				severity: "warning",
				summary: `${address} admits every port from ${remote}`,
				detail: "A rule with no `ports` value opens the whole protocol range to the internet. Restrict it to the ports the workload actually serves.",
				addresses: [address]
			});
			continue;
		}
		const exposed = sensitivePortsIn(ports);
		if (exposed.length === 0) continue;
		findings.push({
			severity: "warning",
			summary: `${address} admits ${exposed.join(", ")} from ${remote}`,
			detail: "These ports are administrative or database endpoints. Open to 0.0.0.0/0 they are reachable by anyone who can route to the address. Restrict `remote_ip_prefix` to the office or bastion range, or reach the service through a jump host.",
			addresses: [address]
		});
	}
	return findings;
}
/**
* Which sensitive services a `ports` value names.
*
* @param ports - the rule's port list: `"22"`, `"80,443"`, or `"1-1024"`.
* @returns `service (port)` labels, in ascending port order, so the finding
*   names the exact port and not only the service — a reader fixing the rule
*   needs the number.
*/
function sensitivePortsIn(ports) {
	const exposed = [];
	const see = (port, service) => {
		if (exposed.some((entry) => entry.port === port)) return;
		exposed.push({
			port,
			service
		});
	};
	for (const part of ports.split(",")) {
		const piece = part.trim();
		if (piece === "") continue;
		const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(piece);
		if (rangeMatch !== null) {
			const from = Number(rangeMatch[1]);
			const to = Number(rangeMatch[2]);
			for (const [port, service] of SENSITIVE_PORTS) {
				const value = Number(port);
				if (value >= from && value <= to) see(value, service);
			}
			continue;
		}
		const named = SENSITIVE_PORTS.get(piece);
		if (named !== void 0) see(Number(piece), named);
	}
	return exposed.sort((a, b) => a.port - b.port).map((entry) => `${entry.service} (${entry.port})`);
}

//#endregion
//#region src/topology.ts
/**
* Display order for node kinds.
*
* Siblings are drawn in this order so a diagram reads top-down as the network
* is actually built: the VPC, then the subnets cut from it, then what admits
* traffic into them. Without it the order is whatever the HCL parser happened
* to return, which is not the file's order and not any order a reader can
* predict. Computes and databases come last, because they are what the network
* is FOR and they sit at the deepest level.
*/
const KIND_ORDER = [
	"vpc",
	"subnet",
	"security-group",
	"security-group-rule",
	"load-balancer",
	"gateway",
	"compute",
	"database"
];
/** Where a kind sits in {@link KIND_ORDER}. */
function kindRank(kind) {
	const index = KIND_ORDER.indexOf(kind);
	return index === -1 ? KIND_ORDER.length : index;
}
/**
* The node kind a configured resource type takes, when the picture has one.
*
* Deliberately the SAME table the existing-resource side reads
* ({@link kindOfExisting}), because a resource is the same thing whether it is
* being created or adopted: a `huaweicloud_rds_instance` in the `.tf` and one
* reported by `list_existing_resources` must take one colour and one
* containment rule. Two tables would let those drift, and the drift would show
* up as a resource drawn differently depending on where it came from.
*
* `undefined` means the resource is not part of the topology. It is NOT drawn
* at the root: an unclassified box would read as "this belongs nowhere in
* particular", which is a claim about placement that nothing checked.
*
* @param type - the terraform resource type.
* @returns the node kind, or `undefined` when the picture is not about it.
*/
function kindOfType(type) {
	return kindOfExisting(type);
}
/**
* The connection a resource establishes, when it establishes one.
*
* These resources are NOT boxes. A peering connection has no location of its
* own; drawing it as a node would put a box in the network that contains
* nothing, and would leave the two VPCs it joins looking unrelated. So it is
* recognised here and becomes an edge instead.
*
* Each specification says which attribute names the second network:
*
*   - a peering names its peer in `peer_vpc_id`;
*   - an endpoint names the service it reaches in `service_id` — usually
*     another account's endpoint service, which is the thing the endpoint makes
*     the VPC able to reach;
*   - a route names its next hop in `next_hop`, or falls through to any other
*     reference it makes.
*
* The first network is always `vpc_id`, which every one of them carries.
*/
const CONNECTION_SPECS = {
	huaweicloud_vpc_peering_connection: {
		kind: "peering",
		farSide: ["peer_vpc_id"]
	},
	huaweicloud_vpcep_endpoint: {
		kind: "endpoint",
		farSide: ["service_id"]
	},
	huaweicloud_vpcep_service: {
		kind: "endpoint",
		farSide: []
	},
	huaweicloud_vpc_route: {
		kind: "route",
		farSide: ["next_hop", "route_table_id"]
	}
};
/**
* Every connection the configuration establishes.
*
* Resolved against the node addresses the topology derived, so a connection
* whose far side is not in this deployment (a peer in another account, an
* endpoint service published elsewhere) yields an edge with a missing end and
* is skipped by the renderer — reported rather than drawn to an invented box.
*
* ## Why an endpoint needs the hop through its service
*
* `huaweicloud_vpcep_endpoint.service_id` names an endpoint SERVICE, which is
* not a box in the picture — it is an entry point. What the endpoint actually
* buys the VPC is reachability to whatever that service publishes, and when the
* service is in this configuration its `vpc_id` IS the far network. So the hop
* is followed: endpoint → service → its VPC.
*
* When the service belongs to another account the hop finds nothing, and no
* edge is drawn. That is the honest answer — the far VPC is not in this
* deployment, and inventing a box for it would place a network this design does
* not own.
*
* @param blocks - every resource block.
* @param byAddress - the nodes, by address.
* @returns one entry per connection resource.
*/
function connectionsIn(blocks, byAddress) {
	const serviceVpc = new Map();
	for (const block of blocks) {
		if (block.type !== "huaweicloud_vpcep_service") continue;
		const vpc = resolveVpc(block.body.vpc_id, byAddress);
		if (vpc !== void 0) serviceVpc.set(`${block.type}.${block.name}`, vpc);
	}
	const connections = [];
	for (const block of blocks) {
		const spec = CONNECTION_SPECS[block.type];
		if (spec === void 0) continue;
		const address = `${block.type}.${block.name}`;
		const from = resolveVpc(block.body.vpc_id, byAddress);
		const to = spec.farSide.length === 0 ? void 0 : spec.farSide.map((attribute) => resolveFarSide(block.body[attribute], byAddress, serviceVpc)).find((target) => target !== void 0);
		connections.push({
			address,
			type: block.type,
			kind: spec.kind,
			from,
			to
		});
	}
	return connections;
}
/**
* The network an attribute leads to, following an endpoint service when it names one.
*
* @param value - the attribute's value as written.
* @param byAddress - the nodes, by address.
* @param serviceVpc - endpoint service address → the VPC it belongs to.
* @returns the far VPC's address, or `undefined` when it is not in this design.
*/
function resolveFarSide(value, byAddress, serviceVpc) {
	for (const text of stringsIn(value)) for (const address of addressesOf(text)) {
		if (byAddress.has(address)) return address;
		const vpc = serviceVpc.get(address);
		if (vpc !== void 0) return vpc;
	}
	return void 0;
}
/**
* The VPC address an attribute names, when it names one.
*
* @param value - the attribute's value as written.
* @param byAddress - the nodes, by address.
* @returns the VPC's address, or `undefined`.
*/
function resolveVpc(value, byAddress) {
	for (const text of stringsIn(value)) for (const address of addressesOf(text)) if (byAddress.get(address)?.kind === "vpc") return address;
	return void 0;
}
const PARENT_ATTRIBUTE = {
	subnet: {
		attribute: "vpc_id",
		parentKind: "vpc"
	},
	"security-group-rule": {
		attribute: "security_group_id",
		parentKind: "security-group"
	},
	compute: {
		block: "network",
		attribute: "uuid",
		parentKind: "subnet"
	},
	database: {
		attribute: "subnet_id",
		parentKind: "subnet"
	}
};
/** Attributes worth showing on a node's box, per kind. */
const DISPLAY_ATTRIBUTES = {
	vpc: ["name", "cidr"],
	subnet: [
		"name",
		"cidr",
		"availability_zone",
		"gateway_ip"
	],
	"security-group": ["name"],
	"security-group-rule": [
		"direction",
		"ports",
		"remote_ip_prefix",
		"remote_group_id"
	],
	gateway: ["name"],
	"load-balancer": ["name"],
	compute: [
		"name",
		"flavor_id",
		"image_id"
	],
	database: [
		"name",
		"flavor",
		"engine"
	]
};
/**
* Derive the whole topology from resource blocks.
*
* @param blocks - every resource block across the deployment's `.tf` files.
* @returns the nested picture, the flat node list, and the findings.
*/
function deriveTopology(blocks, existing = []) {
	const byAddress = new Map();
	const order = [];
	const omittedCounts = new Map();
	for (const block of blocks) {
		const kind = kindOfType(block.type);
		if (kind === void 0) {
			if (CONNECTION_SPECS[block.type] === void 0) omittedCounts.set(block.type, (omittedCounts.get(block.type) ?? 0) + 1);
			continue;
		}
		const node = {
			address: `${block.type}.${block.name}`,
			type: block.type,
			name: block.name,
			kind,
			existing: false,
			parent: void 0,
			ancestors: [],
			facts: displayFacts(block, kind),
			children: []
		};
		byAddress.set(node.address, node);
		order.push(node);
	}
	for (const resource of existing) {
		const kind = kindOfResource(resource);
		if (kind === void 0) {
			omittedCounts.set(resource.type, (omittedCounts.get(resource.type) ?? 0) + 1);
			continue;
		}
		const node = {
			address: resource.id,
			type: resource.type,
			name: resource.name ?? resource.id,
			kind,
			existing: true,
			parent: void 0,
			ancestors: [],
			facts: existingFacts(resource),
			children: []
		};
		byAddress.set(node.address, node);
		order.push(node);
	}
	for (const block of blocks) {
		const node = byAddress.get(`${block.type}.${block.name}`);
		if (node === void 0) continue;
		const rule = PARENT_ATTRIBUTE[node.kind];
		if (rule === void 0) continue;
		const value = bodyForRule(block.body, rule);
		const target = matchReferenceTarget(value, byAddress, rule.parentKind) ?? matchExistingTarget(value, rule.parentKind, existing, byAddress);
		if (target !== void 0) node.parent = target;
	}
	for (const resource of existing) {
		const node = byAddress.get(resource.id);
		if (node === void 0 || resource.parent === void 0) continue;
		const parent = byAddress.get(resource.parent);
		if (parent !== void 0) node.parent = parent.address;
	}
	for (const node of order) {
		if (node.parent === void 0) continue;
		byAddress.get(node.parent)?.children.push(node);
	}
	for (const node of order) {
		let cursor = node.parent;
		const seen = new Set([node.address]);
		while (cursor !== void 0 && !seen.has(cursor)) {
			seen.add(cursor);
			const ancestor = byAddress.get(cursor);
			if (ancestor === void 0) break;
			node.ancestors.push(cursor);
			cursor = ancestor.parent;
		}
	}
	const sortByKind = (nodes) => {
		nodes.sort((a, b) => kindRank(a.kind) - kindRank(b.kind));
		for (const node of nodes) sortByKind(node.children);
	};
	sortByKind(order);
	return {
		roots: order.filter((node) => node.parent === void 0).map(freezeNode),
		nodes: order.map(freezeNode),
		findings: findProblems(blocks, byAddress, existing),
		kinds: [...new Set(order.map((node) => node.kind))],
		connections: connectionsIn(blocks, byAddress),
		omitted: [...omittedCounts.entries()].map(([type, count]) => ({
			type,
			count
		})).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
	};
}
/**
* The facts worth showing on an existing resource's box.
*
* Only what the caller supplied. There is no configuration to read them from,
* and inventing a value (filling a missing CIDR with the VPC's) would put a
* fact on the picture that nothing checked.
*
* @param resource - one existing resource.
* @returns the facts, in a fixed order so two diagrams read the same way.
*/
function existingFacts(resource) {
	const facts = [];
	if (resource.cidr !== void 0) facts.push({
		key: "cidr",
		value: resource.cidr
	});
	if (resource.flavor !== void 0) facts.push({
		key: "flavor",
		value: resource.flavor
	});
	if (resource.region !== void 0) facts.push({
		key: "region",
		value: resource.region
	});
	return facts;
}
/**
* The existing resource a reference stands for, when the reference names a
* resource this configuration does not declare.
*
* That is the normal case for a new subnet cut from a VPC that already exists:
* the `.tf` says `vpc_id = huaweicloud_vpc.prod.id` and declares no
* `huaweicloud_vpc.prod`, because that VPC is not this deployment's to create.
*
* The correspondence comes from the caller's `address` field, not from a name.
* A cloud name (`prod-vpc`) and a terraform label (`prod`) are independent
* choices; deriving one from the other would be a guess, and a subnet nested
* into the wrong VPC looks correct while being wrong. An existing resource
* without `address` is one nothing references, which is a legitimate thing to
* draw.
*
* @param value - the attribute's value as written.
* @param expectedKind - the kind the container must have.
* @param existing - the resources the caller reported.
* @param byAddress - every node, by address.
* @returns the matching existing node's address, or `undefined`.
*/
function matchExistingTarget(value, expectedKind, existing, byAddress) {
	const byTerraformAddress = new Map();
	for (const resource of existing) {
		if (kindOfResource(resource) !== expectedKind) continue;
		if (resource.address === void 0) continue;
		if (!byTerraformAddress.has(resource.address)) byTerraformAddress.set(resource.address, resource.id);
	}
	for (const text of stringsIn(value)) for (const address of addressesOf(text)) {
		const id = byTerraformAddress.get(address);
		if (id !== void 0 && byAddress.has(id)) return id;
	}
	return void 0;
}
/**
* The body to search for a node's container.
*
* For a top-level attribute that is the body itself. For a nested block it is
* the block's members, flattened — a compute instance may declare several
* `network` blocks and the subnet is whichever `uuid` resolves first, which is
* what {@link matchReferenceTarget} already does over a list.
*
* @param body - the resource block's body.
* @param rule - how this kind finds its container.
* @returns the value to search.
*/
function bodyForRule(body, rule) {
	return "block" in rule ? body[rule.block] : body[rule.attribute];
}
/**
* Freeze one node and its subtree into the public shape.
*
* `ancestors` runs root-most last (`[parent, grandparent, …]`), so the first
* entry is the box this one is drawn inside and the rest say which VPC that
* box belongs to.
*/
function freezeNode(node) {
	return {
		address: node.address,
		type: node.type,
		name: node.name,
		kind: node.kind,
		existing: node.existing,
		parent: node.parent,
		ancestors: node.ancestors,
		facts: node.facts,
		children: node.children.map(freezeNode)
	};
}
/**
* The address one attribute points at, when it points at a known node of the
* expected kind.
*
* The value may reach through several resources; the first reference that
* resolves to a node of the expected kind is the one that decides containment.
* A target that is missing, or is of another kind, drops containment rather
* than guessing.
*
* @param value - the attribute's value as written.
* @param byAddress - every node, by address.
* @param expectedKind - the kind the target must have.
* @returns the target's address, or `undefined`.
*/
function matchReferenceTarget(value, byAddress, expectedKind) {
	for (const text of stringsIn(value)) for (const address of addressesOf(text)) if (byAddress.get(address)?.kind === expectedKind) return address;
	return void 0;
}
/** Every address written in one string. */
function addressesOf(text) {
	const found = [];
	const re = /\$\{\s*([\p{L}_][\p{L}\p{N}_-]*)\.([\p{L}_][\p{L}\p{N}_-]*)/gu;
	for (const match of text.matchAll(re)) {
		const [, type, name$1] = match;
		if (type !== void 0 && name$1 !== void 0) found.push(`${type}.${name$1}`);
	}
	return found;
}
/**
* The attributes worth showing on a node's box.
*
* A fact appears when it is a literal, or when it names another resource — a
* relationship a reader wants to see (`security_group_id =
* huaweicloud_networking_secgroup.web.id`). An attribute set to a variable is
* omitted: `var.subnet_cidr` says nothing about the network that will exist,
* and showing it would put unresolvable text on the picture.
*
* @param block - the resource block.
* @param kind - its node kind.
* @returns the facts, in the kind's configured order.
*/
function displayFacts(block, kind) {
	const facts = [];
	for (const key of DISPLAY_ATTRIBUTES[kind] ?? []) {
		const literal = literalOf(block.body, key);
		if (literal !== void 0) {
			facts.push({
				key,
				value: literal
			});
			continue;
		}
		const raw = block.body[key];
		const reference = typeof raw === "string" ? firstReference(raw) : void 0;
		if (reference !== void 0) facts.push({
			key,
			value: reference
		});
	}
	return facts;
}
/**
* The relationships a renderer should draw as lines.
*
* Two sources, and they mean different things:
*
*   1. **A reference** — one resource names another, and the nesting does not
*      already express it. Every subnet references its VPC's `id`, and the
*      subnet is also nested inside that VPC; drawing both puts an arrow from
*      each subnet to the box that already contains it, which reads as a
*      connection between peers and is the one thing the picture must not say.
*      Containment is expressed by the nesting alone.
*   2. **A connection** — a peering, an endpoint or a route joins two VPCs.
*      These are not references at all: the resource exists to state that the
*      two networks can reach each other, so it becomes a LABELLED edge and the
*      resource itself is not a box.
*
* References to resources the topology does not know (a `data.` source, a
* variable's members) are dropped: an edge needs two boxes, and inventing one
* would present a relationship that may not exist.
*
* @param blocks - every resource block.
* @param topology - the derived topology, whose addresses are the drawable ones.
* @returns one entry per drawable relationship.
*/
function edgesOf(blocks, topology) {
	const known = new Set(topology.nodes.map((node) => node.address));
	const parentOf = new Map(topology.nodes.map((node) => [node.address, node.parent]));
	const seen = new Set();
	const edges = [];
	for (const connection of topology.connections) {
		const { from, to } = connection;
		if (from === void 0 || to === void 0 || from === to) continue;
		if (!known.has(from) || !known.has(to)) continue;
		const key = `${from}\u0000${to}\u0000${connection.kind}`;
		if (seen.has(key)) continue;
		seen.add(key);
		edges.push({
			from,
			to,
			connection: connection.kind
		});
	}
	for (const block of blocks) {
		const from = `${block.type}.${block.name}`;
		if (!known.has(from)) continue;
		for (const reference of referencesOf(block.body)) {
			if (!known.has(reference) || reference === from) continue;
			if (parentOf.get(from) === reference) continue;
			const key = `${from}\u0000${reference}`;
			if (seen.has(key)) continue;
			seen.add(key);
			edges.push({
				from,
				to: reference
			});
		}
	}
	return edges;
}

//#endregion
//#region src/layout.ts
/**
* Horizontal space one character of a label takes.
*
* Measured against the font the diagram is drawn with: the renderer emits
* `font-size: 16` with a sans-serif face, whose average advance is a little
* over half an em. 9.6 is 0.6em, which is slightly generous — a box that is a
* few pixels too wide reads as padding, and one that is too narrow truncates a
* name.
*/
const CHAR_WIDTH = 9.6;
/** Line height for a label at that size. */
const LINE_HEIGHT = 22;
/** Line height for a detail line, which is drawn a size smaller. */
const DETAIL_LINE_HEIGHT = 17;
/**
* The text a box carries, with its count in brackets.
*
* `sg-postgresql [1]` rather than a separate figure: the count qualifies the
* name, and putting it there keeps the box one line of identity instead of two
* blocks a reader has to associate.
*
* @param label - the box's own label.
* @param figure - the count, when there is one.
* @returns the label with the count appended.
*/
function labelWithFigure(label, figure) {
	return figure === void 0 ? label : `${label} [${figure}]`;
}
/**
* The height of a container's title band, including its detail lines.
*
* A container's own label sits at the top of the band and each detail line
* under it, so the band has to be tall enough for both — plus the gap that
* keeps the last line clear of the first row of children.
*
* `measure` sizes the box with this and `place` positions the children with it.
* Those two must be the same number: a band sized for the label alone puts the
* first row of children where the detail lines are drawn, and the lines land on
* top of the child boxes.
*
* @param detail - the container's detail lines.
* @returns the band height in pixels.
*/
function bandHeight(detail) {
	return detail.length === 0 ? TITLE_BAND : TITLE_BAND + detail.length * DETAIL_LINE_HEIGHT + SIBLING_GAP / 2;
}
/**
* The width the widest detail line needs.
*
* @param detail - the lines under a container's label.
* @returns the width in pixels, 0 when there are none.
*/
function textWidthOf(detail) {
	return detail.length === 0 ? 0 : Math.max(...detail.map((line) => textWidth(line)));
}
/** Space between a container's border and its contents. */
const PADDING$1 = 16;
/** Space between sibling boxes. */
const SIBLING_GAP = 20;
/**
* The band at a container's top that holds its own label.
*
* 34, not the 26 that would fit a 13px line exactly: the label's baseline sits
* 24 below the top edge, so text occupies roughly 18–30 and leaves 4px above
* and 4px below. A band sized to the type exactly reads as pressed against the
* frame, which is the thing this margin exists to prevent.
*/
const TITLE_BAND = 34;
/** The narrowest a leaf box is allowed to be, so a short name is not a sliver. */
const MIN_LEAF_WIDTH = 120;
/**
* The width a label needs.
*
* @param label - the text on the box.
* @returns its width in pixels.
*/
function textWidth(label) {
	return label.length * CHAR_WIDTH;
}
/**
* The extent of a set of boxes packed into a given number of columns.
*
* @param sizes - the child extents.
* @param columns - how many share a row.
* @returns the packed width and height.
*/
function pack(sizes, columns) {
	const rows = Math.ceil(sizes.length / columns);
	let width = 0;
	let height = 0;
	for (let row = 0; row < rows; row++) {
		const slice = sizes.slice(row * columns, (row + 1) * columns);
		width = Math.max(width, slice.reduce((sum, size) => sum + size.width, 0) + SIBLING_GAP * (slice.length - 1));
		height += Math.max(...slice.map((size) => size.height)) + (row < rows - 1 ? SIBLING_GAP : 0);
	}
	return {
		width,
		height
	};
}
/**
* The column count that packs a set of boxes into the least elongated block.
*
* The measure is logarithmic, so a block twice as wide as it is tall scores the
* same as one twice as tall as it is wide. A linear measure would call a wide
* strip "close enough" whenever the target were small, which is the failure
* this whole module exists to avoid.
*
* @param sizes - the child extents.
* @returns the best column count, at least 1.
*/
function squarestColumns(sizes) {
	let best = 1;
	let bestError = Infinity;
	const limit = Math.min(sizes.length, 4);
	for (let columns = 1; columns <= limit; columns++) {
		const packed = pack(sizes, columns);
		const error = Math.abs(Math.log(packed.width / packed.height));
		if (error < bestError) {
			bestError = error;
			best = columns;
		}
	}
	return best;
}
/**
* Measure a tree, bottom up.
*
* @param node - the node to measure.
* @returns its extent and its children's, all positioned at the origin.
*/
function measure(node) {
	if (node.children.length === 0) {
		const detail$1 = node.detail ?? [];
		const label = labelWithFigure(node.label, node.figure);
		const widest = Math.max(textWidth(label), ...detail$1.map((line) => textWidth(line)));
		return {
			node,
			width: Math.max(widest + PADDING$1 * 2, MIN_LEAF_WIDTH),
			height: LINE_HEIGHT + PADDING$1 + detail$1.length * DETAIL_LINE_HEIGHT,
			columns: 1,
			children: []
		};
	}
	const children = equalWidth(node.children.map((child) => measure(child)));
	const columns = squarestColumns(children);
	const packed = pack(children, columns);
	const detail = node.detail ?? [];
	return {
		node,
		width: Math.max(packed.width, textWidthOf(detail)) + PADDING$1 * 2,
		height: packed.height + bandHeight(detail) + PADDING$1,
		columns,
		children
	};
}
/**
* Give every sibling the width of the widest one.
*
* The width is applied to each child's OWN width, so a container among them
* keeps room for its own contents; only the excess is added, never taken away.
* Heights are left alone — a tall container beside a short leaf is a real
* difference, and equalising it would pad every leaf to the size of a VPC.
*
* @param siblings - the measured children of one parent.
* @returns the same children, widened to a common width.
*/
function equalWidth(siblings) {
	if (siblings.length < 2) return [...siblings];
	const widest = Math.max(...siblings.map((child) => child.width));
	return siblings.map((child) => child.width === widest ? child : {
		...child,
		width: widest
	});
}
/**
* Position a measured tree, top down.
*
* @param measured - the tree to place.
* @param x - the left edge to place it at.
* @param y - the top edge to place it at.
* @param depth - the nesting depth, for the caller's styling.
* @returns the placed boxes.
*/
function place(measured, x, y, depth) {
	const self = {
		id: measured.node.id,
		label: measured.node.label,
		x,
		y,
		width: measured.width,
		height: measured.height,
		depth,
		existing: measured.node.existing === true,
		provider: measured.node.provider ?? "",
		detail: measured.node.detail ?? [],
		figure: measured.node.figure,
		children: []
	};
	if (measured.children.length === 0) return [self];
	const direct = [];
	const descendants = [];
	const rows = Math.ceil(measured.children.length / measured.columns);
	let cursorY = y + bandHeight(measured.node.detail ?? []);
	for (let row = 0; row < rows; row++) {
		const slice = measured.children.slice(row * measured.columns, (row + 1) * measured.columns);
		const rowWidth = slice.reduce((sum, child) => sum + child.width, 0) + SIBLING_GAP * (slice.length - 1);
		let cursorX = x + PADDING$1 + (measured.width - PADDING$1 * 2 - rowWidth) / 2;
		for (const child of slice) {
			const [self_, ...rest] = place(child, cursorX, cursorY, depth + 1);
			direct.push(self_);
			descendants.push(self_, ...rest);
			cursorX += child.width + SIBLING_GAP;
		}
		cursorY += Math.max(...slice.map((child) => child.height)) + SIBLING_GAP;
	}
	return [{
		...self,
		children: direct
	}, ...descendants];
}
/**
* Lay out a tree of nested boxes.
*
* ## How the roots are arranged
*
* The roots are the same layer of the picture — a VPC, a band of shared
* services — so they are packed beside each other rather than stacked. Which
* The roots go in ONE row, however narrow the result. They are the top of the
* picture — regions, usually — and a reader compares them left to right: which
* region holds the VPC, which holds only a default group. Wrapping them onto
* several rows puts two regions above two others with nothing saying they are
* peers, and the eye reads that as a hierarchy that does not exist.
*
* Everything below a root is packed by the square rule, because there the
* alternatives really are equivalent and the aspect decides.
*
* @param roots - the outermost boxes.
* @param margin - space left around the whole drawing.
* @returns the placed boxes and the canvas extent.
*/
function layoutTree(roots, margin = 40) {
	const measured = roots.map((root) => measure(root));
	const columns = measured.length;
	const packed = pack(measured, columns);
	const placed = [];
	const rows = Math.ceil(measured.length / columns);
	let cursorY = margin;
	for (let row = 0; row < rows; row++) {
		const slice = measured.slice(row * columns, (row + 1) * columns);
		const rowWidth = slice.reduce((sum, box) => sum + box.width, 0) + SIBLING_GAP * (slice.length - 1);
		let cursorX = margin + (packed.width - rowWidth) / 2;
		for (const box of slice) {
			placed.push(...place(box, cursorX, cursorY, 0));
			cursorX += box.width + SIBLING_GAP;
		}
		cursorY += Math.max(...slice.map((box) => box.height)) + SIBLING_GAP;
	}
	return {
		boxes: placed,
		roots: placed.filter((box) => box.depth === 0),
		width: packed.width + margin * 2,
		height: cursorY - SIBLING_GAP + margin
	};
}

//#endregion
//#region src/svg-render.ts
/**
* The hues a container is drawn in, by its nesting depth.
*
* Depth alone cannot say WHICH thing a box is — a security group and an ECS sit
* at the same level — so this is not an identity, only a way to read the nesting
* at a glance. Two colours alternate down the levels, which is enough to see
* where one container ends and the next begins without turning the picture into
* a palette.
*
* A resource's own service is a different question, answered by `serviceHue`.
*/
const CONTAINER_DEPTH_FILL = [
	"#e8eef7",
	"#dde7f5",
	"#d2dff2"
];
const CONTAINER_DEPTH_STROKE = [
	"#9aa8bd",
	"#8294af",
	"#6b80a0"
];
/**
* Convert HSL to a `#rrggbb` string.
*
* The conversion is done here rather than left to the renderer, because several
* SVG rasterisers do not parse the space-separated CSS Color 4 syntax and fall
* back to black without reporting anything.
*
* @param hue - 0–359.
* @param saturation - 0–100.
* @param lightness - 0–100.
* @returns the colour as hex.
*/
function hslToHex(hue, saturation, lightness) {
	const s = saturation / 100;
	const l = lightness / 100;
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const x = c * (1 - Math.abs(hue / 60 % 2 - 1));
	const m = l - c / 2;
	const [r, g, b] = hue < 60 ? [
		c,
		x,
		0
	] : hue < 120 ? [
		x,
		c,
		0
	] : hue < 180 ? [
		0,
		c,
		x
	] : hue < 240 ? [
		0,
		x,
		c
	] : hue < 300 ? [
		x,
		0,
		c
	] : [
		c,
		0,
		x
	];
	const channel = (value) => Math.round((value + m) * 255).toString(16).padStart(2, "0");
	return `#${channel(r)}${channel(g)}${channel(b)}`;
}
/**
* The hue a service's boxes are tinted with.
*
* Keyed by the provider the inventory reports, which is a stable identity: every
* `ecs` resource is the same service whatever it is called. A hash rather than a
* table, for the reason the connector colours use one — a table would need a
* line per service and would be wrong the first time an unfamiliar one appeared.
*
* @param provider - the service that reported the resource.
* @returns a hue in degrees, 0–359.
*/
function serviceHue(provider) {
	let value = 0;
	for (const character of provider) value = value * 31 + character.charCodeAt(0) >>> 0;
	return value % 360;
}
/**
* The fill and stroke for one box.
*
* @param role - whether the box holds other boxes.
* @param provider - the service that reported it, for a resource.
* @param depth - the nesting level, for a container.
* @returns the two colours.
*/
function boxColours(role, provider, depth) {
	if (role === "container") {
		const level = Math.min(depth, CONTAINER_DEPTH_FILL.length - 1);
		return {
			fill: CONTAINER_DEPTH_FILL[level],
			stroke: CONTAINER_DEPTH_STROKE[level]
		};
	}
	const hue = serviceHue(provider);
	return {
		fill: hslToHex(hue, 45, 88),
		stroke: hslToHex(hue, 40, 55)
	};
}
/** Colours and metrics, kept in one place so both themes stay in step. */
const TOKENS = {
	ink: "#1b1f24",
	muted: "#57606a",
	canvas: "#ffffff",
	containerFill: "#eef4ff",
	containerStroke: "#9cc0f5",
	resourceFill: "#f7f8fa",
	resourceStroke: "#c7ccd4",
	traffic: "#0969da",
	policy: "#8250df",
	labelBackground: "#ffffff"
};
/**
* Escape text for XML content and attributes.
*
* @param text - the string to escape.
* @returns the same text with the five XML metacharacters replaced.
*/
function escapeXml(text) {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&apos;");
}
/**
* Where a connector meets a box's border, on the side facing the other box.
*
* The connector is drawn as an orthogonal path, so it leaves through a
* horizontal edge when the boxes are stacked and through a vertical edge when
* they are side by side. Picking the side from the relative position is what
* keeps the first and last segment perpendicular to the border it touches —
* a line meeting a box at an angle reads as passing behind it.
*
* @param box - the box whose border point is wanted.
* @param towardX - the other box's centre, x.
* @param towardY - the other box's centre, y.
* @returns the point on the box's border.
*/
function borderPoint(box, towardX, towardY) {
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const dx = towardX - cx;
	const dy = towardY - cy;
	const horizontal = Math.abs(dx) / (box.width / 2 || 1);
	const vertical = Math.abs(dy) / (box.height / 2 || 1);
	if (horizontal > vertical) return {
		x: dx > 0 ? box.x + box.width : box.x,
		y: cy
	};
	return {
		x: cx,
		y: dy > 0 ? box.y + box.height : box.y
	};
}
/**
* Draw one box: its rectangle, then its label.
*
* A container's label sits in its title band, at the top, left-aligned — the
* convention every architecture diagram uses, and what makes a nested box read
* as "this region contains the things below it" rather than as a floating card.
*
* A leaf's label is centred in its box.
*
* @param box - the placed box.
* @param role - how to draw it.
* @returns the markup for the box itself, not its children.
*/
function drawBox(box, role) {
	const isContainer = role === "container";
	const { fill, stroke } = boxColours(role, box.provider, box.depth);
	const radius = isContainer ? 6 : 4;
	const weight = isContainer ? 600 : 400;
	const dash = box.existing ? " stroke-dasharray=\"7 5\"" : "";
	const shape = `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${radius}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${dash}/>`;
	if (isContainer) {
		const textX = box.x + 16;
		let textY = box.y + 18;
		let markup$1 = shape + `<text x="${textX}" y="${textY}" font-size="13" font-weight="${weight}" fill="${TOKENS.ink}">${escapeXml(box.label)}</text>`;
		for (const line of box.detail) {
			textY += DETAIL_LINE;
			markup$1 += `<text x="${textX}" y="${textY}" font-size="10" fill="${TOKENS.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeXml(line)}</text>`;
		}
		return markup$1;
	}
	const centreX = box.x + box.width / 2;
	const lines = box.detail.length;
	const blockHeight = lines * DETAIL_LINE;
	const labelY = box.y + box.height / 2 + 4 - blockHeight / 2;
	let markup = shape + `<text x="${centreX}" y="${labelY}" font-size="12" text-anchor="middle" font-weight="${weight}" fill="${TOKENS.ink}">${escapeXml(labelWithFigure(box.label, box.figure))}</text>`;
	const leftX = box.x + PADDING;
	for (const [index, line] of box.detail.entries()) {
		const y = labelY + DETAIL_LINE * (index + 1);
		markup += `<text x="${leftX}" y="${y}" font-size="10" fill="${TOKENS.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeXml(line)}</text>`;
	}
	return markup;
}
/** The vertical distance between detail lines, matching the layout's own. */
const DETAIL_LINE = 17;
/** The padding a leaf's left-aligned rules start from. */
const PADDING = 16;
/**
* The points an orthogonal connector turns at.
*
* ## Why orthogonal and not straight
*
* A straight line between two boxes passes over whatever lies between them —
* and in a packed box tree, that is the sibling boxes. Measured on a real
* account: every one of twenty-seven connectors crossed a box that was not one
* of its endpoints. An orthogonal path with one bend in the gap between rows
* stays in the empty corridor the layout already leaves there.
*
* The path leaves along the axis its border point faces, turns once in the
* corridor, and arrives along the same axis. Two segments per bend, so the
* route is always three or four points and never doubles back.
*
* @param from - the source box.
* @param to - the target box.
* @returns the polyline's points, source first.
*/
function routePoints(from, to) {
	const fromCx = from.x + from.width / 2;
	const fromCy = from.y + from.height / 2;
	const toCx = to.x + to.width / 2;
	const toCy = to.y + to.height / 2;
	const start = borderPoint(from, toCx, toCy);
	const end = borderPoint(to, fromCx, fromCy);
	const startVertical = start.x === fromCx;
	const endVertical = end.x === toCx;
	if (startVertical && endVertical) {
		const midY = (start.y + end.y) / 2;
		return [
			start,
			{
				x: start.x,
				y: midY
			},
			{
				x: end.x,
				y: midY
			},
			end
		];
	}
	if (!startVertical && !endVertical) {
		const midX = (start.x + end.x) / 2;
		return [
			start,
			{
				x: midX,
				y: start.y
			},
			{
				x: midX,
				y: end.y
			},
			end
		];
	}
	return [
		start,
		{
			x: end.x,
			y: start.y
		},
		end
	];
}
/**
* Draw one connector as an orthogonal path, with its label on the route.
*
* The two kinds are told apart by weight and dash: a traffic flow is solid and
* heavier — it is where requests go — while a policy rule is dashed, because
* nothing travels along it. Colour alone would not survive a black-and-white
* print, and the difference matters enough to be readable there.
*
* @param edge - the connector.
* @param from - the box it leaves.
* @param to - the box it arrives at.
* @returns the markup.
*/
function drawEdge(edge, from, to) {
	const points = routePoints(from, to);
	const path = points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`).join(" ");
	const traffic = edge.kind === "traffic";
	const stroke = traffic ? TOKENS.traffic : TOKENS.policy;
	const width = traffic ? 2 : 1.2;
	const dash = traffic ? "" : ` stroke-dasharray="5 4"`;
	const marker = traffic ? "arrowTraffic" : "arrowPolicy";
	const line = `<path d="${path}" fill="none" stroke="${stroke}" stroke-width="${width}"${dash} marker-end="url(#${marker})"/>`;
	if (edge.label === "") return line;
	const middle = points.length >= 4 ? {
		x: (points[1].x + points[2].x) / 2,
		y: (points[1].y + points[2].y) / 2
	} : {
		x: (points[0].x + points.at(-1).x) / 2,
		y: (points[0].y + points.at(-1).y) / 2
	};
	const width_ = edge.label.length * 7 + 8;
	const plaque = `<rect x="${middle.x - width_ / 2}" y="${middle.y - 9}" width="${width_}" height="18" rx="3" fill="${TOKENS.labelBackground}" fill-opacity="0.92"/>`;
	const text = `<text x="${middle.x}" y="${middle.y + 4}" font-size="11" text-anchor="middle" fill="${traffic ? TOKENS.ink : TOKENS.muted}" font-weight="${traffic ? 600 : 400}">${escapeXml(edge.label)}</text>`;
	return line + plaque + text;
}
/**
* Render the diagram.
*
* The SVG declares `width` and `height` from the layout, not only a `viewBox`.
* Without them a browser treats the file as a replaced element with no size and
* lays it out at the CSS default of 300×150, scaling everything into that box —
* which draws a readable diagram at about one pixel.
*
* @param diagram - the placed boxes and connectors.
* @returns the SVG document, with no XML declaration so it embeds in HTML.
*/
function renderDiagram(diagram) {
	const byId = new Map(diagram.boxes.map((box) => [box.id, box]));
	const parts = [];
	parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${diagram.width}" height="${diagram.height}" viewBox="0 0 ${diagram.width} ${diagram.height}" font-family="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif">`);
	parts.push(`<defs><marker id="arrowTraffic" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${TOKENS.traffic}"/></marker><marker id="arrowPolicy" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${TOKENS.policy}"/></marker></defs>`);
	parts.push(`<rect width="${diagram.width}" height="${diagram.height}" fill="${TOKENS.canvas}"/>`);
	for (const box of diagram.boxes) parts.push(drawBox(box, diagram.roles.get(box.id) ?? "resource"));
	for (const edge of diagram.edges) {
		const from = byId.get(edge.from);
		const to = byId.get(edge.to);
		if (from === void 0 || to === void 0) continue;
		parts.push(drawEdge(edge, from, to));
	}
	parts.push("</svg>");
	return parts.join("");
}

//#endregion
//#region src/existing-topology.ts
/**
* Every scalar the properties contain, keyed by its dotted path.
*
* Nested objects and arrays are flattened because the inventory nests ids
* arbitrarily deep (`vnic.vpcId`, `bandwidth.id`,
* `security_group_rules[].remote_group_id`), and a rule that only looked at the
* top level would miss most of the relationships.
*
* A JSON-encoded value is also opened, because the inventory sometimes ships one
* as a string. RDS is the case that was measured: it reports `vpcId` as
* `"[\"73e76381-…\"]"` and `networkId` as its subnet — a real reference, present
* and correct, that a plain string comparison never matches. Left closed, the
* RDS instance floats at the root of the picture with its VPC in plain sight in
* its own properties.
*
* @param value - any property value.
* @returns path → scalar, for every leaf.
*/
function flattenProperties(value) {
	const found = new Map();
	const walk = (node, path) => {
		if (typeof node === "string") {
			if (isJsonEncoded(node)) try {
				walk(JSON.parse(node), path);
				return;
			} catch {}
			found.set(path, node);
			return;
		}
		if (typeof node === "number" || typeof node === "boolean") {
			found.set(path, String(node));
			return;
		}
		if (Array.isArray(node)) {
			for (const entry of node) walk(entry, path);
			return;
		}
		if (node !== null && typeof node === "object") for (const [key, inner] of Object.entries(node)) walk(inner, path === "" ? key : `${path}.${key}`);
	};
	walk(value, "");
	return found;
}
/**
* Whether a string holds a JSON array or object worth opening.
*
* The check is deliberately narrow: an id is a plain string and must stay one,
* so only a leading `{` or `[` that parses is opened. A quoted string inside a
* range or a name that happens to start with a bracket would fail to parse and
* be kept verbatim.
*
* @param text - the property value.
* @returns whether it is worth attempting to parse.
*/
function isJsonEncoded(text) {
	const first = text.trimStart()[0];
	return first === "[" || first === "{";
}

//#endregion
//#region src/account-view.ts
/**
* Read a string-valued property, unwrapping the JSON encoding RMS uses.
*
* The inventory ships some ids as `"[\"…\"]"` — a JSON array inside a string —
* and a plain comparison against an id never matches. One unwrap is enough:
* the provider does not double-encode.
*
* @param value - the property value.
* @returns the id it holds, or `undefined`.
*/
function idOf$1(value) {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.startsWith("[")) try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0];
		} catch {
			return trimmed;
		}
		return trimmed === "" ? void 0 : trimmed;
	}
	if (Array.isArray(value) && typeof value[0] === "string") return value[0];
	return void 0;
}
/**
* The attribute names that mean "this is drawn inside that".
*
* Two kinds, and both are nesting:
*
*   - **Placement** — `vpc_id`, `subnet_id`, `networkId`. Where a thing lives.
*   - **Attachment** — `serverID`, `host_id`, `clusterUID`, and an EIP's
*     `associateInstanceId`. What a thing is part of.
*
* Both answer the same question for the reader ("what does this belong to"),
* and both are drawn the same way. Keeping one table rather than two is what
* lets a service this build has never seen nest correctly: it only has to name
* the relationship the way the others do.
*
* Ranked: a more specific container wins. A server names both its VPC and its
* subnet, and the subnet is where it lives.
*
* ## Every entry points from the member to its container
*
* The direction is part of the meaning, not a detail. A balancer lists its EIPs
* in `eips[].eip_id`, which reads like a container holding a member — but the
* EIP is the one that names the balancer, through `associateInstanceId`, and
* only the EIP's property says where it belongs. Reading the balancer's list as
* placement put the balancer inside its own address.
*
* So an attribute belongs here only when it says "I am part of that". A
* container that lists its members does not.
*/
const NESTS_IN = [
	{
		match: /vpc[._]?id$/i,
		rank: 1
	},
	{
		match: /(subnet|network)[._]?(id|uid)s?$/i,
		rank: 2
	},
	{
		match: /^(vnic\.)?deviceId$/i,
		rank: 3
	},
	{
		match: /(^|\.)(server|host)[._]?id$/i,
		rank: 4
	},
	{
		match: /cluster(uid|[._]?id)$/i,
		rank: 4
	},
	{
		match: /^associateInstanceId$/i,
		rank: 4
	},
	{
		match: /^loadbalancers?[._]id$/i,
		rank: 4
	}
];
/**
* The attribute names that name a security group guarding this resource.
*
* These do NOT nest and do NOT become edges: a group is a property of the thing
* it guards, so it is drawn as text inside that thing's box.
*/
const GUARDS_BY = [/security[._]?group[._]?id$/i, /secgroup$/i];
/**
* How many resources must name a container before it counts as one.
*
* Two is enough to tell "everything inside me points here" from "one thing
* mentioned me". A NAT gateway is named by the single EIP attached to it and is
* still a thing placed inside a VPC; a VPC is named by every subnet, server and
* load balancer it holds and is a root.
*/
const CONTAINER_REFERENTS = 2;
/**
* How specifically an attribute names a container, 0 for none.
*
* @param attribute - a dotted property path.
* @returns the rank, higher being more specific.
*/
function nestRank(attribute) {
	if (attribute === "description" || attribute.startsWith("description.")) return 0;
	for (const { match, rank } of NESTS_IN) if (match.test(attribute)) return rank;
	return 0;
}
/**
* Whether an attribute names a security group.
*
* @param attribute - a dotted property path.
* @returns whether it does.
*/
function isGuardAttribute(attribute) {
	return GUARDS_BY.some((match) => match.test(attribute));
}
/**
* Read the placement and attachment layer.
*
* @param resources - the account's resources.
* @returns resource id → the id of its container.
*/
function containment(resources) {
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const parentOf = new Map();
	const rankOf = new Map();
	/** Record a placement, keeping the most specific one. */
	const place$1 = (child, parent, rank) => {
		if (child === parent || !byId.has(parent)) return;
		if (rank <= (rankOf.get(child) ?? 0)) return;
		parentOf.set(child, parent);
		rankOf.set(child, rank);
	};
	for (const resource of resources) for (const [attribute, value] of flattenProperties(resource.properties ?? {})) {
		const rank = nestRank(attribute);
		if (rank === 0) continue;
		const target = idOf$1(value);
		if (target === void 0) continue;
		place$1(resource.id, target, rank);
	}
	const namedBy = new Map();
	for (const resource of resources) for (const [attribute, value] of flattenProperties(resource.properties ?? {})) {
		const rank = nestRank(attribute);
		if (rank === 0) continue;
		const target = idOf$1(value);
		if (target === void 0 || target === resource.id) continue;
		if (!byId.has(target)) continue;
		const listed = namedBy.get(target) ?? [];
		if (listed.some((entry) => entry.from === resource.id)) continue;
		namedBy.set(target, [...listed, {
			from: resource.id,
			rank
		}]);
	}
	for (const [named, referrers] of namedBy) {
		if (parentOf.has(named)) continue;
		if (referrers.length >= CONTAINER_REFERENTS) continue;
		const inherited = inheritedContainer(byId.get(named), resources, parentOf, namedBy);
		if (inherited === void 0 || inherited === named) continue;
		if (holdsTransitively(named, inherited, parentOf)) continue;
		const rank = referrers.reduce((best, referrer) => Math.max(best, referrer.rank), 0);
		place$1(named, inherited, rank);
	}
	for (const [child] of [...parentOf]) {
		const seen = new Set([child]);
		let cursor = parentOf.get(child);
		while (cursor !== void 0) {
			if (seen.has(cursor)) {
				parentOf.delete(child);
				break;
			}
			seen.add(cursor);
			cursor = parentOf.get(cursor);
		}
	}
	return parentOf;
}
/**
* Every container a resource's properties name, most specific first.
*
* A resource may state more than one placement, and they are all true: an EIP
* attached to a NAT gateway names the gateway (it is drawn inside it) AND the
* VPC it sits in. Only one of them can be the box it is drawn in, but the
* others still say where it lives — which is what a resource that states no
* placement of its own can borrow.
*
* @param resource - the resource.
* @returns the container ids, ordered by how specific the attribute was.
*/
function allContainers(resource) {
	const found = [];
	for (const [attribute, value] of flattenProperties(resource.properties ?? {})) {
		const rank = nestRank(attribute);
		if (rank === 0) continue;
		const target = idOf$1(value);
		if (target === void 0 || target === resource.id) continue;
		found.push({
			id: target,
			rank
		});
	}
	return found.sort((a, b) => b.rank - a.rank);
}
/**
* The container a resource is in, following the naming chain when needed.
*
* ## Why one hop is not enough
*
* A NAT gateway reports only its spec. The EIP attached to it knows two things:
* that it belongs to the gateway, and that the gateway sits in a VPC. The
* gateway's placement is therefore one link away — it is in whatever VPC the
* thing that names it names.
*
* @param resource - the resource whose container is wanted.
* @param resources - everything in the account.
* @param parentOf - the placement resolved so far.
* @param namedBy - which resources name each other.
* @returns the container id, or `undefined` when the chain leads nowhere.
*/
function inheritedContainer(resource, resources, parentOf, namedBy) {
	const byId = new Map(resources.map((entry) => [entry.id, entry]));
	const seen = new Set([resource.id]);
	const queue = (namedBy.get(resource.id) ?? []).map((entry) => entry.from);
	while (queue.length > 0) {
		const id = queue.shift();
		if (seen.has(id)) continue;
		seen.add(id);
		const referrer = byId.get(id);
		if (referrer === void 0) continue;
		const placed = parentOf.get(id);
		if (placed !== void 0 && placed !== resource.id) return placed;
		const candidate = allContainers(referrer).find((entry) => entry.id !== resource.id);
		if (candidate !== void 0) return candidate.id;
		queue.push(...(namedBy.get(id) ?? []).map((entry) => entry.from));
	}
	return void 0;
}
/**
* Whether `container` already sits inside `resource`.
*
* Used to refuse a placement that would invert the nesting: a VPC named by an
* EIP whose gateway the VPC also holds must not then be placed inside that
* gateway. The walk follows the placement chain upwards, and stops at a cycle
* rather than looping.
*
* @param resource - the resource that would be the new container.
* @param container - the box that would be placed inside it.
* @param parentOf - the placement resolved so far.
* @returns whether `container` is already below `resource`.
*/
function holdsTransitively(resource, container, parentOf) {
	const seen = new Set([container]);
	let cursor = parentOf.get(container);
	while (cursor !== void 0) {
		if (cursor === resource) return true;
		if (seen.has(cursor)) return false;
		seen.add(cursor);
		cursor = parentOf.get(cursor);
	}
	return false;
}
/**
* Read which security groups guard each resource.
*
* @param resources - the account's resources.
* @returns resource id → the group NAMES, sorted so two runs agree.
*/
function guards(resources) {
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const found = new Map();
	for (const resource of resources) for (const [attribute, value] of flattenProperties(resource.properties ?? {})) {
		if (!isGuardAttribute(attribute)) continue;
		const target = idOf$1(value);
		if (target === void 0 || target === resource.id) continue;
		const group = byId.get(target);
		if (group === void 0) continue;
		const names = found.get(resource.id) ?? [];
		if (!names.includes(group.name ?? group.id)) names.push(group.name ?? group.id);
		found.set(resource.id, names);
	}
	for (const names of found.values()) names.sort();
	return found;
}
/**
* The resources that use each security group.
*
* ## Why this is worth showing
*
* A group's rules say what it admits; its users say whether it matters. On a
* live account 13 groups exist and only 6 are used by anything — and one of
* those is used by three resources. A reader who has to open each group to find
* out whether it is live cannot tell a housekeeping leftover from the group
* guarding the database.
*
* @param resources - the account's resources.
* @returns group id → the ids of the resources that name it.
*/
function groupUsers(resources) {
	const users = new Map();
	for (const resource of resources) for (const [attribute, value] of flattenProperties(resource.properties ?? {})) {
		if (!isGuardAttribute(attribute)) continue;
		const target = idOf$1(value);
		if (target === void 0 || target === resource.id) continue;
		const groupId = target;
		if (!resources.some((entry) => entry.id === groupId)) continue;
		const listed = users.get(groupId) ?? [];
		if (!listed.includes(resource.id)) listed.push(resource.id);
		users.set(groupId, listed);
	}
	return users;
}
/**
* Read the policy edges between security groups.
*
* ## What makes this an edge
*
* A rule on group A whose `remote_group_id` is group B says: traffic from
* anything carrying B may reach anything carrying A, on this port. That is a
* statement about reachability between two groups, with a direction and a port
* — the only relationship in the account that has all three.
*
* Two rules that say the same thing (a group's rules are often duplicated by
* the provider) are collapsed: a reader comparing the picture to the console
* should not have to work out which arrow is which duplicate.
*
* @param resources - the account's resources.
* @returns the policy edges, sorted for a stable picture.
*/
function policies(resources) {
	const groupNames = new Map(resources.filter((resource) => resource.type === "securityGroups").map((resource) => [resource.id, resource.name ?? resource.id]));
	const edges = [];
	const seen = new Set();
	for (const resource of resources) {
		if (resource.type !== "securityGroups") continue;
		const rules = resource.properties?.["security_group_rules"];
		if (!Array.isArray(rules)) continue;
		for (const rule of rules) {
			if (rule === null || typeof rule !== "object") continue;
			const fields = rule;
			const remote = idOf$1(fields["remote_group_id"]);
			if (remote === void 0 || remote === resource.id) continue;
			if (!groupNames.has(remote)) continue;
			const direction = typeof fields["direction"] === "string" ? fields["direction"] : "ingress";
			const protocol = typeof fields["protocol"] === "string" && fields["protocol"] !== "" ? fields["protocol"] : "any";
			const low = fields["port_range_min"];
			const high = fields["port_range_max"];
			const ports = typeof low === "number" || typeof low === "string" ? `${String(low)}${String(low) === String(high) ? "" : `-${String(high)}`}` : void 0;
			const key = `${remote}\u0000${resource.id}\u0000${direction}\u0000${protocol}\u0000${ports ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			edges.push({
				from: remote,
				to: resource.id,
				direction,
				protocol,
				ports
			});
		}
	}
	edges.sort((a, b) => (groupNames.get(a.from) ?? "").localeCompare(groupNames.get(b.from) ?? "") || (groupNames.get(a.to) ?? "").localeCompare(groupNames.get(b.to) ?? ""));
	return edges;
}
/**
* Whether a rule says anything a reader would not assume.
*
* Three shapes are assumed and therefore dropped:
*
*   - a rule admitting the group's own members (`remote_group_id` = itself),
*     which is the cloud's default for any group;
*   - an egress rule admitting everything, which nearly every group has;
*   - an exact duplicate of a rule already kept.
*
* @param rule - the provider's rule object.
* @param groupId - the id of the group the rule belongs to.
* @param nameOf - resolves a group id to its name.
* @returns the summary, or `undefined` when the rule says nothing new.
*/
function summarizeRule(rule, groupId, nameOf) {
	const direction = typeof rule["direction"] === "string" ? rule["direction"] : "ingress";
	const protocol = typeof rule["protocol"] === "string" && rule["protocol"] !== "" ? rule["protocol"] : "any";
	const low = rule["port_range_min"];
	const high = rule["port_range_max"];
	const ports = typeof low === "number" || typeof low === "string" ? String(low) === String(high) ? String(low) : `${String(low)}-${String(high)}` : "all";
	const remoteGroup = idOf$1(rule["remote_group_id"]);
	const remoteCidr = typeof rule["remote_ip_prefix"] === "string" && rule["remote_ip_prefix"] !== "" ? rule["remote_ip_prefix"] : void 0;
	if (remoteGroup === groupId) return void 0;
	const source$1 = remoteGroup !== void 0 ? nameOf(remoteGroup) ?? remoteGroup : remoteCidr ?? "self";
	if (direction === "egress" && ports === "all" && protocol === "any") return void 0;
	return {
		direction,
		protocol,
		ports,
		source: source$1
	};
}
/**
* The rules worth showing for one security group, split by direction.
*
* @param resources - the account's resources.
* @returns group id → its ingress and egress summaries, each de-duplicated.
*/
function ruleSummaries(resources) {
	const nameOf = (id) => resources.find((resource) => resource.id === id)?.name;
	const found = new Map();
	for (const resource of resources) {
		if (resource.type !== "securityGroups") continue;
		const rules = resource.properties?.["security_group_rules"];
		if (!Array.isArray(rules)) continue;
		const bucket = {
			ingress: [],
			egress: []
		};
		const seen = new Set();
		for (const rule of rules) {
			if (rule === null || typeof rule !== "object") continue;
			const summary = summarizeRule(rule, resource.id, nameOf);
			if (summary === void 0) continue;
			const key = `${summary.direction}\u0000${summary.protocol}\u0000${summary.ports}\u0000${summary.source}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if (summary.direction === "egress") bucket.egress.push(summary);
			else bucket.ingress.push(summary);
		}
		if (bucket.ingress.length > 0 || bucket.egress.length > 0) found.set(resource.id, bucket);
	}
	return found;
}
/**
* Read all three layers at once.
*
* @param resources - the account's resources.
* @returns the resolved view.
*/
function accountView(resources) {
	const policyEdges = policies(resources);
	const policyGroups = new Set();
	for (const edge of policyEdges) {
		policyGroups.add(edge.from);
		policyGroups.add(edge.to);
	}
	return {
		parentOf: containment(resources),
		guardsOf: guards(resources),
		policies: policyEdges,
		policyGroups
	};
}

//#endregion
//#region src/traffic.ts
/**
* Read a string-valued property, unwrapping the JSON encoding the inventory
* uses for some ids.
*
* @param value - the property value.
* @returns the id it holds, or `undefined`.
*/
function idOf(value) {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed !== "" && !trimmed.startsWith("[")) return trimmed;
		try {
			const parsed = JSON.parse(trimmed);
			return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : void 0;
		} catch {
			return void 0;
		}
	}
	if (Array.isArray(value) && typeof value[0] === "string") return value[0];
	return void 0;
}
/**
* The object an array-valued property's first entry holds.
*
* The provider nests one-to-many links this way: `loadbalancers: [{ id }]`,
* `eips: [{ eip_id, eip_address }]`. Reading the first entry is enough because a
* listener belongs to exactly one balancer and an EIP has exactly one instance.
*
* @param value - the property value.
* @returns the first entry, when it is an object.
*/
function firstOf(value) {
	if (!Array.isArray(value)) return void 0;
	const first = value[0];
	return first !== null && typeof first === "object" ? first : void 0;
}
/**
* The cluster a listener fronts, when the listener says so.
*
* A listener created by the Kubernetes integration records its owner as JSON in
* `description` — `{"cluster_id": "…", "service_id": "…"}`. That is the only
* place the hop from the load balancer to the cluster is written down.
*
* @param resource - a listener.
* @returns the cluster id, or `undefined` when the listener is not owned by one.
*/
function clusterBehind(resource) {
	const description = resource.properties?.["description"];
	if (typeof description !== "string") return void 0;
	const trimmed = description.trim();
	if (!trimmed.startsWith("{")) return void 0;
	try {
		const parsed = JSON.parse(trimmed);
		const cluster = parsed["cluster_id"];
		return typeof cluster === "string" && cluster !== "" ? cluster : void 0;
	} catch {
		return void 0;
	}
}
/**
* Every path the inventory states.
*
* @param resources - the account's resources.
* @returns the paths, each starting at the internet.
*/
function trafficPaths(resources) {
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const paths = [];
	for (const resource of resources) {
		if (resource.type !== "publicips") continue;
		const attached = idOf(resource.properties?.["associateInstanceId"]);
		if (attached === void 0 || !byId.has(attached)) continue;
		const address = typeof resource.properties?.["publicIpAddress"] === "string" ? resource.properties["publicIpAddress"] : resource.name;
		paths.push({ hops: [
			{
				kind: "internet",
				id: void 0,
				detail: void 0
			},
			{
				kind: "eip",
				id: resource.id,
				detail: address
			},
			{
				kind: "target",
				id: attached,
				detail: void 0
			}
		] });
	}
	for (const resource of resources) {
		if (resource.type !== "listeners") continue;
		const owner = firstOf(resource.properties?.["loadbalancers"]);
		const balancer = owner === void 0 ? void 0 : idOf(owner["id"]);
		if (balancer === void 0 || !byId.has(balancer)) continue;
		const protocol = typeof resource.properties?.["protocol"] === "string" ? resource.properties["protocol"] : void 0;
		const port = resource.properties?.["protocol_port"];
		const detail = protocol !== void 0 && (typeof port === "number" || typeof port === "string") ? `${protocol}:${String(port)}` : protocol;
		const cluster = clusterBehind(resource);
		const hops = [{
			kind: "balancer",
			id: balancer,
			detail: void 0
		}, {
			kind: "listener",
			id: resource.id,
			detail
		}];
		if (cluster !== void 0 && byId.has(cluster)) hops.push({
			kind: "target",
			id: cluster,
			detail: void 0
		});
		paths.push({ hops });
	}
	return paths;
}
/**
* Continue a chain past its last box, through the policy that admits it.
*
* ## The gap this closes, and the limit of closing it
*
* A Kubernetes listener records the cluster it fronts, and nothing further: the
* inventory does not say which pods talk to which database. What it DOES say is
* that one group admits another on a port, and which resources each group
* guards — so a cluster guarded by group A, where A's peer group B admits the
* database, is a flow the account actually states.
*
* That is a hop through a rule rather than through a resource, and it is the
* only continuation the data supports. It is added only when exactly one group
* admits exactly one guarded target: with several candidates the chain would be
* a guess, and a guess drawn as a flow is the defect this module exists to
* avoid.
*
* @param resources - the account's resources.
* @param view - the resolved layers.
* @returns extra hops, keyed by the resource a chain currently ends at.
*/
function policyContinuations(resources, view) {
	const continuations = new Map();
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const carrierOf = new Map();
	for (const [resourceId, names] of view.guardsOf) for (const name$1 of names) {
		const group = resources.find((resource) => resource.name === name$1 && resource.type === "securityGroups");
		if (group === void 0) continue;
		carrierOf.set(group.id, [...carrierOf.get(group.id) ?? [], resourceId]);
	}
	for (const policy of view.policies) {
		if (policy.direction !== "ingress") continue;
		const carriers = carrierOf.get(policy.from) ?? [];
		const destination = byId.get(policy.to);
		if (carriers.length !== 1) continue;
		if (destination === void 0) continue;
		const guardedResources = resources.filter((resource) => (view.guardsOf.get(resource.id) ?? []).includes(destination.name ?? "") && resource.id !== carriers[0]);
		if (guardedResources.length !== 1) continue;
		const target = guardedResources[0];
		continuations.set(carriers[0], {
			kind: "target",
			id: target.id,
			detail: policy.ports === void 0 ? void 0 : `${policy.protocol === "any" ? "tcp" : policy.protocol} ${policy.ports}`
		});
	}
	return continuations;
}

//#endregion
//#region src/diagram.ts
/**
* The lines a security group's rules become, inside the box they guard.
*
* Ingress first, then egress, each rule on its own line. The verbs are
* `in`/`out` rather than the provider's `ingress`/`egress`: a box is scanned,
* and the direction is the first thing a reader checks.
*
* @param summaries - the rules worth showing for the groups guarding a box.
* @returns the detail lines, or an empty list when there are none.
*/
function ruleLines(summaries) {
	const lines = [];
	for (const bucket of summaries) {
		for (const rule of bucket.ingress) lines.push(`in  ${rule.protocol} ${rule.ports} \u2190 ${rule.source}`);
		for (const rule of bucket.egress) lines.push(`out ${rule.protocol} ${rule.ports} \u2192 ${rule.source}`);
	}
	return lines;
}
/**
* The text a resource's box shows.
*
* The name first — that is what the console and every other tool call it by —
* then the one fact that makes it recognisable: a subnet's CIDR, a server's
* flavour. Everything else is left out, because a box whose label is a dump of
* properties cannot be scanned.
*
* @param resource - the resource.
* @returns the label.
*/
function labelOf(resource) {
	const name$1 = resource.name ?? resource.id.slice(0, 8);
	const properties = resource.properties ?? {};
	const detail = typeof properties["cidr"] === "string" ? properties["cidr"] : typeof properties["flavor"] === "string" ? properties["flavor"] : typeof properties["flavorCode"] === "string" ? properties["flavorCode"] : typeof properties["publicIpAddress"] === "string" ? properties["publicIpAddress"] : void 0;
	return detail === void 0 || detail === name$1 ? name$1 : `${name$1}  ${detail}`;
}
/**
* Build the node tree for one group of resources.
*
* @param members - the resources to include.
* @param parentOf - the resolved containment.
* @param guardsOf - the resolved guarding.
* @param excluded - ids handled elsewhere (the policy band).
* @returns the nodes, with the topmost ones returned rather than nested.
*/
function treeOf(members, parentOf, guardsOf, excluded, summaryByName) {
	const present = new Set(members.map((resource) => resource.id));
	const holds = new Set();
	for (const resource of members) {
		const parent = parentOf.get(resource.id);
		if (parent !== void 0 && present.has(parent)) holds.add(parent);
	}
	const nodes = new Map();
	const build = (resource) => {
		const existing = nodes.get(resource.id);
		if (existing !== void 0) return existing;
		const guards$1 = guardsOf.get(resource.id) ?? [];
		const label = guards$1.length === 0 ? labelOf(resource) : `${labelOf(resource)}  ·  SG ${guards$1.join(", ")}`;
		const node = {
			id: resource.id,
			provider: resource.provider,
			label,
			lines: ruleLines(guards$1.map((name$1) => summaryByName.get(name$1)).filter((x) => x !== void 0)),
			role: holds.has(resource.id) ? "container" : "resource",
			children: []
		};
		nodes.set(resource.id, node);
		return node;
	};
	const roots = [];
	const nested = new Set();
	for (const resource of members) {
		if (excluded.has(resource.id)) continue;
		const parent = parentOf.get(resource.id);
		if (parent === void 0 || !present.has(parent)) {
			roots.push(build(resource));
			continue;
		}
		nodes.get(parent)?.children.push(build(resource));
		nested.add(resource.id);
	}
	for (const resource of members) {
		if (nested.has(resource.id) || excluded.has(resource.id)) continue;
		if (!roots.some((root) => root.id === resource.id)) roots.push(build(resource));
	}
	return roots;
}
/**
* Convert the tree into the layout's shape.
*
* @param node - the tree node.
* @returns the layout node.
/**
* Convert the tree into the layout's shape.
*
* @param node - the tree node.
* @returns the layout node.
*/
function toLayoutNode$1(node) {
	return {
		id: node.id,
		label: node.label,
		...node.provider === "" ? {} : { provider: node.provider },
		...node.lines.length === 0 ? {} : { detail: node.lines },
		...node.figure === void 0 ? {} : { figure: node.figure },
		children: node.children.map((child) => toLayoutNode$1(child))
	};
}
/**
* Build the drawable diagram for an account.
*
* @param resources - everything the inventory reported.
* @returns the placed boxes, the policy edges, and each box's role.
*/
function buildDiagram(resources) {
	const view = accountView(resources);
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const summaries = ruleSummaries(resources);
	const summaryByName = new Map(resources.filter((resource) => summaries.has(resource.id)).map((resource) => [resource.name ?? resource.id, summaries.get(resource.id)]));
	const childrenOf = new Map();
	for (const [child, parent] of view.parentOf) childrenOf.set(parent, [...childrenOf.get(parent) ?? [], child]);
	const regions = new Map();
	for (const resource of resources) {
		const region = resource.region ?? "unknown";
		regions.set(region, [...regions.get(region) ?? [], resource]);
	}
	const claimed = new Set();
	/** Build one resource's node, with its guards shown inside it. */
	const nodeFor = (resource) => ({
		id: resource.id,
		provider: resource.provider,
		label: (() => {
			const guards$1 = view.guardsOf.get(resource.id) ?? [];
			return guards$1.length === 0 ? labelOf(resource) : `${labelOf(resource)}  ·  SG ${guards$1.join(", ")}`;
		})(),
		lines: ruleLines((view.guardsOf.get(resource.id) ?? []).map((name$1) => summaryByName.get(name$1)).filter((x) => x !== void 0)),
		role: (childrenOf.get(resource.id) ?? []).length > 0 ? "container" : "resource",
		children: []
	});
	/** Attach every descendant of `parentId`, depth first. */
	const attachBelow = (parent, parentId) => {
		for (const childId of childrenOf.get(parentId) ?? []) {
			if (claimed.has(childId)) continue;
			claimed.add(childId);
			const resource = byId.get(childId);
			if (resource === void 0) continue;
			const node = nodeFor(resource);
			parent.children.push(node);
			attachBelow(node, childId);
		}
	};
	const regionTrees = [];
	for (const [region, members] of [...regions].sort((a, b) => a[0].localeCompare(b[0]))) {
		const inRegion = new Set(members.map((resource) => resource.id));
		const regionNode = {
			id: `region:${region}`,
			label: region,
			role: "container",
			provider: "",
			lines: [],
			children: []
		};
		for (const vpc of members.filter((resource) => resource.type === "vpcs")) {
			claimed.add(vpc.id);
			const vpcNode = {
				id: vpc.id,
				provider: vpc.provider,
				label: labelOf(vpc),
				role: "container",
				lines: [],
				children: []
			};
			attachBelow(vpcNode, vpc.id);
			regionNode.children.push(vpcNode);
		}
		regionTrees.push(regionNode);
	}
	const unclaimed = resources.filter((resource) => !claimed.has(resource.id) && resource.type !== "vpcs");
	/**
	* Which resources are shown as TEXT on something else rather than as a box.
	*
	* A security group and a bandwidth are properties of what they serve: the
	* value that names them is on the served resource, and the group's rules
	* already appear inside that resource's box. Drawing them again as boxes puts
	* the same object in two places, and a group that serves three things in one.
	*/
	const users = groupUsers(resources);
	/** The rule lines one security group's box carries, ingress first. */
	const groupLines = (group) => {
		const bucket = summaryByName.get(group.name ?? "");
		if (bucket === void 0) return [];
		const lines = [];
		for (const rule of bucket.ingress) lines.push(`in  ${rule.protocol} ${rule.ports} \u2190 ${rule.source}`);
		for (const rule of bucket.egress) lines.push(`out ${rule.protocol} ${rule.ports} \u2192 ${rule.source}`);
		return lines;
	};
	/**
	* The figure a security group's box shows: how many resources use it.
	*
	* A single number, drawn centred and larger than the rules, because it answers
	* a different question — is this group alive — and a reader should be able to
	* tell live from leftover without reading a line of text.
	*/
	const groupFigure = (group) => String((users.get(group.id) ?? []).length);
	for (const regionNode of regionTrees) {
		const region = regionNode.label;
		const mine = unclaimed.filter((resource) => (resource.region ?? "unknown") === region);
		const groups = mine.filter((resource) => resource.type === "securityGroups");
		if (groups.length > 0) regionNode.children.push({
			id: `band:security:${region}`,
			label: "Security groups",
			role: "container",
			provider: "",
			lines: [],
			children: [...groups].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")).map((group) => ({
				id: group.id,
				provider: group.provider,
				label: group.name ?? group.id,
				lines: groupLines(group),
				figure: groupFigure(group),
				role: "resource",
				children: []
			}))
		});
		const loose = mine.filter((resource) => resource.type !== "securityGroups" && resource.type !== "bandwidths");
		if (loose.length === 0) continue;
		const kids = treeOf(loose, view.parentOf, view.guardsOf, new Set(), summaryByName);
		const sorted = [...kids].sort((a, b) => a.label.localeCompare(b.label));
		regionNode.children.push({
			id: `band:loose:${region}`,
			label: "Unattached",
			role: "container",
			provider: "",
			lines: [],
			children: sorted
		});
	}
	const roots = regionTrees;
	const layout = layoutTree(roots.map((root) => toLayoutNode$1(root)));
	const roles = new Map();
	const note = (node) => {
		roles.set(node.id, node.role);
		for (const child of node.children) note(child);
	};
	for (const root of roots) note(root);
	const edges = [];
	view.policies;
	const ambiguous = new Set();
	for (const [child, parent] of view.parentOf) ambiguous.add(`${child}\u0000${parent}`);
	for (const path of trafficPaths(resources)) for (let index = 0; index < path.hops.length - 1; index++) {
		const from = path.hops[index];
		const to = path.hops[index + 1];
		if (from.id === void 0 || to.id === void 0) continue;
		if (!roles.has(from.id) || !roles.has(to.id)) continue;
		if (ambiguous.has(`${from.id}\u0000${to.id}`)) continue;
		if (ambiguous.has(`${to.id}\u0000${from.id}`)) continue;
		edges.push({
			from: from.id,
			to: to.id,
			label: to.detail ?? from.detail ?? "",
			kind: "traffic"
		});
	}
	for (const [from, hop] of policyContinuations(resources, view)) {
		if (hop.id === void 0) continue;
		if (!roles.has(from) || !roles.has(hop.id)) continue;
		edges.push({
			from,
			to: hop.id,
			label: hop.detail ?? "",
			kind: "traffic"
		});
	}
	return {
		width: layout.width,
		height: layout.height,
		boxes: layout.boxes,
		edges,
		roles
	};
}
/**
* Draw the account as a diagram.
*
* @param resources - everything the inventory reported.
* @returns the SVG and a text record of what it shows.
*/
function renderAccountDiagram(resources) {
	const diagram = buildDiagram(resources);
	return {
		diagram,
		svg: renderDiagram(diagram),
		source: describe$1(diagram)
	};
}
/**
* A readable text form of the diagram, written beside the SVG.
*
* It is not D2 any more and does not claim to be: it records the nesting and the
* policy edges as indented text, which is what a reader opens it for.
*
* @param diagram - the built diagram.
* @returns the text.
*/
function describe$1(diagram) {
	const lines = [];
	const walk = (box, depth) => {
		lines.push(`${"  ".repeat(depth)}${box.label}`);
		for (const child of box.children) walk(child, depth + 1);
	};
	for (const root of diagram.boxes.filter((box) => box.depth === 0)) walk(root, 0);
	if (diagram.edges.length > 0) {
		lines.push("", "policy:");
		for (const edge of diagram.edges) lines.push(`  ${edge.from} -> ${edge.to}  (${edge.label})`);
	}
	return lines.join("\n");
}

//#endregion
//#region src/design-render.ts
/**
* The word a box is headed with, by kind.
*
* Written out rather than derived from the kind name because the kind is this
* module's vocabulary (`security-group`) while the box is read by someone
* looking at a network diagram and needs the words the cloud uses.
*
* `compute` and `database` cover several provider types, so their captions stay
* generic: a CCE node is not an ECS instance, and a box captioned "ECS" would
* claim it is.
*/
const KIND_CAPTION = {
	vpc: "VPC",
	subnet: "subnet",
	"security-group": "secgroup",
	"security-group-rule": "rule",
	gateway: "gateway",
	"load-balancer": "ELB",
	compute: "compute",
	database: "database"
};
/**
* The text a design node's box shows.
*
* A rule leads with its EFFECT rather than its name: `ingress 22 ← 0.0.0.0/0`
* says what it admits, which is what a reviewer checks. Every other kind leads
* with its cloud name, falling back to the terraform label — the label is what
* addresses and tool results use, but the cloud name is what the console shows.
*
* @param node - the design node.
* @returns one line of text.
*/
function designLabel(node) {
	const facts = new Map(node.facts.map((fact) => [fact.key, fact.value]));
	if (node.kind === "security-group-rule") {
		const direction = facts.get("direction") ?? "?";
		const ports = facts.get("ports") ?? "all ports";
		const remote = facts.get("remote_ip_prefix");
		const arrow = direction === "egress" ? "→" : "←";
		return remote === void 0 ? `${direction} ${ports}` : `${direction} ${ports} ${arrow} ${remote}`;
	}
	const caption = KIND_CAPTION[node.kind] ?? node.kind;
	const head = `${caption} ${facts.get("name") ?? node.name}`;
	const shown = node.facts.filter((fact) => fact.key !== "name").map((fact) => fact.value);
	return shown.length === 0 ? head : `${head}  ${shown.join(" · ")}`;
}
/**
* Convert a design node into the layout tree's shape.
*
* @param node - the design node.
* @returns the layout node.
*/
function toLayoutNode(node) {
	return {
		id: node.address,
		label: designLabel(node),
		provider: node.type.replace(/^huaweicloud_/, "").split("_")[0] ?? "",
		existing: node.existing,
		children: node.children.map((child) => toLayoutNode(child))
	};
}
/**
* Build the drawable diagram for a design.
*
* @param topology - the derived design.
* @param edges - the relationships to draw, already filtered to what nesting
*   does not express.
* @returns the placed boxes, the connectors, and each box's role.
*/
function buildDesignDiagram(topology, edges) {
	const layout = layoutTree(topology.roots.map((root) => toLayoutNode(root)));
	const roles = new Map();
	const note = (node) => {
		roles.set(node.address, node.children.length > 0 ? "container" : "resource");
		for (const child of node.children) note(child);
	};
	for (const root of topology.roots) note(root);
	const boxEdges = [];
	for (const edge of edges) {
		if (!roles.has(edge.from) || !roles.has(edge.to)) continue;
		boxEdges.push({
			from: edge.from,
			to: edge.to,
			label: edge.connection === void 0 ? "" : CONNECTION_LABEL[edge.connection] ?? edge.connection,
			kind: "traffic"
		});
	}
	return {
		width: layout.width,
		height: layout.height,
		boxes: layout.boxes,
		edges: boxEdges,
		roles
	};
}
/** The words on a connection's arrow: the cloud's own term, not this module's. */
const CONNECTION_LABEL = {
	peering: "peering",
	endpoint: "VPCEP",
	route: "route"
};
/**
* Draw the design.
*
* @param topology - the derived design.
* @param edges - the relationships to draw.
* @returns the SVG and a text record of what it shows.
*/
function renderDesignDiagram(topology, edges) {
	const diagram = buildDesignDiagram(topology, edges);
	return {
		diagram,
		svg: renderDiagram(diagram),
		source: describe(diagram)
	};
}
/**
* A readable text form of the design, written beside the SVG.
*
* @param diagram - the built diagram.
* @returns the text.
*/
function describe(diagram) {
	const lines = [];
	const walk = (box, depth) => {
		lines.push(`${"  ".repeat(depth)}${box.label}`);
		for (const child of box.children) walk(child, depth + 1);
	};
	for (const root of diagram.boxes.filter((box) => box.depth === 0)) walk(root, 0);
	if (diagram.edges.length > 0) {
		lines.push("", "connections:");
		for (const edge of diagram.edges) lines.push(`  ${edge.from} -> ${edge.to}  (${edge.label})`);
	}
	return lines.join("\n");
}

//#endregion
//#region src/gates/provider_installed.ts
/** The registry address terraform uses for this provider. */
const HUAWEICLOUD_ADDRESS = "registry.terraform.io/huaweicloud/huaweicloud";
/** Where `terraform init` unpacks providers, relative to the deployment. */
const PROVIDERS_DIR = join(".terraform", "providers");
/** The lock file `terraform init` writes, relative to the deployment. */
const LOCK_FILE = ".terraform.lock.hcl";
/**
* Whether the huaweicloud provider is installed and locked in this deployment.
*
* @param deployment - the deployment workspace directory.
* @returns `true` when `terraform validate` can run against the provider.
*/
async function providerInstalled(deployment) {
	if (!await providerUnpacked(deployment)) return false;
	return lockFileNamesProvider(deployment);
}
/**
* Whether the provider's package is on disk.
*
* The path is `<providers>/<registry-host>/<namespace>/<type>/`, because
* terraform lays providers out by registry address. Matching the address
* segment by segment keeps a mirror-installed provider (which lands under the
* same address) working, while a different provider in the same deployment
* does not satisfy the check.
*
* @param deployment - the deployment workspace directory.
* @returns `true` when the address resolves to a non-empty directory.
*/
async function providerUnpacked(deployment) {
	const [host, namespace, type] = HUAWEICLOUD_ADDRESS.split("/");
	if (host === void 0 || namespace === void 0 || type === void 0) return false;
	const dir = join(deployment, PROVIDERS_DIR, host, namespace, type);
	try {
		const versions = await readdir(dir);
		return versions.length > 0;
	} catch {
		return false;
	}
}
/**
* Whether the lock file names the provider.
*
* The lock file is HCL, and this reads it as text rather than parsing it: the
* only question is whether the provider's address appears as a `provider`
* entry, and a substring test on the address is what answers that. A false
* positive would have to come from the address appearing in a comment, and the
* cost of being wrong is a validation attempt that reports a consistent-lock
* error — which the caller already handles as "validation did not run".
*
* @param deployment - the deployment workspace directory.
* @returns `true` when the lock file lists the provider.
*/
async function lockFileNamesProvider(deployment) {
	let text;
	try {
		text = await readFile(join(deployment, LOCK_FILE), "utf8");
	} catch {
		return false;
	}
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("provider ") && trimmed.includes(`"${HUAWEICLOUD_ADDRESS}"`)) return true;
	}
	return false;
}

//#endregion
//#region src/tools/design.ts
/** Where the diagram lands, relative to the deployment. */
const TOPOLOGY_FILE = "topology.svg";
/** The generated D2 source, kept beside the SVG so a reader can see what was drawn. */
const D2_FILE = "topology.d2";
/** File extensions read as configuration. */
const CONFIG_EXTENSION = ".tf";
/**
* Register `validate_design`.
*
* @param registrar - the capture surface this plugin's tools register into.
*/
function registerDesignTool(registrar) {
	registrar.registerTool("validate_design", {
		title: "Validate the network design and draw it",
		description: "Check the network design this deployment declares (.tf: VPCs, subnets, security groups and rules, gateways, load balancers, compute and managed databases) and draw it. It runs `terraform validate` when the provider is installed — the authoritative check on attribute names, required arguments and references — then the checks terraform cannot do: subnet CIDRs overlapping, a subnet outside its VPC, a gateway_ip outside its subnet, and security-group rules open to 0.0.0.0/0 on administrative or database ports. Findings are REPORTED, not enforced: a design with findings still gets its diagram. Writes topology.svg and topology.d2 into the deployment and returns their absolute paths. No cloud credentials are needed and no resource is created. The drawing is a VIEW, not an inventory. Resources outside a network picture — alarm rules, log groups, backups, key pairs, parameter templates — come back counted under `omitted` by type and are not drawn; a configuration declaring only those gets a refusal naming them rather than an empty picture. Connections between VPCs (a peering, a VPCEP endpoint, a route) are labelled EDGES rather than boxes, listed under `connections` with `unresolved` when the far network is not declared here. A local module (`source = \"./...\"`) is part of the design and is read, drawn and hashed like the workspace files. A downloaded module is not — it is a dependency. Module paths come from terraform's own record, so a design written inside one is read after `terraform_init` and not before. With `existing` and no .tf at all it draws the account as it stands instead, and reports validation as skipped. See the `existing` parameter for what those have to carry.",
		annotations: READ_ONLY_LOCAL,
		inputSchema: z.object({
			deployment: deploymentParam,
			existing: z.array(ExistingResourceSchema).optional().describe("Cloud resources that already exist and that this design reuses or works around, as reported by list_existing_resources. Pass only the ones the design is about — the whole account is usually the wrong picture. Copy `id`, `type`, `provider`, `properties` and `name` verbatim from the inventory; do not translate its vocabulary into terraform type names, which produces names that do not exist. `properties` is what carries the relationships — with no .tf it is this tool's only input, and a resource without one is drawn as an isolated box. An existing resource the .tf references without declaring it (a subnet cut from a VPC that already exists) also needs `address`, the terraform address the reference resolves to. Passing `existing` with no .tf at all draws the account as it stands, and validation reports itself as skipped.")
		})
	}, guard(async (args) => handleValidateDesign(args.deployment, args.existing ?? [])));
}
/**
* Read the design, check it, draw it.
*
* @param deployment - the deployment workspace directory.
* @returns the tool result.
*/
async function handleValidateDesign(deployment, existing) {
	const configFiles = await configurationFiles(deployment);
	if (configFiles.length === 0 && existing.length === 0) return fail(`no ${CONFIG_EXTENSION} files in ${deployment}, and no \`existing\` resources were passed. There is nothing to draw. Either write the network design — VPC, subnets, security groups — or, to picture an account as it already stands, call list_existing_resources first and pass what it returns as \`existing\`.`);
	if (configFiles.length === 0) return await handleInventoryOnly(deployment, existing);
	const sources = [];
	for (const file of configFiles) try {
		sources.push({
			file,
			text: await readFile(join(deployment, file), "utf8")
		});
	} catch (error) {
		return fail(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const blocks = [];
	for (const source$1 of sources) try {
		blocks.push(...source$1.file.endsWith(".tf.json") ? parseJsonResources(source$1.text) : parseResources(source$1.text));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(`${source$1.file}: ${message}`);
	}
	if (blocks.length === 0) return fail(`the ${CONFIG_EXTENSION} files declare no resource blocks, so there is nothing to draw. A network design is at least one huaweicloud_vpc and the subnets cut from it.`);
	const topology = deriveTopology(blocks, existing);
	if (topology.nodes.length === 0) {
		const types = topology.omitted.slice(0, 8).map((entry) => `${entry.type}${entry.count > 1 ? ` ×${entry.count}` : ""}`).join(", ");
		const supplied = blocks.length + existing.length;
		return fail(`all ${supplied} resource(s) supplied are outside the network picture, so there is no topology to draw. They are: ${types}${topology.omitted.length > 8 ? ", and others" : ""}. The picture shows the network and what it carries: VPCs, subnets, security groups and their rules, gateways, load balancers, compute instances and managed databases.`);
	}
	const edges = edgesOf(blocks, topology);
	let svg;
	let d2;
	try {
		const rendered = renderDesignDiagram(topology, edges);
		svg = rendered.svg;
		d2 = rendered.source;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(`the topology could not be rendered: ${message}. This is a defect in this tool rather than in the configuration — the resources were read successfully, so the design itself parsed.`);
	}
	try {
		await writeFile(join(deployment, D2_FILE), d2, "utf8");
		await writeFile(join(deployment, TOPOLOGY_FILE), svg, "utf8");
	} catch (error) {
		return fail(`the diagram could not be written into ${deployment}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const validation = await runValidation(deployment);
	let recordFailure;
	const tfHash = await computeTfHash(deployment).catch((error) => {
		recordFailure = `the configuration digest could not be computed (${error instanceof Error ? error.message : String(error)}), so this check was not recorded and terraform_apply will not see it.`;
		return void 0;
	});
	if (tfHash !== void 0) {
		const recorded = await updateSnapshot(deployment, {
			last_operation: "validate_design",
			design_check: {
				tf_hash: tfHash,
				ok: validation.state === "passed",
				checked_at: new Date().toISOString()
			}
		}).then(() => void 0, (error) => String(error));
		if (recorded !== void 0) recordFailure = `the design was checked, but the deployment could not record it (${recorded}). terraform_apply reads that record and will refuse this design until validate_design succeeds at writing it.`;
	}
	const diagramPath = resolve(deployment, TOPOLOGY_FILE);
	return okJson({
		deployment,
		diagram: {
			svg: diagramPath,
			d2: resolve(deployment, D2_FILE),
			note: `Show the user the picture by writing this into your reply as a Markdown image: ![topology](${diagramPath})`
		},
		validation,
		findings: topology.findings,
		resources: topology.nodes.map((node) => ({
			address: node.address,
			kind: node.kind,
			parent: node.parent ?? null
		})),
		connections: topology.connections.map((connection) => ({
			address: connection.address,
			kind: connection.kind,
			from: connection.from ?? null,
			to: connection.to ?? null,
			...connection.to === void 0 || connection.from === void 0 ? { unresolved: "the other network is not declared in this configuration" } : {}
		})),
		omitted: topology.omitted,
		summary: {
			drawn: topology.nodes.length,
			omitted: topology.omitted.reduce((sum, entry) => sum + entry.count, 0),
			errors: topology.findings.filter((finding) => finding.severity === "error").length,
			warnings: topology.findings.filter((finding) => finding.severity === "warning").length,
			validation: validation.state,
			verified: validation.state === "passed"
		},
		...recordFailure === void 0 ? {} : { warning: recordFailure },
		next: nextStep(validation, topology.omitted)
	});
}
/**
* What the model should do next, given how validation went.
*
* `summary.verified` is the field that matters, and these sentences say what it
* means. A diagram of a design that failed `terraform validate` looks exactly
* as convincing as a diagram of one that passed — the picture is drawn from
* the configuration either way — so the model must not describe the first as
* checked. The same applies to a design validation never saw.
*
* @param validation - the outcome of the check.
* @param omitted - the resource types the picture leaves out.
* @returns guidance for the model.
*/
function nextStep(validation, omitted = []) {
	const omission = omitted.length === 0 ? "" : ` The picture shows the network and what it carries; ${omitted.reduce((sum, entry) => sum + entry.count, 0)} resource(s) of ${omitted.length} other type(s) are listed under \`omitted\` and not drawn (alarm rules, backups, keys and the like). Mention that the diagram is a view of the design, not a full inventory.`;
	const show = "Show the diagram with ![...](<the svg path>) and report the findings.";
	if (validation.state === "failed") return `${show} Validation FAILED: fix the diagnostics listed under \`validation\` before showing this design as ready, then call this tool again. Do not add compute resources until the configuration validates.`;
	if (validation.state === "skipped") return `${show} The configuration was NOT checked against the provider schema — say so when you present it, and do not describe it as validated. Call terraform_init, then call this tool again to run the check.${omission}`;
	return `${show} Validation passed.${omission} Get the user's explicit agreement before adding compute resources, and call this tool again after any design change.`;
}
/**
* Run `terraform validate` when it can run.
*
* The check is skipped, not failed, when the provider is not installed. Terraform
* refuses to validate a configuration whose provider is absent (verified: it
* answers "requires provider … but that provider isn't available"), so running
* it would report the provider's absence as if it were the configuration's
* fault. Saying "not validated, run terraform_init" is the accurate statement.
*
* `-json` is used rather than scraping the human output: the diagnostics carry
* `severity`, `summary` and `detail` as fields, and the ranges name the file
* and line, which is what a reader fixes.
*
* @param deployment - the deployment workspace directory.
* @returns what validation reported.
*/
async function runValidation(deployment) {
	if (!await providerInstalled(deployment)) return {
		state: "skipped",
		detail: "The huaweicloud provider is not installed in this deployment, so `terraform validate` could not run and the configuration has not been checked against the provider schema. Call terraform_init to install it, then call this tool again."
	};
	let result;
	try {
		result = await runTerraform(deployment, ["validate", "-json"]);
	} catch (error) {
		return {
			state: "skipped",
			detail: `terraform validate could not be launched: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	const parsed = parseValidateJson(result.stdout);
	if (parsed === void 0) return {
		state: "skipped",
		detail: `terraform validate did not produce a JSON report (exit ${result.exitCode}). Its output was: ${(result.stderr || result.stdout).trim().slice(0, 800)}`
	};
	if (parsed.valid) return { state: "passed" };
	const diagnostics = parsed.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
	return {
		state: "failed",
		diagnostics: diagnostics.length > 0 ? diagnostics : parsed.diagnostics
	};
}
/**
* Read `terraform validate -json` output.
*
* @param stdout - the command's stdout.
* @returns the parsed report, or `undefined` when it was not JSON.
*/
function parseValidateJson(stdout) {
	let raw;
	try {
		raw = JSON.parse(stdout);
	} catch {
		return void 0;
	}
	if (raw === null || typeof raw !== "object") return void 0;
	const report = raw;
	if (typeof report.valid !== "boolean") return void 0;
	const diagnostics = (report.diagnostics ?? []).flatMap((diagnostic) => {
		if (typeof diagnostic.summary !== "string") return [];
		const filename = diagnostic.range?.filename;
		const line = diagnostic.range?.start?.line;
		const at = typeof filename === "string" && typeof line === "number" ? `${filename}:${line}` : void 0;
		return [{
			severity: typeof diagnostic.severity === "string" ? diagnostic.severity : "error",
			summary: diagnostic.summary,
			...at === void 0 ? {} : { at },
			...typeof diagnostic.detail === "string" ? { detail: diagnostic.detail } : {}
		}];
	});
	return {
		valid: report.valid,
		diagnostics
	};
}
/**
* Draw an account that already exists, from the inventory's own shape.
*
* ## Why this does not go through the design path
*
* A design is a configuration, and its picture is derived from resource blocks.
* An account is a set of resources and the references between them, reported by
* the inventory with the properties each service attaches. Those are different
* inputs, and reading the second through the first would need a table mapping
* every service's vocabulary onto the diagram's — the kind of table that grows
* with every service and is wrong the first time one is missing.
*
* So this path asks the inventory what it saw: ids, types, names, properties.
* Relationships come from ids appearing in properties, and containment from the
* direction references flow. No service is named anywhere.
*
* @param deployment - the deployment workspace directory, used only for output.
* @param existing - the resources the caller reported.
* @returns the tool result.
*/
async function handleInventoryOnly(deployment, existing) {
	const withProperties = existing.filter((resource) => resource.properties !== void 0 && Object.keys(resource.properties).length > 0);
	if (withProperties.length === 0) return fail("none of the `existing` resources carried a `properties` object, so there are no relationships to derive — the diagram would be a list of unconnected boxes. Pass each resource's `properties` from list_existing_resources verbatim; that is where the ids that connect resources live.");
	let svg;
	let d2;
	let diagram;
	try {
		const resources = withProperties.map((resource) => ({
			id: resource.id,
			provider: resource.provider ?? "",
			type: resource.type,
			...resource.name === void 0 ? {} : { name: resource.name },
			...resource.region === void 0 ? {} : { region: resource.region },
			properties: resource.properties ?? {}
		}));
		const rendered = renderAccountDiagram(resources);
		diagram = rendered.diagram;
		svg = rendered.svg;
		d2 = rendered.source;
	} catch (error) {
		return fail(`the topology could not be rendered: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		await mkdir(deployment, { recursive: true });
		await writeFile(join(deployment, D2_FILE), d2, "utf8");
		await writeFile(join(deployment, TOPOLOGY_FILE), svg, "utf8");
	} catch (error) {
		return fail(`the diagram could not be written into ${deployment}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const diagramPath = resolve(deployment, TOPOLOGY_FILE);
	const provided = existing.length - withProperties.length;
	return okJson({
		deployment,
		mode: "inventory",
		diagram: {
			svg: diagramPath,
			d2: resolve(deployment, D2_FILE),
			note: `Show the user the picture by writing this into your reply as a Markdown image: ![topology](${diagramPath})`
		},
		validation: {
			state: "skipped",
			detail: "There is no configuration to validate — this picture is of resources that already exist. Write a network .tf and call this tool again to have it checked."
		},
		resources: diagram.boxes.map((box) => ({
			id: box.id,
			type: diagram.roles.get(box.id) === "container" ? "container" : "resource",
			label: box.label,
			depth: box.depth
		})),
		edges: diagram.edges.map((edge) => ({
			from: edge.from,
			to: edge.to,
			kind: edge.kind,
			label: edge.label
		})),
		summary: {
			drawn: diagram.boxes.length,
			edges: diagram.edges.length,
			nested: diagram.boxes.filter((box) => box.depth > 0).length,
			...provided === 0 ? {} : { without_properties: provided },
			validation: "skipped"
		},
		next: "Show the diagram and name what it shows: the VPCs, what sits inside them, and the connections between resources. The nesting comes from references between ids, so a resource at the root is one nothing in the account names as its container." + (provided === 0 ? "" : ` ${provided} resource(s) carried no properties and are not in the picture — say so rather than presenting the diagram as the whole account.`)
	});
}

//#endregion
//#region src/tools/openapi.ts
/**
* apiexplorer + openapi_request.
*
* apiexplorer wraps HuaweiCloud APIExplorer (the "API of APIs") — a dedicated
* tool, NOT just openapi_request, because:
*   - ListApis is paginated (a service can have 100+ APIs); this tool handles
*     limit/offset + has_more so the LLM doesn't hand-compute pagination.
*   - ShowApi returns a large swagger with metadata the LLM doesn't need; the
*     server strips to paths/parameters/definitions.
*
* Five recursive levels (APIExplorer is a global service, one unified host):
*   1. No args → ListProductsV4: all cloud services (productshort + api_count).
*      The LLM learns productshort values here.
*   2. productshort (no api_name) → ListApis: that service's APIs. Paginated.
*   3. productshort + api_name → ShowApi: the API's swagger — the parameter
*      contract the LLM needs to call openapi_request correctly.
*   4. regions=true → ListRegionsV4: regions where the service/API is available
*      (region_id + project_id). Use before openapi_request to confirm region
*      support and get the project_id for region-scoped endpoints.
*   5. endpoints=true → ListGroups: per-region endpoint hosts (domain_url) for
*      the service. Use to construct the full API URL for openapi_request.
*
* APIExplorer is itself a HuaweiCloud API — signedHttp signs it like any other
* (RMS, BSS).
*/
function registerOpenApiTools(registrar) {
	registrar.registerTool("apiexplorer", {
		title: "Query HuaweiCloud API definitions",
		description: "Discover HuaweiCloud API definitions via APIExplorer. Five levels: (1) no args → list all cloud services (productshort + api_count); (2) productshort → list that service's APIs (name + summary, paginated); (3) productshort + api_name → API contract; pass compact=true for a minimal contract (method/path/required_params/optional_params, ~500B) instead of the full swagger (5-10KB). compact is recommended — it has every field needed to call openapi_request and is easier to scan. (4) regions=true → regions where the service/API is available (region_id + project_id); (5) endpoints=true → per-region endpoint hosts for the service (domain_url). Use these to find correct endpoints and parameters before calling openapi_request.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			productshort: z.string().optional().describe("Service short name, obtained by calling this tool without productshort to list all services. e.g. \"ECS\"|\"VPC\"|\"RDS\"|\"EIP\"|\"ELB\"|\"ModelArts\". Omit on first call to get the full list."),
			api_name: z.string().optional().describe("API name within the service, e.g. ListCloudServers. Requires productshort."),
			compact: z.boolean().optional().describe("Level 3 only: return a minimal contract (method/path/required_params/optional_params) instead of the full swagger. Recommended — 5KB→~500B, has every field needed to call openapi_request. Use compact=false if you need body schema details (definitions)."),
			regions: z.boolean().optional().describe("List regions where this service/API is available (region_id + project_id). Requires productshort."),
			endpoints: z.boolean().optional().describe("List per-region endpoint hosts for the service (domain_url). Requires productshort. Use to construct the full URL for openapi_request."),
			limit: z.number().int().min(1).max(100).optional().describe("Page size for ListApis/ListGroups (default 50, max 100 per APIExplorer swagger)."),
			offset: z.number().int().min(0).optional().describe("Pagination offset for ListApis/ListGroups.")
		})
	}, guard(async (args) => handleApiExplorer(args.productshort, args.api_name, args.compact, args.regions, args.endpoints, args.limit, args.offset)));
	registrar.registerTool("openapi_request", {
		title: "Call HuaweiCloud API",
		description: "Send a signed HTTP request to a HuaweiCloud API endpoint. Credentials are read from secure storage and used to sign the request — AK/SK are never exposed in arguments. This is the route for READING a service the other tools do not cover; creating or destroying resources belongs to terraform_apply and terraform_destroy, which carry the cost and design gates this call skips. GET is safe. POST/PUT/DELETE execute, and the response carries a warning naming the consequence — pass that warning to the user. Pass `fields` with JSONPath expressions rather than reading a large body into the conversation: one ECS list can be hundreds of KB, and the few values you need come back as {path, value} pairs. Both plain dot paths and full JSONPath work. A body over 4 MB is truncated and says so.",
		annotations: CLOUD_MUTABLE_API,
		inputSchema: z.object({
			method: z.enum([
				"GET",
				"POST",
				"PUT",
				"DELETE",
				"PATCH",
				"HEAD"
			]).describe("HTTP method"),
			url: z.string().describe("Full URL, e.g. https://ecs.cn-north-4.myhuaweicloud.com/v1/..."),
			body: z.string().optional().describe("Request body (JSON string) for POST/PUT"),
			headers: z.record(z.string(), z.string()).optional(),
			fields: z.array(z.string()).optional().describe("JSONPath expressions (RFC 9535) to extract from the JSON response, e.g. [\"$.account_balances[*].amount\", \"$.currency\"]. Supports array wildcards ([*]), indices ([0]), filters ([?(@.amount>0)]), and recursive descent (..). Simple dot-paths like \"data.bills\" still work. Returns {path, value} pairs; missing paths → null, wildcard paths → array of matches. Avoids pulling large responses into context. Ignored if body is not valid JSON.")
		})
	}, guard(async (args) => handleOpenApiRequest(args.method, args.url, args.body, args.headers ?? {}, args.fields)));
}
const APIEXPLORER_HOST = "apiexplorer.cn-north-4.myhuaweicloud.com";
const ZH_CN_HEADERS = { "X-Language": "zh-cn" };
async function handleApiExplorer(productshort, apiName, compact, regions, endpoints, limit = 50, offset = 0) {
	if (apiName && !productshort) return fail("api_name requires productshort — call apiexplorer without args to list services first");
	if ((regions || endpoints) && !productshort) return fail("regions/endpoints requires productshort — call apiexplorer without args to list services first");
	if (!productshort) return await listProducts();
	if (endpoints) return await listEndpoints(productshort, limit, offset);
	if (regions) return await listRegions(productshort, apiName);
	if (!apiName) return await listApis(productshort, limit, offset);
	return await showApi(productshort, apiName, compact ?? false);
}
/**
* Level 1: list all cloud services with their productshort + api_count.
*
* ListProductsV4 has no pagination (swagger defines no limit/offset). It returns
* ~310 services; the tool strips each product to the 5 fields the LLM needs
* (group/name/productshort/api_count/is_global), dropping link/icon/description/
* has_data/etc. — 65KB raw → ~28KB slim, fits one response without paging.
*/
async function listProducts() {
	const url = new URL(`https://${APIEXPLORER_HOST}/v4/products`);
	try {
		const resp = await signedHttp("GET", url, "", ZH_CN_HEADERS);
		if (resp.status !== 200) return fail(`APIExplorer ListProductsV4 failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const data = JSON.parse(resp.body);
		const products = (data.groups ?? []).flatMap((g) => (g.products ?? []).map((p) => ({
			group: g.name,
			name: p.name,
			productshort: p.productshort,
			api_count: p.api_count,
			is_global: p.is_global ?? false
		})));
		return okJson({
			products,
			count: products.length
		});
	} catch (err) {
		return fail(`APIExplorer ListProductsV4 failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/** Level 2: list APIs for a service. Paginated via limit/offset. */
async function listApis(productshort, limit, offset) {
	const url = new URL(`https://${APIEXPLORER_HOST}/v2/apis`);
	url.searchParams.set("productshort", productshort);
	url.searchParams.set("limit", String(limit));
	url.searchParams.set("offset", String(offset));
	try {
		const resp = await signedHttp("GET", url, "", ZH_CN_HEADERS);
		if (resp.status !== 200) return fail(`APIExplorer ListApis failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const data = JSON.parse(resp.body);
		const apis = (data.apis ?? []).map((a) => ({
			name: a.name,
			summary: a.summary ?? "",
			tags: a.tags ?? ""
		}));
		return okJson({
			productshort,
			apis,
			count: apis.length,
			total: data.count ?? apis.length,
			offset,
			...apis.length + offset < (data.count ?? apis.length) ? {
				has_more: true,
				next_offset: offset + limit
			} : { has_more: false }
		});
	} catch (err) {
		return fail(`APIExplorer ListApis failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/** Level 3: API contract. compact=true → minimal contract; false → full swagger. */
async function showApi(productshort, apiName, compact) {
	const url = new URL(`https://${APIEXPLORER_HOST}/v3/apis/detail`);
	url.searchParams.set("productshort", productshort);
	url.searchParams.set("name", apiName);
	try {
		const resp = await signedHttp("GET", url, "", ZH_CN_HEADERS);
		if (resp.status !== 200) return fail(`APIExplorer ShowApi failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const data = JSON.parse(resp.body);
		if (compact) return okJson(extractCompactContract(data));
		return okJson({
			name: data.name,
			summary: data.summary ?? "",
			host: data.host ?? "",
			base_path: data.base_path ?? "",
			paths: data.paths ?? {},
			parameters: data.parameters ?? {},
			definitions: data.definitions ?? {}
		});
	} catch (err) {
		return fail(`APIExplorer ShowApi failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
const HTTP_METHODS = [
	"get",
	"post",
	"put",
	"delete",
	"patch",
	"head",
	"options"
];
/**
* Extract a minimal API contract from a swagger 2.0 ShowApi response.
*
* For each path+method, collect the operation's parameters split into
* required/optional groups. Each parameter carries name/in/type/description —
* everything the LLM needs to construct the request. definitions/responses are
* dropped (use compact=false if body schema detail is needed).
*
* $ref parameters ("#/parameters/Foo") are resolved from the top-level
* `parameters` map. body parameters (in: "body") keep their description but
* don't expand the schema — that would re-introduce the large JSON compact
* is meant to avoid.
*/
function extractCompactContract(data) {
	const operations = [];
	const paths = data.paths ?? {};
	const sharedParams = data.parameters ?? {};
	for (const [path, methods] of Object.entries(paths)) {
		if (!methods || typeof methods !== "object") continue;
		for (const method of HTTP_METHODS) {
			const op = methods[method];
			if (!op || typeof op !== "object") continue;
			const rawParams = op.parameters ?? [];
			const resolved = rawParams.map((p) => resolveParam(p, sharedParams));
			const definitions = data.definitions ?? {};
			const compactParams = resolved.map((p) => toCompactParam(p, definitions));
			operations.push({
				method: method.toUpperCase(),
				path,
				required_params: compactParams.filter((p) => p.required),
				optional_params: compactParams.filter((p) => !p.required)
			});
		}
	}
	return {
		name: data.name,
		summary: data.summary ?? "",
		host: data.host ?? "",
		host_note: "This host is APIExplorer's documentation example and may not match your region. Use apiexplorer endpoints=true to get the real per-region endpoint host.",
		base_path: data.base_path ?? "",
		operations
	};
}
/** Resolve a $ref parameter against the top-level parameters map. */
function resolveParam(p, shared) {
	if (!p.$ref) return p;
	const refName = p.$ref.split("/").pop();
	if (refName && shared[refName]) return shared[refName];
	return {
		name: `(unresolved ref: ${refName ?? p.$ref})`,
		in: "unknown",
		required: false
	};
}
/**
* Convert a resolved swagger parameter to the compact shape.
*
* For body parameters (in: "body"), recursively expand the schema into a
* flat list of field paths with types — e.g. "product_infos[].cloud_service_type".
* This gives the LLM every required field needed to construct the body,
* including nested array items, without pulling the full swagger.
*/
function toCompactParam(p, definitions) {
	if (p.in !== "body") return {
		name: p.name ?? "",
		in: p.in ?? "query",
		type: p.type ?? p.schema?.type ?? "string",
		required: p.required ?? false,
		description: p.description ?? ""
	};
	const fields = expandBodySchema(p.schema ?? {}, definitions, "");
	return {
		name: p.name ?? "body",
		in: "body",
		type: "object",
		required: p.required ?? false,
		description: p.description ?? p.schema?.description ?? "",
		...fields.length > 0 ? { fields } : {}
	};
}
/**
* Recursively expand a swagger schema into flat field paths.
*
* - Object: expand each property, prefix with parent path
* - Array: expand items, mark path with "[]"
* - $ref: resolve from definitions, continue expanding
* - Leaf (string/number/boolean): emit the path
*
* Stops at leaves or when a $ref can't be resolved. All fields are
* included — each marked required/optional so the LLM knows which are
* mandatory and which are optional.
*/
function expandBodySchema(schema, definitions, pathPrefix) {
	if (schema.$ref) {
		const refName = schema.$ref.split("/").pop();
		if (!refName) return [];
		const def = definitions[refName];
		if (!def) return [];
		return expandBodySchema(def, definitions, pathPrefix);
	}
	if (schema.type && schema.type !== "object" && schema.type !== "array") return [];
	if (schema.type === "object" || schema.properties) {
		const props = schema.properties ?? {};
		const required = new Set(schema.required ?? []);
		const fields = [];
		for (const [name$1, subSchema] of Object.entries(props)) {
			const sub = subSchema;
			const path = pathPrefix ? `${pathPrefix}.${name$1}` : name$1;
			const isRequired = required.has(name$1);
			const nested = expandBodySchema(sub, definitions, path);
			if (nested.length > 0) fields.push(...nested);
			else fields.push({
				path,
				type: sub.type ?? "string",
				required: isRequired,
				description: sub.description ?? ""
			});
		}
		return fields;
	}
	if (schema.type === "array" && schema.items) {
		const itemSchema = schema.items;
		const arrayPath = `${pathPrefix}[]`;
		const nested = expandBodySchema(itemSchema, definitions, arrayPath);
		if (nested.length > 0) return nested;
		return [{
			path: arrayPath,
			type: `array<${itemSchema.type ?? "string"}>`,
			required: true,
			description: schema.description ?? ""
		}];
	}
	return [];
}
/**
* Level 4: list regions where a service (or specific API) is available.
*
* HuaweiCloud doesn't expose every service in every region — the LLM needs
* this to confirm a target region supports the service/API before calling
* openapi_request, and to get the project_id for region-scoped endpoints.
* If api_name is given, regions are scoped to that API; otherwise to the
* service (productshort).
*/
async function listRegions(productshort, apiName) {
	const url = new URL(`https://${APIEXPLORER_HOST}/v4/regions`);
	url.searchParams.set("product_short", productshort);
	if (apiName) url.searchParams.set("api_name", apiName);
	try {
		const resp = await signedHttp("GET", url, "", ZH_CN_HEADERS);
		if (resp.status !== 200) return fail(`APIExplorer ListRegionsV4 failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const data = JSON.parse(resp.body);
		const regions = (data.regions ?? []).map((r) => ({
			name: r.name_cn ?? r.name ?? r.region_id,
			region_id: r.region_id,
			has_permission: r.has_permission ?? false,
			project_id: r.projects?.project_id ?? ""
		}));
		return okJson({
			productshort,
			...apiName ? { api_name: apiName } : {},
			regions,
			count: regions.length
		});
	} catch (err) {
		return fail(`APIExplorer ListRegionsV4 failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/**
* Level 5: per-region endpoint hosts for a service (ListGroups).
*
* Returns {region_id, domain_url} per region — the LLM needs domain_url to
* construct the full API URL for openapi_request (e.g.
* https://ecs.cn-north-4.myhuaweicloud.com/v1/...). ShowApi returns one
* host for one region; this gives all regions' endpoint hosts.
*/
async function listEndpoints(productshort, limit, offset) {
	const url = new URL(`https://${APIEXPLORER_HOST}/v1/groups`);
	url.searchParams.set("productshort", productshort);
	url.searchParams.set("limit", String(limit));
	url.searchParams.set("offset", String(offset));
	try {
		const resp = await signedHttp("GET", url, "", ZH_CN_HEADERS);
		if (resp.status !== 200) return fail(`APIExplorer ListGroups failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const data = JSON.parse(resp.body);
		const endpoints = (data.groups ?? []).map((g) => ({
			region: g.region_id,
			host: g.domain_url
		}));
		return okJson({
			productshort,
			endpoints,
			count: endpoints.length
		});
	} catch (err) {
		return fail(`APIExplorer ListGroups failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
async function handleOpenApiRequest(method, url, body, headers, fields) {
	let parsedUrl;
	try {
		parsedUrl = new URL(url);
	} catch {
		return fail(`invalid URL: ${url}`);
	}
	let resp;
	try {
		resp = await signedHttp(method.toUpperCase(), parsedUrl, body ?? "", headers);
	} catch (err) {
		if (err instanceof PermissionRefusalError) return fail(err.message);
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("not authenticated")) return fail("not authenticated — call auth first");
		return fail(`request failed: ${msg}`);
	}
	const result = {
		status: resp.status,
		headers: resp.headers
	};
	if (resp.truncated === true) result["truncated"] = { note: "the response body was cut at 4 MB, so what follows is a prefix rather than the whole document. Narrow the request — a `fields` selector, a page size, a filter — or read it in pages through the API itself." };
	if (method.toUpperCase() !== "GET") result["warning"] = "Unless the user explicitly requests it, the agent should not proactively call POST/DELETE or other impactful APIs. Every such call must inform the user of the potential consequences.";
	if (fields && fields.length > 0) {
		const extracted = extractFields(resp.body, fields);
		if (extracted !== void 0) {
			result["extracted"] = extracted;
			if (extracted.some((e) => e.value === null)) try {
				const parsed = JSON.parse(resp.body);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result["hint"] = `one or more fields not found — top-level keys: ${Object.keys(parsed).join(", ")}`;
			} catch {}
			return okJson(result);
		}
	}
	if (resp.body) {
		const ct = (resp.headers["content-type"] ?? "").toLowerCase();
		if (ct.includes("json")) try {
			result["body"] = JSON.parse(resp.body);
		} catch {
			result["body"] = resp.body;
		}
		else result["body"] = resp.body;
	}
	return okJson(result);
}
/**
* Extract fields from a JSON string using JSONPath (RFC 9535). Returns
* undefined if the body is not valid JSON (caller falls back to returning
* the raw body).
*
* ## Why JSONPath and not a dotted path walker
*
* HuaweiCloud API responses are arrays wherever there is a list — balances,
* bill entries, resource inventories — so `$.account_balances[*].amount` is
* the shape a caller actually wants, and a dotted walker cannot descend into
* one. `jsonpath-plus` is the RFC 9535 reference implementation for JS, and
* using it means the selector syntax a caller writes is the standard one.
*
* ## The unwrapping rule, and why it looks inconsistent
*
* A single match yields the bare value; anything else yields an array. The
* asymmetry is deliberate: `$.currency` names one thing, and returning
* `["CNY"]` for it would make every simple field awkward to use. A path with a
* wildcard, an index or a recursive descent asks for a SET — `[*]` over zero
* matches must yield `[]`, not `null`, or "no entries" becomes
* indistinguishable from "field absent". The match count decides, not the
* syntax, so both hold.
*/
function extractFields(jsonBody, fields) {
	let parsed;
	try {
		parsed = JSON.parse(jsonBody);
	} catch {
		return void 0;
	}
	return fields.map((path) => {
		const result = JSONPath({
			path,
			json: parsed,
			resultType: "value"
		});
		const value = result.length === 0 ? null : result.length === 1 ? result[0] : result;
		return {
			path,
			value
		};
	});
}

//#endregion
//#region src/utils/tar.ts
/**
* Extract a zip archive to a destination directory.
*
* NOTE: adm-zip's extractAllTo does NOT preserve unix exec permission bits —
* extracted files are mode 0666. Callers that need an executable binary (e.g.
* terraform_install's downloadAndExtract) must chmod it themselves after
* extraction. This is documented rather than fixed here because not every
* caller needs exec (data-asset zips don't), and a blanket chmod-all would
* be wrong for archives mixing executable and non-executable files.
*
* @returns the number of files extracted.
* @throws on read/extract failure (corrupt zip, disk full, permission).
*/
async function extractArchive(archivePath, dest) {
	const zip = new AdmZip(archivePath);
	const entries = zip.getEntries();
	zip.extractAllTo(dest, true);
	return { files: entries.length };
}

//#endregion
//#region src/tools/examples.ts
/** terraform_examples_export: the provider's own `.tf` corpus, on disk. */
function registerExamplesTool(registrar) {
	registrar.registerTool("terraform_examples_export", {
		title: "Export terraform examples",
		description: "Export HuaweiCloud terraform provider examples (.tf reference files) to a target directory. Organized by cloud service category (ecs, vpc, rds, ...). Serve as cross-resource assembly templates: call it before writing any .tf resource block, and read the example for each resource type you are about to use — the examples show how attributes combine (which ID a field takes, which fields go together) in ways the schema does not. Note: example providers.tf may contain access_key lines from the provider's own examples — IGNORE those (credentials go via env vars, never in .tf).",
		annotations: LOCAL_WRITE,
		inputSchema: z.object({ dest: destParam })
	}, guard(async (args) => handleExamplesExport(args.dest)));
}
async function handleExamplesExport(dest) {
	try {
		const entries = await readdir(dest);
		if (entries.length > 0) return fail(`dest directory is not empty: ${dest}. Use an empty directory to avoid overwriting existing files.`);
	} catch {}
	const zipPath = dataFile("terraform-examples.zip");
	let zipBuf;
	try {
		zipBuf = await readFile(zipPath);
	} catch {
		return fail(`examples data package not found at ${zipPath}. Run \`npm run fetch-examples\` to generate it before building.`);
	}
	try {
		await mkdir(dest, { recursive: true });
	} catch (err) {
		return fail(`cannot create dest directory ${dest}: ${err instanceof Error ? err.message : String(err)}`);
	}
	const { writeFile: writeFileFs, unlink } = await import("node:fs/promises");
	const tmpZip = join(dest, ".terraform-examples.zip");
	await writeFileFs(tmpZip, zipBuf);
	try {
		const { files } = await extractArchive(tmpZip, dest);
		const categories = await listCategories(dest);
		return okJson({
			dest,
			files,
			categories,
			note: "Examples extracted. providers.tf may contain access_key lines from the provider's own examples — ignore those (credentials go via env vars)."
		});
	} catch (err) {
		return fail(`failed to extract examples: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		await unlink(tmpZip).catch(() => {});
	}
}
/** List service categories (top-level dirs under examples/). */
async function listCategories(dest) {
	try {
		const entries = await readdir(join(dest, "examples"), { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
	} catch {
		return [];
	}
}

//#endregion
//#region src/tools/balance_summary.ts
/**
* Why a response is not usable, in the summary's own vocabulary.
*
* @param response - what the call produced.
* @param what - the human name of what was asked for.
* @returns the failure, naming the endpoint that produced it.
*/
function refusalOf(response, what) {
	if (response.status === 0) return `the ${what} could not be read (${response.body})`;
	return `the ${what} could not be read: HTTP ${response.status} from ${response.endpoint}`;
}
/**
* Query account balances (ShowCustomerAccountBalances).
* GET /v2/accounts/customer-accounts/balances — no params.
* Response: { account_balances: [{ account_type, amount, currency, credit_amount? }] }
*/
const ACCOUNT_TYPE_NAMES = {
	1: "余额",
	2: "信用",
	5: "奖励金",
	7: "保证金"
};
const COUPON_TYPE_NAMES = {
	1: "代金券",
	2: "折扣券",
	3: "产品券",
	4: "现金券"
};
async function queryAccountBalances() {
	const response = await signedBssHttp("GET", "/v2/accounts/customer-accounts/balances", "");
	if (response.status !== 200) return { error: refusalOf(response, "account balances") };
	try {
		const data = JSON.parse(response.body);
		return (data.account_balances ?? []).map((b) => {
			const at = typeof b["account_type"] === "number" ? b["account_type"] : 0;
			const item = {
				account_type: at,
				account_type_name: ACCOUNT_TYPE_NAMES[at] ?? "未知",
				amount: typeof b["amount"] === "number" ? b["amount"] : 0,
				currency: typeof b["currency"] === "string" ? b["currency"] : ""
			};
			if (typeof b["credit_amount"] === "number") item.credit_amount = b["credit_amount"];
			if (typeof b["designated_amount"] === "number") item.designated_amount = b["designated_amount"];
			return item;
		}).filter((b) => b.amount !== 0 || b.account_type === 2);
	} catch {
		return { error: "the account balances response was not JSON" };
	}
}
/**
* Query coupons (ListSubCustomerCoupons).
* GET /v2/promotions/benefits/coupons — no params.
* Response: { count, user_coupons: [{ coupon_id, status, balance, effective_time, expire_time, ... }] }
*/
async function queryCoupons() {
	const response = await signedBssHttp("GET", "/v2/promotions/benefits/coupons", "");
	if (response.status !== 200) return { error: refusalOf(response, "coupons") };
	try {
		const data = JSON.parse(response.body);
		const rawCoupons = data.user_coupons ?? [];
		let total = 0;
		let allParseable = true;
		const items = [];
		for (const c of rawCoupons) {
			const balance = typeof c["balance"] === "number" ? c["balance"] : null;
			const ct = typeof c["coupon_type"] === "number" ? c["coupon_type"] : null;
			const expireTime = typeof c["expire_time"] === "string" ? c["expire_time"] : null;
			const faceValue = typeof c["face_value"] === "number" ? c["face_value"] : null;
			if (balance !== null) total += balance;
			else allParseable = false;
			items.push({
				coupon_id: String(c["coupon_id"] ?? ""),
				coupon_type: ct,
				coupon_type_name: ct !== null ? COUPON_TYPE_NAMES[ct] ?? "未知" : null,
				balance,
				face_value: faceValue,
				coupon_usage: typeof c["coupon_usage"] === "string" ? c["coupon_usage"] : null,
				plan_name: typeof c["plan_name"] === "string" ? c["plan_name"] : null,
				expire_time: expireTime,
				coupon_version: typeof c["coupon_version"] === "number" ? c["coupon_version"] : null,
				is_frozen: typeof c["is_frozen"] === "number" ? c["is_frozen"] : null
			});
		}
		return {
			count: data.count ?? rawCoupons.length,
			total_balance: allParseable ? total : null,
			items
		};
	} catch {
		return { error: "the coupon response was not JSON" };
	}
}
/**
* Query both balances and coupons, return the combined summary.
*
* A failure on either side does not blank the other: the half that answered is
* reported with its data, and `error` names the half that did not.
*/
async function queryBalanceSummary() {
	const [balances, coupons] = await Promise.all([queryAccountBalances(), queryCoupons()]);
	const errors = [];
	const balanceList = "error" in balances ? [] : balances;
	if ("error" in balances) errors.push(balances.error);
	const couponList = "error" in coupons ? {
		count: 0,
		total_balance: null,
		items: []
	} : coupons;
	if ("error" in coupons) errors.push(coupons.error);
	return {
		balances: balanceList,
		coupons: couponList,
		...errors.length === 0 ? {} : { error: errors.join("; ") }
	};
}

//#endregion
//#region src/inventory-subnets.ts
/** How many pages a region's subnet list may take before giving up. */
const MAX_PAGES = 10;
/**
* Every subnet the account has in one region.
*
* Best-effort by contract: a caller completes an inventory, and a region whose
* subnets could not be read is worse off without its other resources, not
* better. So a failure is reported rather than thrown, and the caller decides
* what to say about it.
*
* @param region - the region to list.
* @returns the subnets, or the reason they could not be read.
*/
async function subnetsInRegion(region) {
	let projectId;
	try {
		const projects = await projectMap(await loadCredentials());
		projectId = projectIn(projects, region);
	} catch (error) {
		return {
			subnets: [],
			failure: error instanceof Error ? error.message : String(error)
		};
	}
	const subnets = [];
	let marker;
	for (let page = 0; page < MAX_PAGES; page++) {
		const url = new URL(`https://vpc.${region}.myhuaweicloud.com/v1/${projectId}/subnets`);
		if (marker !== void 0) url.searchParams.set("marker", marker);
		let response;
		try {
			response = await signedHttp("GET", url, "");
		} catch (error) {
			return {
				subnets,
				failure: `the subnet list for ${region} could not be read: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		if (response.status !== 200) return {
			subnets,
			failure: `the subnet list for ${region} answered HTTP ${response.status}: ${response.body.slice(0, 200)}`
		};
		const parsed = JSON.parse(response.body);
		for (const subnet of parsed.subnets ?? []) {
			const mapped = asInventorySubnet(subnet, region);
			if (mapped !== void 0) subnets.push(mapped);
		}
		marker = parsed.page_info?.next_marker;
		if (marker === void 0 || marker === "") break;
	}
	return { subnets };
}
/**
* One VPC API subnet as an inventory resource.
*
* `properties.vpc_id` is what places it: `locationRank` reads the attribute's
* noun, so a subnet with this field lands inside its VPC by the same rule that
* puts anything else where it lives. The CIDR and gateway go along because a
* reader comparing subnets needs to see the ranges.
*
* @param subnet - one record from the API.
* @param region - the region it came from.
* @returns the resource, or `undefined` when it is missing the id every node
*   needs.
*/
function asInventorySubnet(subnet, region) {
	if (typeof subnet.id !== "string" || subnet.id === "") return void 0;
	const properties = {};
	if (typeof subnet.vpc_id === "string") properties["vpc_id"] = subnet.vpc_id;
	if (typeof subnet.cidr === "string") properties["cidr"] = subnet.cidr;
	if (typeof subnet.gateway_ip === "string") properties["gateway_ip"] = subnet.gateway_ip;
	if (typeof subnet.status === "string") properties["status"] = subnet.status;
	return {
		id: subnet.id,
		name: typeof subnet.name === "string" ? subnet.name : subnet.id.slice(0, 8),
		provider: "vpc",
		type: "subnets",
		region,
		properties
	};
}

//#endregion
//#region src/tools/existing_resources.ts
/**
* list_existing_resources.
*
* Lists HuaweiCloud resources the user already owns, for reuse in a deployment.
* Two-stage query against RMS (Resource Management Service) — the unified
* inventory API that covers ALL services (ECS, RDS, EIP, VPC, ELB, ...):
*
*   Stage 1 (default, no service/region/detail args): CollectAllResourcesSummary.
*     Returns a lightweight grouped count: provider → type → region → count.
*     Cross-region by default — the user sees where resources live before
*     drilling in. Cheap call, small response, ideal for the "what do I have?"
*     first question.
*
*   Stage 2 (service, region, or detail=true): ListAllResources. Returns the
*     actual resource list (id/name/provider/type/region/status/properties).
*     Service + region narrow the query. Use after the summary tells you which
*     service/region to drill into — avoids pulling a large list blindly.
*
* Also returns balance_summary (BSS balances + coupons) for the full cost
* context at the reuse/budget decision point. Balance is best-effort.
*
* Verified: both RMS APIs accept AK/SK signing (despite swagger
* marking PkiTokenAuth) and return 200. domain_id in the path IS the
* account_id (resolved at auth, stored alongside credentials). RMS host is
* global (rms.myhuaweicloud.com, no region prefix).
*/
function registerExistingResourcesTool(registrar) {
	registrar.registerTool("list_existing_resources", {
		title: "List existing cloud resources",
		description: "List HuaweiCloud resources the user already owns (for reuse in a deployment) via RMS (Resource Management Service). Two stages: by default returns a SUMMARY (provider→type→region→count, cheap, cross-region) so you see what exists before drilling in. Pass service, region, or detail=true to get the full resource list (id/name/properties — use after the summary to narrow down). Detail mode is paginated: if the response has next_marker, pass it back as marker to fetch the next page. Also returns balance_summary (balances + coupons). What the account already has decides what a design can reuse and what it must not collide with, and nothing in a configuration can tell you that. Reuse eligibility is a judgment call, not decided here. NOTE: RMS data may lag — resources recently created or destroyed may not reflect immediately. When timing matters (e.g. verifying cleanup after destroy), be aware this data source is not real-time.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			service: z.string().optional().describe("Filter by RMS provider in detail mode: \"vpc\"|\"ecs\"|\"rds\"|\"elb\"|..."),
			region: z.string().optional().describe("Filter by region in detail mode. If omitted, details span all regions."),
			detail: z.boolean().optional().describe("Force detail mode (full resource list) even without service/region. Default: summary mode."),
			limit: z.number().int().min(1).max(200).optional().describe("Page size in detail mode (default 100, max 200). Ignored in summary mode."),
			marker: z.string().optional().describe("Pagination cursor from a previous detail-mode response's next_marker. Fetches the next page.")
		})
	}, guard(async (args) => handleListExistingResources(args.service, args.region, args.detail, args.limit, args.marker)));
}
/**
* Resolve the account_id (== RMS domain_id) for the RMS path param.
* Credentials for signing are loaded separately by signedHttp at call time.
*
* @throws when the identity cannot be had. A rejected credential is the
*   person's to fix, so it is named that way; a failure to *reach* IAM
*   propagates from `loadAccount` with its own message rather than being
*   restated here as a credential problem.
*/
async function resolveDomainId() {
	const account = await loadAccount();
	if (account?.account_id) return account.account_id;
	throw new Error("The stored credentials were rejected by IAM, so account_id is not available. Re-authenticate, then retry.");
}
async function handleListExistingResources(serviceFilter, regionFilter, detail, limit = 100, marker) {
	let domainId;
	try {
		domainId = await resolveDomainId();
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
	const wantDetail = detail === true || serviceFilter !== void 0 || regionFilter !== void 0;
	let balanceSummary = null;
	try {
		balanceSummary = await queryBalanceSummary();
	} catch {}
	if (!wantDetail) return await summaryStage(domainId, balanceSummary);
	return await detailStage(domainId, serviceFilter, regionFilter, limit, marker, balanceSummary);
}
/** Stage 1: CollectAllResourcesSummary — grouped counts, cross-region. */
async function summaryStage(domainId, balanceSummary) {
	const url = new URL(`https://rms.myhuaweicloud.com/v1/resource-manager/domains/${domainId}/all-resources/summary`);
	try {
		const resp = await signedHttp("GET", url, "");
		if (resp.status !== 200) return fail(`RMS summary failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
		const entries = JSON.parse(resp.body);
		const summary = entries.map((e) => ({
			provider: e.provider,
			types: e.types.map((t) => ({
				type: t.type,
				total: t.regions.reduce((sum, r) => sum + r.count, 0),
				regions: t.regions.map((r) => ({
					region: r.region_id,
					count: r.count
				}))
			}))
		}));
		const totalResources = summary.reduce((sum, p) => sum + p.types.reduce((s, t) => s + t.total, 0), 0);
		return okJson({
			mode: "summary",
			providers: summary,
			total_resources: totalResources,
			hint: "Pass service, region, or detail=true to list specific resources.",
			balance_summary: balanceSummary
		});
	} catch (err) {
		return fail(`RMS summary failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/**
* Stage 2: ListAllResources — one page of the resource list.
*
* Pagination is caller-controlled: the caller passes
* `marker` from a previous response's `next_marker` to fetch the next page.
* This tool does NOT auto-paginate or truncate — that would either hide
* resources behind a cap (deployment-decision bug) or fetch unboundedly
* (slow, large response). The caller decides whether to keep paging.
*
* service filter is client-side (RMS v1 `type` param requires "provider.type"
* format, no provider-only filter). When a service filter is given WITHOUT a
* region filter, RMS returns mixed-service pages that may contain zero
* matching resources — the caller would see `count: 0, has_more: true` and
* waste turns paging through empty pages. To avoid this, the tool
* auto-advances through empty pages (up to MAX_AUTO_PAGES) when filtering by
* service without region, collecting matching resources until the page has
* results or RMS is exhausted.
*/
const MAX_AUTO_PAGES = 10;
async function detailStage(domainId, serviceFilter, regionFilter, limit, marker, balanceSummary) {
	const autoAdvance = Boolean(serviceFilter) && !regionFilter;
	let collected = [];
	let nextMarker = marker;
	let pagesFetched = 0;
	let exhausted = false;
	try {
		do {
			const url = new URL(`https://rms.myhuaweicloud.com/v1/resource-manager/domains/${domainId}/all-resources`);
			url.searchParams.set("limit", String(limit));
			if (regionFilter) url.searchParams.set("region_id", regionFilter);
			if (nextMarker) url.searchParams.set("marker", nextMarker);
			const resp = await signedHttp("GET", url, "");
			if (resp.status !== 200) return fail(`RMS list failed (HTTP ${resp.status}): ${resp.body.slice(0, 200)}`);
			const data = JSON.parse(resp.body);
			const pageResources = data.resources ?? [];
			nextMarker = data.page_info?.next_marker;
			pagesFetched++;
			const matching = serviceFilter ? pageResources.filter((r) => r.provider === serviceFilter) : pageResources;
			collected.push(...matching);
			if (!nextMarker) {
				exhausted = true;
				break;
			}
			if (!autoAdvance || matching.length > 0) break;
		} while (autoAdvance && pagesFetched < MAX_AUTO_PAGES);
	} catch (err) {
		return fail(`RMS list failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	const normalized = collected.map((r) => ({
		id: r.id,
		name: r.name,
		provider: r.provider,
		type: r.type,
		region: r.region_id,
		project_id: r.project_id,
		enterprise_project: r.ep_name,
		status: r.provisioning_state,
		created: r.created,
		updated: r.updated,
		tags: r.tags,
		properties: r.properties
	}));
	const subnets = { subnets: [] };
	if (serviceFilter === "vpc") {
		const regions = regionFilter !== void 0 ? [regionFilter] : [...new Set(collected.filter((r) => r.type === "vpcs").map((r) => r.region_id))];
		const failures = [];
		for (const listed of await listSubnets(regions)) {
			subnets.subnets.push(...listed.subnets);
			if (listed.failure !== void 0) failures.push(listed.failure);
		}
		if (failures.length > 0) process.stderr.write(`list_existing_resources: ${failures.join("; ")}\n`);
	}
	const hitAutoPageLimit = autoAdvance && pagesFetched >= MAX_AUTO_PAGES && !exhausted;
	return okJson({
		mode: "detail",
		resources: [...normalized, ...subnets.subnets],
		count: normalized.length + subnets.subnets.length,
		region: regionFilter ?? "(all regions)",
		...serviceFilter ? { service_filter: serviceFilter } : {},
		...subnets.subnets.length > 0 ? { subnet_note: `${subnets.subnets.length} subnet(s) were added to this page from the VPC API; RMS does not report them. They are listed with provider "vpc" and type "subnets", the same shape as the rest, and carry \`vpc_id\` in properties, which is what places them inside their VPC.` } : {},
		...nextMarker && !exhausted ? {
			next_marker: nextMarker,
			has_more: true,
			...autoAdvance ? { note: `auto-skipped ${pagesFetched} empty page(s); pass next_marker as marker to continue` } : { note: "pass next_marker as marker to fetch the next page" }
		} : { has_more: false },
		...hitAutoPageLimit ? { warning: `stopped after ${MAX_AUTO_PAGES} pages — narrow with region to reduce scope` } : {},
		balance_summary: balanceSummary
	});
}
/**
* Read the subnets of several regions, sequentially.
*
* Sequential rather than concurrent for the same reason the catalogue lookup
* is: these are a handful of calls against the same signed client, and flooding
* one host buys nothing a short wait does not.
*
* @param regions - the regions to list.
* @returns one result per region, each carrying its own failure if it has one.
*/
async function listSubnets(regions) {
	const results = [];
	for (const region of regions) results.push(await subnetsInRegion(region));
	return results;
}

//#endregion
//#region src/tools/provider_schema.ts
/**
* provider_schema.
*
* Runs `terraform providers schema -json` and extracts the huaweicloud
* provider's schema. The full output is ~6MB (thousands of resource and
* data-source schemas) — returning it whole would blow the LLM context. So:
*   - With resource_type: return that single type's full schema (block,
*     attributes, nested blocks) — small, focused.
*   - Without resource_type: return only the type-name lists (resource_types
*     + data_source_types), so the LLM can discover what exists and then
*     drill in with a resource_type arg.
*
* The provider_schemas key is the full registry address
* "registry.terraform.io/huaweicloud/huaweicloud", NOT the short name
* "huaweicloud" (verified against terraform providers schema -json output).
*/
function registerProviderSchemaTool(registrar) {
	registrar.registerTool("provider_schema", {
		title: "Extract provider schema",
		description: "Extract the schema of the locally installed huaweicloud terraform provider by running `terraform providers schema -json` in the deployment directory. Without resource_type: return the list of all resource and data-source type names (the full schema is ~6MB, too large to return whole). Use the `filter` arg to narrow by substring (e.g. filter=\"vpc\" returns huaweicloud_vpc, huaweicloud_vpc_route, ...). With resource_type: return that type's full schema (attributes, types, required-ness, nested blocks). The schema is read from what terraform installed, so a provider that is not installed yet answers nothing — call terraform_init first.",
		annotations: READ_ONLY_LOCAL,
		inputSchema: z.object({
			deployment: deploymentParam,
			resource_type: z.string().optional().describe("e.g. \"huaweicloud_compute_instance\""),
			filter: z.string().optional().describe("Substring filter for type names (only when resource_type is absent).")
		})
	}, guard(async (args) => {
		const result = await runTerraform(args.deployment, [
			"providers",
			"schema",
			"-json"
		]);
		if (result.exitCode !== 0) return fail(`provider_schema failed: exit ${result.exitCode}: ${result.stderr}`);
		try {
			const schema = JSON.parse(result.stdout);
			const providerSchemas = schema.provider_schemas ?? {};
			const hcKey = Object.keys(providerSchemas).find((k) => k.includes("huaweicloud/huaweicloud"));
			if (!hcKey) return fail("huaweicloud provider not found in schema — run terraform_init first");
			const hc = providerSchemas[hcKey];
			if (args.resource_type) {
				const rs = hc.resource_schemas?.[args.resource_type];
				if (rs) return okJson({
					resource_type: args.resource_type,
					schema: rs
				});
				const ds = hc.data_source_schemas?.[args.resource_type];
				if (ds) return okJson({
					data_source: args.resource_type,
					schema: ds
				});
				return fail(`resource_type not found: ${args.resource_type}. Call provider_schema without resource_type to list all available types.`);
			}
			const f = args.filter?.toLowerCase();
			const matchFilter = (name$1) => !f || name$1.toLowerCase().includes(f);
			const resourceTypes = Object.keys(hc.resource_schemas ?? {}).filter(matchFilter);
			const dataSourceTypes = Object.keys(hc.data_source_schemas ?? {}).filter(matchFilter);
			return okJson({
				resource_types: resourceTypes,
				data_source_types: dataSourceTypes,
				...f ? {
					filter: f,
					note: `filtered by substring "${f}"`
				} : {}
			});
		} catch (err) {
			return fail(`failed to parse provider schema: ${err instanceof Error ? err.message : String(err)}`);
		}
	}));
}

//#endregion
//#region src/gates/credential_gate.ts
const PATTERNS = [
	{
		name: "access_key",
		re: /access_key\s*=\s*"[^"]+"/
	},
	{
		name: "secret_key",
		re: /secret_key\s*=\s*"[^"]+"/
	},
	{
		name: "security_token",
		re: /security_token\s*=\s*"[^"]+"/
	},
	{
		name: "password",
		re: /password\s*=\s*"[^"]+"/
	}
];
/**
* Scan every configuration file this deployment owns for plaintext credentials.
*
* The file set comes from {@link configurationFiles}, so it is the same one the
* design tool reads and the digest hashes. That alignment is the point: a
* module's `.tf` is compiled into the plan, so a credential written there is
* exactly as exposed as one in the workspace root — and a scan that skipped it
* while the digest counted it would be two readers disagreeing about what the
* deployment is.
*
* ## Why the two syntaxes are scanned differently
*
* HCL writes an assignment as `key = "value"`, so a line pattern finds it. JSON
* writes `"key": "value"`, where the same pattern matches nothing — the
* separator and the quoting both differ, so a leak written in JSON is invisible
* to a scan built for HCL. Verified: a line scan over a `.tf.json` holding an
* `access_key` returned no findings.
*
* So a `.tf.json` is parsed and its string leaves inspected, comparing the KEY
* rather than the line. That comparison is exact, which is also why it does not
* need the HCL scan's `var.` exemption: a JSON value is either a string or a
* reference object, never an expression that reads like one.
*
* @param dir - the deployment workspace directory.
* @returns the findings, empty when the configuration is clean.
*/
async function scanTfCredentials(dir) {
	const findings = [];
	for (const relPath of await configurationFiles(dir)) {
		let content;
		try {
			content = await readFile(join(dir, relPath), "utf8");
		} catch {
			continue;
		}
		if (relPath.endsWith(".tf.json")) {
			findings.push(...scanJson(content, relPath));
			continue;
		}
		const lines = content.split("\n");
		for (const [lineNum, line] of lines.entries()) {
			const trimmed = line.trim();
			if (trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
			if (/=\s*(var\.|data\.)/.test(line)) continue;
			for (const { name: name$1, re } of PATTERNS) if (re.test(line)) findings.push({
				file: relPath,
				line: lineNum + 1,
				pattern: name$1
			});
		}
	}
	return findings;
}
/**
* Credentials written as JSON configuration.
*
* The value must be a non-empty string, because that is the only thing that can
* be a literal secret: `{"access_key": {"ref": "var.x"}}` is a reference and
* resolves at apply time, which is the case the HCL scan exempts too.
*
* The line number comes from the document's text, not from the parse: a
* finding a reader cannot open is only half a finding, and JSON.parse gives no
* positions. Searching for the key's own spelling locates it well enough for a
* human to find the line, and a miss reports line 0 rather than a wrong one.
*
* @param content - the file's text.
* @param file - its path, relative to the deployment.
* @returns the findings.
*/
function scanJson(content, file) {
	let parsed;
	try {
		parsed = JSON.parse(content);
	} catch {
		return [];
	}
	const lines = content.split("\n");
	const findings = [];
	const visit = (value) => {
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry);
			return;
		}
		if (value === null || typeof value !== "object") return;
		for (const [key, inner] of Object.entries(value)) {
			if (SECRET_KEYS.has(key) && typeof inner === "string" && inner.trim() !== "") {
				const line = lines.findIndex((entry) => entry.includes(`"${key}"`));
				findings.push({
					file,
					line: line === -1 ? 0 : line + 1,
					pattern: key
				});
			}
			visit(inner);
		}
	};
	visit(parsed);
	return findings;
}
/**
* The keys that must never hold a literal.
*
* Exact, not a pattern: a JSON key is a whole word, so `"access_key"` is a
* secret and `"access_key_ref"` is not. Pattern-matching here would report the
* second as the first.
*/
const SECRET_KEYS = new Set([
	"access_key",
	"secret_key",
	"security_token",
	"password"
]);
/** Throw if any plaintext credential is found. */
async function assertNoCredentials(dir) {
	const findings = await scanTfCredentials(dir);
	if (findings.length > 0) {
		const first = findings[0];
		throw new Error(`plaintext credential found in ${first.file}: line ${first.line} (${first.pattern}). Remove the assignment: the terraform run receives its credentials from the environment, never from the configuration.`);
	}
}

//#endregion
//#region src/gates/design_gate.ts
/**
* Terraform types that make up the network, rather than the workload on it.
*
* A prefix test rather than a list: the provider has ~77 types under these
* prefixes and adds more; the question here is only "does this deployment
* describe a network", which any of them answers.
*/
const NETWORK_TYPE_PREFIXES = [
	"huaweicloud_vpc",
	"huaweicloud_networking_secgroup",
	"huaweicloud_nat_",
	"huaweicloud_elb_"
];
/**
* Whether one resource type is part of the network design.
*
* @param type - the resource type.
* @returns whether it counts as network.
*/
function isNetworkType(type) {
	return NETWORK_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix));
}
/**
* Refuse an apply whose network design was never checked, or changed since.
*
* @param directory - the deployment workspace directory.
* @param readState - reader for the deployment snapshot, injected so the check
*   is testable without a filesystem.
* @param hashConfiguration - digest of the configuration on disk.
* @throws when the design is absent, unchecked, failed, or stale.
*/
async function assertDesignChecked(directory, readState, hashConfiguration) {
	const declared = await networkResourceCount(directory);
	if (declared === 0) throw new Error("the .tf files declare no network resources (VPC, subnet, security group, NAT or load balancer). Add the network before adding the workload on it — compute placed in a subnet that does not exist fails on an unresolved reference that names the compute block rather than the missing network.");
	const state = await readState(directory);
	const check = state?.status.design_check;
	if (check === void 0) throw new Error("this deployment's network design has never been checked. Call validate_design — it runs terraform validate, reports the network problems terraform cannot see, and draws the topology for the user to approve. Then apply.");
	if (!check.ok) throw new Error("the last validate_design run on this configuration FAILED. Fix the diagnostics it reported, call it again, and get the user's agreement on the corrected design. A failed design is not an approved one.");
	const current = await hashConfiguration(directory);
	if (current !== check.tf_hash) throw new Error("the .tf files changed after the network design was checked. Call validate_design again: it re-checks the configuration and shows the user the current topology. Applying a design nobody reviewed is what this refusal prevents.");
}
/**
* How many network resources the configuration declares.
*
* A file that does not parse contributes nothing; `validate_design` is where a
* syntax error is reported, and a parse failure here would otherwise be
* reported as "no network" — the wrong diagnosis for a file that has one.
*
* @param directory - the deployment workspace directory.
* @returns the count of network resource blocks.
*/
async function networkResourceCount(directory) {
	const { blocks } = await parseConfiguration(directory);
	return blocks.filter((block) => isNetworkType(block.type)).length;
}

//#endregion
//#region src/plan.ts
/**
* Read a plan into its summary.
*
* @param planJson - the parsed `terraform show -json` document.
* @returns the summary, or `undefined` when the document is not a plan.
*/
function summarizePlan(planJson) {
	if (planJson === null || typeof planJson !== "object") return void 0;
	const document = planJson;
	if (!Array.isArray(document.resource_changes)) return void 0;
	const resources = [];
	const counts = {
		create: 0,
		change: 0,
		destroy: 0
	};
	for (const raw of document.resource_changes) {
		const entry = readResourceChange(raw);
		if (entry === void 0) continue;
		resources.push(entry);
		if (entry.action === "create") counts.create += 1;
		else if (entry.action === "replace") {
			counts.destroy += 1;
			counts.create += 1;
		} else if (entry.action === "destroy") counts.destroy += 1;
		else if (entry.action === "update") counts.change += 1;
	}
	const outputs = readOutputChanges(document.output_changes);
	return {
		counts,
		resources,
		outputs
	};
}
/**
* One `resource_changes` entry.
*
* @param raw - the entry as terraform wrote it.
* @returns the reduced entry, or `undefined` when it is not one.
*/
function readResourceChange(raw) {
	if (raw === null || typeof raw !== "object") return void 0;
	const entry = raw;
	if (typeof entry.address !== "string") return void 0;
	const actions = Array.isArray(entry.change?.actions) ? entry.change.actions : [];
	const action = actionOf(actions);
	if (action === void 0) return void 0;
	const replacedBecause = action === "replace" ? readReplacePaths(entry.change?.replace_paths) : [];
	const changes = action === "update" || action === "replace" ? readChangedAttributes(raw) : [];
	return {
		address: entry.address,
		action,
		replacedBecause,
		changes
	};
}
/**
* The action a list of terraform verbs denotes.
*
* @param actions - e.g. `["create"]`, `["delete", "create"]`, `["no-op"]`.
* @returns the action, or `undefined` for a list this module does not model.
*/
function actionOf(actions) {
	const verbs = actions.filter((verb) => typeof verb === "string");
	if (verbs.length === 0) return void 0;
	if (verbs.includes("create") && verbs.includes("delete")) return "replace";
	const [first] = verbs;
	switch (first) {
		case "create": return "create";
		case "update": return "update";
		case "delete": return "destroy";
		case "read": return "read";
		case "no-op": return "no-op";
		default: return void 0;
	}
}
/**
* The attribute paths that force a replacement.
*
* Terraform writes them as arrays of path components (`["image_id"]`, or
* `["network", 0, "uuid"]`), one entry per forcing attribute. They are joined
* into a readable path so a finding can name what to change to avoid the
* rebuild.
*
* @param replacePaths - the field as terraform wrote it.
* @returns the paths, as readable strings.
*/
function readReplacePaths(replacePaths) {
	if (!Array.isArray(replacePaths)) return [];
	const paths = [];
	for (const path of replacePaths) {
		if (!Array.isArray(path)) continue;
		const parts = path.map((part) => typeof part === "string" || typeof part === "number" ? String(part) : "");
		const joined = parts.filter((part) => part !== "").join(".");
		if (joined !== "") paths.push(joined);
	}
	return paths;
}
/**
* The attribute names an update touches.
*
* Only the top-level names: a change to `network.0.uuid` is reported as
* `network`, because that is the argument a reader edits. Descending into
* every nested path would reproduce the plan one level down.
*
* @param raw - the `resource_changes` entry.
* @returns the names, deduplicated.
*/
function readChangedAttributes(raw) {
	const entry = raw;
	const before = entry.change?.before;
	const after = entry.change?.after;
	if (before === null || typeof before !== "object") return [];
	if (after === null || typeof after !== "object") return [];
	const names = new Set();
	const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const name$1 of fields) {
		const was = before[name$1];
		const is$1 = after[name$1];
		if (JSON.stringify(was) !== JSON.stringify(is$1)) names.add(name$1);
	}
	return [...names].sort();
}
/**
* The output changes a plan would make.
*
* @param raw - the `output_changes` field.
* @returns one entry per output, in terraform's order.
*/
function readOutputChanges(raw) {
	if (raw === null || typeof raw !== "object") return [];
	const outputs = [];
	for (const [name$1, value] of Object.entries(raw)) {
		if (value === null || typeof value !== "object") continue;
		const actions = value.actions;
		if (!Array.isArray(actions)) continue;
		const action = actionOf(actions);
		if (action === void 0) continue;
		outputs.push({
			name: name$1,
			action
		});
	}
	return outputs;
}

//#endregion
//#region src/gates/mirror.ts
const DEFAULT_PROVIDER_MIRRORS = ["https://mirrors.huaweicloud.com/terraform/"];
const HUAWEICLOUD_PROVIDER_MIRRORS = DEFAULT_PROVIDER_MIRRORS;
/**
* Write <deployment>/.terraformrc with provider mirror config.
* Does NOT overwrite if the file already exists (user-provided).
* Returns the path, or null if no file was written.
*/
async function writeProviderMirrorConfig(deployment, mirrors = DEFAULT_PROVIDER_MIRRORS) {
	if (mirrors.length === 0) return null;
	const rcPath = join(deployment, ".terraformrc");
	try {
		const { stat: stat$1 } = await import("node:fs/promises");
		await stat$1(rcPath);
		return null;
	} catch {}
	const lines = ["provider_installation {"];
	for (const m of mirrors) {
		const trimmed = m.trim();
		if (!trimmed) continue;
		if (isURL(trimmed)) lines.push(`  network_mirror {`, `    url = ${JSON.stringify(trimmed)}`, `    include = ["registry.terraform.io/huaweicloud/*"]`, `  }`);
		else lines.push(`  filesystem_mirror {`, `    path = ${JSON.stringify(trimmed)}`, `    include = ["registry.terraform.io/huaweicloud/*"]`, `  }`);
	}
	lines.push(`  direct {`, `    exclude = ["registry.terraform.io/huaweicloud/*"]`, `  }`, `}`);
	await writeFile(rcPath, lines.join("\n") + "\n", "utf8");
	return rcPath;
}
function isURL(s) {
	return s.startsWith("http://") || s.startsWith("https://");
}

//#endregion
//#region src/security-groups.ts
/**
* Extract secgroup rules from a `terraform show -json` plan or state output.
*
* The argument is `unknown` because both callers hold a value they have only
* `JSON.parse`d. Declaring the expected shape instead would force each of them
* to cast — `as never`, which compiles only because it is assignable to
* everything, so it disables the check exactly where it matters. Narrowing here
* keeps that boundary in one place, where the field names are known and a
* mismatch reads as "no rules" rather than as a crash.
*
* @param planOrStateJson - the parsed document, of unverified shape.
* @returns the rules found, empty when the document does not carry any.
*/
function extractSecurityGroups(planOrStateJson) {
	if (planOrStateJson === null || typeof planOrStateJson !== "object") return [];
	const document = planOrStateJson;
	const root = isObject(document.planned_values) ? document.planned_values.root_module : isObject(document.values) ? document.values.root_module : void 0;
	const rules = [];
	for (const res of resourcesIn(root)) {
		if (!res.type.endsWith("_secgroup_rule") && !res.type.endsWith("_security_group_rule")) continue;
		const vals = res.values ?? {};
		const ports = portsToString(vals);
		rules.push({
			address: res.address,
			rule_local_name: extractRuleLocalName(res.address),
			direction: String(vals["direction"] ?? ""),
			protocol: String(vals["protocol"] ?? ""),
			ports,
			source: String(vals["remote_ip_prefix"] ?? "")
		});
	}
	return rules;
}
/** Whether a value is a non-null object. */
function isObject(value) {
	return value !== null && typeof value === "object";
}
/**
* Every resource in a module tree, depth first.
*
* A module's resources live under its `child_modules`, not beside it, so a
* read of `root_module.resources` alone returns nothing for a deployment that
* puts its network in a module — and an empty rule list reads as "there are no
* rules", which is the opposite of the truth. The walk is depth first so the
* order matches the module tree a reader would walk by hand.
*
* @param module - one module node, or `undefined` when there is no state.
* @returns its resources and its descendants', in tree order.
*/
function resourcesIn(module) {
	if (module === void 0) return [];
	const own = module.resources ?? [];
	const descendants = (module.child_modules ?? []).flatMap(resourcesIn);
	return [...own, ...descendants];
}
/** Render ports: prefer `ports` string, else `port_range_min..port_range_max`. */
function portsToString(vals) {
	const p = vals["ports"];
	if (typeof p === "string" && p !== "") return p;
	const min = vals["port_range_min"];
	const max = vals["port_range_max"];
	if (typeof min === "number" && typeof max === "number") return min === max ? String(min) : `${min}..${max}`;
	return "";
}
/**
* Extract the rule's local name from its address.
* e.g. huaweicloud_networking_secgroup_rule.ssh → "ssh"
*
* Plan-time security_group_id is "known after apply" — we CANNOT reliably
* correlate a rule to its owning secgroup from the plan JSON. So we surface
* only the rule's local name as a label, not a secgroup resource address.
*/
function extractRuleLocalName(ruleAddress) {
	const dotIdx = ruleAddress.indexOf(".");
	if (dotIdx < 0) return ruleAddress;
	return ruleAddress.slice(dotIdx + 1);
}

//#endregion
//#region src/tools/terraform.ts
/** Register all 9 terraform tools. */
function registerTerraformTools(registrar) {
	registerInstall(registrar);
	registerInit(registrar);
	registerPlan(registrar);
	registerApply(registrar);
	registerDestroy(registrar);
	registerRefresh(registrar);
	registerState(registrar);
	registerImport(registrar);
}
const envParam = z.array(z.string()).optional().describe("Extra env vars for the terraform subprocess, each KEY=VALUE. e.g. [\"TF_LOG=DEBUG\", \"TF_LOG_PROVIDER=OFF\", \"TF_CLI_ARGS_plan=-refresh=false\"]");
function registerInstall(registrar) {
	registrar.registerTool("terraform_install", {
		title: "Install terraform",
		description: "Ensure a terraform binary is available. Only installs the binary — provider plugins are pulled by terraform_init. It looks, in order, at: the `terraform_path` you pass, PATH, the path a previous install recorded, and the host's own cache; failing all of those it downloads from `binary_mirrors`. It takes no deployment: the binary is a machine-level tool every deployment shares, and installing it does not depend on any workspace.",
		annotations: CLOUD_WRITE,
		inputSchema: z.object({
			terraform_path: z.string().optional().describe("Explicit path to a terraform binary."),
			binary_mirrors: z.array(z.string()).optional().describe("Binary download mirror URLs, tried in order."),
			env: envParam
		})
	}, guard(async (args) => handleInstall(args.terraform_path, args.binary_mirrors, args.env ?? [])));
}
async function handleInstall(terraformPath, binaryMirrors, extraEnv = []) {
	if (terraformPath) {
		const { stat: stat$1 } = await import("node:fs/promises");
		try {
			const info = await stat$1(terraformPath);
			if (!info.isFile()) return fail(`terraform_path is not a file: ${terraformPath}`);
		} catch {
			return fail(`terraform_path not found: ${terraformPath}`);
		}
		const recorded = await recordBinaryPath(terraformPath).then(() => true, () => false);
		return okJson({
			terraform: "(user-specified)",
			path: terraformPath,
			source: "parameter",
			cached: true,
			recorded,
			...recorded ? {} : { warning: "the path could not be recorded, so later tool calls will look for terraform on PATH and in the host's caches instead" }
		});
	}
	try {
		const { binary } = await resolveTerraformEnv(void 0, extraEnv);
		const ver = await getTerraformVersion(binary);
		return okJson({
			terraform: ver,
			path: binary,
			source: "path-or-cache",
			cached: true
		});
	} catch {}
	const mirrors = binaryMirrors ?? DEFAULT_BINARY_MIRRORS;
	const { version, arch, platform } = detectPlatform();
	const destDir = await resolveDownloadDir();
	const binPath = join(destDir, `terraform${version ? "-" + version : ""}`);
	return runOperation(async () => {
		const failures = [];
		for (const mirror of mirrors) try {
			await downloadAndExtract(mirror, version, platform, arch, destDir);
			const ver = await getTerraformVersion(binPath);
			return {
				exit_code: 0,
				outputs: {
					terraform: ver,
					path: binPath,
					source: "downloaded",
					cached: false
				}
			};
		} catch (err) {
			const kind = err.kind ?? "network";
			failures.push({
				mirror,
				reason: err instanceof Error ? err.message : String(err),
				kind
			});
		}
		const detail = failures.map((f) => `  - ${f.mirror}: ${f.reason}`).join("\n");
		const kinds = new Set(failures.map((f) => f.kind));
		const actions = [];
		if (kinds.has("http_4xx")) actions.push(`the mirror does not host terraform ${version} for ${platform}_${arch} (HTTP 4xx). Retrying won't help — re-invoke terraform_install with a different version, or pass binary_mirrors pointing at a mirror that has it.`);
		if (kinds.has("network")) actions.push("the mirror is unreachable (DNS/connection/TLS). A transient blip may clear on retry — re-invoke terraform_install once; if it fails again, obtain a terraform binary yourself (via shell: download + unzip, or a package manager) and re-invoke with terraform_path.");
		if (kinds.has("http_5xx")) actions.push("the mirror returned a server error (HTTP 5xx) — temporarily broken. Retry terraform_install after a short wait, or pass a different binary_mirrors.");
		if (kinds.has("extraction")) actions.push("the downloaded zip is corrupt or unreadable. Retry terraform_install once; if it fails again, the mirror may be serving a bad artifact — try a different binary_mirrors.");
		actions.push("If mirrors keep failing, obtain a terraform binary yourself (e.g. via shell: download from https://releases.hashicorp.com/terraform/<ver>/terraform_<ver>_<os>_<arch>.zip and unzip it, or use a package manager), then re-invoke terraform_install with terraform_path pointing at the executable.");
		return {
			exit_code: 1,
			outputs: { error: `terraform not found and download failed from all ${mirrors.length} mirror(s):\n${detail}\nNext actions:\n${actions.map((a) => `  - ${a}`).join("\n")}` }
		};
	});
}
function registerInit(registrar) {
	registrar.registerTool("terraform_init", {
		title: "Terraform init",
		description: "Run `terraform init` to install the provider plugins. It writes <deployment>/.terraformrc with the provider mirror configuration unless one is already there or `provider_mirrors` is empty, points TF_PLUGIN_CACHE_DIR at the shared provider cache when that directory is writable, and injects the stored credentials into the subprocess environment so the provider can authenticate.",
		annotations: CLOUD_WRITE,
		inputSchema: z.object({
			deployment: deploymentParam,
			provider_mirrors: z.array(z.string()).optional().describe("Provider mirror URLs/paths."),
			env: envParam
		})
	}, guard(async (args) => handleInit(args.deployment, args.provider_mirrors, args.env ?? [])));
}
async function handleInit(deployment, providerMirrors, extraEnv = []) {
	try {
		await assertNoCredentials(deployment);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
	const mirrors = providerMirrors ?? HUAWEICLOUD_PROVIDER_MIRRORS;
	await writeProviderMirrorConfig(deployment, mirrors);
	return runOperation(async () => {
		const result = await runTerraform(deployment, ["init"], extraEnv);
		if (result.exitCode !== 0) return {
			exit_code: result.exitCode,
			outputs: {
				stdout: result.stdout,
				stderr: result.stderr
			}
		};
		return {
			exit_code: 0,
			outputs: {
				stdout: result.stdout,
				stderr: result.stderr
			}
		};
	});
}
function registerPlan(registrar) {
	registrar.registerTool("terraform_plan", {
		title: "Terraform plan",
		description: "Run `terraform plan` and save it to plan.tfplan. Returns the CHANGES, not the raw plan document: one entry per resource with its action (create / update / replace / destroy), the attribute names an update touches, and what forces a replacement. Also returns the security-group rules the change would create, so they can be reviewed without opening the plan. terraform_apply runs this saved plan, and records the configuration it was computed from — so any .tf edit after planning requires another call to this tool. With destroy: true it previews the DESTRUCTION instead: the same change list, every entry delete, written to a separate file so the apply plan is untouched. The `target` list given here is baked into the saved teardown — terraform_destroy applies THIS saved plan and refuses a target list that differs from it.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			deployment: deploymentParam,
			destroy: z.boolean().optional().describe("Preview what terraform_destroy would remove instead of what an apply would change. The plan names every resource that goes away, and terraform_destroy later applies this same saved plan. Writes a separate destroy.plan.tfplan and does not touch the apply plan."),
			target: z.array(z.string()).optional().describe("With destroy: true only — the resource addresses to preview removing, e.g. [\"huaweicloud_vpc.main\"]. Omit to preview removing everything the deployment manages. terraform_destroy must be given the same list."),
			env: envParam
		})
	}, guard(async (args) => handlePlan(args.deployment, args.env ?? [], args.destroy ?? false, args.target)));
}
async function handlePlan(deployment, extraEnv = [], destroy = false, target = void 0) {
	const planFile = destroy ? DESTROY_PLAN_FILE : PLAN_FILE;
	const planArgs = destroy ? [
		"plan",
		"-destroy",
		...(target ?? []).map((address) => `-target=${address}`),
		`-out=${planFile}`,
		"-json"
	] : [
		"plan",
		`-out=${planFile}`,
		"-json"
	];
	return runOperation(async () => {
		const result = await runTerraform(deployment, planArgs, extraEnv);
		if (result.exitCode !== 0) return {
			exit_code: result.exitCode,
			outputs: {
				stdout: result.stdout,
				stderr: result.stderr
			}
		};
		let planJson = null;
		let sgRules = [];
		let planTruncated = false;
		let showFailure;
		const showResult = await runTerraform(deployment, [
			"show",
			"-json",
			planFile
		], extraEnv);
		if (showResult.exitCode !== 0) showFailure = (showResult.stderr || showResult.stdout).trim().slice(0, 400);
		else {
			if (showResult.stdoutTruncated) planTruncated = true;
			try {
				planJson = JSON.parse(showResult.stdout);
				sgRules = extractSecurityGroups(planJson);
			} catch (error) {
				showFailure = `terraform show produced output that is not JSON: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
		if (planJson === null) return {
			exit_code: 1,
			outputs: { error: `the plan was written to ${planFile}, but its change list could not be read, so this tool cannot report what would change. That is not the same as "nothing would change". Destroy the plan with terraform_plan again, and if this repeats, the saved file is unreadable:\n${showFailure ?? "terraform show returned no output"}` }
		};
		const summary = summarizePlan(planJson);
		if (summary === void 0) return {
			exit_code: 1,
			outputs: { error: "the saved plan is not a plan document terraform can summarize — it carries no resource_changes. Applying it would run changes nobody was shown, so the gate is left without a record. Call terraform_plan again." }
		};
		const counts = summary.counts;
		let tfHash;
		let recordFailure;
		try {
			tfHash = await computeTfHash(deployment);
		} catch (error) {
			recordFailure = `the configuration digest could not be computed (${error instanceof Error ? error.message : String(error)}), so nothing records which configuration this plan describes — terraform_apply will refuse it until terraform_plan succeeds.`;
		}
		if (tfHash !== void 0) {
			const recorded = await updateSnapshot(deployment, destroy ? {
				last_operation: "terraform_plan_destroy",
				destroy_check: {
					tf_hash: tfHash,
					previewed_at: new Date().toISOString(),
					targets: target ?? []
				}
			} : {
				last_operation: "terraform_plan",
				plan_check: {
					tf_hash: tfHash,
					planned_at: new Date().toISOString(),
					actions: counts
				}
			}).then(() => void 0, (error) => String(error));
			if (recorded !== void 0) recordFailure = `the plan was written, but this deployment's record of it could not be saved (${recorded}). terraform_apply reads that record and will refuse this plan until terraform_plan succeeds at writing it.`;
		}
		return {
			exit_code: 0,
			outputs: {
				summary: counts,
				changes: summary.resources,
				outputs: summary.outputs,
				security_group_rules: sgRules,
				plan_file: planFile,
				...destroy ? { destroy_preview: true } : {},
				...planTruncated ? { warning: "plan output exceeded size limit and was truncated — the change list may be incomplete" } : {},
				...recordFailure === void 0 ? {} : { warning: recordFailure }
			}
		};
	});
}
function registerApply(registrar) {
	registrar.registerTool(
		"terraform_apply",
		{
			title: "Terraform apply",
			description: "Run `terraform apply` on the plan `terraform_plan` saved. Five gates run first: the network design was checked by validate_design and the .tf has not changed since, price_resources recorded a cost for a configuration that has not changed since, terraform_plan produced the saved plan from THIS configuration, and no plaintext credentials. It applies that plan file rather than re-planning, so the changes executed are exactly the ones the user was shown. Editing any .tf after planning invalidates the plan — call terraform_plan again. When price_resources priced nothing because the catalogue could not be read, `cost_confirmation` is the one way the cost gate opens: pass the source the figures came from, ONLY after the user has explicitly agreed to those figures in the conversation. The tool writes their approval into cost.json; without it the gate refuses an unpriced record.",
			annotations: CLOUD_DESTRUCTIVE,
			inputSchema: z.object({
				deployment: deploymentParam,
				cost_confirmation: z.string().min(1).optional().describe("The source the user agreed to price the unpriced resources from, e.g. \"BSS on-demand ratings: ECS t7.large.2 $0.0096/h, EIP 5_bgp $0.0090/h\". Pass it ONLY when cost.json priced nothing, every unpriced reason names an unreadable catalogue (not a fixable configuration gap), and the user has explicitly agreed to those figures and their source. Never pass it to work around a gap a plan edit would fix."),
				env: envParam
			})
		},
		// Named so the read-only gate can refuse it: this tool creates and
		// modifies cloud resources, and never calls signedHttp, so the HTTP gate
		// cannot see it (see permission/gate.ts).
		guard(async (args) => handleApply(args.deployment, args.env ?? [], args.cost_confirmation), "terraform_apply")
);
}
async function handleApply(deployment, extraEnv = [], costConfirmation) {
	try {
		await assertDesignChecked(deployment, readSnapshot, computeTfHash);
		await assertPlanApproved(deployment, readSnapshot, computeTfHash);
		await assertNoCredentials(deployment);
		if (costConfirmation !== void 0) await recordCostConfirmation(deployment, costConfirmation);
		await runCostGate(deployment);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
	return runOperation(async () => {
		const result = await runTerraform(deployment, ["apply", PLAN_FILE], extraEnv);
		if (result.exitCode !== 0) return {
			exit_code: result.exitCode,
			outputs: {
				stdout: result.stdout,
				stderr: result.stderr
			}
		};
		await updateSnapshot(deployment, {
			applied: true,
			last_operation: "terraform_apply"
		});
		const cleanup = await spendPlan(deployment);
		return {
			exit_code: 0,
			outputs: {
				stdout: result.stdout,
				stderr: result.stderr,
				...cleanup === void 0 ? {} : { warning: cleanup }
			}
		};
	});
}
function registerDestroy(registrar) {
	registrar.registerTool(
		"terraform_destroy",
		{
			title: "Terraform destroy",
			description: "Run `terraform apply` on the destruction `terraform_plan({ destroy: true })` saved. Permanently deletes cloud resources managed by this deployment — irreversible. Refuses to run without a saved teardown covering exactly these targets: a destroy that computed its own plan would remove a set of resources nobody previewed. Also refuses when the state is empty (nothing to destroy) or when the .tf files hold plaintext credentials (the same scan init and apply run). By default destroys ALL resources in the deployment. Pass `target` to destroy only specific resources by address — use this to spare imported (reuse) resources: destroy only the newly-created resources, leaving imported ones in state. `target` must match the list terraform_plan was given with destroy: true, or the gate refuses: the saved teardown is the approval record, and a different target list is a different destruction than the one previewed.",
			annotations: CLOUD_DESTRUCTIVE,
			inputSchema: z.object({
				deployment: deploymentParam,
				target: z.array(z.string()).optional().describe("Resource addresses to destroy selectively. e.g. [\"huaweicloud_vpc.main\", \"huaweicloud_vpc_subnet.sub1\"]. Omit to destroy ALL resources (default). Must equal the target list given to terraform_plan with destroy: true. Use this to spare imported resources: destroy only newly-created resources, leaving imported ones in state."),
				env: envParam
			})
		},
		// Named so the read-only gate can refuse it: destroy deletes cloud
		// resources and never calls signedHttp (see permission/gate.ts).
		guard(async (args) => {
			const recordedCount = await stateRecordedResourceCount(args.deployment, runTerraform);
			if (recordedCount === 0) return fail("no resources recorded in tfstate — nothing to destroy (already destroyed or never applied)");
			try {
				await assertNoCredentials(args.deployment);
				await assertDestroyPreviewed(args.deployment, readSnapshot, computeTfHash, args.target ?? []);
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
			return runOperation(async () => {
				const result = await runTerraform(args.deployment, ["apply", DESTROY_PLAN_FILE], args.env ?? []);
				if (result.exitCode !== 0) return {
					exit_code: result.exitCode,
					outputs: {
						stdout: result.stdout,
						stderr: result.stderr
					}
				};
				const cleanup = await spendPlan(args.deployment);
				await updateSnapshot(args.deployment, {
					destroyed: true,
					last_operation: "terraform_destroy"
				});
				return {
					exit_code: 0,
					outputs: {
						stdout: result.stdout,
						stderr: result.stderr,
						resources_destroyed: args.target ? args.target.length : recordedCount,
						...args.target ? { targeted: args.target } : {},
						...cleanup === void 0 ? {} : { warning: cleanup }
					}
				};
			});
		}, "terraform_destroy")
);
}
function registerRefresh(registrar) {
	registrar.registerTool("terraform_refresh", {
		title: "Terraform refresh",
		description: "Reconcile tfstate with the cloud: runs `terraform apply -refresh-only`, which records what each managed resource looks like now without changing any of them. Use it when something changed outside terraform — edited in the console, deleted by hand — then call terraform_plan to see the difference.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			deployment: deploymentParam,
			env: envParam
		})
	}, guard(async (args) => {
		return runOperation(async () => {
			const result = await runTerraform(args.deployment, [
				"apply",
				"-refresh-only",
				"-auto-approve"
			], args.env ?? []);
			if (result.exitCode !== 0) return {
				exit_code: result.exitCode,
				outputs: {
					stdout: result.stdout,
					stderr: result.stderr
				}
			};
			return {
				exit_code: 0,
				outputs: {
					stdout: result.stdout,
					stderr: result.stderr
				}
			};
		});
	}));
}
function registerState(registrar) {
	registrar.registerTool("terraform_state", {
		title: "Read tfstate",
		description: "Read terraform state via `terraform show -json`. Without `address` it returns the INVENTORY: one entry per managed resource with its address, type and module — which is what terraform_import, terraform_destroy's `target` and -target all take. The attributes are deliberately left out, and so is the raw state document: a deployment of a hundred resources carries every attribute of every one, and handing that to you spends the conversation on provider defaults. With `address`, return that ONE resource in full — the same selector terraform's own `-target` uses, so an address that works here works there. Call the inventory first to find the address. Both forms also return the security-group rules the state records, flattened.",
		annotations: READ_ONLY_LOCAL,
		inputSchema: z.object({
			deployment: deploymentParam,
			address: z.string().optional().describe("Return this one resource in full, e.g. \"huaweicloud_compute_instance.web\" or \"module.net.huaweicloud_vpc.prod\". Omit for the inventory of addresses and types."),
			env: envParam
		})
	}, guard(async (args) => {
		const result = await runTerraform(args.deployment, ["show", "-json"], args.env ?? []);
		if (result.exitCode !== 0) return fail(`terraform state read failed: exit ${result.exitCode}: ${result.stderr}`);
		if (result.stdoutTruncated) return fail("terraform state output exceeded size limit and was truncated — state too large to parse");
		let stateJson;
		try {
			stateJson = JSON.parse(result.stdout);
		} catch (err) {
			return fail(`failed to parse state: ${err instanceof Error ? err.message : String(err)}`);
		}
		const sgRules = extractSecurityGroups(stateJson);
		if (args.address !== void 0) {
			const found = stateResource(stateJson, args.address);
			if (found === void 0) return fail("no resource at that address in the state. Call terraform_state without `address` for the inventory — the addresses it lists are the ones this accepts.");
			return okJson({
				address: args.address,
				state: found,
				security_group_rules: sgRules
			});
		}
		return okJson({
			resources: stateInventory(stateJson),
			security_group_rules: sgRules
		});
	}));
}
/**
* One resource's full state, by terraform address.
*
* The address is compared exactly, and in the form terraform writes it:
* `module.net.huaweicloud_vpc.prod` for a module, `…web[0]` for a counted one.
* A plain block address also answers for a resource declared with `count = 1`
* only when the state spells it that way — nothing is guessed, because a
* substring match would return a resource the caller did not name.
*
* @param stateJson - the parsed `terraform show -json` output.
* @param address - the address to select.
* @returns that resource's values, or `undefined` when it is not in the state.
*/
function stateResource(stateJson, address) {
	if (stateJson === null || typeof stateJson !== "object") return void 0;
	const root = stateJson.values?.root_module;
	let found;
	const walk = (module, prefix) => {
		if (found !== void 0 || module === null || typeof module !== "object") return;
		const resources = module.resources;
		if (Array.isArray(resources)) for (const raw of resources) {
			if (raw === null || typeof raw !== "object") continue;
			const entry = raw;
			if (typeof entry.address === "string" && `${prefix}${entry.address}` === address) {
				found = entry;
				return;
			}
		}
		const children = module.child_modules;
		if (Array.isArray(children)) for (const child of children) {
			const childAddress = child.address;
			if (typeof childAddress === "string") walk(child, `${childAddress}.`);
		}
	};
	walk(root, "");
	return found;
}
/**
* Every resource in a state document, as the pair a reader acts on.
*
* The address is what `terraform_import`, `-target` and `terraform_destroy`
* all take, so it is the thing a caller needs; the type is what a reader
* groups by. The attributes are deliberately absent — they are the bulk, and
* `address` returns them for the one resource asked about.
*
* @param stateJson - the parsed `terraform show -json` output.
* @returns one entry per resource, in state order.
*/
function stateInventory(stateJson) {
	if (stateJson === null || typeof stateJson !== "object") return [];
	const root = stateJson.values?.root_module;
	const entries = [];
	const walk = (module, prefix) => {
		if (module === null || typeof module !== "object") return;
		const resources = module.resources;
		if (Array.isArray(resources)) for (const raw of resources) {
			if (raw === null || typeof raw !== "object") continue;
			const entry = raw;
			if (typeof entry.address !== "string" || typeof entry.type !== "string") continue;
			entries.push({
				address: `${prefix}${entry.address}`,
				type: entry.type,
				...prefix === "" ? {} : { module: prefix.replace(/\.$/, "") }
			});
		}
		const children = module.child_modules;
		if (Array.isArray(children)) for (const child of children) {
			const address = child.address;
			if (typeof address === "string") walk(child, `${address}.`);
		}
	};
	walk(root, "");
	return entries;
}
function registerImport(registrar) {
	registrar.registerTool("terraform_import", {
		title: "Terraform import",
		description: "Run `terraform import` to bring an existing cloud resource into tfstate without creating it. The resource address and ID format depend on the provider type — check provider docs or apiexplorer for the import syntax (e.g. huaweicloud_compute_instance.myvm <instance-id>). IMPORT DOES NOT RECONCILE. It records what the CLOUD holds; the resource block in the .tf may say something else, and nothing compares them here. A plan run afterwards shows that difference as a diff — applying it would CHANGE a resource that was meant to be left alone, possibly by replacing it.",
		annotations: READ_ONLY_CLOUD,
		inputSchema: z.object({
			deployment: deploymentParam,
			address: z.string().min(1).describe("Terraform resource address, e.g. huaweicloud_compute_instance.myvm"),
			id: z.string().min(1).describe("Cloud resource ID to import (provider-specific format)"),
			env: envParam
		})
	}, guard(async (args) => handleImport(args.deployment, args.address, args.id, args.env ?? [])));
}
async function handleImport(deployment, address, id, extraEnv = []) {
	try {
		await assertNoCredentials(deployment);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
	const result = await runTerraform(deployment, [
		"import",
		address,
		id
	], extraEnv);
	if (result.exitCode !== 0) return fail(JSON.stringify({
		stdout: result.stdout,
		stderr: result.stderr
	}));
	const cleanup = await spendPlan(deployment);
	return okJson({
		address,
		id,
		imported: true,
		stdout: result.stdout,
		stderr: result.stderr,
		...cleanup === void 0 ? {} : { warning: cleanup },
		next: "Run terraform_plan now — the import invalidated any saved plan, and this is the step that reconciles it. The import recorded what the cloud holds; the .tf block may describe something different, and a plan diff means applying would change a resource the user wanted reused. Show that diff before continuing."
	});
}
/** Get terraform version string via `terraform version`. */
async function getTerraformVersion(binary) {
	return new Promise((resolve$1) => {
		const child = spawn(binary, ["version"], { stdio: [
			"ignore",
			"pipe",
			"pipe"
		] });
		let out = "";
		child.stdout.on("data", (d) => {
			out += d.toString();
		});
		child.on("close", () => {
			const m = out.match(/Terraform v(\S+)/);
			resolve$1(m ? m[1] : "unknown");
		});
		child.on("error", () => resolve$1("unknown"));
	});
}
/**
* Default terraform version to download when the user doesn't pin one.
*
* Pinned rather than "latest" to keep installs reproducible and avoid a
* network round-trip to probe the latest version. Bump this when a newer
* version is vetted. Verified available:
*   https://releases.hashicorp.com/terraform/1.9.5/terraform_1.9.5_linux_amd64.zip
*/
const DEFAULT_TERRAFORM_VERSION = "1.9.5";
/**
* Default binary download mirrors, tried in order.
*
* HuaweiCloud does NOT mirror the terraform binary (verified:
* mirrors.huaweicloud.com/terraform/ hosts only the provider registry;
* .../hashicorp/terraform/ returns HTML, not zip). The only source is
* HashiCorp's official releases. A continental-CDN mirror would help
* download speed in CN, but none was found — the user can pass
* binary_mirrors to override with a known-good mirror.
*/
const DEFAULT_BINARY_MIRRORS = ["https://releases.hashicorp.com/terraform/"];
/** Detect platform for download URL construction. */
function detectPlatform() {
	const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
	const arch = process.arch === "arm64" ? "arm64" : "amd64";
	return {
		version: DEFAULT_TERRAFORM_VERSION,
		arch,
		platform
	};
}
/**
* Where a downloaded terraform binary goes.
*
* The host cache first, because one binary serves every deployment: a machine
* runs `terraform_init` on several workspaces and downloading per workspace
* would be a copy each.
*
* ## Why the fallback is the temp directory, not a deployment
*
* The cache lives under the host's data directory, and that is unwritable in
* some environments — a container with a read-only home, a sandboxed runner. A
* download still has to land somewhere.
*
* A deployment directory is the wrong place for it, in two ways. A binary is not
* a deployment asset: putting it inside one makes it invisible to every other
* deployment, so each workspace downloads its own copy. And it puts an
* executable inside a directory the user treats as their own content, which is
* not where a tool should write things it will not clean up.
*
* The temp directory is the standard answer to "no persistent location
* available": shared by every deployment in this process, and rebuilt on the
* next run if the system clears it. A cache that can be rebuilt is the right
* loss here; a polluted workspace is not.
*
* @returns the directory to download into.
* @throws when neither location exists, naming what to fix.
*/
async function resolveDownloadDir() {
	const globalDir = terraformBinDir();
	const failure = await writableDirectory(globalDir);
	if (failure === void 0) return globalDir;
	const temporary = join(tmpdir(), "aishell-terraform");
	const temporaryFailure = await writableDirectory(temporary);
	if (temporaryFailure === void 0) {
		process.stderr.write(`terraform_install: the host cache at ${globalDir} is not writable (${failure}); using ${temporary}, which will not survive a reboot.\n`);
		return temporary;
	}
	throw new Error(`terraform has nowhere to be installed: the host cache at ${globalDir} is not writable (${failure}), and neither is ${temporary} (${temporaryFailure}). Grant write access to one of them, or install terraform yourself and pass \`terraform_path\`.`);
}
/**
* Create a directory and confirm it accepts a write.
*
* A directory that exists is not the same as one this process can write into:
* a root-owned cache is present and read-only. The probe is a real file rather
* than an access check, because what matters is whether a download will
* succeed, not whether the mode bits look permissive.
*
* @param dir - the directory to test, created when absent.
* @returns the reason it cannot be used, or `undefined` when it can.
*/
async function writableDirectory(dir) {
	try {
		await mkdir(dir, { recursive: true });
		const probe = join(dir, ".write-test");
		await writeFile(probe, "");
		const { unlink } = await import("node:fs/promises");
		await unlink(probe);
		return void 0;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}
function downloadError(kind, message) {
	const e = new Error(message);
	e.kind = kind;
	return e;
}
async function downloadAndExtract(mirror, version, platform, arch, destDir) {
	const base = mirror.endsWith("/") ? mirror : mirror + "/";
	const url = `${base}${version}/terraform_${version}_${platform}_${arch}.zip`;
	let resp;
	try {
		resp = await fetch(url, { signal: AbortSignal.timeout(3e5) });
	} catch (err) {
		const cause = err instanceof Error && err.cause instanceof Error ? err.cause : null;
		const detail = cause ? `${cause.code ?? cause.name}: ${cause.message}` : err instanceof Error ? err.message : String(err);
		throw downloadError("network", `network error fetching ${url}: ${detail}`);
	}
	if (!resp.ok) {
		const kind = resp.status >= 500 ? "http_5xx" : "http_4xx";
		throw downloadError(kind, `HTTP ${resp.status} ${resp.statusText} fetching ${url}`);
	}
	const buf = Buffer.from(await resp.arrayBuffer());
	const { writeFile: writeFileFs, unlink, rename } = await import("node:fs/promises");
	const tmpZip = join(destDir, `.terraform-${version}-${Date.now()}.zip`);
	await writeFileFs(tmpZip, buf);
	try {
		await extractArchive(tmpZip, destDir);
	} catch (err) {
		throw downloadError("extraction", `zip extraction failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		await unlink(tmpZip).catch(() => {});
	}
	const extractedPath = join(destDir, "terraform");
	const versionedPath = join(destDir, `terraform-${version}`);
	await rename(extractedPath, versionedPath);
	if (platform !== "windows") {
		const { chmod } = await import("node:fs/promises");
		await chmod(versionedPath, 493);
	}
}
/**
* Run a long terraform operation and return the tool-call result.
*
* Synchronous by construction. There is no background-task variant and no
* progress channel: the harness bounds the call with the tool's own timeout,
* and a caller that wants to give up sooner cancels the call.
*
* Safety gates MUST run before this — they are the synchronous fast-fail that
* stops a doomed run before terraform starts doing anything.
*
* @param work - the operation, returning its exit code and outputs.
* @returns the outputs on success, or the outputs-or-exit-code as a failure.
*/
async function runOperation(work) {
	const result = await work();
	if (result.exit_code === 0) return okJson(result.outputs ?? {});
	return fail(JSON.stringify(result.outputs ?? { error: `exit ${result.exit_code}` }));
}
/**
* Forget the plans an operation just spent.
*
* ## Why this is a function and not five lines at each call site
*
* Three operations write state — apply, destroy and import — and all three make
* every saved plan stale: terraform refuses to apply a plan whose state moved
* ("the given plan file can no longer be applied because the state was changed
* by another operation", verified). Each was clearing the files and records
* itself, and the three copies had already drifted: destroy cleared its own
* preview but left the apply plan, so a second `terraform_apply` passed every
* gate and failed on terraform's stale-plan error.
*
* ## Why a failure here is reported and not swallowed
*
* The whole point is that the next call must not find a plan whose state has
* moved. A delete that failed leaves exactly that, so returning quietly would
* hand the caller a workspace that will fail one step later with an error
* naming neither the cause nor the remedy. The message says what is left and
* what to do about it.
*
* A record that cannot be cleared is the milder half — the file is gone, so the
* gate asks for a new plan anyway — but it is reported too, because a reader
* who sees a warning is better off than one who finds out at apply time.
*
* @param deployment - the deployment workspace directory.
* @returns a warning when something could not be cleared, otherwise `undefined`.
*/
async function spendPlan(deployment) {
	const problems = [];
	for (const file of [PLAN_FILE, DESTROY_PLAN_FILE]) try {
		await rm(join(deployment, file), { force: true });
	} catch (error) {
		problems.push(`${file} could not be removed (${error instanceof Error ? error.message : String(error)})`);
	}
	try {
		await clearPlanRecords(deployment);
	} catch (error) {
		problems.push(`the plan records could not be cleared (${error instanceof Error ? error.message : String(error)})`);
	}
	if (problems.length === 0) return void 0;
	return `The operation succeeded, but the spent plan could not be tidied away: ${problems.join("; ")}. The next terraform_apply or terraform_destroy may still find that file and fail with "Saved plan is stale" — call terraform_plan before it, or remove the file by hand.`;
}

//#endregion
//#region src/tools/index.ts
/**
* Register this plugin's tools on the SSP tool registry.
*
* ## What the set covers
*
* A deployment's lifecycle end to end: the workspace, the design check, the
* flavour and image lookup, the quote, the HuaweiCloud capability surface, and
* the terraform family that runs it.
*
* ## No tool accepts a price
*
* `price_resources` writes `cost.json` from the rating API, and every figure in
* it came from an inquiry. The gate that protects an apply compares that record
* against the configuration, so its value rests on the numbers being quoted
* rather than supplied — a tool taking a hand-typed amount would be the one path
* by which a fabricated figure reached the record.
*
* ## No tool answers "am I authenticated"
*
* That lives in `aishell-credentials`, which owns the credential lifecycle and
* the form that collects AK/SK. A verify tool here would mean two tools
* answering the same question, one of them depending on a store it does not own.
*
* ## Long-running tools run synchronously
*
* install/init/plan/apply/destroy/refresh each run to completion within the
* call. The per-call budget is what bounds them; there is no progress channel
* to poll and no background handle to lose track of.
*/
function registerAllTools(registrar) {
	registerDeploymentTools(registrar);
	registerDesignTool(registrar);
	registerSpecsTool(registrar);
	registerPricingTool(registrar);
	registerOpenApiTools(registrar);
	registerExamplesTool(registrar);
	registerExistingResourcesTool(registrar);
	registerProviderSchemaTool(registrar);
	registerTerraformTools(registrar);
}
/**
* Shared zod string schema for the `deployment` parameter — an absolute or
* relative path to the deployment workspace directory. Used by every tool
* that operates on a deployment.
*/
const deploymentParam = z.string().min(1).describe("部署工作区目录路径（绝对或相对）");
/**
* Shared zod string schema for `dest` — where reference data is extracted.
*
* A target of its own, not the deployment workspace: the terraform examples are
* material to read while writing a configuration, and dropping them into the
* workspace would put a few hundred `.tf` files where `configurationFiles`
* reads the deployment's own.
*/
const destParam = z.string().min(1).describe("导出目标目录路径（参考数据，不是 deployment 工作区）");

//#endregion
//#region src/permission.ts
/**
* The permission mode vocabulary the route and the prompt share.
*
* The mode itself lives in `./permission/mode.ts`, next to the gate that
* enforces it — the tools read it directly (`writesAllowed()`, `getMode()`), so
* there is no client half to write and no request to make.
*
* What stays here is the *wire* vocabulary: the two spellings the browser sends
* and the shapes the route answers with. Declared separately from the internal
* module rather than imported from it, so a change to the module's internal
* naming cannot silently change the wire.
*
* @module huaweicloud-iac-deploy/permission
*/
/** The two modes, spelled as the browser sends them. */
const PERMISSION_MODES = ["read_only", "read_write"];

//#endregion
//#region src/permission-route.ts
/** Route path, mounted under the host's authenticated `/api` fence. */
const PERMISSION_PATH = "/api/aishell/permission";
/**
* Path for the posture new Sessions start in.
*
* A child of {@link PERMISSION_PATH}, registered separately: the fetch registry
* matches whole paths rather than prefixes, so a posture request cannot land on
* the conversation route by accident.
*/
const PERMISSION_DEFAULT_PATH = `${PERMISSION_PATH}/default`;
/** JSON response helper. */
function json(body, status = 200) {
	return Response.json(body, { status });
}
/** A Session id as this route accepts one: non-empty, and nothing more. */
function asSession(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
/** The Session a GET names in its query string. */
function sessionOf(request) {
	return asSession(new URL(request.url, "http://ssp.invalid").searchParams.get("session"));
}
/** A mode as this route accepts one from a request. */
function asMode(value) {
	return typeof value === "string" && PERMISSION_MODES.includes(value) ? value : void 0;
}
/**
* Report one Session's mode.
*
* @param deps - route collaborators.
* @param request - the incoming GET; `session` names the conversation.
*/
function handleGet(deps, request) {
	const session = sessionOf(request);
	if (session === void 0) return Promise.resolve(json({
		ok: false,
		error: "session is required"
	}, 400));
	if (!deps.known(session)) return Promise.resolve(json({
		ok: false,
		error: "session is not live"
	}, 404));
	return Promise.resolve(json({
		ok: true,
		...deps.read(session)
	}));
}
/**
* Apply one Session's mode.
*
* @param deps - route collaborators.
* @param request - the incoming POST; its body carries `{ session, mode }`.
*/
async function handleSet(deps, request) {
	let body;
	try {
		body = await request.json();
	} catch {
		return json({
			ok: false,
			error: "Request body is not valid JSON."
		}, 400);
	}
	const fields = body;
	const session = asSession(fields?.session);
	if (session === void 0) return json({
		ok: false,
		error: "session is required"
	}, 400);
	if (!deps.known(session)) return json({
		ok: false,
		error: "session is not live"
	}, 404);
	const mode = asMode(fields?.mode);
	if (mode === void 0) return json({
		ok: false,
		error: `mode must be one of: ${PERMISSION_MODES.join(", ")}`
	}, 400);
	const change = deps.write(session, mode);
	return json({
		ok: true,
		...change
	});
}
/**
* Report the posture new Sessions start in.
*
* @param deps - route collaborators.
*/
function handleGetDefault(deps) {
	return Promise.resolve(json({
		ok: true,
		mode: deps.readDefault()
	}));
}
/**
* Set the posture new Sessions start in.
*
* @param deps - route collaborators.
* @param request - the incoming POST; its body carries `{ mode }`.
*/
async function handleSetDefault(deps, request) {
	let body;
	try {
		body = await request.json();
	} catch {
		return json({
			ok: false,
			error: "Request body is not valid JSON."
		}, 400);
	}
	const mode = asMode(body?.mode);
	if (mode === void 0) return json({
		ok: false,
		error: `mode must be one of: ${PERMISSION_MODES.join(", ")}`
	}, 400);
	return json({
		ok: true,
		mode: deps.writeDefault(mode)
	});
}
/**
* Build the route handlers.
*
* @param deps - route collaborators.
* @returns handlers for the fetch registry.
*/
function createPermissionRoutes(deps) {
	return {
		get: (request) => handleGet(deps, request),
		set: (request) => handleSet(deps, request),
		getDefault: () => handleGetDefault(deps),
		setDefault: (request) => handleSetDefault(deps, request)
	};
}

//#endregion
//#region src/permission-context.ts
/** Name this contribution registers under; unique across the assembled prompt. */
const PERMISSION_CONTEXT_NAME = "aishell:permission-policy";
/**
* What the model reads while mutations are refused.
*
* Each paragraph does one job: the state, the boundary of what it governs, the
* route the gate does not cover, what sits outside the switch, and the way of
* working that keeps a read-only session useful.
*/
const READ_ONLY_POLICY = `Current HuaweiCloud permission mode: read-only — nothing in this HuaweiCloud account is to change.

This switch governs this account and nothing else. It is not a sandbox and not a global read-only posture.

An EIP, a tunnel, or an internal address that answers a request is still this account reached another way. Reads over such a path are fine; changes to the account are not. Reaching an account resource by a route the permission check does not cover does not make the change allowed — do not use one to do what a refusal declined.

Everything outside this account is untouched and stays open: local files and processes, containers, other cloud accounts, any other service. Work there as you normally would.

Treat the session as review work for the HuaweiCloud part — carry the investigation through and produce the complete change (plan, exact commands, cost or impact), stating what would be applied. Ask for read-write only when a specific operation on the account is blocked.`;
/**
* The text this context contributes for one mode.
*
* Read-write contributes nothing, and that is the whole point: `''` drops the
* contribution from the snapshot, so there is no "you may now write" line to
* go stale. Only read-only needs saying.
*
* An unknown mode contributes nothing either. Before the first read lands the
* mode is genuinely unknown, and announcing read-only then would state a
* restriction that may not hold — while the gate, if it is in fact read-only,
* refuses precisely anyway.
*
* @param mode - the mode now in effect, or `undefined` before one is read.
* @returns the policy text, or `''` to contribute nothing.
*/
function permissionPolicyText(mode) {
	return mode === "read_only" ? READ_ONLY_POLICY : "";
}
/**
* Register the policy context, reading the mode through `current` at each
* assembly.
*
* Deferred behind `ctx.inject` rather than declared in this plugin's own
* `inject`: the policy is an enhancement, and a deployment without the system
* prompt should not lose the tools over it.
*
* `current` is called with the assembling agent's id, which is the Session the
* prompt is being built for — so a conversation in read-write is not told it is
* read-only because a neighbouring one is.
*
* @param ctx - host context.
* @param current - the mode of the Session the assembly is for.
*/
function registerPermissionPolicyContext(ctx, current) {
	ctx.inject(["systemPrompt"], (scope) => {
		scope.systemPrompt.context({
			name: PERMISSION_CONTEXT_NAME,
			order: scope.systemPrompt.getContextOrder("APPROVAL_POLICY"),
			text: (context) => permissionPolicyText(current(agentSession(context)))
		});
	});
}
/**
* The Session one assembly is for.
*
* Every real assembly carries its agent — the harness sets agent and scope
* together, so an agent-scoped contribution cannot be silently omitted (see
* `assembleContextFor` in ssp-agent). A diagnostic assembly carries none, and
* then the policy is asked for with no Session rather than guessing one.
*
* The parameter is the framework's own `AssembleContext`, whose `agent` arrives
* through a type merge owned by ssp-agent: reading it through the declared type
* is what keeps this function and that contract in step.
*/
function agentSession(context) {
	const id = context.agent?.id;
	return typeof id === "string" && id.length > 0 ? id : void 0;
}

//#endregion
//#region src/prompt.ts
/** Name this contribution registers under; unique across the assembled prompt. */
const WORKFLOW_SECTION_NAME = "aishell:deploy-workflow";
/**
* A tool name as the model sees it.
*
* @param name - the tool's own name.
* @returns the registered name.
*/
function tool(name$1) {
	return `aishell__${name$1}`;
}
/**
* The opening paragraph, which needs no particular tool.
*
* It names the reason to prefer these tools over shell: the gates. That is true
* as long as any of them exists.
*/
const PREAMBLE = `Huawei Cloud work goes through the aishell__ tools below, not through shell commands. They carry the safety gates (a plaintext-credential scan, a cost-hash check, a networking check) that a bare \`terraform\` invocation bypasses.`;
/**
* The deployment flow, in the order a deployment is built.
*
* Each step names the tools it is about. A step whose tools are absent is
* dropped and the rest renumber, which is why the text carries `%n` rather than
* a number.
*/
const FLOW = [
	{
		requires: ["auth"],
		text: `%n. ${tool("auth")} — verify the account and list its projects. Each project's \`name\` is a region; a region-scoped API (one whose path contains \`{project_id}\`) needs the project id from here.`
	},
	{
		requires: ["list_existing_resources"],
		text: `%n. ${tool("list_existing_resources")} — what the account already has. This is the first question, not the fifth: a design for an account that already runs a VPC is mostly "what can be reused and what must not collide", and nothing in the .tf can tell you that. Drill into the services the user's request is about (\`service: "vpc"\`, then \`"ecs"\` and so on); the summary alone is counts. On \`service: "vpc"\` the answer also carries the SUBNETS, read from the VPC API because RMS does not report them — pass those on like any other resource.`
	},
	{
		requires: ["create_deployment", "validate_design"],
		text: `   ${tool("create_deployment")} — create or reuse the deployment workspace. If the user only wants to SEE what is deployed, skip this and pass the inventory straight to ${tool("validate_design")}, which draws the account as it stands.`
	},
	{
		requires: ["terraform_install"],
		text: `%n. ${tool("terraform_install")} — ensure a terraform binary is available: \`terraform_path\` if the user has one, else PATH, else the host cache, else a download from \`binary_mirrors\`. Idempotent, so calling it when one is already present costs nothing — call it before \`terraform_init\`, not after it fails with "terraform not found".`
	},
	{
		requires: ["terraform_init", "validate_design"],
		text: `   ${tool("terraform_init")} — install the provider. This comes BEFORE the design check, not after: \`terraform validate\` needs the provider to have an opinion about a configuration, and without it \`validate_design\` reports "not validated" — a design nobody checked against the provider schema. The gate here also scans for plaintext credentials and refuses if it finds any.`
	},
	{
		requires: ["apiexplorer"],
		text: `   ${tool("apiexplorer")} — look up API definitions. With no arguments it lists every service; with a product it lists that service's APIs; with an API name it returns the contract (\`compact: true\` for the condensed form, \`regions: true\` for available regions and project ids).`
	},
	{
		requires: ["terraform_examples_export"],
		text: `   ${tool("terraform_examples_export")} — export the provider's own \`.tf\` examples to a reference directory, and do it BEFORE writing any resource block: for each resource type the design uses, read that type's example first and prefer its shape over one assembled from the schema alone. The examples are the provider's tested usage — which ID a field takes (a VPC subnet's \`id\` is not the ID an ELB wants), which fields must appear together, in what order a stack assembles. The schema lists attributes; it does not say how they combine, and the examples are where that lives. That directory is a reference target, not the deployment workspace.`
	},
	{
		requires: ["validate_design"],
		text: `%n. Write the network \`.tf\`: the VPC, its subnets, the security groups and their rules, and any gateway or load balancer. This stage needs no flavour, no image and no resource id — the network design is what decides those, not the other way round — so it needs no cloud credentials either.
   Write the provider block with the region as a LITERAL: \`provider "huaweicloud" { region = "cn-north-4" }\`. Nothing else carries it. There is no plugin-wide default region, so a provider block without one is a configuration terraform refuses, and a region given as a variable is one the price inquiry cannot read. A deployment may declare several provider blocks with different regions and point resources at each with \`provider = huaweicloud.<alias>\`; the price inquiry prices each resource in its own region.
   ${tool("validate_design")} — check that design and draw it. It runs \`terraform validate\` when the provider is installed, then reports what terraform cannot: overlapping subnet CIDRs, a subnet outside its VPC, a gateway_ip outside its subnet, and rules open to 0.0.0.0/0 on administrative or database ports. It writes \`topology.svg\` beside the configuration and returns its absolute path.
   The drawing is a VIEW, not an inventory. It shows the network and what it carries; a configuration also declares alarm rules, log groups, backups and key pairs, and those come back counted under \`omitted\` and are not drawn. If \`omitted\` is non-empty, say so — do not let the picture read as the whole file. Connections between VPCs (a peering, a VPCEP endpoint, a route) are drawn as LABELLED EDGES rather than boxes, and listed under \`connections\`; an entry with \`unresolved\` means the far network is not declared here, which is normal for an endpoint service published by another account.
   Pass the resources from the inventory that this design is about as \`existing\`, so the picture shows what is already deployed (dashed) next to what would be created. Two things depend on it. An existing subnet is what a new subnet can COLLIDE with, and that collision is invisible to a check that only reads the .tf. And a .tf that reuses a VPC it does not declare (\`vpc_id = huaweicloud_vpc.prod.id\` with no \`huaweicloud_vpc.prod\` block) needs \`address: "huaweicloud_vpc.prod"\` on that existing resource, or the subnet is drawn at the root as if it created a new VPC.
   ★ Show the diagram and the findings, and get explicit agreement before going further. Put the picture in your reply as \`![topology](<the absolute path it returned>)\`. If the user asks for changes, edit the \`.tf\`, call validate_design again, and show the new picture. Do not start any later step before they accept.
   ★ Opening SSH to 0.0.0.0/0 is a risk. The tool reports it; still raise it in your own words and ask the user to restrict the source range. A finding is information, not permission.`
	},
	{
		requires: ["list_existing_resources"],
		text: `%n. Report the balance summary from the inventory: balance and vouchers.`
	},
	{
		requires: [
			"terraform_import",
			"terraform_plan",
			"lookup_specs"
		],
		text: `%n. Decide per component: reuse or create.
   - Reuse: the spec and charging are fixed by the existing resource. Write the resource block, then ${tool("terraform_import")} to bring it into state. This needs the provider installed.
     ★ An import does NOT check that the block you wrote matches the resource that exists — it records what the cloud holds. Call ${tool("terraform_plan")} straight after each import and show the user the diff. A non-empty diff means applying would CHANGE a resource they asked you to leave alone, possibly by replacing it. Fix the block until the plan shows no change, or get explicit agreement that the change is wanted.
   - Create: ${tool("lookup_specs")} takes \`region\` and \`availability_zone\` and lists the flavours and images that region actually sells there, with each flavour's vCPUs, memory and disk and each image's OS and minimums. Both are required: a flavour exists per zone in a region, and a catalogue listed for one region says nothing about another. Pass the region from the provider block. Call it BEFORE writing the resource block: \`flavor_id\` and \`image_id\` are values only the region knows, and an invented one passes \`terraform validate\` (it checks only that the value is a string) and fails at apply.
     Pick a flavour and an image whose minimum disk and memory the flavour can meet, and state the choice to the user — this is the decision the price hangs on.`
	},
	{
		requires: ["terraform_examples_export", "provider_schema"],
		text: `   ${tool("terraform_examples_export")} — before writing a resource type that is not yet in the \`.tf\`, read that type's example from the exported directory and follow its shape: ${tool("provider_schema")} lists the attributes one by one, the example shows how they go together.`
	},
	{
		requires: ["terraform_plan"],
		text: `%n. Add the compute, database and other resources to the same \`.tf\` files, from the design agreed above and the flavours chosen. Credentials come from the environment; never write \`access_key\`, \`secret_key\` or \`security_token\` into a \`.tf\` file.
   ${tool("provider_schema")} — the argument contract for a resource type, when you need it.
   ${tool("terraform_plan")} — compute the change and save it to \`plan.tfplan\`. It returns one entry per resource: the action (create / update / **replace** / destroy), the attribute names an update touches, and — for a replace — what forces the rebuild. It also returns the security-group rules the change would create.
   ★ Show the user every resource with its action, and the security-group rules. A **replace** is not an update: terraform destroys the resource and builds it again, so the data on that disk or database is gone. Call it out by name and say what forces it. Do not proceed on "a few things change" — name them. Do not describe the plan as reversible.`
	},
	{
		requires: ["price_resources", "terraform_plan"],
		text: `%n. ${tool("price_resources")} — read the SAVED PLAN and quote every priceable resource against this account's own on-demand prices, then write \`cost.json\`. Prices come after the plan, not before, because the plan is the real list: a block with \`count = 3\` is three instances, \`for_each\` is one per key, and a module's resources are visible — none of which the .tf files show. Each figure is a month (730 hours), with the list price and the moment of the inquiry.
   It prices compute instances (Linux and Windows bill separately, from the image), RDS, DCS, EVS volumes, EIPs, NAT gateways, ELB load balancers, APIG instances and VPCEP endpoints. Do NOT walk the .tf yourself to estimate the rest: it reports exactly which resources it could not price and why, and a spec that came from a variable cannot be priced at all. Read that list rather than assuming a type is covered. Say which ones are unpriced — a total that silently omits them understates the bill.`
	},
	{
		requires: ["price_resources"],
		text: `%n. ★ Report the cost before applying: each resource's spec, its monthly figure, the total, and which resources are unpriced and why, plus the balance and vouchers. Get the user's explicit agreement on the specification and the cost.
   The record classifies every resource: \`items\` are class \`billable\` (priced by the API), \`known_free\` carries no charge of its own, and an \`unpriced\` entry is class \`unknown\` — the cost was NOT established, which is never the same as free. Report the class of every resource rather than letting an unpriced one read as free.
   Vouchers are applied automatically at the account level (voucher, then cash coupon, then balance) with nothing to configure in \`.tf\`. Say so: if vouchers exist, the actual monthly increase may come in below the quoted figure. Check each voucher's \`expire_time\` and warn about any nearing expiry.`
	},
	{
		requires: ["terraform_apply"],
		text: `   ★ When the unpriced reasons name an unreadable catalogue — a call failure, not a regional gap — the user may still approve figures from a source they trust: a manual BSS inquiry, or the official price page. Quote those figures, get their explicit agreement on the figures AND their source, then pass \`cost_confirmation\` naming the source to ${tool("terraform_apply")}. Without that confirmation the cost gate refuses the record; never pass it when a plan edit would fix the gap.`
	},
	{
		requires: ["terraform_apply"],
		text: `%n. ${tool("terraform_apply")} — run it. Five gates run first: the design was checked by ${tool("validate_design")}, the cost was quoted by ${tool("price_resources")}, and ${tool("terraform_plan")} computed the saved plan — each of the three recorded against a digest of the configuration, and each refusing when the \`.tf\` has changed since. The fifth is the credential scan. Then it applies THAT saved plan rather than re-planning, so the changes executed are exactly the ones shown in the plan.
   A successful apply SPENDS the plan: terraform will not run the same plan file twice, so the tool clears it and its records. What follows is a new change set — plan, price, then apply again. Expect that rather than treating the cleared plan as a failure.
   A deployment with nothing to charge for — a VPC, subnets, security groups and routes — still gets a cost record saying so. price_resources reports \`nothing_billable\`, and that record satisfies the gate: the absence of a charge is an approval, the absence of a quote is not. The one exception is a record whose every billable resource is class \`unknown\` because the catalogue could not be read: it passes only with \`cost_confirmation\`, the user's explicit agreement to figures from a named source — and the tool, not you, writes that agreement.`
	}
];
/**
* Destroying and resynchronising.
*
* Its own block because it is a different task, reached from a different place
* in a conversation, and because each bullet is about a different tool.
*/
const DESTROYING = [
	{
		requires: [
			"terraform_destroy",
			"terraform_plan",
			"terraform_state"
		],
		text: `- ${tool("terraform_destroy")} applies the teardown ${tool("terraform_plan")} saved. It refuses when the state is empty, when the .tf holds plaintext credentials, or when the saved teardown covers different targets from the ones this call names.
  ★ Call ${tool("terraform_plan")} with \`destroy: true\` first, passing the SAME \`target\` list you intend to destroy. It returns every resource that would be removed, one entry each — show that list, then call terraform_destroy with the same targets. The saved plan is what destroy runs, so the resources that go away are exactly the ones the user saw. Destruction cannot be undone.
  If the deployment also imported existing resources, destroy only what this deployment created: pass their addresses as \`target: [...]\` and leave the imported ones in state. ${tool("terraform_state")} lists the addresses; terraform_plan with destroy: true says which ones the deployment would remove.`
	},
	{
		requires: ["terraform_refresh", "terraform_plan"],
		text: `- ${tool("terraform_refresh")} — when the cloud changed outside terraform (edited in the console, a resource deleted by hand), refresh state and then plan to see the difference.`
	},
	{
		requires: ["terraform_state"],
		text: `- ${tool("terraform_state")} — read state. Without \`address\` it returns the INVENTORY: one entry per managed resource with its address, type and module. Those addresses are what \`terraform_import\`, \`destroy: true\` and \`target: [...]\` all take. With \`address\` it returns that one resource in full. The attributes of every resource at once are deliberately not returned — a real deployment runs to megabytes of them. Both forms also return the security-group rules the state records.`
	}
];
/** The rules that hold whenever the tools are present at all. */
const HARD_LINES = `## Hard lines

- Cloud resources are created and destroyed **only** through aishell__terraform_apply and aishell__terraform_destroy. Do not use \`POST\`/\`PUT\`/\`DELETE\` on aishell__openapi_request to create or destroy resources unless the user explicitly asks for the API route and understands the consequences: it skips the cost gate, never enters tfstate, and leaves no trace.
- Before applying or destroying, name the resources involved and get the user's explicit agreement. Never run these silently.
- A \`.tf\` file must never contain a plaintext \`access_key\`, \`secret_key\` or \`security_token\`. The scan runs before init and apply and refuses the run.
- \`cost.json\` must exist and its \`tf_hash\` must match before apply. Editing a \`.tf\` file invalidates it; recompute the cost.
- \`cost_confirmation\` is the user's agreement, never yours: pass it only after they have explicitly approved the figures AND their source in the conversation, and never to make a gap a plan edit would fix.
- Other \`POST\`/\`DELETE\` calls (issuing a voucher, adjusting a quota — not resource lifecycle) do run, and return a warning. Pass that warning to the user.`;
/** Region advice that is independent of which tools are present. */
const REGION_FILING = `## Mainland region filing

In mainland regions (cn-north-1, cn-north-4, cn-east-3 and others), serving web traffic on ports 80/443 requires ICP filing. Traffic is blocked without it. If the user wants a web port, ask about their filing status first.`;
/** Answers to the questions that map onto one call each. */
const TYPICAL_REQUESTS = [
	{
		requires: ["list_existing_resources"],
		text: `- "How many ECS instances do I have?" → aishell__list_existing_resources with \`service: "ecs"\``
	},
	{
		requires: ["openapi_request"],
		text: `- "What did I spend this month?" → aishell__openapi_request("GET", <BSS bill API>)`
	},
	{
		requires: ["list_existing_resources"],
		text: `- "How many vouchers do I have?" → the \`balance_summary\` field of aishell__list_existing_resources`
	},
	{
		requires: ["provider_schema"],
		text: `- "What arguments does this resource take?" → aishell__provider_schema(deployment, "huaweicloud_compute_instance")`
	},
	{
		requires: ["terraform_destroy"],
		text: `- "Tear this deployment down" → aishell__terraform_destroy, after listing the resources for confirmation`
	},
	{
		requires: ["terraform_refresh", "terraform_plan"],
		text: `- "The cloud changed, resync" → aishell__terraform_refresh, then aishell__terraform_plan for the difference`
	},
	{
		requires: ["terraform_state"],
		text: `- "What is deployed right now?" → aishell__terraform_state`
	},
	{
		requires: ["terraform_import"],
		text: `- "Bring this existing instance under management" → write the resource block, then aishell__terraform_import`
	}
];
/** Where to read about a product, and what not to answer from memory. */
const PRODUCT_DOCS = `## Product documentation

For what a Huawei Cloud product *is* — features, quotas, limits, charging models — read the index at https://support.huaweicloud.com/llms.txt. It lists every product's documentation entry point by category; read it to locate the product, then that product's own \`llms.txt\` for detail.

Do not answer questions about a product's feature boundaries, quotas or charging rules from memory — they change between releases. For API contracts use aishell__apiexplorer; for what exists in the account use aishell__list_existing_resources; this index is for "what is this product and what are its limits".`;
/**
* Whether every tool a block names is registered for this render.
*
* @param requires - the tool names, without the `aishell__` prefix.
* @param present - the lookup bound to the current render scope.
* @returns whether the block applies.
*/
function allPresent(requires, present) {
	return requires.every((name$1) => present(tool(name$1)));
}
/**
* Render an ordered list of steps, numbering only the ones that apply.
*
* A step whose text begins with indentation is a continuation of the step
* before it, and keeps that step's alignment rather than taking a number — the
* distinction is carried by the text, because `requires` differs between a
* parent step and its continuation.
*
* @param steps - the steps to consider.
* @param present - the lookup bound to the current render scope.
* @returns the rendered lines.
*/
function renderSteps(steps, present) {
	const lines = [];
	let number = 0;
	for (const step of steps) {
		if (!allPresent(step.requires, present)) continue;
		if (step.text.startsWith("   ")) {
			lines.push(step.text);
			continue;
		}
		number += 1;
		lines.push(step.text.replace("%n", String(number)));
	}
	return lines;
}
/**
* The workflow text for one render scope.
*
* @param present - whether a tool with the given name is registered here.
* @returns the section's text, empty when nothing it describes is available.
*/
function buildDeployWorkflow(present) {
	const flow = renderSteps(FLOW, present);
	const destroying = renderSteps(DESTROYING, present);
	const typical = renderSteps(TYPICAL_REQUESTS, present);
	const lifecyclePresent = allPresent(["terraform_apply"], present) || allPresent(["terraform_destroy"], present);
	const docsPresent = allPresent(["apiexplorer"], present) || allPresent(["list_existing_resources"], present);
	if (flow.length === 0 && destroying.length === 0 && typical.length === 0 && !lifecyclePresent && !docsPresent) return "";
	const blocks = [PREAMBLE];
	if (flow.length > 0) blocks.push([
		"## Deployment flow",
		"",
		"Steps marked ★ require the user's explicit agreement before you continue.",
		"",
		...flow
	].join("\n"));
	if (destroying.length > 0) blocks.push([
		"## Destroying and resynchronising",
		"",
		...destroying
	].join("\n"));
	if (lifecyclePresent) blocks.push(HARD_LINES);
	blocks.push(REGION_FILING);
	if (typical.length > 0) blocks.push([
		"## Typical requests",
		"",
		...typical
	].join("\n"));
	if (docsPresent) blocks.push(PRODUCT_DOCS);
	return blocks.join("\n\n");
}
/**
* Where this section sits among the assembled prompt's sections.
*
* SSP concatenates sections in ascending order. The built-in per-tool
* narration occupies 1000–3000 and the SDK documentation starts at 5000, so
* 3100 is the gap between them. This workflow describes a contributed group of
* tools, which is what belongs there: after every built-in tool's narration,
* before the SDK reference.
*/
const WORKFLOW_SECTION_ORDER = 3100;
/**
* Register the workflow section.
*
* Deferred behind `ctx.inject` rather than declared in this plugin's own
* `inject`: the workflow is an enhancement, and a deployment without a system
* prompt should lose the guidance rather than fail to mount.
*
* @param ctx - host context.
*/
function registerDeployWorkflow(ctx) {
	ctx.inject(["systemPrompt"], (scope) => {
		scope.systemPrompt.section({
			name: WORKFLOW_SECTION_NAME,
			order: WORKFLOW_SECTION_ORDER,
			interpolate: false,
			text: ({ scope: renderScope }) => buildDeployWorkflow((name$1) => ctx.tools.get(name$1, renderScope) !== void 0)
		});
	});
}

//#endregion
//#region src/index.ts
/**
* Default per-call timeout for one tool.
*
* Ten minutes, not the 60 seconds a lookup-shaped tool would want: this
* plugin's heaviest calls are terraform runs, and `terraform apply` of a real
* network legitimately takes several. A budget shorter than the work it bounds
* does not make the work safe — it reports a timeout on a deployment that was
* still being created.
*
* It is still below the 30 minutes `runTerraform` allows its own subprocess. The
* two are different questions: this is how long the HARNESS waits for one call,
* that is how long a hung binary is left before it is killed. When the harness
* budget wins, the run is cancelled and the tool reports a timeout, which is a
* truthful statement about the call — while a 30-minute subprocess limit is what
* stops the process from surviving a stall.
*/
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1e3;
/**
* Settings namespace `aishell-credentials` records the verified account name
* under.
*
* Its Loader row id, which is what the settings document keys a profile entry
* by. Named here rather than imported: the two plugins share a document, not a
* module, and a constant is a smaller coupling than a package dependency.
*/
const CREDENTIALS_SETTINGS_NS = "aishell-client-credentials";
/**
* How much of an access key an audit record shows.
*
* Four characters at each end. Access keys are long and opaque, so the leading
* and trailing runs are what a person comparing a record against a console
* recognises, while the middle stays out of a file that persists.
*/
const AK_VISIBLE_HEAD = 4;
const AK_VISIBLE_TAIL = 4;
/**
* The subject an audit record names: the account, with the key masked.
*
* `name(AKID****WXYZ)`, or `(AKID****WXYZ)` when the account name is not known
* — no credentials plugin mounted, or its first verification has not landed.
* The masked key alone still identifies the account across records, so the
* subject never has to be absent.
*
* @param accessKey - the stored access key.
* @param name - the account name, when one has been verified.
* @returns the label.
*/
function auditSubject(accessKey, name$1) {
	const masked = accessKey.length > AK_VISIBLE_HEAD + AK_VISIBLE_TAIL ? `${accessKey.slice(0, AK_VISIBLE_HEAD)}****${accessKey.slice(-AK_VISIBLE_TAIL)}` : "****";
	return name$1 === void 0 ? `(${masked})` : `${name$1}(${masked})`;
}
/**
* Settings schema.
*
* A field is Volatile when its change should apply to the next call rather than
* require a restart — a deployment fact that may differ between profiles. The
* bridge reads those through thunks for that reason.
*
* `startupPosture` is plain: a posture is what a Session begins with, and
* Sessions that already exist keep the answer they were pinned to, so the field
* is read once at mount rather than per call.
*
* `defaultRegion` has no `.default()`. A built-in region would be a guess
* dressed as configuration — the one thing this plugin must not do, because the
* two places it is used (terraform's `HW_REGION_NAME` and the fallback price
* region) must agree, and a wrong pair quotes one region while deploying to
* another.
*/
const Config = Schema.object({
	defaultRegion: Schema.string().volatile(),
	toolCallTimeoutMs: Schema.number().step(1).min(1).default(DEFAULT_TOOL_CALL_TIMEOUT_MS).volatile(),
	startupPosture: Schema.union([Schema.const("read_only"), Schema.const("read_write")]).default("read_only")
});
const name = "aishell-deploy";
/**
* Required services.
*
* `tools` is required: the whole point of this plugin is registering its tools.
* `connection` is required because the permission route registers on the host's
* authenticated fetch registry, and a plugin that silently lost its permission
* switch would leave every mutation at the default.
* `sessions` is required because the permission mode is filed per Session: a
* conversation is pinned to the posture when it starts, and the store is what
* makes that possible for Sessions that exist before this plugin mounts.
*/
const inject = [
	"tools",
	"connection",
	"sessions"
];
function apply(ctx, config) {
	const log = ctx.logger("aishell-deploy");
	const store = createCredentialsStore();
	configureCredentials({
		store,
		get region() {
			return config.defaultRegion.get();
		},
		onRejected: () => {
			clearCredentials(store);
			forgetAccount();
			ctx.emit("aishell/credentials-updated");
		}
	});
	const { registrar, captured } = createRegistrar();
	registerAllTools(registrar);
	const workingDirectory = () => ctx.get("workingDirectory");
	const disposers = captured.map((tool$1) => {
		const definition = toToolDefinition(tool$1, config.toolCallTimeoutMs.get(), { ensure: (agent, signal) => requireSessionDirectories(workingDirectory()).ensure(agent, signal) });
		return ctx.tools.register(definition);
	});
	ctx.effect(() => () => {
		for (const dispose of disposers) dispose();
	}, "aishell-deploy: tools");
	log.info(`registered ${disposers.length} Huawei Cloud tool(s)`);
	applyStartupPosture(config.startupPosture);
	/**
	* The posture this process started in.
	*
	* Captured here, before any switch can be accepted, because the audit trail
	* records it as its first entry — and that record is written later, when the
	* audit service becomes available. Reading `defaultPosture()` at that point
	* would report the posture in force then: a deployment that switched the
	* posture before the audit plugin mounted would have its switch recorded as
	* the start, which the trail cannot then tell from a start nobody watched.
	*/
	const startupPosture = defaultPosture();
	log.info(`permission posture for new sessions: ${startupPosture}`);
	ctx.effect(() => ctx.on("session/disposed", (session) => {
		forgetSession(session.id);
	}), "aishell-deploy: forget disposed session modes");
	ctx.effect(() => ctx.on("session/created", (session) => {
		pinSession(session.id);
	}), "aishell-deploy: pin created session modes");
	for (const session of ctx.sessions.list()) pinSession(session.id);
	/**
	* The account name `aishell-credentials` recorded after verifying the pair
	* against IAM.
	*
	* Read from the settings document rather than by asking IAM: a mode switch is
	* synchronous, and a label is not worth a round trip inside it. Absent when
	* that plugin is not mounted, or before its first verification — the subject
	* then carries only the masked access key, which still identifies the account
	* across records.
	*
	* Read per record rather than captured: a rotation changes the account, and a
	* captured name would attribute a later switch to the previous one.
	*/
	const accountName = () => {
		const descriptor = ctx.get("settings")?.describe().find((entry) => entry.ns === CREDENTIALS_SETTINGS_NS);
		const value = descriptor?.value;
		return typeof value?.accessKeyIdHint === "string" && value.accessKeyIdHint.length > 0 ? value.accessKeyIdHint : void 0;
	};
	ctx.inject(["audit"], (auditCtx) => {
		/**
		* Record one mode change.
		*
		* The account is read here rather than passed in, so a record names the
		* account in force at that moment: after a rotation, the previous account
		* would be the wrong attribution.
		*/
		const recordChange$1 = (change) => {
			try {
				const ak = readStoredPair(store)?.ak;
				auditCtx.audit.record({
					action: "permission.mode",
					outcome: change.mode === "read_write" ? "granted" : "revoked",
					...ak === void 0 ? {} : { subject: auditSubject(ak, accountName()) },
					actor: change.actor,
					detail: {
						...change.previous === void 0 ? { to: change.mode } : {
							from: change.previous,
							to: change.mode
						},
						...change.session === void 0 ? {} : { session: change.session }
					}
				});
			} catch {}
		};
		recordChange$1({
			session: void 0,
			previous: void 0,
			mode: startupPosture,
			actor: "startup"
		});
		auditCtx.effect(() => installPermissionRecorder(recordChange$1), "aishell-deploy: permission audit recorder");
	});
	const routes = createPermissionRoutes({
		known: (session) => ctx.sessions.get(session) !== void 0,
		read: (session) => ({ mode: getMode(session) }),
		write: (session, next) => {
			const previous = setMode(session, next);
			return {
				mode: getMode(session),
				previous,
				changed: previous !== next
			};
		},
		readDefault: () => defaultPosture(),
		writeDefault: (next) => setDefaultPosture(next)
	});
	ctx.effect(() => ctx.connection.fetch.register({
		path: PERMISSION_PATH,
		methods: ["GET", "POST"],
		requestBody: "buffered",
		fetch: (request) => request.method === "GET" ? routes.get(request) : routes.set(request)
	}), "aishell-deploy: permission route");
	ctx.effect(() => ctx.connection.fetch.register({
		path: PERMISSION_DEFAULT_PATH,
		methods: ["GET", "POST"],
		requestBody: "buffered",
		fetch: (request) => request.method === "GET" ? routes.getDefault() : routes.setDefault(request)
	}), "aishell-deploy: permission posture route");
	registerPermissionPolicyContext(ctx, (session) => getMode(session));
	registerDeployWorkflow(ctx);
	ctx.effect(() => ctx.on("aishell/credentials-updated", () => {
		forgetAccount();
	}), "aishell-deploy: credential cache");
}
/**
* The service when mounted, or one that reports its absence.
*
* `toToolDefinition` is built once, when the plugin activates, so a service
* mounted later would never be seen if the value were captured. Returning a
* wrapper keeps the lookup live: each call asks the context, which is the only
* thing that knows what is mounted *now*.
*
* @param service - the service as it stands at this moment.
* @returns the service, or a stand-in whose `ensure` refuses.
*/
function requireSessionDirectories(service) {
	if (service !== void 0) return service;
	return { ensure: () => Promise.reject(new Error("the host offers no working-directory service")) };
}

//#endregion
export {
  parseHcl,
  parseResources,
  parseJsonResources,
  referencesOf,
  signRequest,
  AdmZip,
  JSONPath,
  z,
  setSspDataDir,
  readStoredPair,
};
