/**
 * Subprocess wrapper around the official `google-colab-cli` (`uvx --from
 * google-colab-cli==0.8.0 colab ...` or `COLAB_BROKER_COLAB_BIN`).
 *
 * Security and lifecycle guarantees:
 *   - Runs with a scrubbed HOME (`data/colab-broker/home` / stateDir) and
 *     isolated `GOOGLE_APPLICATION_CREDENTIALS` (`adc.json`) plus
 *     `PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring`, never reading
 *     container mounts or user keyring/shell secrets.
 *   - Always passes `--auth adc --config <sessionsFile>` before the subcommand.
 *   - Every child runs in its own process group (`detached: true`) and is
 *     killed as `-pid` on timeout or shutdown.
 *   - `colab stop -s <sessionName>` always runs in `finally` with its own
 *     45s timeout and no caller AbortSignal so timed-out or interrupted jobs
 *     never leave an idle billing runtime behind.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { isSafeAttachmentName } from '../../attachment-safety.js';
import { log } from '../../log.js';
import { BrokerError, ensurePrivateDir } from '../gemini-broker/paths.js';
import type { ColabAccelerator, ColabBrokerConfig } from './config.js';
import type { JobDefinition } from './jobs.js';
import { estimateUnits } from './ledger.js';

export const SESSION_PREFIX = 'ncl-cb-';

export class ColabError extends BrokerError {
  constructor(
    message: string,
    readonly beforeVm = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface UsageInfo {
  balance: number;
  rateHourly: number;
  activeAssignments: number;
}

export interface SessionInfo {
  name: string;
  endpoint: string;
  hardware: string;
}

export interface DownloadedOutputFile {
  name: string;
  localPath: string;
  mimeType: string;
  size: number;
}

export interface ColabRunResult {
  sessionName: string;
  files: DownloadedOutputFile[];
  skippedOutputs: string[];
  summaryMd: string | null;
  stdout: string;
  stderr: string;
  durationSec: number;
  unitsUsed: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
}

export interface RunColabJobOptions {
  jobId: string;
  jobDef: JobDefinition;
  accelerator: ColabAccelerator;
  highMem: boolean;
  workDir: string;
  stagedFiles: string[];
  signal?: AbortSignal;
}

interface ExecOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

const AUTH_HINT =
  /(DefaultCredentialsError|RefreshError|invalid_grant|unauthori[sz]ed|insufficient authentication scopes|401|403|login|credential|colaboratory)/i;
const ALLOC_REFUSED_HINT = /(412|400|allocation refused|precondition failed|not entitled|no .* quota|capacity)/i;

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

export function mimeTypeFor(fileName: string): string {
  return MIME_BY_EXT[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

export function notSignedIn(): string {
  return (
    'the host has no Colab Application Default Credentials; Brad needs to run once on the Mac: ' +
    '`gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/colaboratory`'
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function tail(text: string, max = 500): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

/**
 * Copy the host's ADC JSON into `data/colab-broker/adc.json` when newer so
 * `google-colab-cli --auth adc` uses an isolated, private credential copy.
 */
export function prepareAdc(cfg: ColabBrokerConfig): void {
  ensurePrivateDir(cfg.stateDir);
  const srcStat = fs.statSync(cfg.sourceAdcPath, { throwIfNoEntry: false });
  if (!srcStat || !srcStat.isFile()) {
    throw new ColabError(notSignedIn(), true);
  }
  const dstStat = fs.statSync(cfg.adcCopyPath, { throwIfNoEntry: false });
  if (!dstStat || srcStat.mtimeMs > dstStat.mtimeMs) {
    fs.copyFileSync(cfg.sourceAdcPath, cfg.adcCopyPath);
    fs.chmodSync(cfg.adcCopyPath, 0o600);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(cfg.adcCopyPath, 'utf-8')) as Record<string, unknown>;
  } catch (err) {
    throw new ColabError('the host ADC file is not valid JSON', true, { cause: err });
  }
  if (parsed.type !== 'authorized_user' && parsed.type !== 'service_account') {
    throw new ColabError(`unsupported ADC credential type '${String(parsed.type ?? 'unknown')}'`, true);
  }
}

/** Extract refresh_token and client_secret strings (>=12 chars) from ADC files. */
export function adcSecrets(cfg: ColabBrokerConfig): string[] {
  const out = new Set<string>();
  for (const file of [cfg.sourceAdcPath, cfg.adcCopyPath]) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      // eslint-disable-next-line no-catch-all/no-catch-all -- missing or invalid ADC contributes no secret strings
    } catch {
      continue;
    }
    for (const key of ['refresh_token', 'client_secret', 'private_key']) {
      const val = parsed[key];
      if (typeof val === 'string' && val.length >= 12) out.add(val);
    }
  }
  return [...out];
}

/** True if `text` contains any secret or a 24-character stretch of one. */
export function leaksSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((s) => {
    if (s.length < 12) return false;
    if (s.length < 24) return text.includes(s);
    for (let i = 0; i + 24 <= s.length; i += 12) {
      if (text.includes(s.slice(i, i + 24))) return true;
    }
    return text.includes(s.slice(-24));
  });
}

/** Parse `colab usage` stdout into balance, hourly rate, and active session count. */
export function parseUsageOutput(stdout: string): UsageInfo | null {
  const balMatch = stdout.match(/Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s*compute units/i);
  if (!balMatch) return null;
  const rateMatch = stdout.match(/Usage rate:\s*([0-9]+(?:\.[0-9]+)?)\s*\/hr/i);
  const countMatch = stdout.match(/Active assignments:\s*([0-9]+)/i);
  return {
    balance: Number.parseFloat(balMatch[1]),
    rateHourly: rateMatch ? Number.parseFloat(rateMatch[1]) : 0,
    activeAssignments: countMatch ? Number.parseInt(countMatch[1], 10) : 0,
  };
}

/** Parse `colab sessions` stdout lines: `[name] endpoint | Hardware: X | ...`. */
export function parseSessionsOutput(stdout: string): SessionInfo[] {
  const out: SessionInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[colab]')) continue;
    const match = line.match(/^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s*([^|]+)/i);
    if (!match) continue;
    out.push({
      name: match[1].trim(),
      endpoint: match[2].trim(),
      hardware: match[3].trim(),
    });
  }
  return out;
}

/** Parse `colab ls` output into safe regular filenames, ignoring directories and banners. */
export function parseLsOutput(stdout: string): string[] {
  const out: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[colab]') || line.endsWith('/')) continue;
    if (!isSafeAttachmentName(line)) continue;
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

const EXIT_SENTINEL_RE = /^__NCL_COLAB_EXIT__=(\d+)\r?$/gm;

/** Extract `__NCL_COLAB_EXIT__=<code>` from job stdout and strip sentinel lines. */
export function parseExitSentinel(stdout: string): { exitCode: number | null; cleanStdout: string } {
  let exitCode: number | null = null;
  for (const match of stdout.matchAll(EXIT_SENTINEL_RE)) {
    exitCode = Number.parseInt(match[1], 10);
  }
  const cleanStdout = stdout
    .split(/\r?\n/)
    .filter((line) => !/^__NCL_COLAB_EXIT__=\d+$/.test(line.trim()))
    .join('\n')
    .trim();
  return { exitCode, cleanStdout };
}

function buildCliCommand(cfg: ColabBrokerConfig, subArgs: string[]): { bin: string; args: string[] } {
  const globalArgs = ['--auth', 'adc', '--config', cfg.sessionsFile, ...subArgs];
  if (cfg.colabBin) {
    return { bin: cfg.colabBin, args: globalArgs };
  }
  return {
    bin: cfg.uvxBin,
    args: ['--from', cfg.cliPackage, 'colab', ...globalArgs],
  };
}

function spawnColab(
  cfg: ColabBrokerConfig,
  subArgs: string[],
  opts: {
    cwd: string;
    timeoutSec: number;
    stdin?: string;
    signal?: AbortSignal;
  },
): Promise<ExecOutput> {
  const { bin, args } = buildCliCommand(cfg, subArgs);
  const env: Record<string, string> = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: cfg.stateDir,
    GOOGLE_APPLICATION_CREDENTIALS: cfg.adcCopyPath,
    PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
    NO_COLOR: '1',
    TERM: 'dumb',
    LANG: 'en_US.UTF-8',
    TMPDIR: os.tmpdir(),
  };

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: [opts.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    let stopReason: string | null = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
        // eslint-disable-next-line no-catch-all/no-catch-all -- process group may already have exited
      } catch {
        child.kill(sig);
      }
    };

    const stop = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        giveUpTimer = setTimeout(() => finish(() => reject(new ColabError(reason, false))), 5_000);
      }, 5_000);
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardStop);
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const hardStop = setTimeout(
      () => stop(`Colab CLI did not finish within ${opts.timeoutSec}s`),
      Math.max(1, opts.timeoutSec) * 1000,
    );

    const onAbort = () => stop('the host shut down while the Colab job was running');
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });

    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.end(opts.stdin, 'utf8');
    }

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish(() =>
        reject(
          new ColabError(
            code === 'ENOENT'
              ? `Colab CLI binary is missing at ${bin} on the host`
              : `Colab CLI failed to start (${code ?? err.message})`,
            true,
            { cause: err },
          ),
        ),
      );
    });

    child.on('close', (code) => {
      finish(() => {
        if (stopReason) return reject(new ColabError(stopReason, false));
        resolve({ code, stdout, stderr });
      });
    });
  });
}

async function stopSessionBestEffort(cfg: ColabBrokerConfig, sessionName: string, cwd: string): Promise<void> {
  try {
    const res = await spawnColab(cfg, ['stop', '-s', sessionName], { cwd, timeoutSec: 45 });
    if (res.code !== 0) {
      log.warn('Colab stop returned non-zero', {
        sessionName,
        code: res.code,
        detail: tail(`${res.stderr}\n${res.stdout}`, 250),
      });
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- cleanup must never mask the real run error
  } catch (err) {
    log.warn('Colab stop failed during cleanup', { sessionName, err });
  }
}

/** Stop any leftover `ncl-cb-*` Colab runtimes from an earlier host run. */
export async function sweepOrphanSessions(cfg: ColabBrokerConfig): Promise<void> {
  if (!fs.existsSync(cfg.sourceAdcPath)) return;
  const binPath = cfg.colabBin ?? cfg.uvxBin;
  if (!fs.existsSync(binPath)) return;
  try {
    prepareAdc(cfg);
    const res = await spawnColab(cfg, ['sessions'], { cwd: cfg.stateDir, timeoutSec: 15 });
    if (res.code !== 0) return;
    const orphans = parseSessionsOutput(res.stdout).filter((s) => s.name.startsWith(SESSION_PREFIX));
    for (const orphan of orphans) {
      log.info('Stopping orphan Colab broker session', { sessionName: orphan.name, hardware: orphan.hardware });
      await stopSessionBestEffort(cfg, orphan.name, cfg.stateDir);
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- startup sweep must never block host startup
  } catch (err) {
    log.warn('Colab broker orphan session sweep failed', { err });
  }
}

function hasInstallablePackages(requirementsPath: string): boolean {
  const lines = fs.readFileSync(requirementsPath, 'utf-8').split(/\r?\n/);
  return lines.some((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith('#');
  });
}

function remainingSec(deadlineMs: number): number {
  return Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
}

function checkDeadline(deadlineMs: number): void {
  if (Date.now() >= deadlineMs) {
    throw new ColabError('the Colab job exceeded its maximum runtime limit', false);
  }
}

function formatFailure(step: string, res: ExecOutput): string {
  const detail = tail(`${res.stderr}\n${res.stdout}`) || `exit code ${res.code}`;
  if (AUTH_HINT.test(detail)) {
    return `${notSignedIn()} (${step}: ${detail})`;
  }
  return `${step} failed (${detail})`;
}

/** Run one allowlisted Colab job end-to-end and always tear down its VM. */
export async function runColabJob(cfg: ColabBrokerConfig, opts: RunColabJobOptions): Promise<ColabRunResult> {
  prepareAdc(cfg);

  const startedAt = Date.now();
  const maxRuntimeSec = opts.jobDef.maxRuntimeSec
    ? Math.min(cfg.maxRuntimeSec, opts.jobDef.maxRuntimeSec)
    : cfg.maxRuntimeSec;
  const idleTimeoutSec = opts.jobDef.idleTimeoutSec
    ? Math.min(cfg.idleTimeoutSec, opts.jobDef.idleTimeoutSec)
    : cfg.idleTimeoutSec;
  const deadlineMs = startedAt + maxRuntimeSec * 1000;

  // 1. Pre-flight balance check (before allocating any VM).
  const preUsage = await spawnColab(cfg, ['usage'], {
    cwd: opts.workDir,
    timeoutSec: Math.min(60, remainingSec(deadlineMs)),
    signal: opts.signal,
  });
  if (preUsage.code !== 0) {
    throw new ColabError(formatFailure('colab usage', preUsage), true);
  }
  const beforeInfo = parseUsageOutput(preUsage.stdout);
  if (beforeInfo && beforeInfo.balance < cfg.minBalanceUnits) {
    throw new ColabError(
      `Colab compute balance (${beforeInfo.balance.toFixed(2)} units) is below the safety floor (${cfg.minBalanceUnits} units)`,
      true,
    );
  }

  const suffix = opts.jobId.replace(/[^a-zA-Z0-9-]/g, '').slice(-16) || 'job';
  const sessionName = `${SESSION_PREFIX}${suffix}`;
  const outDir = path.join(opts.workDir, 'out');
  ensurePrivateDir(outDir);

  let vmAttempted = false;
  let execStdout = '';
  let execStderr = '';
  const downloaded: DownloadedOutputFile[] = [];
  const skippedOutputs: string[] = [];

  try {
    checkDeadline(deadlineMs);
    const newArgs = ['new', '-s', sessionName];
    if (opts.accelerator !== 'CPU') {
      newArgs.push('--gpu', opts.accelerator);
    }
    if (opts.highMem) {
      newArgs.push('--high-mem');
    }

    vmAttempted = true;
    const created = await spawnColab(cfg, newArgs, {
      cwd: opts.workDir,
      timeoutSec: Math.min(180, remainingSec(deadlineMs)),
      signal: opts.signal,
    });
    if (created.code !== 0) {
      const detail = `${created.stderr}\n${created.stdout}`;
      const definitelyNoVm = AUTH_HINT.test(detail) || ALLOC_REFUSED_HINT.test(detail);
      throw new ColabError(formatFailure('colab new', created), definitelyNoVm);
    }

    // 2. Prepare /content/in and /content/out.
    checkDeadline(deadlineMs);
    const prep = await spawnColab(cfg, ['exec', '-s', sessionName, '--timeout', '60'], {
      cwd: opts.workDir,
      timeoutSec: Math.min(90, remainingSec(deadlineMs)),
      stdin:
        "import os; os.makedirs('/content/in', exist_ok=True); os.makedirs('/content/out', exist_ok=True); print('__NCL_PREP_OK__', flush=True)\n",
      signal: opts.signal,
    });
    if (prep.code !== 0 || !prep.stdout.includes('__NCL_PREP_OK__')) {
      throw new ColabError(formatFailure('colab exec (prepare dirs)', prep), false);
    }

    // 3. Upload _params.json, staged files, and the allowlisted entry script.
    const toUpload = ['_params.json', ...opts.stagedFiles.filter((f) => f !== '_params.json')];
    for (const fileName of toUpload) {
      checkDeadline(deadlineMs);
      const localPath = path.join(opts.workDir, 'in', fileName);
      const up = await spawnColab(cfg, ['upload', '-s', sessionName, localPath, `content/in/${fileName}`], {
        cwd: opts.workDir,
        timeoutSec: Math.min(300, remainingSec(deadlineMs)),
        signal: opts.signal,
      });
      if (up.code !== 0) {
        throw new ColabError(formatFailure(`colab upload (${fileName})`, up), false);
      }
    }
    checkDeadline(deadlineMs);
    const upEntry = await spawnColab(
      cfg,
      ['upload', '-s', sessionName, opts.jobDef.entryPath, 'content/_job_entry.py'],
      {
        cwd: opts.workDir,
        timeoutSec: Math.min(180, remainingSec(deadlineMs)),
        signal: opts.signal,
      },
    );
    if (upEntry.code !== 0) {
      throw new ColabError(formatFailure('colab upload (entry script)', upEntry), false);
    }

    // 4. Install job requirements if present.
    if (opts.jobDef.requirementsPath && hasInstallablePackages(opts.jobDef.requirementsPath)) {
      checkDeadline(deadlineMs);
      const inst = await spawnColab(cfg, ['install', '-s', sessionName, '-r', opts.jobDef.requirementsPath], {
        cwd: opts.workDir,
        timeoutSec: Math.min(600, remainingSec(deadlineMs)),
        signal: opts.signal,
      });
      if (inst.code !== 0) {
        throw new ColabError(formatFailure('colab install', inst), false);
      }
    }

    // 5. Execute the allowlisted entry script in a clean Python subprocess so
    // ipykernel's own `-f kernel.json` argv never leaks into argparse and real
    // non-zero exit codes / tracebacks are always surfaced back to the host.
    checkDeadline(deadlineMs);
    const runnerPath = path.join(opts.workDir, '_runner_job.py');
    fs.writeFileSync(
      runnerPath,
      [
        'import subprocess, sys',
        'proc = subprocess.Popen(',
        '    [sys.executable, "-u", "/content/_job_entry.py"],',
        '    stdout=subprocess.PIPE,',
        '    stderr=subprocess.STDOUT,',
        '    text=True,',
        '    bufsize=1,',
        ')',
        'assert proc.stdout is not None',
        'for line in proc.stdout:',
        '    sys.stdout.write(line)',
        '    sys.stdout.flush()',
        'rc = proc.wait()',
        'print(f"__NCL_COLAB_EXIT__={rc}", flush=True)',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const execRes = await spawnColab(
      cfg,
      [
        'exec',
        '-s',
        sessionName,
        '--timeout',
        String(idleTimeoutSec),
        '--env',
        'COLAB_JOB_IN=/content/in',
        '--env',
        'COLAB_JOB_OUT=/content/out',
        '--env',
        'COLAB_JOB_PARAMS=/content/in/_params.json',
        '-f',
        runnerPath,
      ],
      {
        cwd: opts.workDir,
        timeoutSec: remainingSec(deadlineMs),
        signal: opts.signal,
      },
    );
    const { exitCode, cleanStdout } = parseExitSentinel(execRes.stdout);
    execStdout = cleanStdout;
    execStderr = execRes.stderr;
    if (execRes.code !== 0 || exitCode === null || exitCode !== 0) {
      const exitDetail = exitCode !== null && exitCode !== 0 ? `job exited ${exitCode}` : 'job exit sentinel missing';
      const combined = [execRes.stderr, cleanStdout].filter(Boolean).join('\n') || exitDetail;
      throw new ColabError(
        formatFailure('colab exec', {
          code: execRes.code,
          stdout: '',
          stderr: `${exitDetail}: ${combined}`,
        }),
        false,
      );
    }

    // 6. List and download /content/out/* outputs (summary.md first).
    checkDeadline(deadlineMs);
    const lsRes = await spawnColab(cfg, ['ls', '-s', sessionName, 'content/out'], {
      cwd: opts.workDir,
      timeoutSec: Math.min(60, remainingSec(deadlineMs)),
      signal: opts.signal,
    });
    if (lsRes.code !== 0) {
      throw new ColabError(formatFailure('colab ls', lsRes), false);
    }

    const remoteFiles = parseLsOutput(lsRes.stdout).sort((a, b) => {
      if (a === 'summary.md') return -1;
      if (b === 'summary.md') return 1;
      return a.localeCompare(b);
    });

    let totalOutBytes = 0;
    for (const name of remoteFiles) {
      if (downloaded.length >= cfg.maxOutputFiles) {
        skippedOutputs.push(`${name} (maxOutputFiles=${cfg.maxOutputFiles})`);
        continue;
      }
      checkDeadline(deadlineMs);
      const localPath = path.join(outDir, name);
      const dlRes = await spawnColab(cfg, ['download', '-s', sessionName, `content/out/${name}`, localPath], {
        cwd: opts.workDir,
        timeoutSec: Math.min(180, remainingSec(deadlineMs)),
        signal: opts.signal,
      });
      if (dlRes.code !== 0) {
        throw new ColabError(formatFailure(`colab download (${name})`, dlRes), false);
      }
      const st = fs.lstatSync(localPath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        throw new ColabError(`downloaded output '${name}' is not a regular file`, false);
      }
      if (totalOutBytes + st.size > cfg.maxOutputBytes) {
        fs.rmSync(localPath, { force: true });
        skippedOutputs.push(`${name} (exceeds maxOutputBytes)`);
        continue;
      }
      totalOutBytes += st.size;
      downloaded.push({
        name,
        localPath,
        mimeType: mimeTypeFor(name),
        size: st.size,
      });
    }
  } finally {
    if (vmAttempted) {
      await stopSessionBestEffort(cfg, sessionName, opts.workDir);
    }
  }

  const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  let afterInfo: UsageInfo | null = null;
  if (!opts.signal?.aborted) {
    try {
      const postUsage = await spawnColab(cfg, ['usage'], { cwd: opts.workDir, timeoutSec: 30 });
      if (postUsage.code === 0) afterInfo = parseUsageOutput(postUsage.stdout);
      // eslint-disable-next-line no-catch-all/no-catch-all -- post-flight usage read is best-effort
    } catch {
      /* fall back to estimateUnits */
    }
  }

  const unitsUsed =
    beforeInfo && afterInfo
      ? Math.max(0, round2(beforeInfo.balance - afterInfo.balance))
      : estimateUnits(opts.accelerator, durationSec);

  const summaryEntry = downloaded.find((f) => f.name === 'summary.md');
  const summaryMd = summaryEntry ? fs.readFileSync(summaryEntry.localPath, 'utf-8') : null;

  return {
    sessionName,
    files: downloaded,
    skippedOutputs,
    summaryMd,
    stdout: execStdout,
    stderr: execStderr,
    durationSec,
    unitsUsed,
    balanceBefore: beforeInfo ? beforeInfo.balance : null,
    balanceAfter: afterInfo ? afterInfo.balance : null,
  };
}
