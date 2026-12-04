/**
 * Colab broker configuration, read from `.env` on every request so an
 * operator can adjust caps, allowed accelerators, or disable the broker
 * without restarting the host.
 */
import crypto from 'crypto';
import os from 'os';
import path from 'path';

import { DATA_DIR, PROJECT_ROOT } from '../../config.js';
import { readEnvFile } from '../../env.js';

export const COLAB_ACCELERATORS = ['CPU', 'T4', 'L4', 'A100', 'H100'] as const;
export type ColabAccelerator = (typeof COLAB_ACCELERATORS)[number];

export interface ColabBrokerConfig {
  enabled: boolean;
  /** Runs google-colab-cli from a pinned package so nothing needs global install. */
  uvxBin: string;
  cliPackage: string;
  /** Optional direct binary override (used in tests or when `colab` is preinstalled). */
  colabBin?: string;
  /** Brad's host ADC file, copied into stateDir only when newer. */
  sourceAdcPath: string;
  /** Host-only allowlisted job directory, never mounted into containers. */
  jobsDir: string;
  /** Host-only state: usage ledger, request log, pending jobs, sessions.json, adc.json. */
  stateDir: string;
  sessionsFile: string;
  adcCopyPath: string;
  /** Per-request scratch workspace root under OS temp dir. */
  workRoot: string;
  /** Agent folders allowed to use the broker, or '*' for all. */
  groups: '*' | string[];
  allowedAccelerators: ColabAccelerator[];
  dailyRequests: number;
  groupDailyRequests: number;
  dailyUnits: number;
  monthlyUnits: number;
  minBalanceUnits: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxOutputFiles: number;
  maxOutputBytes: number;
  maxRuntimeSec: number;
  idleTimeoutSec: number;
  maxQueue: number;
}

const KEYS = [
  'COLAB_BROKER_ENABLED',
  'COLAB_BROKER_UVX_BIN',
  'COLAB_BROKER_CLI_PACKAGE',
  'COLAB_BROKER_COLAB_BIN',
  'COLAB_BROKER_SOURCE_ADC',
  'COLAB_BROKER_JOBS_DIR',
  'COLAB_BROKER_GROUPS',
  'COLAB_BROKER_ACCELERATORS',
  'COLAB_BROKER_DAILY_REQUESTS',
  'COLAB_BROKER_GROUP_DAILY_REQUESTS',
  'COLAB_BROKER_DAILY_UNITS',
  'COLAB_BROKER_MONTHLY_UNITS',
  'COLAB_BROKER_MIN_BALANCE_UNITS',
  'COLAB_BROKER_MAX_FILES',
  'COLAB_BROKER_MAX_FILE_BYTES',
  'COLAB_BROKER_MAX_TOTAL_BYTES',
  'COLAB_BROKER_MAX_OUTPUT_FILES',
  'COLAB_BROKER_MAX_OUTPUT_BYTES',
  'COLAB_BROKER_MAX_RUNTIME_SEC',
  'COLAB_BROKER_IDLE_TIMEOUT_SEC',
];

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function num(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseAccelerators(raw: string | undefined): ColabAccelerator[] {
  const input = (raw ?? 'CPU,T4,L4,A100').trim();
  if (!input) return ['CPU', 'T4', 'L4', 'A100'];
  const valid = new Set<string>(COLAB_ACCELERATORS);
  const out: ColabAccelerator[] = [];
  for (const part of input.split(',')) {
    const upper = part.trim().toUpperCase();
    if (valid.has(upper) && !out.includes(upper as ColabAccelerator)) {
      out.push(upper as ColabAccelerator);
    }
  }
  return out.length > 0 ? out : ['CPU'];
}

export function loadColabConfig(env: Record<string, string> = readEnvFile(KEYS)): ColabBrokerConfig {
  const stateDir = path.join(DATA_DIR, 'colab-broker');
  const groupsRaw = (env.COLAB_BROKER_GROUPS ?? '*').trim();
  const groups =
    groupsRaw === '' || groupsRaw === '*'
      ? ('*' as const)
      : groupsRaw
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean);

  const jobsRaw = env.COLAB_BROKER_JOBS_DIR?.trim();
  const colabBinRaw = env.COLAB_BROKER_COLAB_BIN?.trim();

  return {
    enabled: !/^(0|false|no|off)$/i.test((env.COLAB_BROKER_ENABLED ?? '').trim()),
    uvxBin: env.COLAB_BROKER_UVX_BIN?.trim() || '/opt/homebrew/bin/uvx',
    cliPackage: env.COLAB_BROKER_CLI_PACKAGE?.trim() || 'google-colab-cli==0.8.0',
    ...(colabBinRaw ? { colabBin: colabBinRaw } : {}),
    sourceAdcPath:
      env.COLAB_BROKER_SOURCE_ADC?.trim() ||
      path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json'),
    jobsDir: jobsRaw ? path.resolve(jobsRaw) : path.resolve(PROJECT_ROOT, 'colab-jobs'),
    stateDir,
    sessionsFile: path.join(stateDir, 'sessions.json'),
    adcCopyPath: path.join(stateDir, 'adc.json'),
    workRoot: path.join(
      os.tmpdir(),
      `nanoclaw-colab-broker-${crypto.createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 8)}`,
    ),
    groups,
    allowedAccelerators: parseAccelerators(env.COLAB_BROKER_ACCELERATORS),
    dailyRequests: int(env.COLAB_BROKER_DAILY_REQUESTS, 10, 0, 1_000),
    groupDailyRequests: int(env.COLAB_BROKER_GROUP_DAILY_REQUESTS, 5, 0, 1_000),
    dailyUnits: num(env.COLAB_BROKER_DAILY_UNITS, 25, 0, 10_000),
    monthlyUnits: num(env.COLAB_BROKER_MONTHLY_UNITS, 150, 0, 100_000),
    minBalanceUnits: num(env.COLAB_BROKER_MIN_BALANCE_UNITS, 20, 0, 10_000),
    maxFiles: int(env.COLAB_BROKER_MAX_FILES, 30, 0, 200),
    maxFileBytes: int(env.COLAB_BROKER_MAX_FILE_BYTES, 25 * 1024 * 1024, 1, 250 * 1024 * 1024),
    maxTotalBytes: int(env.COLAB_BROKER_MAX_TOTAL_BYTES, 50 * 1024 * 1024, 1, 500 * 1024 * 1024),
    maxOutputFiles: int(env.COLAB_BROKER_MAX_OUTPUT_FILES, 12, 1, 50),
    maxOutputBytes: int(env.COLAB_BROKER_MAX_OUTPUT_BYTES, 15 * 1024 * 1024, 1, 100 * 1024 * 1024),
    maxRuntimeSec: int(env.COLAB_BROKER_MAX_RUNTIME_SEC, 1800, 60, 4 * 3600),
    idleTimeoutSec: int(env.COLAB_BROKER_IDLE_TIMEOUT_SEC, 300, 30, 3600),
    maxQueue: 6,
  };
}
