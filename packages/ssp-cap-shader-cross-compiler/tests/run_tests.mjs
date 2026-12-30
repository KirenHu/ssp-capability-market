#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const SIMPLE_SHADER = [
  'uniform vec2 iResolution;',
  'uniform float iTime;',
  'out vec4 st_fragColor;',
  'void main() {',
  '  vec2 uv = gl_FragCoord.xy / max(iResolution, vec2(1.0));',
  '  st_fragColor = vec4(uv.x, uv.y, 0.5, 1.0);',
  '}',
].join('\n');

async function main() {
  const opts = parseCommonCliArgs(process.argv.slice(2));
  const dataDir = opts.dataDir || '/tmp/ssp-test-shader';
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const sandbox = createTenantSandbox(dataDir);
  const tools = new Map(createServiceTools().map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args, { dataDir: sandbox.root, sandbox });

  const cases = [];
  const run = async (name, dirty, fn) => {
    const t0 = Date.now();
    try { await fn(); cases.push({ name, dirty_data: dirty, passed: true, duration_ms: Date.now() - t0 }); }
    catch (e) { cases.push({ name, dirty_data: dirty, passed: false, duration_ms: Date.now() - t0, error: e?.message || String(e) }); }
  };

  await run('W2C_S62_T1_infinite_loop_shader_stopped_by_max_steps', true, async () => {
    const infShader = 'out vec4 st_fragColor; void main() { float x = 0.0; for (int i = 0; i >= 0; i++) { x += 1.0; } st_fragColor = vec4(x); }';
    const t0 = Date.now();
    await assert.rejects(() => call('shader_semantic_evaluate', { glsl_source: infShader, max_steps: 500 }), /步数超限|step/i);
    assert.ok(Date.now() - t0 < 2000);
  });

  await run('W2C_S62_T2_deeply_nested_parens_stack_overflow_blocked', true, async () => {
    const nested = 'out vec4 st_fragColor; void main() { float x = ' + '('.repeat(3000) + '1.0' + ')'.repeat(3000) + '; st_fragColor = vec4(x); }';
    await assert.rejects(() => call('shader_cross_compile', { glsl_source: nested, target: 'hlsl' }), /nesting depth|GlslParseError/i);
  });

  await run('W2C_S62_T3_hlsl_msl_spirv_output_valid_and_zero_host_tokens', false, async () => {
    const hlsl = await call('shader_cross_compile', { glsl_source: SIMPLE_SHADER, target: 'hlsl' });
    const msl = await call('shader_cross_compile', { glsl_source: SIMPLE_SHADER, target: 'msl' });
    const spv = await call('shader_cross_compile', { glsl_source: SIMPLE_SHADER, target: 'spirv' });
    const spvasm = await call('shader_cross_compile', { glsl_source: SIMPLE_SHADER, target: 'spvasm' });
    const forbiddenRe = new RegExp('\\b' + ['d', 'sh'].join('') + '\\b|' + ['d', 'sh'].join('') + '[-_]', 'i');
    assert.ok(!forbiddenRe.test(hlsl.source_code));
    assert.ok(!forbiddenRe.test(msl.source_code));
    assert.ok(!forbiddenRe.test(spvasm.source_code));
    const buf = Buffer.from(spv.spirv_binary_base64, 'base64');
    assert.equal(buf.readUInt32LE(0), 0x07230203, 'SPIR-V magic must equal 0x07230203');
  });

  await run('W2C_S62_T4_proto_uniform_pollution_blocked', true, async () => {
    const protoShader = 'uniform float toString; out vec4 st_fragColor; void main() { st_fragColor = vec4(toString, 0.0, 0.0, 1.0); }';
    const res = await call('shader_semantic_evaluate', { glsl_source: protoShader, samples: [{ fragCoord: [0, 0, 0, 1], uniforms: {} }] });
    assert.equal(res.results[0].rgba[0], 0);
    await assert.rejects(() => call('shader_cross_compile', { glsl_path: '../../etc/passwd', target: 'hlsl' }), (e) => e instanceof SandboxError && e.code === 'E_SANDBOX_VIOLATION');
  });

  const passed = cases.filter((c) => c.passed).length;
  const failed = cases.filter((c) => !c.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-shader-cross-compiler', total: cases.length, passed, failed, dirty_data_cases: cases.filter((c) => c.dirty_data).length, cases }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
