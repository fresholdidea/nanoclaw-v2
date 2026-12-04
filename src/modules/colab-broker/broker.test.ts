import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../types.js';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  return {
    root: p.join(o.tmpdir(), `nanoclaw-test-colab-broker-${process.pid}`),
    env: {} as Record<string, string>,
    extras: [] as Array<{ hostPath: string; containerPath: string; readonly: boolean }>,
  };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return {
    ...actual,
    DATA_DIR: `${h.root}/data`,
    GROUPS_DIR: `${h.root}/groups`,
    PROJECT_ROOT: h.root,
    TIMEZONE: 'America/New_York',
  };
});
vi.mock('../../env.js', () => ({ readEnvFile: () => ({ ...h.env }) }));
vi.mock('../../session-manager.js', () => ({
  sessionDir: (ag: string, s: string) => `${h.root}/sessions/${ag}/${s}`,
  writeSessionMessage: vi.fn(async () => {}),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));
vi.mock('../../db/sessions.js', async () => {
  const actual = await vi.importActual<typeof import('../../db/sessions.js')>('../../db/sessions.js');
  return { ...actual, getSession: vi.fn(async (id: string) => ({ id, agent_group_id: 'ag-1' })) };
});
vi.mock('../mount-security/index.js', () => ({ validateAdditionalMounts: () => h.extras }));

import { closeDb, createAgentGroup, ensureContainerConfig, initTestDb, runMigrations } from '../../db/index.js';
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { writeSessionMessage } from '../../session-manager.js';
import {
  type ColabJob,
  drainColabBrokerForTests,
  handleColabRequest,
  resetColabBrokerForTests,
  startColabBroker,
} from './broker.js';
import { loadColabConfig } from './config.js';

const session = { id: 'sess-1', agent_group_id: 'ag-1' } as Session;
const groupDir = () => path.join(h.root, 'groups', 'paid-media');

interface SentMessage {
  text: string;
  attachments?: Array<{ name: string; type: string; mimeType: string; size: number; data: string }>;
}

function sent(): SentMessage[] {
  return vi.mocked(writeSessionMessage).mock.calls.map((c) => JSON.parse((c[2] as { content: string }).content));
}

function fakeColab(body: string): string {
  const bin = path.join(h.root, 'fake-colab');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  h.env.COLAB_BROKER_COLAB_BIN = bin;
  return bin;
}

const DEFAULT_SCRIPT = `
  echo "CALL:$*" >> "${h.root}/calls.log"
  shift 4
  sub="$1"; shift
  case "$sub" in
    usage)
      if [ -f "${h.root}/ran_new" ]; then
        echo "Current balance: 196.50 compute units"
      else
        echo "Current balance: 198.00 compute units"
      fi
      ;;
    new)
      touch "${h.root}/ran_new"
      echo "READY"
      ;;
    exec)
      if echo "$*" | grep -q "_runner_job\\.py"; then
        echo "executed"
        echo "__NCL_COLAB_EXIT__=0"
      else
        echo "__NCL_PREP_OK__"
      fi
      ;;
    upload|install|stop)
      echo "executed"
      ;;
    sessions)
      echo "[ncl-cb-old] https://x | Hardware: T4 | Shape: STANDARD | Variant: GPU"
      ;;
    ls)
      echo "summary.md"
      echo "chart.png"
      echo "results.csv"
      ;;
    download)
      shift 2
      remote="$1"; local="$2"
      case "$remote" in
        *summary.md) printf '%s\n' '# Run Summary' '' 'Code: \`alert(1)\` and <% evil %>' > "$local" ;;
        *chart.png) printf "PNG_BYTES" > "$local" ;;
        *results.csv) printf "metric,value\\nlift,0.25\\n" > "$local" ;;
      esac
      ;;
  esac
`;

beforeEach(async () => {
  fs.rmSync(h.root, { recursive: true, force: true });
  fs.mkdirSync(groupDir(), { recursive: true });
  fs.writeFileSync(path.join(groupDir(), 'export.csv'), 'date,conversions\n2026-10-01,10\n');
  fs.mkdirSync(path.join(h.root, 'colab-jobs', 'test-job'), { recursive: true });
  fs.writeFileSync(
    path.join(h.root, 'colab-jobs', 'test-job', 'manifest.json'),
    JSON.stringify({
      name: 'test-job',
      description: 'Test job',
      entry: 'job.py',
      defaultAccelerator: 'T4',
      allowedAccelerators: ['CPU', 'T4'],
      requiresFiles: true,
      params: {
        client: { type: 'string', required: true },
      },
    }),
  );
  fs.writeFileSync(path.join(h.root, 'colab-jobs', 'test-job', 'job.py'), 'print("ok")\n');
  fs.writeFileSync(
    path.join(h.root, 'adc.json'),
    JSON.stringify({
      type: 'authorized_user',
      refresh_token: '1//0gSuperSecretRefreshTokenForColabTests123456',
      client_secret: 'secret-client-value-abcde',
    }),
  );

  for (const k of Object.keys(h.env)) delete h.env[k];
  h.env.COLAB_BROKER_SOURCE_ADC = path.join(h.root, 'adc.json');
  h.extras = [];
  fakeColab(DEFAULT_SCRIPT);

  vi.mocked(writeSessionMessage).mockClear();
  vi.mocked(requestWake).mockClear();
  vi.mocked(getSession).mockImplementation(async (id: string) => ({ id, agent_group_id: 'ag-1' }) as never);
  resetColabBrokerForTests();

  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Paid Media',
    folder: 'paid-media',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-1');
});

afterEach(async () => {
  await drainColabBrokerForTests();
  await closeDb();
  fs.rmSync(loadColabConfig().workRoot, { recursive: true, force: true });
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe('handleColabRequest', () => {
  it('stages inputs, runs job, defuses markdown, attaches artifacts, settles usage, and cleans up', async () => {
    await handleColabRequest(
      {
        action: 'colab_request',
        requestId: 'req-1',
        job: 'test-job',
        files: ['/workspace/agent/export.csv'],
        params: { client: 'Cache' },
        label: 'Cache check',
      },
      session,
    );
    await drainColabBrokerForTests();

    const [msg] = sent();
    expect(msg.text).toMatch(
      /^Colab job test-job \(req-1 "Cache check", T4, \d+s, 1\.50 units, balance 196\.50\) finished/,
    );
    expect(msg.text).toContain('│ # Run Summary');
    expect(msg.text).toContain('ˋalert(1)ˋ');
    expect(msg.text).not.toContain('`alert(1)`');
    expect(msg.text).not.toContain('<%');

    const names = msg.attachments!.map((a) => a.name);
    expect(names).toEqual([
      expect.stringMatching(/^colab-col-.*-report\.md$/),
      'summary.md',
      'chart.png',
      'results.csv',
    ]);
    expect(msg.attachments![2].type).toBe('image');
    expect(msg.attachments![2].mimeType).toBe('image/png');
    const summaryAtt = Buffer.from(msg.attachments![1].data, 'base64').toString('utf-8');
    expect(summaryAtt).toContain('ˋalert(1)ˋ');
    expect(requestWake).toHaveBeenCalledTimes(1);

    const cfg = loadColabConfig();
    expect(fs.readdirSync(path.join(cfg.stateDir, 'jobs'))).toEqual([]);
    expect(fs.readdirSync(cfg.workRoot)).toEqual([]);

    const usage = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'usage.json'), 'utf-8'));
    expect(usage).toMatchObject({ dayRequests: 1, dayUnits: 1.5, monthUnits: 1.5 });

    const logLine = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'requests.jsonl'), 'utf-8').trim());
    expect(logLine).toMatchObject({ outcome: 'ok', job: 'test-job', files: 1, outputFiles: 3, unitsUsed: 1.5 });
    expect(JSON.stringify(logLine)).not.toContain('Cache');
  });

  it('refuses unknown jobs, outside paths, symlinks, and secrets without charging budget', async () => {
    fs.symlinkSync('/etc/hosts', path.join(groupDir(), 'link.csv'));
    fs.writeFileSync(path.join(groupDir(), 'cred.csv'), 'sk-proj-abcdefghijklmnopqrstuvwxyz123456');

    await handleColabRequest({ requestId: 'r1', job: 'missing-job', files: [] }, session);
    await handleColabRequest(
      { requestId: 'r2', job: 'test-job', files: ['/etc/passwd'], params: { client: 'X' } },
      session,
    );
    await handleColabRequest(
      { requestId: 'r3', job: 'test-job', files: ['/workspace/agent/link.csv'], params: { client: 'X' } },
      session,
    );
    await handleColabRequest(
      { requestId: 'r4', job: 'test-job', files: ['/workspace/agent/cred.csv'], params: { client: 'X' } },
      session,
    );
    await handleColabRequest(
      {
        requestId: 'r5',
        job: 'test-job',
        files: ['/workspace/agent/export.csv'],
        params: { client: 'ya29.a0AfH6SMCsecretTokenValueHere123456' },
      },
      session,
    );

    const msgs = sent().map((m) => m.text);
    expect(msgs[0]).toMatch(/unknown Colab job/);
    expect(msgs[1]).toMatch(/is outside/);
    expect(msgs[2]).toMatch(/symlink/);
    expect(msgs[3]).toMatch(/never sends credentials/);
    expect(msgs[4]).toMatch(/never sends credentials/);
    expect(fs.existsSync(path.join(loadColabConfig().stateDir, 'usage.json'))).toBe(false);
  });

  it('refunds reservation when pre-flight balance check fails', async () => {
    fakeColab(`
      shift 4
      if [ "$1" = "usage" ]; then
        echo "Current balance: 4.00 compute units"
      fi
    `);
    h.env.COLAB_BROKER_MIN_BALANCE_UNITS = '20';

    await handleColabRequest(
      { requestId: 'req-low', job: 'test-job', files: ['/workspace/agent/export.csv'], params: { client: 'Cache' } },
      session,
    );
    await drainColabBrokerForTests();

    expect(sent()[0].text).toMatch(/below the safety floor/);
    const usage = JSON.parse(fs.readFileSync(path.join(loadColabConfig().stateDir, 'usage.json'), 'utf-8'));
    expect(usage).toMatchObject({ dayRequests: 0, dayUnits: 0, monthUnits: 0 });
  });

  it('withholds outputs that leak ADC secret substrings', async () => {
    fakeColab(`
      shift 4
      sub="$1"; shift
      case "$sub" in
        usage) echo "Current balance: 190.00 compute units" ;;
        new|upload|install|stop) echo "ok" ;;
        exec)
          if echo "$*" | grep -q "_runner_job\\.py"; then
            echo "__NCL_COLAB_EXIT__=0"
          else
            echo "__NCL_PREP_OK__"
          fi
          ;;
        ls) echo "summary.md" ;;
        download) shift 2; printf "leak 1//0gSuperSecretRefreshTokenForColabTests123456\\n" > "$2" ;;
      esac
    `);

    await handleColabRequest(
      { requestId: 'req-leak', job: 'test-job', files: ['/workspace/agent/export.csv'], params: { client: 'Cache' } },
      session,
    );
    await drainColabBrokerForTests();

    const [msg] = sent();
    expect(msg.text).toMatch(/withheld because it contained part of the host Google credential/);
    expect(msg.attachments).toBeUndefined();
  });

  it('ignores duplicate requestId while queued or recently finished', async () => {
    await handleColabRequest(
      { requestId: 'dup-1', job: 'test-job', files: ['/workspace/agent/export.csv'], params: { client: 'Cache' } },
      session,
    );
    await handleColabRequest(
      { requestId: 'dup-1', job: 'test-job', files: ['/workspace/agent/export.csv'], params: { client: 'Cache' } },
      session,
    );
    await drainColabBrokerForTests();
    expect(sent()).toHaveLength(1);
  });

  it('sweeps orphan sessions and recovers surviving jobs on startup while refunding lost ones', async () => {
    const cfg = loadColabConfig();
    fs.mkdirSync(path.join(cfg.stateDir, 'jobs'), { recursive: true });

    const surviveWork = path.join(cfg.workRoot, 'col-survive');
    fs.mkdirSync(path.join(surviveWork, 'in'), { recursive: true });
    fs.writeFileSync(
      path.join(surviveWork, 'in', '_params.json'),
      '{"job":"test-job","params":{"client":"Cache"},"files":[]}',
    );

    const baseJob: Omit<ColabJob, 'id' | 'ref' | 'workDir'> = {
      agentGroupId: 'ag-1',
      sessionId: 'sess-1',
      folder: 'paid-media',
      job: 'test-job',
      params: { client: 'Cache' },
      accelerator: 'CPU',
      highMem: false,
      label: '',
      files: [],
      totalBytes: 0,
      estimate: 0.5,
      day: '2026-12-03',
      month: '2026-12',
      createdAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(cfg.stateDir, 'jobs', 'col-survive.json'),
      JSON.stringify({ ...baseJob, id: 'col-survive', ref: 'r-survive', workDir: surviveWork }),
    );
    fs.writeFileSync(
      path.join(cfg.stateDir, 'jobs', 'col-lost.json'),
      JSON.stringify({ ...baseJob, id: 'col-lost', ref: 'r-lost', workDir: path.join(cfg.workRoot, 'col-lost') }),
    );

    await startColabBroker();
    await drainColabBrokerForTests();

    const calls = fs.readFileSync(path.join(h.root, 'calls.log'), 'utf-8');
    expect(calls).toContain('stop -s ncl-cb-old');

    const msgs = sent().map((m) => m.text);
    expect(msgs.some((t) => t.includes('r-lost') && t.includes('lost when the host restarted'))).toBe(true);
    expect(msgs.some((t) => t.includes('r-survive') && t.includes('finished'))).toBe(true);
  });
});
