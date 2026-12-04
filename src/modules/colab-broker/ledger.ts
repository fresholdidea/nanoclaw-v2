/**
 * Daily and monthly budget ledger for the Colab broker, keyed by install-timezone
 * date (`YYYY-MM-DD`) and month (`YYYY-MM`).
 *
 * A reservation holds a job's estimated compute units before the VM starts so
 * queued requests cannot jointly exceed daily or monthly caps. When the job
 * finishes, `settleRun` replaces the estimate with the actual delta (or
 * estimated runtime cost), and `refundRun` restores the reservation if the run
 * failed before allocating a VM.
 */
import fs from 'fs';
import path from 'path';

import type { ColabAccelerator, ColabBrokerConfig } from './config.js';

export interface GroupUsage {
  dayRequests: number;
  dayUnits: number;
}

export interface UsageLedger {
  day: string;
  month: string;
  dayRequests: number;
  dayUnits: number;
  monthUnits: number;
  groups: Record<string, GroupUsage>;
  /** Set (never persisted) when usage.json exists but cannot be parsed. */
  corrupt?: true;
}

const HOURLY_RATES: Record<ColabAccelerator, number> = {
  CPU: 0.2,
  T4: 2.0,
  L4: 5.0,
  A100: 15.0,
  H100: 25.0,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function dayKey(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function monthKey(now: Date, timeZone: string): string {
  return dayKey(now, timeZone).slice(0, 7);
}

/** Conservative compute-unit estimate for reserving or fallback accounting. */
export function estimateUnits(accelerator: ColabAccelerator, runtimeSec: number): number {
  const minUnits = accelerator === 'CPU' ? 0.1 : 0.5;
  const raw = HOURLY_RATES[accelerator] * (Math.max(1, runtimeSec) / 3600);
  return round2(Math.max(minUnits, raw));
}

function usagePath(cfg: ColabBrokerConfig): string {
  return path.join(cfg.stateDir, 'usage.json');
}

type Stored = { kind: 'missing' } | { kind: 'corrupt' } | { kind: 'ok'; usage: UsageLedger };

function readStored(cfg: ColabBrokerConfig): Stored {
  let raw: string;
  try {
    raw = fs.readFileSync(usagePath(cfg), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  let parsed: Partial<UsageLedger>;
  try {
    parsed = JSON.parse(raw) as Partial<UsageLedger>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- any parse failure means a corrupt ledger
  } catch {
    return { kind: 'corrupt' };
  }
  if (typeof parsed.day !== 'string' || typeof parsed.month !== 'string') return { kind: 'corrupt' };
  return {
    kind: 'ok',
    usage: {
      day: parsed.day,
      month: parsed.month,
      dayRequests: Number(parsed.dayRequests) || 0,
      dayUnits: Number(parsed.dayUnits) || 0,
      monthUnits: Number(parsed.monthUnits) || 0,
      groups: parsed.groups && typeof parsed.groups === 'object' ? parsed.groups : {},
    },
  };
}

/**
 * Current usage snapshot for `(day, month)`, rolling daily counters across days
 * and monthly counters across months without discarding same-month history.
 */
export function readUsage(cfg: ColabBrokerConfig, day: string, month: string): UsageLedger {
  const fresh: UsageLedger = { day, month, dayRequests: 0, dayUnits: 0, monthUnits: 0, groups: {} };
  const stored = readStored(cfg);
  if (stored.kind === 'corrupt') return { ...fresh, corrupt: true };
  if (stored.kind === 'missing') return fresh;
  if (stored.usage.month !== month) return fresh;
  if (stored.usage.day !== day) {
    return { ...fresh, monthUnits: stored.usage.monthUnits };
  }
  return stored.usage;
}

function writeUsage(cfg: ColabBrokerConfig, usage: UsageLedger): void {
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const target = usagePath(cfg);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(usage, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function groupOf(usage: UsageLedger, agentGroupId: string): GroupUsage {
  const group = usage.groups[agentGroupId] ?? { dayRequests: 0, dayUnits: 0 };
  usage.groups[agentGroupId] = group;
  return group;
}

export type ReserveResult = { ok: true } | { ok: false; reason: string };

/**
 * Count one request and hold its estimated units against daily and monthly caps,
 * or refuse without mutating the ledger.
 */
export function reserveRun(
  cfg: ColabBrokerConfig,
  agentGroupId: string,
  estimatedUnits: number,
  day: string,
  month: string,
): ReserveResult {
  const usage = readUsage(cfg, day, month);
  if (usage.corrupt) {
    return { ok: false, reason: 'the Colab usage ledger on the host is unreadable; the operator needs to repair it' };
  }
  const group = usage.groups[agentGroupId] ?? { dayRequests: 0, dayUnits: 0 };
  if (usage.dayRequests >= cfg.dailyRequests) {
    return { ok: false, reason: `the install-wide daily cap of ${cfg.dailyRequests} Colab jobs is used up` };
  }
  if (group.dayRequests >= cfg.groupDailyRequests) {
    return { ok: false, reason: `this agent's daily cap of ${cfg.groupDailyRequests} Colab jobs is used up` };
  }
  if (round2(usage.dayUnits + estimatedUnits) > cfg.dailyUnits) {
    return {
      ok: false,
      reason: `today's Colab unit budget (${cfg.dailyUnits}, counting queued jobs) would be exceeded`,
    };
  }
  if (round2(usage.monthUnits + estimatedUnits) > cfg.monthlyUnits) {
    return {
      ok: false,
      reason: `this month's Colab unit cap (${cfg.monthlyUnits}, counting queued jobs) would be exceeded`,
    };
  }
  usage.dayRequests += 1;
  usage.dayUnits = round2(usage.dayUnits + estimatedUnits);
  usage.monthUnits = round2(usage.monthUnits + estimatedUnits);
  usage.groups[agentGroupId] = {
    dayRequests: group.dayRequests + 1,
    dayUnits: round2(group.dayUnits + estimatedUnits),
  };
  writeUsage(cfg, usage);
  return { ok: true };
}

/** Replace a reservation's estimate with the observed unit cost. */
export function settleRun(
  cfg: ColabBrokerConfig,
  agentGroupId: string,
  reservedUnits: number,
  actualUnits: number,
  day: string,
  month: string,
): void {
  const stored = readStored(cfg);
  if (stored.kind !== 'ok') return;
  const usage = stored.usage;
  let dirty = false;
  if (usage.month === month) {
    usage.monthUnits = round2(Math.max(0, usage.monthUnits - reservedUnits + actualUnits));
    dirty = true;
  }
  if (usage.day === day) {
    const group = groupOf(usage, agentGroupId);
    usage.dayUnits = round2(Math.max(0, usage.dayUnits - reservedUnits + actualUnits));
    group.dayUnits = round2(Math.max(0, group.dayUnits - reservedUnits + actualUnits));
    dirty = true;
  }
  if (dirty) writeUsage(cfg, usage);
}

/** Refund a reservation when the job failed before allocating a Colab VM. */
export function refundRun(
  cfg: ColabBrokerConfig,
  agentGroupId: string,
  reservedUnits: number,
  day: string,
  month: string,
): void {
  const stored = readStored(cfg);
  if (stored.kind !== 'ok') return;
  const usage = stored.usage;
  let dirty = false;
  if (usage.month === month) {
    usage.monthUnits = round2(Math.max(0, usage.monthUnits - reservedUnits));
    dirty = true;
  }
  if (usage.day === day) {
    const group = groupOf(usage, agentGroupId);
    usage.dayRequests = Math.max(0, usage.dayRequests - 1);
    usage.dayUnits = round2(Math.max(0, usage.dayUnits - reservedUnits));
    group.dayRequests = Math.max(0, group.dayRequests - 1);
    group.dayUnits = round2(Math.max(0, group.dayUnits - reservedUnits));
    dirty = true;
  }
  if (dirty) writeUsage(cfg, usage);
}

export interface RequestLogEntry {
  id: string;
  at: string;
  agentGroupId: string;
  folder: string;
  job: string;
  accelerator: ColabAccelerator;
  files: number;
  inputBytes: number;
  outputFiles?: number;
  outcome: 'ok' | 'failed' | 'refused' | 'interrupted' | 'withheld';
  reason?: string;
  unitsUsed?: number;
  durationSec?: number;
}

/** Append-only metadata log (no params or file contents). */
export function appendRequestLog(cfg: ColabBrokerConfig, entry: RequestLogEntry): void {
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(cfg.stateDir, 'requests.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
}
