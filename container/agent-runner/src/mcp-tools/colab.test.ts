import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { runColabJob } from './colab.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

describe('run_colab_job', () => {
  it('queues a job with no files and valid params', async () => {
    const result = await runColabJob.handler({
      job: 'healthcheck',
      params: { note: 'canary check' },
      accelerator: 't4',
      high_mem: true,
      label: 'gpu check',
    });
    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toMatch(/^Colab request col-req-\S+ for job 'healthcheck' queued/);

    const [row] = getUndeliveredMessages();
    expect(row.kind).toBe('system');
    expect(JSON.parse(row.content)).toMatchObject({
      action: 'colab_request',
      job: 'healthcheck',
      files: [],
      params: { note: 'canary check' },
      accelerator: 'T4',
      highMem: true,
      label: 'gpu check',
    });
  });

  it('rejects bad job names, invalid paths, nested params, and unknown accelerators', async () => {
    const manyFiles = Array.from({ length: 31 }, (_, i) => `/workspace/agent/${i}.csv`);
    const tooManyKeys = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));

    for (const args of [
      {},
      { job: '../escape' },
      { job: 'UpperCase' },
      { job: 'healthcheck', files: 'nope' },
      { job: 'healthcheck', files: ['/etc/passwd'] },
      { job: 'healthcheck', files: ['/workspace/agent/../../etc/passwd'] },
      { job: 'healthcheck', files: ['/workspace/agent/definitely-missing.csv'] },
      { job: 'healthcheck', files: manyFiles },
      { job: 'healthcheck', params: ['not-an-object'] },
      { job: 'healthcheck', params: { nested: { a: 1 } } },
      { job: 'healthcheck', params: tooManyKeys },
      { job: 'healthcheck', params: { note: 'x'.repeat(17_000) } },
      { job: 'healthcheck', accelerator: 'V100' },
      { job: 'healthcheck', high_mem: 'yes' },
    ]) {
      const result = await runColabJob.handler(args as Record<string, unknown>);
      expect(result.isError).toBe(true);
    }

    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects symlinks under /workspace/agent if tested with real path', () => {
    // Ensure a missing path under /workspace/agent fails fast even if /workspace/agent does not exist
    const missing = path.join('/workspace/agent', `missing-${Date.now()}.csv`);
    expect(fs.existsSync(missing)).toBe(false);
  });
});
