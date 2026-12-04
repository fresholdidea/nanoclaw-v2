import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  return { root: p.join(o.tmpdir(), `nanoclaw-test-colab-cli-${process.pid}`) };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: `${h.root}/data`, PROJECT_ROOT: h.root };
});

import {
  adcSecrets,
  ColabError,
  leaksSecret,
  parseExitSentinel,
  parseLsOutput,
  parseSessionsOutput,
  parseUsageOutput,
  prepareAdc,
  runColabJob,
  SESSION_PREFIX,
  sweepOrphanSessions,
} from './cli.js';
import { loadColabConfig } from './config.js';
import { loadJob } from './jobs.js';

let fakeBin = '';
let logFile = '';

function writeFakeColab(scriptBody: string): string {
  const bin = path.join(h.root, 'fake-colab');
  fs.writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return bin;
}

beforeEach(() => {
  fs.rmSync(h.root, { recursive: true, force: true });
  fs.mkdirSync(path.join(h.root, 'jobs', 'demo'), { recursive: true });
  fs.writeFileSync(
    path.join(h.root, 'jobs', 'demo', 'manifest.json'),
    JSON.stringify({
      name: 'demo',
      description: 'Demo job',
      entry: 'job.py',
      requirements: 'requirements.txt',
      defaultAccelerator: 'T4',
      allowedAccelerators: ['CPU', 'T4'],
      requiresFiles: false,
    }),
  );
  fs.writeFileSync(path.join(h.root, 'jobs', 'demo', 'job.py'), 'print("hello colab")\n');
  fs.writeFileSync(path.join(h.root, 'jobs', 'demo', 'requirements.txt'), 'numpy>=1.26\n');
  fs.writeFileSync(
    path.join(h.root, 'adc-src.json'),
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid-1234',
      client_secret: 'super-secret-client-value-99',
      refresh_token: '1//0gFakeRefreshTokenValueForTestingOnly123456',
    }),
  );
  logFile = path.join(h.root, 'cli.log');
  fakeBin = writeFakeColab(`
    echo "CMD:$*" >> "${logFile}"
    # Strip --auth adc --config <file>
    shift 4
    sub="$1"; shift
    case "$sub" in
      usage)
        if [ -f "${h.root}/after_new" ]; then
          echo "Current balance: 185.25 compute units"
        else
          echo "Current balance: 187.00 compute units"
        fi
        echo "Usage rate: 2.00/hr"
        echo "Active assignments: 0"
        ;;
      new)
        touch "${h.root}/after_new"
        echo "[colab] Session READY."
        ;;
      exec)
        if echo "$*" | grep -q "_runner_job\\.py"; then
          echo "executed ok"
          echo "__NCL_COLAB_EXIT__=0"
        else
          echo "__NCL_PREP_OK__"
        fi
        ;;
      upload|install)
        echo "[colab] ok"
        ;;
      ls)
        echo "summary.md"
        echo "plot.png"
        echo "subdir/"
        echo "../escape"
        ;;
      download)
        shift 2
        remote="$1"; local="$2"
        case "$remote" in
          *summary.md) printf "# Result\\n\\nGood lift\\n" > "$local" ;;
          *plot.png) printf "PNGDATA" > "$local" ;;
        esac
        ;;
      stop)
        echo "[colab] Session stopped."
        ;;
      sessions)
        echo "[${SESSION_PREFIX}orphan1] https://x | Hardware: T4 | Shape: STANDARD | Variant: GPU"
        echo "[brad-interactive] https://y | Hardware: A100 | Shape: HIGH_RAM | Variant: GPU"
        echo "[?] https://z | Hardware: CPU | Shape: STANDARD | Variant: DEFAULT"
        ;;
    esac
  `);
});

afterEach(() => {
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe('colab CLI parsers & ADC handling', () => {
  it('parses usage, sessions, and ls outputs safely', () => {
    expect(
      parseUsageOutput('Current balance: 199.50 compute units\nUsage rate: 2.00/hr\nActive assignments: 1\n'),
    ).toEqual({ balance: 199.5, rateHourly: 2.0, activeAssignments: 1 });

    expect(
      parseSessionsOutput(
        '[ncl-cb-123] https://e1 | Hardware: T4 | Shape: STANDARD | Variant: GPU\n[?] https://e2 | Hardware: CPU | Shape: STANDARD | Variant: DEFAULT\n',
      ),
    ).toEqual([
      { name: 'ncl-cb-123', endpoint: 'https://e1', hardware: 'T4' },
      { name: '?', endpoint: 'https://e2', hardware: 'CPU' },
    ]);

    expect(parseLsOutput('[colab] listing\n\nsummary.md\nsubdir/\n../bad\na/b\nchart.png\n')).toEqual([
      'summary.md',
      'chart.png',
    ]);

    expect(parseExitSentinel('line 1\n__NCL_COLAB_EXIT__=0\n')).toEqual({
      exitCode: 0,
      cleanStdout: 'line 1',
    });
    expect(parseExitSentinel('oops\n__NCL_COLAB_EXIT__=2\n')).toEqual({
      exitCode: 2,
      cleanStdout: 'oops',
    });
    expect(parseExitSentinel('Traceback\n')).toEqual({
      exitCode: null,
      cleanStdout: 'Traceback',
    });
  });

  it('copies ADC securely and detects leaked secret substrings', () => {
    const cfg = loadColabConfig({
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
    });
    prepareAdc(cfg);
    expect(fs.existsSync(cfg.adcCopyPath)).toBe(true);
    expect(fs.statSync(cfg.adcCopyPath).mode & 0o777).toBe(0o600);

    const secrets = adcSecrets(cfg);
    expect(secrets.length).toBeGreaterThanOrEqual(2);
    expect(leaksSecret('clean summary', secrets)).toBe(false);
    expect(leaksSecret('leaked 1//0gFakeRefreshTokenValueForTestingOnly123456 here', secrets)).toBe(true);
    expect(leaksSecret('leaked super-secret-client-value-99', secrets)).toBe(true);
  });
});

describe('runColabJob & sweepOrphanSessions', () => {
  it('runs the full lifecycle and computes balance delta', async () => {
    const workDir = path.join(h.root, 'work');
    fs.mkdirSync(path.join(workDir, 'in'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'in', '_params.json'), '{"job":"demo","params":{},"files":[]}');
    fs.writeFileSync(path.join(workDir, 'in', '01-data.csv'), 'a,b\n1,2\n');

    const cfg = loadColabConfig({
      COLAB_BROKER_COLAB_BIN: fakeBin,
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
      COLAB_BROKER_JOBS_DIR: path.join(h.root, 'jobs'),
    });
    const jobDef = loadJob(cfg.jobsDir, 'demo');

    const res = await runColabJob(cfg, {
      jobId: 'col-abc123',
      jobDef,
      accelerator: 'T4',
      highMem: true,
      workDir,
      stagedFiles: ['01-data.csv'],
    });

    expect(res.unitsUsed).toBe(1.75);
    expect(res.balanceBefore).toBe(187.0);
    expect(res.balanceAfter).toBe(185.25);
    expect(res.files.map((f) => f.name)).toEqual(['summary.md', 'plot.png']);
    expect(res.files[1].mimeType).toBe('image/png');
    expect(res.summaryMd).toContain('Good lift');
    expect(res.stdout).toBe('executed ok');

    const calls = fs.readFileSync(logFile, 'utf-8');
    expect(calls).toContain(
      `--auth adc --config ${cfg.sessionsFile} new -s ${SESSION_PREFIX}col-abc123 --gpu T4 --high-mem`,
    );
    expect(calls).toContain('upload -s ncl-cb-col-abc123');
    expect(calls).toContain('content/_job_entry.py');
    expect(calls).toContain('install -s ncl-cb-col-abc123 -r');
    expect(calls).toContain('stop -s ncl-cb-col-abc123');
  });

  it('always runs colab stop when exec fails', async () => {
    const workDir = path.join(h.root, 'work-fail');
    fs.mkdirSync(path.join(workDir, 'in'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'in', '_params.json'), '{}');

    const failingBin = writeFakeColab(`
      echo "CMD:$*" >> "${logFile}"
      shift 4
      sub="$1"; shift
      case "$sub" in
        usage) echo "Current balance: 150.00 compute units" ;;
        new) echo "READY" ;;
        exec)
          if echo "$*" | grep -q "_runner_job\\.py"; then
            echo "boom in kernel" >&2
            exit 1
          else
            echo "__NCL_PREP_OK__"
          fi
          ;;
        upload|install|stop) echo "ok" ;;
      esac
    `);
    const cfg = loadColabConfig({
      COLAB_BROKER_COLAB_BIN: failingBin,
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
      COLAB_BROKER_JOBS_DIR: path.join(h.root, 'jobs'),
    });

    await expect(
      runColabJob(cfg, {
        jobId: 'col-fail1',
        jobDef: loadJob(cfg.jobsDir, 'demo'),
        accelerator: 'CPU',
        highMem: false,
        workDir,
        stagedFiles: [],
      }),
    ).rejects.toThrow(/colab exec failed/);

    const calls = fs.readFileSync(logFile, 'utf-8');
    expect(calls).toContain('stop -s ncl-cb-col-fail1');
  });

  it('fails loudly and stops VM when colab exec exits 0 with non-zero kernel sentinel or missing sentinel', async () => {
    const workDir = path.join(h.root, 'work-sentinel');
    fs.mkdirSync(path.join(workDir, 'in'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'in', '_params.json'), '{}');

    const silentFailBin = writeFakeColab(`
      echo "CMD:$*" >> "${logFile}"
      shift 4
      sub="$1"; shift
      case "$sub" in
        usage) echo "Current balance: 150.00 compute units" ;;
        new) echo "READY" ;;
        exec)
          if echo "$*" | grep -q "_runner_job\\.py"; then
            echo "argparse error"
            echo "__NCL_COLAB_EXIT__=2"
            exit 0
          else
            echo "__NCL_PREP_OK__"
          fi
          ;;
        upload|install|stop) echo "ok" ;;
      esac
    `);
    const cfg = loadColabConfig({
      COLAB_BROKER_COLAB_BIN: silentFailBin,
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
      COLAB_BROKER_JOBS_DIR: path.join(h.root, 'jobs'),
    });

    await expect(
      runColabJob(cfg, {
        jobId: 'col-sent1',
        jobDef: loadJob(cfg.jobsDir, 'demo'),
        accelerator: 'CPU',
        highMem: false,
        workDir,
        stagedFiles: [],
      }),
    ).rejects.toThrow(/job exited 2/);

    const calls = fs.readFileSync(logFile, 'utf-8');
    expect(calls).toContain('stop -s ncl-cb-col-sent1');
  });

  it('refuses before allocating VM when balance is below safety floor', async () => {
    const lowBin = writeFakeColab(`
      echo "CMD:$*" >> "${logFile}"
      shift 4
      if [ "$1" = "usage" ]; then
        echo "Current balance: 12.00 compute units"
      fi
    `);
    const workDir = path.join(h.root, 'work-low');
    fs.mkdirSync(path.join(workDir, 'in'), { recursive: true });
    const cfg = loadColabConfig({
      COLAB_BROKER_COLAB_BIN: lowBin,
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
      COLAB_BROKER_JOBS_DIR: path.join(h.root, 'jobs'),
      COLAB_BROKER_MIN_BALANCE_UNITS: '20',
    });

    const caught = await runColabJob(cfg, {
      jobId: 'col-low',
      jobDef: loadJob(cfg.jobsDir, 'demo'),
      accelerator: 'CPU',
      highMem: false,
      workDir,
      stagedFiles: [],
    }).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(ColabError);
    expect((caught as ColabError).beforeVm).toBe(true);
    expect(fs.readFileSync(logFile, 'utf-8')).not.toContain(' new ');
  });

  it('sweeps only ncl-cb-* orphan sessions on startup', async () => {
    const cfg = loadColabConfig({
      COLAB_BROKER_COLAB_BIN: fakeBin,
      COLAB_BROKER_SOURCE_ADC: path.join(h.root, 'adc-src.json'),
    });
    await sweepOrphanSessions(cfg);
    const calls = fs.readFileSync(logFile, 'utf-8');
    expect(calls).toContain(`stop -s ${SESSION_PREFIX}orphan1`);
    expect(calls).not.toContain('brad-interactive');
  });
});
