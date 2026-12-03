import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  return { root: p.join(o.tmpdir(), `nanoclaw-test-colab-ledger-${process.pid}`) };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: `${h.root}/data`, PROJECT_ROOT: h.root };
});

import { loadColabConfig } from './config.js';
import { estimateUnits, readUsage, refundRun, reserveRun, settleRun } from './ledger.js';

beforeEach(() => {
  fs.rmSync(h.root, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe('colab-broker ledger', () => {
  it('computes conservative compute unit estimates', () => {
    expect(estimateUnits('CPU', 60)).toBe(0.1);
    expect(estimateUnits('T4', 60)).toBe(0.5);
    expect(estimateUnits('T4', 1800)).toBe(1.0);
    expect(estimateUnits('A100', 1800)).toBe(7.5);
  });

  it('tracks daily and monthly caps, settles, refunds, and rolls over correctly', () => {
    const cfg = loadColabConfig({
      COLAB_BROKER_DAILY_REQUESTS: '3',
      COLAB_BROKER_GROUP_DAILY_REQUESTS: '2',
      COLAB_BROKER_DAILY_UNITS: '5',
      COLAB_BROKER_MONTHLY_UNITS: '8',
    });

    expect(reserveRun(cfg, 'ag-1', 2.5, '2026-12-03', '2026-12')).toEqual({ ok: true });
    expect(reserveRun(cfg, 'ag-1', 2.5, '2026-12-03', '2026-12')).toEqual({ ok: true });
    // Group daily request cap hit
    expect(reserveRun(cfg, 'ag-1', 0.5, '2026-12-03', '2026-12')).toMatchObject({ ok: false });
    // Daily unit cap hit for another group
    expect(reserveRun(cfg, 'ag-2', 1.0, '2026-12-03', '2026-12')).toMatchObject({ ok: false });

    // Settle first run down from 2.5 to 1.0 -> frees 1.5 daily & monthly units
    settleRun(cfg, 'ag-1', 2.5, 1.0, '2026-12-03', '2026-12');
    // Refund second run -> frees 2.5 units and 1 request
    refundRun(cfg, 'ag-1', 2.5, '2026-12-03', '2026-12');

    expect(readUsage(cfg, '2026-12-03', '2026-12')).toEqual({
      day: '2026-12-03',
      month: '2026-12',
      dayRequests: 1,
      dayUnits: 1.0,
      monthUnits: 1.0,
      groups: { 'ag-1': { dayRequests: 1, dayUnits: 1.0 } },
    });

    // Day rollover keeps monthUnits, resets daily counters
    expect(reserveRun(cfg, 'ag-2', 4.0, '2026-12-04', '2026-12')).toEqual({ ok: true });
    expect(readUsage(cfg, '2026-12-04', '2026-12')).toEqual({
      day: '2026-12-04',
      month: '2026-12',
      dayRequests: 1,
      dayUnits: 4.0,
      monthUnits: 5.0,
      groups: { 'ag-2': { dayRequests: 1, dayUnits: 4.0 } },
    });

    // Monthly cap check across days
    expect(reserveRun(cfg, 'ag-2', 4.0, '2026-12-04', '2026-12')).toMatchObject({ ok: false });

    // Month rollover resets monthUnits
    expect(reserveRun(cfg, 'ag-2', 4.0, '2027-01-01', '2027-01')).toEqual({ ok: true });
    expect(readUsage(cfg, '2027-01-01', '2027-01').monthUnits).toBe(4.0);
  });

  it('refuses runs when usage.json is corrupt', () => {
    const cfg = loadColabConfig({});
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.stateDir, 'usage.json'), '{not-json');
    expect(reserveRun(cfg, 'ag-1', 0.5, '2026-12-03', '2026-12')).toMatchObject({ ok: false });
  });
});
