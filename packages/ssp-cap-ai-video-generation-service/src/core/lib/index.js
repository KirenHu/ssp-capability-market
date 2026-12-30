import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
	VIDEO_ROUTE,
	VIDEO_GENERATION_NAMESPACE,
	VIDEO_PROVIDERS,
	DEFAULT_DASHSCOPE_ENDPOINT,
	DEFAULT_VOLCENGINE_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_GOOGLE_ENDPOINT,
	DEFAULT_DASHSCOPE_MODEL,
	DEFAULT_VOLCENGINE_MODEL,
	DEFAULT_OPENAI_MODEL,
	DEFAULT_GOOGLE_MODEL,
	DASHSCOPE_API_KEY_ENV,
	VOLCENGINE_API_KEY_ENV,
	OPENAI_API_KEY_ENV,
	GOOGLE_API_KEY_ENV,
	DEFAULT_WORKSPACE_FOLDER,
	DEFAULT_MAX_VIDEO_BYTES,
	delay,
	readBoundedText,
	readBoundedBytes,
	videoMediaType,
	downloadVideo,
} from "./shared.js";

import { generateGoogleVideo, animateGoogleVideo } from "./google.js";
import { resolveReferenceImage } from "./reference-image.js";

// Re-export for external consumers
export {
	VIDEO_ROUTE,
	VIDEO_GENERATION_NAMESPACE,
	VIDEO_PROVIDERS,
	DEFAULT_DASHSCOPE_ENDPOINT,
	DEFAULT_VOLCENGINE_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_GOOGLE_ENDPOINT,
	DEFAULT_DASHSCOPE_MODEL,
	DEFAULT_VOLCENGINE_MODEL,
	DEFAULT_OPENAI_MODEL,
	DEFAULT_GOOGLE_MODEL,
	DASHSCOPE_API_KEY_ENV,
	VOLCENGINE_API_KEY_ENV,
	OPENAI_API_KEY_ENV,
	GOOGLE_API_KEY_ENV,
	DEFAULT_WORKSPACE_FOLDER,
	DEFAULT_MAX_VIDEO_BYTES,
};

//#region config
const ERROR_LIMIT = 4096;

export function resolveProvider(config) {
	switch (config.provider ?? "dashscope") {
		case "volcengine": return {
			provider: "volcengine",
			apiKeyEnv: VOLCENGINE_API_KEY_ENV,
			model: config.volcengineModel ?? DEFAULT_VOLCENGINE_MODEL,
			baseURL: config.volcengineBaseURL ?? DEFAULT_VOLCENGINE_BASE_URL,
		};
		case "openai": return {
			provider: "openai",
			apiKeyEnv: OPENAI_API_KEY_ENV,
			model: config.openaiModel ?? DEFAULT_OPENAI_MODEL,
			baseURL: config.openaiBaseURL ?? DEFAULT_OPENAI_BASE_URL,
		};
		case "google": return {
			provider: "google",
			apiKeyEnv: GOOGLE_API_KEY_ENV,
			model: config.googleModel ?? DEFAULT_GOOGLE_MODEL,
			endpoint: config.googleEndpoint ?? DEFAULT_GOOGLE_ENDPOINT,
		};
		default: return {
			provider: "dashscope",
			apiKeyEnv: DASHSCOPE_API_KEY_ENV,
			model: config.dashscopeModel ?? DEFAULT_DASHSCOPE_MODEL,
			endpoint: config.dashscopeEndpoint ?? DEFAULT_DASHSCOPE_ENDPOINT,
		};
	}
}
//#endregion

//#region DashScope (Aliyun Wanx text-to-video) adapter
async function generateDashScopeVideo(input) {
	const submit = await fetch(`${input.endpoint}/services/aigc/video-generation/video-synthesis`, {
		method: "POST",
		signal: input.signal,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${input.apiKey}`,
			"X-DashScope-Async": "enable",
		},
		body: JSON.stringify({
			model: input.model,
			input: { prompt: input.prompt },
			parameters: {
				...(input.size ? { size: input.size } : {}),
				...(input.duration ? { duration: input.duration } : {}),
			},
		}),
	});
	return pollDashScopeTask(submit, input);
}

/** DashScope image-to-video: submit with a reference image. */
async function animateDashScopeVideo(input) {
	const { data, mediaType } = input.sourceImage;
	const imageBase64 = Buffer.from(data).toString("base64");
	const imageDataUrl = `data:${mediaType};base64,${imageBase64}`;

	const submit = await fetch(`${input.endpoint}/services/aigc/video-generation/video-synthesis`, {
		method: "POST",
		signal: input.signal,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${input.apiKey}`,
			"X-DashScope-Async": "enable",
		},
		body: JSON.stringify({
			model: input.model,
			input: {
				prompt: input.prompt,
				image: imageDataUrl,
			},
			parameters: {
				...(input.size ? { size: input.size } : {}),
				...(input.duration ? { duration: input.duration } : {}),
			},
		}),
	});
	return pollDashScopeTask(submit, input);
}

async function pollDashScopeTask(submit, input) {
	const submitText = await readBoundedText(submit, ERROR_LIMIT * 4);
	if (!submit.ok) throw new Error(`DashScope video task creation failed (${submit.status}): ${submitText.slice(0, ERROR_LIMIT)}`);
	let submitJson;
	try { submitJson = JSON.parse(submitText); } catch { throw new Error("DashScope returned invalid JSON on task creation"); }
	const taskId = submitJson.output?.task_id;
	if (typeof taskId !== "string" || taskId.length === 0) throw new Error(`DashScope did not return a task_id: ${submitText.slice(0, ERROR_LIMIT)}`);

	const deadline = Date.now() + input.waitTimeoutMs;
	for (;;) {
		if (Date.now() > deadline) throw new Error(`DashScope video task ${taskId} timed out after ${String(Math.round(input.waitTimeoutMs / 1000))}s`);
		await delay(input.pollIntervalMs, input.signal);
		const poll = await fetch(`${input.endpoint}/tasks/${encodeURIComponent(taskId)}`, {
			method: "GET",
			signal: input.signal,
			headers: { authorization: `Bearer ${input.apiKey}` },
		});
		const pollText = await readBoundedText(poll, ERROR_LIMIT * 4);
		if (!poll.ok) throw new Error(`DashScope task poll failed (${poll.status}): ${pollText.slice(0, ERROR_LIMIT)}`);
		let pollJson;
		try { pollJson = JSON.parse(pollText); } catch { throw new Error("DashScope returned invalid JSON on task poll"); }
		const status = pollJson.output?.task_status;
		if (status === "SUCCEEDED") {
			const url = pollJson.output?.video_url ?? pollJson.output?.results?.[0]?.url;
			if (typeof url !== "string" || url.length === 0) throw new Error("DashScope task succeeded but returned no video URL");
			return { ...(await downloadVideo(url, { maxBytes: input.maxBytes, signal: input.signal })), sourceUrl: url };
		}
		if (status === "FAILED" || status === "UNKNOWN") {
			throw new Error(`DashScope video task ${status}: ${pollJson.output?.message ?? pollText.slice(0, ERROR_LIMIT)}`);
		}
	}
}
//#endregion

//#region Volcengine Ark (Doubao Seedance text-to-video) adapter
async function generateVolcengineVideo(input) {
	const content = [{ type: "text", text: buildVolcenginePrompt(input) }];
	return submitVolcengineTask(input, content);
}

/** Volcengine image-to-video: include the source image as a data URL in content. */
async function animateVolcengineVideo(input) {
	const { data, mediaType } = input.sourceImage;
	const imageBase64 = Buffer.from(data).toString("base64");
	const imageDataUrl = `data:${mediaType};base64,${imageBase64}`;

	const content = [
		{ type: "image_url", image_url: { url: imageDataUrl } },
		{ type: "text", text: buildVolcenginePrompt(input) },
	];
	return submitVolcengineTask(input, content);
}

async function submitVolcengineTask(input, content) {
	const submit = await fetch(`${input.baseURL}/contents/generations/tasks`, {
		method: "POST",
		signal: input.signal,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${input.apiKey}`,
		},
		body: JSON.stringify({ model: input.model, content }),
	});
	const submitText = await readBoundedText(submit, ERROR_LIMIT * 4);
	if (!submit.ok) throw new Error(`Volcengine video task creation failed (${submit.status}): ${submitText.slice(0, ERROR_LIMIT)}`);
	let submitJson;
	try { submitJson = JSON.parse(submitText); } catch { throw new Error("Volcengine returned invalid JSON on task creation"); }
	const taskId = submitJson.id;
	if (typeof taskId !== "string" || taskId.length === 0) throw new Error(`Volcengine did not return a task id: ${submitText.slice(0, ERROR_LIMIT)}`);

	const deadline = Date.now() + input.waitTimeoutMs;
	for (;;) {
		if (Date.now() > deadline) throw new Error(`Volcengine video task ${taskId} timed out after ${String(Math.round(input.waitTimeoutMs / 1000))}s`);
		await delay(input.pollIntervalMs, input.signal);
		const poll = await fetch(`${input.baseURL}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
			method: "GET",
			signal: input.signal,
			headers: { authorization: `Bearer ${input.apiKey}` },
		});
		const pollText = await readBoundedText(poll, ERROR_LIMIT * 4);
		if (!poll.ok) throw new Error(`Volcengine task poll failed (${poll.status}): ${pollText.slice(0, ERROR_LIMIT)}`);
		let pollJson;
		try { pollJson = JSON.parse(pollText); } catch { throw new Error("Volcengine returned invalid JSON on task poll"); }
		const status = pollJson.status;
		if (status === "succeeded") {
			const url = pollJson.content?.video_url;
			if (typeof url !== "string" || url.length === 0) throw new Error("Volcengine task succeeded but returned no video_url");
			return { ...(await downloadVideo(url, { maxBytes: input.maxBytes, signal: input.signal })), sourceUrl: url };
		}
		if (status === "failed" || status === "cancelled") {
			throw new Error(`Volcengine video task ${status}: ${pollJson.error?.message ?? pollText.slice(0, ERROR_LIMIT)}`);
		}
	}
}

function buildVolcenginePrompt(input) {
	let text = input.prompt;
	if (input.size && !/--(?:ratio|rt)\b/.test(text)) text += ` --ratio ${input.size}`;
	if (input.duration && !/--(?:dur|duration)\b/.test(text)) text += ` --dur ${input.duration}`;
	return text;
}
//#endregion

//#region OpenAI-compatible (Sora text-to-video) adapter
async function generateOpenAIVideo(input) {
	const base = input.baseURL.endsWith("/") ? input.baseURL.slice(0, -1) : input.baseURL;
	const requestBody = {
		model: input.model,
		prompt: input.prompt,
		...(input.size ? { size: input.size } : {}),
		...(input.duration ? { seconds: String(input.duration) } : {}),
	};
	const submit = await fetch(`${base}/videos`, {
		method: "POST",
		signal: input.signal,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${input.apiKey}`,
		},
		body: JSON.stringify(requestBody),
	});
	const submitText = await readBoundedText(submit, ERROR_LIMIT * 4);
	if (!submit.ok) throw new Error(`OpenAI video task creation failed (${submit.status}): ${submitText.slice(0, ERROR_LIMIT)}`);
	let submitJson;
	try { submitJson = JSON.parse(submitText); } catch { throw new Error("OpenAI returned invalid JSON on task creation"); }
	const taskId = submitJson.id;
	if (typeof taskId !== "string" || taskId.length === 0) throw new Error(`OpenAI did not return a video task id: ${submitText.slice(0, ERROR_LIMIT)}`);

	const deadline = Date.now() + input.waitTimeoutMs;
	for (;;) {
		if (Date.now() > deadline) throw new Error(`OpenAI video task ${taskId} timed out after ${String(Math.round(input.waitTimeoutMs / 1000))}s`);
		await delay(input.pollIntervalMs, input.signal);
		const poll = await fetch(`${base}/videos/${encodeURIComponent(taskId)}`, {
			method: "GET",
			signal: input.signal,
			headers: { authorization: `Bearer ${input.apiKey}` },
		});
		const pollText = await readBoundedText(poll, ERROR_LIMIT * 4);
		if (!poll.ok) throw new Error(`OpenAI video task poll failed (${poll.status}): ${pollText.slice(0, ERROR_LIMIT)}`);
		let pollJson;
		try { pollJson = JSON.parse(pollText); } catch { throw new Error("OpenAI returned invalid JSON on task poll"); }
		const status = pollJson.status;
		if (status === "completed") {
			const relayUrl = pollJson.video_url ?? pollJson.output?.video_url;
			if (typeof relayUrl === "string" && relayUrl.length > 0) {
				return { ...(await downloadVideo(relayUrl, { maxBytes: input.maxBytes, signal: input.signal })), sourceUrl: relayUrl };
			}
			const contentResponse = await fetch(`${base}/videos/${encodeURIComponent(taskId)}/content`, {
				method: "GET",
				signal: input.signal,
				headers: { authorization: `Bearer ${input.apiKey}` },
			});
			if (!contentResponse.ok) throw new Error(`OpenAI video content download failed (${contentResponse.status})`);
			const data = await readBoundedBytes(contentResponse, input.maxBytes);
			const mediaType = videoMediaType(contentResponse.headers.get("content-type"));
			return { data, mediaType };
		}
		if (status === "failed" || status === "cancelled") {
			throw new Error(`OpenAI video task ${status}: ${pollJson.error?.message ?? pollText.slice(0, ERROR_LIMIT)}`);
		}
	}
}
//#endregion

//#region in-memory video store + HTTP route
const videoCache = new Map();
const MAX_CACHE_ENTRIES = 24;
const MAX_ROUTE_BODY_BYTES = 8192;
const VIDEO_FILE_EXTENSIONS = new Set([".mp4", ".webm", ".mov"]);
const VIDEO_EXTENSION_MEDIA_TYPE = { ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" };
/**
 * Marker index co-located with saved videos (one per video folder). It records
 * { videoId -> file } so the HTTP route can re-serve a video from disk after a
 * host restart, when both the in-memory byte cache and the trusted-root set
 * are gone. Only the plugin writes markers, which makes them the trust anchor
 * for post-restart reads.
 */

export {
  generateDashScopeVideo,
  animateDashScopeVideo,
  generateVolcengineVideo,
  animateVolcengineVideo,
  generateOpenAIVideo,
  generateGoogleVideo,
  animateGoogleVideo,
  resolveReferenceImage,
  downloadVideo,
  readBoundedText,
};

export async function submitDashScopeOnly({ endpoint, apiKey, model, prompt, sourceImage, signal }) {
  const inputPayload = { prompt };
  if (sourceImage) {
    inputPayload.image = `data:${sourceImage.mediaType};base64,${Buffer.from(sourceImage.data).toString('base64')}`;
  }
  const resp = await fetch(`${endpoint}/services/aigc/video-generation/video-synthesis`, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'X-DashScope-Async': 'enable',
    },
    body: JSON.stringify({ model, input: inputPayload, parameters: {} }),
  });
  const text = await readBoundedText(resp, 16384);
  if (!resp.ok) {
    const err = new Error(`DashScope submit failed (${resp.status}): ${text.slice(0, 1024)}`);
    err.status = resp.status;
    throw err;
  }
  const json = JSON.parse(text);
  const taskId = json.output?.task_id;
  if (!taskId) throw new Error('DashScope did not return task_id');
  return { task_id: taskId, raw: json };
}

export async function pollDashScopeOnce({ endpoint, apiKey, taskId, maxBytes = DEFAULT_MAX_VIDEO_BYTES, signal }) {
  const resp = await fetch(`${endpoint}/tasks/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    signal,
    headers: { authorization: `Bearer ${apiKey}` },
  });
  const text = await readBoundedText(resp, 16384);
  if (!resp.ok) {
    const err = new Error(`DashScope poll failed (${resp.status}): ${text.slice(0, 1024)}`);
    err.status = resp.status;
    throw err;
  }
  const json = JSON.parse(text);
  const status = json.output?.task_status || json.status || 'UNKNOWN';
  const videoUrl = json.output?.video_url ?? json.output?.results?.[0]?.url ?? null;
  let downloaded = null;
  if (status === 'SUCCEEDED' && videoUrl) {
    downloaded = await downloadVideo(videoUrl, { maxBytes, signal });
  }
  return {
    task_id: taskId,
    status,
    video_url: videoUrl,
    message: json.output?.message || null,
    downloaded,
  };
}
