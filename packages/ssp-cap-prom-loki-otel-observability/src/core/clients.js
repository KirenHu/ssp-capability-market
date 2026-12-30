import { buildAuthHeaders, collectAuthSecrets, redactSecrets, validateEndpointUrl } from "./auth-helpers.mjs";

const DEFAULT_TIMEOUT_MS = 1e4;
const MAX_TIMEOUT_MS = 6e4;
const DEFAULT_LOKI_LIMIT = 100;
const MAX_LOKI_LIMIT = 5e3;
const MAX_ALERTMANAGER_LIMIT = 1e3;
const MAX_RESPONSE_BYTES = 5242880;

var ObservabilityClientError = class extends Error {
	statusCode;
	code;
	constructor(message, statusCode = 500, code = "observability_client_error") {
		super(message);
		this.name = "ObservabilityClientError";
		this.statusCode = statusCode;
		this.code = code;
	}
};

function resolveTimeoutMs(timeoutMs, fallback = DEFAULT_TIMEOUT_MS) {
	const candidate = timeoutMs ?? fallback;
	if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
		throw new ObservabilityClientError("timeoutMs must be a positive finite number", 400, "invalid_timeout");
	}
	return Math.min(Math.trunc(candidate), MAX_TIMEOUT_MS);
}

function requireNonEmptyString(value, fieldName) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new ObservabilityClientError(`${fieldName} must be a non-empty string`, 400, "invalid_argument");
	}
	return value.trim();
}

function requireTimestampValue(value, fieldName) {
	if (typeof value === "bigint") {
		if (value < 0n) throw new ObservabilityClientError(`${fieldName} must be non-negative`, 400, "invalid_argument");
		return value.toString();
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value < 0) {
			throw new ObservabilityClientError(`${fieldName} must be a non-negative finite number`, 400, "invalid_argument");
		}
		return String(value);
	}
	const str = requireNonEmptyString(value, fieldName);
	if (/^-\d/.test(str) || /^nan$/i.test(str) || /^-?infinity$/i.test(str)) {
		throw new ObservabilityClientError(`${fieldName} must be a non-negative valid timestamp`, 400, "invalid_argument");
	}
	return str;
}

function resolveBoundedLimit(limit, defaultLimit, maxLimit) {
	if (limit === void 0) return defaultLimit;
	if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
		throw new ObservabilityClientError("limit must be a positive finite number", 400, "invalid_limit");
	}
	return Math.min(Math.trunc(limit), maxLimit);
}

function isGuanceEndpoint(baseUrl, auth) {
	if (auth?.authType === "df-api-key") return true;
	try {
		const parsed = new URL(baseUrl);
		const host = parsed.hostname.toLowerCase();
		if (host === "guance.com" || host.endsWith(".guance.com") || host === "guance.one" || host.endsWith(".guance.one") || host === "guance.io" || host.endsWith(".guance.io") || host === "dataflux.cn" || host.endsWith(".dataflux.cn")) return true;
		const p = parsed.pathname.toLowerCase();
		return p.includes("/api/v1/df/") || p.includes("/api/v1/events");
	} catch {
		return false;
	}
}

function isVictoriaLogsEndpoint(baseUrl) {
	try {
		return new URL(baseUrl).pathname.toLowerCase().includes("/select/logsql");
	} catch {
		return false;
	}
}

function buildGuanceApiUrl(baseUrl, apiSuffix) {
	const parsed = new URL(baseUrl);
	const cleanPath = parsed.pathname.replace(/\/+$/, "");
	if (cleanPath.endsWith(apiSuffix)) return `${parsed.origin}${cleanPath}`;
	return `${parsed.origin}${apiSuffix}`;
}

function toEpochMs(value, fallbackMs) {
	if (value === void 0) return fallbackMs;
	if (typeof value === "bigint") {
		if (value >= 1000000000000000n) return Number(value / 1000000n);
		if (value >= 100000000000n) return Number(value);
		return Number(value * 1000n);
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		if (value >= 0x16345785d8a0000) return Math.trunc(value / 1e6);
		if (value >= 0x5af3107a4000) return Math.trunc(value / 1e3);
		if (value >= 1e11) return Math.trunc(value);
		return Math.trunc(value * 1e3);
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return fallbackMs;
		if (/^\d+(\.\d+)?$/.test(trimmed)) return toEpochMs(Number(trimmed), fallbackMs);
		const parsed = Date.parse(trimmed);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return fallbackMs;
}

function parseStepSeconds(step) {
	if (step === void 0) return void 0;
	if (typeof step === "number" && Number.isFinite(step) && step > 0) return Math.trunc(step);
	const text = String(step).trim().toLowerCase();
	const match = /^(\d+)(s|m|h|d)?$/.exec(text);
	if (!match) return void 0;
	const amount = Number(match[1]);
	switch (match[2] ?? "s") {
		case "s": return amount;
		case "m": return amount * 60;
		case "h": return amount * 3600;
		case "d": return amount * 86400;
		default: return amount;
	}
}

async function readResponseTextBounded(response, maxBytes, serviceLabel) {
	const contentLengthHeader = response.headers?.get?.("content-length");
	if (contentLengthHeader) {
		const declared = Number(contentLengthHeader);
		if (Number.isFinite(declared) && declared > maxBytes) {
			try { await response.body?.cancel?.(); } catch {}
			throw new ObservabilityClientError(
				`${serviceLabel} response exceeded maximum allowed size (${maxBytes} bytes)`,
				502,
				"response_too_large"
			);
		}
	}
	if (response.body && typeof response.body.getReader === "function") {
		const reader = response.body.getReader();
		const chunks = [];
		let totalBytes = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					try { await reader.cancel(); } catch {}
					throw new ObservabilityClientError(
						`${serviceLabel} response exceeded maximum allowed size (${maxBytes} bytes)`,
						502,
						"response_too_large"
					);
				}
				chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
			}
		} finally {
			try { reader.releaseLock(); } catch {}
		}
		return Buffer.concat(chunks, totalBytes).toString("utf8");
	}
	const rawText = await response.text();
	if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
		throw new ObservabilityClientError(
			`${serviceLabel} response exceeded maximum allowed size (${maxBytes} bytes)`,
			502,
			"response_too_large"
		);
	}
	return rawText;
}

async function fetchTextWithGuard(options) {
	const secrets = collectAuthSecrets(options.auth);
	const headers = {
		accept: "application/json",
		...options.contentType ? { "content-type": options.contentType } : {},
		...buildAuthHeaders(options.auth)
	};
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new Error(`${options.serviceLabel} request timed out after ${options.timeoutMs}ms`));
	}, options.timeoutMs);
	const onParentAbort = () => {
		controller.abort(options.signal?.reason);
	};
	if (options.signal) {
		if (options.signal.aborted) {
			clearTimeout(timer);
			controller.abort(options.signal.reason);
		} else options.signal.addEventListener("abort", onParentAbort, { once: true });
	}
	try {
		const response = await options.fetchFn(options.url, {
			method: options.method ?? "GET",
			headers,
			...options.body !== void 0 ? { body: options.body } : {},
			signal: controller.signal
		});
		const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
		const rawText = await readResponseTextBounded(response, maxBytes, options.serviceLabel);
		if (!response.ok) {
			const detail = redactSecrets(rawText.slice(0, 300), secrets);
			throw new ObservabilityClientError(`${options.serviceLabel} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status, "http_error");
		}
		return rawText;
	} catch (err) {
		if (err instanceof ObservabilityClientError) throw new ObservabilityClientError(redactSecrets(err.message, secrets), err.statusCode, err.code);
		const isTimeout = err instanceof Error && err.name === "AbortError";
		throw new ObservabilityClientError(redactSecrets(err, secrets), isTimeout ? 504 : 502, isTimeout ? "request_timeout" : "request_failed");
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onParentAbort);
	}
}

async function fetchJsonWithGuard(options) {
	const rawText = await fetchTextWithGuard({
		url: options.url,
		auth: options.auth,
		timeoutMs: options.timeoutMs,
		maxResponseBytes: options.maxResponseBytes,
		signal: options.signal,
		fetchFn: options.fetchFn,
		serviceLabel: options.serviceLabel,
		method: options.method,
		...options.body !== void 0 ? {
			body: JSON.stringify(options.body),
			contentType: "application/json"
		} : {}
	});
	try {
		return rawText ? JSON.parse(rawText) : {};
	} catch {
		throw new ObservabilityClientError(`${options.serviceLabel} returned invalid JSON response`, 502, "invalid_json");
	}
}

async function executeGuanceQueryData(options) {
	const secrets = collectAuthSecrets(options.auth);
	const payload = await fetchJsonWithGuard({
		url: buildGuanceApiUrl(options.baseUrl, "/api/v1/df/query_data_v1"),
		auth: options.auth,
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		fetchFn: options.fetchFn,
		serviceLabel: `Guance ${options.qtype.toUpperCase()}`,
		method: "POST",
		body: { queries: [{
			qtype: options.qtype,
			query: {
				q: options.q,
				timeRange: options.timeRange,
				...options.interval !== void 0 ? { interval: options.interval } : {},
				...options.limit !== void 0 ? { limit: options.limit } : {}
			}
		}] }
	});
	if (payload.code !== void 0 && payload.code !== 200) throw new ObservabilityClientError(redactSecrets(payload.message || `Guance query returned code ${payload.code}`, secrets), 502, "guance_query_error");
	const first = payload.content?.data?.[0];
	if (first?.query_error) throw new ObservabilityClientError(redactSecrets(first.query_error, secrets), 400, "guance_query_error");
	return first?.series ?? [];
}

var PrometheusClient = class {
	#baseUrl;
	#auth;
	#defaultTimeoutMs;
	#fetchFn;
	constructor(options) {
		this.#baseUrl = validateEndpointUrl(options.baseUrl, "metrics_url");
		this.#auth = options.auth;
		this.#defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs);
		this.#fetchFn = options.fetchFn ?? fetch;
	}
	async queryInstant(query, time, options = {}) {
		const cleanQuery = requireNonEmptyString(query, "query");
		if (isGuanceEndpoint(this.#baseUrl, this.#auth)) {
			const endMs = toEpochMs(time, Date.now());
			return normalizeGuancePromqlSeries(await executeGuanceQueryData({
				baseUrl: this.#baseUrl,
				auth: this.#auth,
				timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
				signal: options.signal,
				fetchFn: this.#fetchFn,
				qtype: "promql",
				q: cleanQuery,
				timeRange: [endMs - 3e5, endMs]
			}), "vector");
		}
		const params = new URLSearchParams({ query: cleanQuery });
		if (time !== void 0 && String(time).trim() !== "") params.set("time", requireTimestampValue(time, "time"));
		const result = await fetchJsonWithGuard({
			url: `${this.#baseUrl}/api/v1/query?${params.toString()}`,
			auth: this.#auth,
			timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
			signal: options.signal,
			fetchFn: this.#fetchFn,
			serviceLabel: "PromQL"
		});
		if (result.status === "error") {
			const secrets = collectAuthSecrets(this.#auth);
			throw new ObservabilityClientError(redactSecrets(result.error || result.errorType || "PromQL query failed", secrets), 400, result.errorType || "promql_error");
		}
		return result;
	}
	async queryRange(query, start, end, step, options = {}) {
		const cleanQuery = requireNonEmptyString(query, "query");
		const cleanStart = requireTimestampValue(start, "start");
		const cleanEnd = requireTimestampValue(end, "end");
		const cleanStep = typeof step === "number" ? requireTimestampValue(step, "step") : requireNonEmptyString(step, "step");
		if (isGuanceEndpoint(this.#baseUrl, this.#auth)) {
			const now = Date.now();
			const startMs = toEpochMs(cleanStart, now - 18e5);
			const endMs = toEpochMs(cleanEnd, now);
			const interval = parseStepSeconds(cleanStep);
			return normalizeGuancePromqlSeries(await executeGuanceQueryData({
				baseUrl: this.#baseUrl,
				auth: this.#auth,
				timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
				signal: options.signal,
				fetchFn: this.#fetchFn,
				qtype: "promql",
				q: cleanQuery,
				timeRange: [startMs, endMs],
				interval
			}), "matrix");
		}
		const params = new URLSearchParams({
			query: cleanQuery,
			start: cleanStart,
			end: cleanEnd,
			step: cleanStep
		});
		const result = await fetchJsonWithGuard({
			url: `${this.#baseUrl}/api/v1/query_range?${params.toString()}`,
			auth: this.#auth,
			timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
			signal: options.signal,
			fetchFn: this.#fetchFn,
			serviceLabel: "PromQL"
		});
		if (result.status === "error") {
			const secrets = collectAuthSecrets(this.#auth);
			throw new ObservabilityClientError(redactSecrets(result.error || result.errorType || "PromQL range query failed", secrets), 400, result.errorType || "promql_error");
		}
		return result;
	}
};

function normalizeGuancePromqlSeries(series, resultType) {
	return {
		status: "success",
		data: {
			resultType,
			result: series.map((item) => {
				const columns = item.columns ?? [];
				const timeIdx = columns.indexOf("time") >= 0 ? columns.indexOf("time") : 0;
				const valueIdx = columns.length > 1 ? columns.length - 1 : 0;
				const metricLabels = {
					...item.name ? { __name__: item.name } : {},
					...toStringRecord(item.tags)
				};
				const points = (item.values ?? []).map((row) => {
					return [Math.trunc(toEpochMs(row[timeIdx], 0) / 1e3), String(row[valueIdx] ?? "0")];
				});
				if (resultType === "vector") return {
					metric: metricLabels,
					value: points[points.length - 1] ?? [0, "0"]
				};
				return {
					metric: metricLabels,
					values: points
				};
			})
		}
	};
}

function normalizeGuanceLogSeries(series, limit) {
	const streams = [];
	let remaining = limit;
	for (const item of series) {
		if (remaining <= 0) break;
		const columns = item.columns ?? [];
		const timeIdx = columns.indexOf("time");
		const msgIdx = columns.indexOf("message") >= 0 ? columns.indexOf("message") : columns.indexOf("msg");
		const stream = toStringRecord(item.tags);
		if (item.name) stream.__name__ = item.name;
		const values = [];
		for (const row of item.values ?? []) {
			if (remaining <= 0) break;
			const tsMs = timeIdx >= 0 ? toEpochMs(row[timeIdx], Date.now()) : Date.now();
			const line = msgIdx >= 0 && row[msgIdx] !== void 0 ? String(row[msgIdx]) : JSON.stringify(Object.fromEntries(columns.map((col, idx) => [col, row[idx]])));
			values.push([`${tsMs}000000`, line]);
			remaining -= 1;
		}
		streams.push({ stream, values });
	}
	return {
		status: "success",
		data: { resultType: "streams", result: streams }
	};
}

function normalizeVictoriaLogsNdjson(rawText, limit) {
	const values = [];
	for (const line of rawText.split(/\r?\n/)) {
		if (values.length >= limit) break;
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const row = JSON.parse(trimmed);
			const tsMs = toEpochMs(row._time, Date.now());
			const msg = typeof row._msg === "string" ? row._msg : trimmed;
			values.push([`${tsMs}000000`, msg]);
		} catch {
			values.push([`${Date.now()}000000`, trimmed]);
		}
	}
	return {
		status: "success",
		data: {
			resultType: "streams",
			result: values.length > 0 ? [{ stream: { source: "victorialogs" }, values }] : []
		}
	};
}

var LokiClient = class {
	#baseUrl;
	#auth;
	#defaultTimeoutMs;
	#fetchFn;
	constructor(options) {
		this.#baseUrl = validateEndpointUrl(options.baseUrl, "logs_url");
		this.#auth = options.auth;
		this.#defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs);
		this.#fetchFn = options.fetchFn ?? fetch;
	}
	async queryLogs(query, startNs, endNs, limit = DEFAULT_LOKI_LIMIT, options = {}) {
		const cleanQuery = requireNonEmptyString(query, "query");
		const cleanStart = requireTimestampValue(startNs, "startNs");
		const cleanEnd = requireTimestampValue(endNs, "endNs");
		const boundedLimit = resolveBoundedLimit(limit, DEFAULT_LOKI_LIMIT, MAX_LOKI_LIMIT);
		if (isGuanceEndpoint(this.#baseUrl, this.#auth)) {
			const now = Date.now();
			const startMs = toEpochMs(cleanStart, now - 18e5);
			const endMs = toEpochMs(cleanEnd, now);
			const trimmed = cleanQuery.trim();
			const dql = /^L(::|\()/.test(trimmed) ? trimmed : `L::re('.*'):(time, service, status, message) { message = re('${trimmed.replace(/'/g, "\\'")}') }`;
			return normalizeGuanceLogSeries(await executeGuanceQueryData({
				baseUrl: this.#baseUrl,
				auth: this.#auth,
				timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
				signal: options.signal,
				fetchFn: this.#fetchFn,
				qtype: "dql",
				q: dql,
				timeRange: [startMs, endMs],
				limit: boundedLimit
			}), boundedLimit);
		}
		if (isVictoriaLogsEndpoint(this.#baseUrl)) {
			const now = Date.now();
			const startIso = new Date(toEpochMs(cleanStart, now - 18e5)).toISOString();
			const endIso = new Date(toEpochMs(cleanEnd, now)).toISOString();
			const targetUrl = this.#baseUrl.endsWith("/select/logsql/query") ? this.#baseUrl : `${this.#baseUrl}/query`;
			const form = new URLSearchParams({
				query: cleanQuery,
				start: startIso,
				end: endIso,
				limit: String(boundedLimit)
			});
			return normalizeVictoriaLogsNdjson(await fetchTextWithGuard({
				url: targetUrl,
				auth: this.#auth,
				timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
				maxResponseBytes: options.maxResponseBytes,
				signal: options.signal,
				fetchFn: this.#fetchFn,
				serviceLabel: "VictoriaLogs",
				method: "POST",
				body: form.toString(),
				contentType: "application/x-www-form-urlencoded"
			}), boundedLimit);
		}
		const params = new URLSearchParams({
			query: cleanQuery,
			start: cleanStart,
			end: cleanEnd,
			limit: String(boundedLimit)
		});
		if (options.direction === "forward" || options.direction === "backward") params.set("direction", options.direction);
		const result = await fetchJsonWithGuard({
			url: `${this.#baseUrl}/loki/api/v1/query_range?${params.toString()}`,
			auth: this.#auth,
			timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
			maxResponseBytes: options.maxResponseBytes,
			signal: options.signal,
			fetchFn: this.#fetchFn,
			serviceLabel: "Loki"
		});
		if (result.status === "error") {
			const secrets = collectAuthSecrets(this.#auth);
			throw new ObservabilityClientError(redactSecrets(result.error || result.errorType || "Loki LogQL query failed", secrets), 400, result.errorType || "logql_error");
		}
		return result;
	}
};

var TraceClient = class {
	#baseUrl;
	#auth;
	#defaultTimeoutMs;
	#fetchFn;
	constructor(options) {
		this.#baseUrl = validateEndpointUrl(options.baseUrl, "traces_url");
		this.#auth = options.auth;
		this.#defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs);
		this.#fetchFn = options.fetchFn ?? fetch;
	}
	async queryTraces(params = {}, options = {}) {
		const timeoutMs = resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs);
		const boundedLimit = resolveBoundedLimit(params.limit, 20, 200);
		if (isGuanceEndpoint(this.#baseUrl, this.#auth)) {
			const now = Date.now();
			const endMs = params.endMs ?? now;
			const startMs = params.startMs ?? endMs - 36e5;
			const filters = [];
			if (params.traceId?.trim()) filters.push(`trace_id = '${params.traceId.trim().replace(/'/g, "\\'")}'`);
			if (params.service?.trim()) filters.push(`service = '${params.service.trim().replace(/'/g, "\\'")}'`);
			if (params.operation?.trim()) filters.push(`operation = '${params.operation.trim().replace(/'/g, "\\'")}'`);
			const dql = `T::re('.*'):(time, trace_id, span_id, service, operation, duration)${filters.length > 0 ? ` { ${filters.join(" AND ")} }` : ""}`;
			const series = await executeGuanceQueryData({
				baseUrl: this.#baseUrl,
				auth: this.#auth,
				timeoutMs,
				signal: options.signal,
				fetchFn: this.#fetchFn,
				qtype: "dql",
				q: dql,
				timeRange: [startMs, endMs],
				limit: boundedLimit
			});
			return { backend: "guance", traces: series, raw: series };
		}
		const tracesBase = this.#baseUrl.replace(/\/api\/traces$/, "");
		if (params.traceId?.trim()) {
			const payload = await fetchJsonWithGuard({
				url: `${tracesBase}/api/traces/${encodeURIComponent(params.traceId.trim())}`,
				auth: this.#auth,
				timeoutMs,
				signal: options.signal,
				fetchFn: this.#fetchFn,
				serviceLabel: "Traces"
			});
			const traces = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.batches) ? payload.batches : [payload];
			return { backend: Array.isArray(payload.batches) ? "tempo" : "jaeger", traces, raw: payload };
		}
		const search = new URLSearchParams({ limit: String(boundedLimit) });
		if (params.service?.trim()) search.set("service", params.service.trim());
		if (params.operation?.trim()) search.set("operation", params.operation.trim());
		if (params.startMs !== void 0) search.set("start", String(Math.trunc(params.startMs) * 1e3));
		if (params.endMs !== void 0) search.set("end", String(Math.trunc(params.endMs) * 1e3));
		const payload = await fetchJsonWithGuard({
			url: `${tracesBase}/api/traces?${search.toString()}`,
			auth: this.#auth,
			timeoutMs,
			signal: options.signal,
			fetchFn: this.#fetchFn,
			serviceLabel: "Traces"
		});
		const traces = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.traces) ? payload.traces : [];
		return {
			backend: Array.isArray(payload.traces) && !Array.isArray(payload.data) ? "tempo" : "jaeger",
			traces,
			raw: payload
		};
	}
};

var AlertmanagerClient = class {
	#baseUrl;
	#auth;
	#defaultTimeoutMs;
	#fetchFn;
	constructor(options) {
		this.#baseUrl = validateEndpointUrl(options.baseUrl, "alertmanager_url");
		this.#auth = options.auth;
		this.#defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs);
		this.#fetchFn = options.fetchFn ?? fetch;
	}
	async listAlerts(params = {}, options = {}) {
		const boundedLimit = params.limit !== void 0 ? resolveBoundedLimit(params.limit, MAX_ALERTMANAGER_LIMIT, MAX_ALERTMANAGER_LIMIT) : MAX_ALERTMANAGER_LIMIT;
		if (isGuanceEndpoint(this.#baseUrl, this.#auth)) {
			const secrets = collectAuthSecrets(this.#auth);
			const now = Date.now();
			const payload = await fetchJsonWithGuard({
				url: buildGuanceApiUrl(this.#baseUrl, "/api/v1/events/abnormal/list"),
				auth: this.#auth,
				timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
				signal: options.signal,
				fetchFn: this.#fetchFn,
				serviceLabel: "Guance Alerts",
				method: "POST",
				body: {
					timeRange: [now - 1728e5, now],
					offset: 0,
					limit: boundedLimit,
					...params.receiver?.trim() ? { search: params.receiver.trim() } : {}
				}
			});
			if (payload.code !== void 0 && payload.code !== 200) throw new ObservabilityClientError(redactSecrets(payload.message || `Guance abnormal list returned code ${payload.code}`, secrets), 502, "guance_alerts_error");
			return (payload.content?.data ?? []).slice(0, boundedLimit).map((item) => {
				const customTags = toStringRecord(item.customTags);
				const severity = item.lastStatus || item.status || "warning";
				const title = item.title || item.__docid || "Guance Event";
				const tsMs = typeof item.date === "number" && Number.isFinite(item.date) ? item.date : now;
				return {
					fingerprint: item.__docid || "",
					labels: {
						alertname: title,
						severity,
						...item.df_source ? { source: item.df_source } : {},
						...customTags
					},
					annotations: {
						summary: title,
						...item.message ? { description: item.message } : {}
					},
					startsAt: new Date(tsMs).toISOString(),
					status: { state: params.silenced ? "suppressed" : "active" }
				};
			});
		}
		const search = new URLSearchParams();
		if (params.active !== void 0) search.set("active", String(Boolean(params.active)));
		if (params.silenced !== void 0) search.set("silenced", String(Boolean(params.silenced)));
		if (params.inhibited !== void 0) search.set("inhibited", String(Boolean(params.inhibited)));
		if (params.unprocessed !== void 0) search.set("unprocessed", String(Boolean(params.unprocessed)));
		if (params.receiver?.trim()) search.set("receiver", params.receiver.trim());
		if (Array.isArray(params.filter)) {
			for (const expr of params.filter) if (typeof expr === "string" && expr.trim() !== "") search.append("filter", expr.trim());
		}
		const qs = search.toString();
		const payload = await fetchJsonWithGuard({
			url: qs ? `${this.#baseUrl}/api/v2/alerts?${qs}` : `${this.#baseUrl}/api/v2/alerts`,
			auth: this.#auth,
			timeoutMs: resolveTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs),
			signal: options.signal,
			fetchFn: this.#fetchFn,
			serviceLabel: "Alertmanager"
		});
		if (!Array.isArray(payload)) throw new ObservabilityClientError("Alertmanager /api/v2/alerts response must be a JSON array", 502, "invalid_alertmanager_response");
		return payload.slice(0, boundedLimit);
	}
};

function toStringRecord(input) {
	if (!input || typeof input !== "object" || Array.isArray(input)) return {};
	const out = {};
	for (const [key, value] of Object.entries(input)) {
		if (value === void 0 || value === null) continue;
		out[key] = typeof value === "string" ? value : String(value);
	}
	return out;
}

function normalizeWebhookAlert(alert, envelope) {
	const labels = toStringRecord(alert.labels);
	const annotations = toStringRecord(alert.annotations);
	const status = typeof alert.status === "string" && alert.status.trim() || typeof envelope.status === "string" && envelope.status.trim() || "firing";
	const alertname = labels.alertname ?? "";
	const severity = labels.severity && labels.severity.trim() ? labels.severity : void 0;
	return {
		source: "alertmanager-webhook-v4",
		fingerprint: typeof alert.fingerprint === "string" ? alert.fingerprint : "",
		status,
		alertname,
		...severity ? { severity } : {},
		labels,
		annotations,
		startsAt: typeof alert.startsAt === "string" ? alert.startsAt : "",
		...typeof alert.endsAt === "string" && alert.endsAt.trim() ? { endsAt: alert.endsAt } : {},
		...typeof alert.generatorURL === "string" && alert.generatorURL.trim() ? { generatorURL: alert.generatorURL } : {},
		...typeof envelope.receiver === "string" && envelope.receiver.trim() ? { receiver: envelope.receiver } : {},
		...typeof envelope.groupKey === "string" && envelope.groupKey.trim() ? { groupKey: envelope.groupKey } : {},
		...typeof envelope.externalURL === "string" && envelope.externalURL.trim() ? { externalURL: envelope.externalURL } : {}
	};
}

function normalizeAlertmanagerWebhook(payload) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ObservabilityClientError("Alertmanager webhook payload must be a JSON object", 400, "invalid_webhook_payload");
	const envelope = payload;
	if (!Array.isArray(envelope.alerts)) throw new ObservabilityClientError("Alertmanager webhook payload must include an alerts array", 400, "invalid_webhook_payload");
	return envelope.alerts.filter((item) => Boolean(item && typeof item === "object")).slice(0, MAX_ALERTMANAGER_LIMIT).map((alert) => normalizeWebhookAlert(alert, envelope));
}

export { AlertmanagerClient, LokiClient, MAX_RESPONSE_BYTES, ObservabilityClientError, PrometheusClient, TraceClient, normalizeAlertmanagerWebhook, resolveTimeoutMs, requireTimestampValue };
