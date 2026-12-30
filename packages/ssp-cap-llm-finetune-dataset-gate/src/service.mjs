/**
 * SSP Service Adapter for ssp-cap-llm-finetune-dataset-gate
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFinetuning } from './core/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('finetune_dataset_audit', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      if (!args || typeof args.dataset_path !== 'string') {
        throw new Error('Missing required string parameter: dataset_path');
      }
      const absFile = sandbox.resolve(args.dataset_path, { mustExist: true, allowRoot: true });
      if (fs.statSync(absFile).isDirectory()) {
        const files = fs.readdirSync(absFile).filter((f) => f.endsWith('.jsonl') || f.endsWith('.json'));
        return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(absFile), files };
      }
      const dsOpts = {};
      if (args.chars_per_token !== undefined) dsOpts.charsPerToken = args.chars_per_token;
      return runFinetuning({
        action: 'dataset',
        file: absFile,
        label: args.label || sandbox.toRelative(absFile),
        datasetOptions: dsOpts,
      });
    }),

    mkTool('finetune_cost_and_plan', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const action = args?.action === 'plan' ? 'plan' : 'cost';
      let absFile;
      if (args?.dataset_path) {
        absFile = sandbox.resolve(args.dataset_path, { mustExist: true, allowRoot: false });
      }
      return runFinetuning({
        action,
        ...(absFile ? { file: absFile } : {}),
        samples: args.samples,
        avgTokens: args.avg_tokens,
        epochs: args.epochs,
        pricing: args.pricing,
        baseModel: args.base_model,
        loraRank: args.lora_rank,
      });
    }),

    mkTool('finetune_eval_gate', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      return runFinetuning({
        action: 'gate',
        metric: args.metric || 'accuracy',
        before: args.before_score,
        after: args.after_score,
        n: args.eval_samples,
        minImprovementPct: args.min_improvement,
      });
    }),
  ];
}
