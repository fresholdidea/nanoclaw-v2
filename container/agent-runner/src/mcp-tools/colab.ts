/**
 * run_colab_job: queue an allowlisted heavy analytics or GPU job on Google Colab
 * through the host's broker.
 *
 * Fire-and-forget, like ask_gemini and transcribe_media: the tool writes a
 * `colab_request` system row to outbound.db and returns at once. The host
 * validates the job manifest, params, staged files, and compute-unit caps,
 * runs the job via google-colab-cli under Brad's host credentials, tears down
 * the runtime, and delivers the report and output artifacts back into
 * `/workspace/inbox/` with a wake message.
 */
import fs from 'fs';

import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const MAX_FILES = 30;
const MAX_PARAM_KEYS = 32;
const MAX_PARAM_BYTES = 16_384;
const MAX_ARRAY_ITEMS = 50;
const JOB_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ALLOWED_ROOTS = ['/workspace/agent/', '/workspace/inbox/', '/workspace/extra/'];
const ACCELERATORS = ['CPU', 'T4', 'L4', 'A100', 'H100'] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

function checkFile(p: string): string | null {
  if (!ALLOWED_ROOTS.some((root) => p.startsWith(root))) {
    return `${p} must be under /workspace/agent, /workspace/inbox or /workspace/extra`;
  }
  if (p.split('/').some((s, i) => i > 0 && (s === '' || s === '.' || s === '..'))) {
    return `${p} must be an absolute, normalized path`;
  }
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return `${p} does not exist`;
  if (st.isSymbolicLink()) return `${p} is a symlink; pass the real path`;
  if (!st.isFile()) return `${p} is not a regular file`;
  return null;
}

function validateParams(raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'params must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > MAX_PARAM_KEYS) {
    return { ok: false, error: `params must have at most ${MAX_PARAM_KEYS} keys` };
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return { ok: false, error: `param '${k}' must be a finite number` };
      continue;
    }
    if (Array.isArray(v) && v.length <= MAX_ARRAY_ITEMS && v.every((x) => typeof x === 'string')) {
      continue;
    }
    return {
      ok: false,
      error: `param '${k}' must be a string, number, boolean, or string[] (max ${MAX_ARRAY_ITEMS} items)`,
    };
  }
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > MAX_PARAM_BYTES) {
    return { ok: false, error: `params must be at most ${MAX_PARAM_BYTES} bytes` };
  }
  return { ok: true, value: obj };
}

export const runColabJob: McpToolDefinition = {
  tool: {
    name: 'run_colab_job',
    description:
      'Run an allowlisted heavy Python or GPU analytics job on Google Colab via the host broker. Use this for workloads that exceed local container resources: causal impact / response-curve modeling, multimodal ad-creative clustering, or GPU environment checks. Do not use it for routine API pulls or small SQLite rollups. ' +
      'Asynchronous: returns a request id at once, and the report plus output files (CSVs, PNG charts, summary.md) arrive later (usually 1-10 minutes) as a separate message from colab-broker with files attached under /workspace/inbox/. Do not wait or poll; finish what you can, or end your turn. In a scheduled task the answer arrives in a later turn that is not a task run, so finish the work there with tools (write the file, send the message). ' +
      'Pass absolute paths you can already read under /workspace/agent, /workspace/inbox or /workspace/extra (max 30 files). Symlinks and credential files are refused, never pass secrets in params, and daily/monthly compute-unit caps apply.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        job: {
          type: 'string',
          description: 'Allowlisted host job name (e.g., "healthcheck", "causal-impact", "creative-cluster").',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute paths of input data or image files to stage into /content/in/.',
        },
        params: {
          type: 'object',
          description: 'Flat job parameters matching the job manifest (strings, numbers, booleans, or string[]).',
        },
        accelerator: {
          type: 'string',
          enum: [...ACCELERATORS],
          description: 'Optional Colab hardware override (CPU, T4, L4, A100, H100). Defaults to the job default.',
        },
        high_mem: {
          type: 'boolean',
          description: 'Optional high-RAM machine shape request where supported.',
        },
        label: {
          type: 'string',
          description: 'Short label to recognize the result by (optional).',
        },
      },
      required: ['job'],
    },
  },
  async handler(args) {
    const job = typeof args.job === 'string' ? args.job.trim() : '';
    if (!JOB_NAME_RE.test(job)) {
      return err('job must match ^[a-z0-9][a-z0-9_-]{0,47}$');
    }

    const files = args.files ?? [];
    if (!Array.isArray(files) || !files.every((f) => typeof f === 'string')) {
      return err('files must be an array of absolute paths');
    }
    const unique = [...new Set(files as string[])];
    if (unique.length > MAX_FILES) {
      return err(`at most ${MAX_FILES} files per request`);
    }
    for (const f of unique) {
      const problem = checkFile(f);
      if (problem) return err(problem);
    }

    const paramsResult = validateParams(args.params);
    if (!paramsResult.ok) return err(paramsResult.error);

    let accelerator: (typeof ACCELERATORS)[number] | undefined;
    if (args.accelerator !== undefined && args.accelerator !== null && args.accelerator !== '') {
      if (typeof args.accelerator !== 'string') return err('accelerator must be a string');
      const upper = args.accelerator.trim().toUpperCase();
      if (!ACCELERATORS.includes(upper as (typeof ACCELERATORS)[number])) {
        return err(`accelerator must be one of ${ACCELERATORS.join(', ')}`);
      }
      accelerator = upper as (typeof ACCELERATORS)[number];
    }

    if (args.high_mem !== undefined && typeof args.high_mem !== 'boolean') {
      return err('high_mem must be a boolean');
    }
    const highMem = Boolean(args.high_mem);
    const label = typeof args.label === 'string' ? args.label.slice(0, 80) : '';

    const requestId = `col-req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'colab_request',
        requestId,
        job,
        files: unique,
        params: paramsResult.value,
        ...(accelerator ? { accelerator } : {}),
        highMem,
        label,
      }),
    });

    const what = unique.length === 0 ? 'no input files' : unique.length === 1 ? '1 file' : `${unique.length} files`;
    return ok(
      `Colab request ${requestId} for job '${job}' queued with ${what}. The report and output files arrive later as a separate message from colab-broker under /workspace/inbox/. Do not wait or poll: finish what you can now, or end your turn. If the host refuses the request, that message says why.`,
    );
  },
};

registerTools([runColabJob]);
