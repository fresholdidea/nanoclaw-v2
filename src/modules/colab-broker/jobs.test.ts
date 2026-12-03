import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BrokerError } from '../gemini-broker/paths.js';
import { loadColabConfig } from './config.js';
import { listJobNames, listJobs, loadJob, resolveAccelerator, validateJobParams } from './jobs.js';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-colab-jobs-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJob(name: string, manifest: Record<string, unknown>, entryCode = 'print("ok")\n', reqs?: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const entry = typeof manifest.entry === 'string' ? manifest.entry : 'job.py';
  fs.writeFileSync(path.join(dir, entry), entryCode);
  if (reqs !== undefined && typeof manifest.requirements === 'string') {
    fs.writeFileSync(path.join(dir, manifest.requirements), reqs);
  }
  return dir;
}

describe('colab jobs registry', () => {
  it('lists valid jobs and skips non-job folders like tests', () => {
    writeJob('alpha', {
      name: 'alpha',
      description: 'Alpha job',
      entry: 'job.py',
      defaultAccelerator: 'CPU',
      allowedAccelerators: ['CPU', 'T4'],
      requiresFiles: false,
    });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'test_all.py'), '');

    expect(listJobNames(root)).toEqual(['alpha']);
    const loaded = listJobs(root);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].entryPath).toBe(path.join(fs.realpathSync(root), 'alpha', 'job.py'));
    expect(loaded[0].requirementsPath).toBeNull();
  });

  it('rejects invalid job names, missing jobs, name mismatch, and symlink escapes', () => {
    expect(() => loadJob(root, '../etc')).toThrow(BrokerError);
    expect(() => loadJob(root, 'missing')).toThrow(/unknown Colab job/);

    const badDir = writeJob('bad-name', {
      name: 'other-name',
      description: 'Mismatch',
      entry: 'job.py',
      defaultAccelerator: 'CPU',
      allowedAccelerators: ['CPU'],
      requiresFiles: false,
    });
    expect(() => loadJob(root, 'bad-name')).toThrow(/mismatch/);
    fs.rmSync(badDir, { recursive: true, force: true });

    const outside = path.join(root, 'outside.py');
    fs.writeFileSync(outside, 'print("escaped")\n');
    const symDir = path.join(root, 'sym-job');
    fs.mkdirSync(symDir, { recursive: true });
    fs.writeFileSync(
      path.join(symDir, 'manifest.json'),
      JSON.stringify({
        name: 'sym-job',
        description: 'Symlink entry',
        entry: 'job.py',
        defaultAccelerator: 'CPU',
        allowedAccelerators: ['CPU'],
        requiresFiles: false,
      }),
    );
    fs.symlinkSync(outside, path.join(symDir, 'job.py'));
    expect(() => loadJob(root, 'sym-job')).toThrow(/symlink/);
  });

  it('validates parameters, applies defaults, and blocks secret-shaped values', () => {
    writeJob('ci', {
      name: 'ci',
      description: 'Causal impact',
      entry: 'job.py',
      defaultAccelerator: 'CPU',
      allowedAccelerators: ['CPU', 'T4'],
      requiresFiles: true,
      params: {
        event_date: { type: 'string', required: true, pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        draws: { type: 'integer', default: 500, min: 100, max: 2000 },
        controls: { type: 'string[]', maxItems: 5 },
        mode: { type: 'string', default: 'auto', enum: ['auto', 'fast'] },
        dry_run: { type: 'boolean', default: false },
      },
    });
    const def = loadJob(root, 'ci');

    expect(validateJobParams(def, { event_date: '2026-10-02', controls: ['clicks'] })).toEqual({
      event_date: '2026-10-02',
      draws: 500,
      controls: ['clicks'],
      mode: 'auto',
      dry_run: false,
    });

    expect(() => validateJobParams(def, {})).toThrow(/missing required parameter 'event_date'/);
    expect(() => validateJobParams(def, { event_date: '2026-10-02', extra: 1 })).toThrow(/unknown parameter 'extra'/);
    expect(() => validateJobParams(def, { event_date: 'bad-date' })).toThrow(/format/);
    expect(() => validateJobParams(def, { event_date: '2026-10-02', draws: 12.5 })).toThrow(/integer/);
    expect(() => validateJobParams(def, { event_date: '2026-10-02', draws: 50 })).toThrow(/>= 100/);
    expect(() => validateJobParams(def, { event_date: '2026-10-02', mode: 'turbo' })).toThrow(/must be one of/);
    expect(() =>
      validateJobParams(def, { event_date: '2026-10-02', controls: ['sk-proj-abcdefghijklmnopqrstuvwxyz123456'] }),
    ).toThrow(/never sends credentials/);
  });

  it('enforces both job and host accelerator allowlists', () => {
    writeJob('gpu-job', {
      name: 'gpu-job',
      description: 'GPU job',
      entry: 'job.py',
      defaultAccelerator: 'T4',
      allowedAccelerators: ['CPU', 'T4', 'L4'],
      requiresFiles: false,
    });
    const def = loadJob(root, 'gpu-job');
    const cfg = loadColabConfig({ COLAB_BROKER_ACCELERATORS: 'CPU,T4' });

    expect(resolveAccelerator(def, cfg, undefined)).toBe('T4');
    expect(resolveAccelerator(def, cfg, 'cpu')).toBe('CPU');
    expect(() => resolveAccelerator(def, cfg, 'A100')).toThrow(/job 'gpu-job' does not allow/);
    expect(() => resolveAccelerator(def, cfg, 'L4')).toThrow(/host policy disables/);
  });

  it('loads all built-in repo colab-jobs cleanly', () => {
    const repoJobsDir = path.resolve(process.cwd(), 'colab-jobs');
    const jobs = listJobs(repoJobsDir);
    expect(jobs.map((j) => j.name)).toEqual(['causal-impact', 'creative-cluster', 'healthcheck']);

    const ci = jobs.find((j) => j.name === 'causal-impact')!;
    expect(validateJobParams(ci, { event_date: '2026-10-02' })).toMatchObject({
      event_date: '2026-10-02',
      kpi_col: 'conversions',
      bootstrap_draws: 500,
    });
  });
});
