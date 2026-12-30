#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-asr');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const API_KEY = 'sk-asr-ephemeral-secret-4411';

function buildValidWav(seconds = 60, sampleRate = 1000) {
  const numChannels = 1;
  const bitsPerSample = 8;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const dataSize = byteRate * seconds;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function startMockAsr() {
  const state = { uploads: 0, force401: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      state.uploads += 1;
      if (state.force401 || req.headers.authorization !== `Bearer ${API_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `Invalid API key ${req.headers.authorization || ''}` } }));
      }
      if (req.url.endsWith('/audio/transcriptions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          text: 'Hello enterprise ASR test.',
          duration: 60,
          segments: [{ id: 0, start: 0, end: 2.5, text: 'Hello enterprise ASR test.' }],
        }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, state }));
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockAsr();
try {
  fs.writeFileSync(path.join(dataDir, 'sample.wav'), buildValidWav(60));

  await runCase('e2e_loopback_probe_and_transcribe_within_budget', false, async () => {
    process.env.ASR_BASE_URL = mock.baseUrl;
    process.env.ASR_API_KEY = API_KEY;

    const est = await tools.audio_asr_probe_and_transcribe.handler(
      { action: 'probe_and_estimate', file_path: 'sample.wav', price_per_min_usd: 0.006, max_usd: 1.0 },
      { dataDir, sandbox }
    );
    assert.equal(est.data.gate.allowed, true);
    assert.equal(est.data.estimate.durationSec, 60);

    const tr = await tools.audio_asr_probe_and_transcribe.handler(
      { action: 'transcribe', file_path: 'sample.wav', price_per_min_usd: 0.006, max_usd: 1.0, format: 'srt' },
      { dataDir, sandbox }
    );
    assert.equal(tr.ok, true);
    assert.ok(JSON.stringify(tr.data).includes('Hello enterprise ASR test.'));
  });

  await runCase('W2D25_T1_cost_gate_blocks_overbudget_before_upload', true, async () => {
    const beforeUploads = mock.state.uploads;
    const res = await tools.audio_asr_probe_and_transcribe.handler(
      { action: 'transcribe', file_path: 'sample.wav', price_per_min_usd: 10.0, max_usd: 0.01, base_url: mock.baseUrl },
      { dataDir, sandbox }
    );
    assert.equal(res.ok, false);
    assert.equal(res.data.gate.decision, 'refused');
    assert.equal(res.data.refusal.kind, 'over_budget');
    assert.equal(mock.state.uploads, beforeUploads, 'Over-budget audio must NEVER be uploaded');
  });

  await runCase('W2D25_T2_corrupt_truncated_wav_header_and_zero_byte', true, async () => {
    fs.writeFileSync(path.join(dataDir, 'empty.wav'), Buffer.alloc(0));
    fs.writeFileSync(path.join(dataDir, 'trunc.wav'), Buffer.from('RIFF1234WAVEfmt '));

    const rEmpty = await tools.audio_asr_probe_and_transcribe.handler(
      { action: 'probe_and_estimate', file_path: 'empty.wav' },
      { dataDir, sandbox }
    );
    assert.equal(rEmpty.data.estimate.durationSec, null);

    const rTrunc = await tools.audio_asr_probe_and_transcribe.handler(
      { action: 'probe_and_estimate', file_path: 'trunc.wav' },
      { dataDir, sandbox }
    );
    assert.equal(rTrunc.data.estimate.durationSec, null);
  });

  await runCase('W2D25_T3_audio_traversal_and_401_redaction', true, async () => {
    await assert.rejects(
      () => tools.audio_asr_probe_and_transcribe.handler({ action: 'probe_and_estimate', file_path: '../../etc/passwd' }, { dataDir, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );

    mock.state.force401 = true;
    let caught = null;
    try {
      await tools.audio_asr_probe_and_transcribe.handler(
        { action: 'transcribe', file_path: 'sample.wav', base_url: mock.baseUrl, max_usd: 1.0 },
        { dataDir, sandbox }
      );
    } catch (err) {
      caught = err;
    } finally {
      mock.state.force401 = false;
    }
    assert.ok(caught, 'Expected 401 ProviderError');
    assert.ok(!caught.message.includes(API_KEY), 'ASR_API_KEY must be redacted from 401 error');
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-audio-asr-cost-gated-service', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
