/**
 * Host-owned allowlisted Colab job loader, parameter validator, and
 * accelerator policy resolver.
 *
 * Containers never supply executable code — they request a named job from
 * `colab-jobs/<name>/`, which holds a manifest.json, Python entry file, and
 * optional pinned requirements file. All files are verified to be regular,
 * non-symlink files contained inside the job directory.
 */
import fs from 'fs';
import path from 'path';

import { BrokerError, secretInContent } from '../gemini-broker/paths.js';
import { COLAB_ACCELERATORS, type ColabAccelerator, type ColabBrokerConfig } from './config.js';

export const JOB_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export type ParamType = 'string' | 'number' | 'integer' | 'boolean' | 'string[]';

export interface ParamSpec {
  type: ParamType;
  required?: boolean;
  default?: string | number | boolean | string[];
  description?: string;
  enum?: readonly (string | number)[];
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  maxItems?: number;
}

export interface JobManifest {
  name: string;
  description: string;
  entry: string;
  requirements?: string;
  defaultAccelerator: ColabAccelerator;
  allowedAccelerators: ColabAccelerator[];
  requiresFiles: boolean;
  maxFiles?: number;
  maxRuntimeSec?: number;
  idleTimeoutSec?: number;
  params?: Record<string, ParamSpec>;
}

export interface JobDefinition extends JobManifest {
  dir: string;
  entryPath: string;
  requirementsPath: string | null;
}

const VALID_ACCEL = new Set<string>(COLAB_ACCELERATORS);
const VALID_PARAM_TYPES = new Set<string>(['string', 'number', 'integer', 'boolean', 'string[]']);

function ensureInsideReal(rootReal: string, relPath: string, label: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new BrokerError(`${label} path ${JSON.stringify(relPath)} is invalid`);
  }
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new BrokerError(`${label} path ${JSON.stringify(relPath)} must stay inside the job directory`);
  }
  let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) throw new BrokerError(`${label} file '${relPath}' is missing`);
    if (st.isSymbolicLink()) {
      throw new BrokerError(`${label} path '${relPath}' cannot traverse a symlink`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new BrokerError(`${label} path '${relPath}' is not a directory`);
    }
    if (i === parts.length - 1 && !st.isFile()) {
      throw new BrokerError(`${label} path '${relPath}' is not a regular file`);
    }
  }
  const real = fs.realpathSync(cur);
  if (!real.startsWith(rootReal + path.sep)) {
    throw new BrokerError(`${label} file '${relPath}' resolves outside the job directory`);
  }
  return real;
}

function validateManifest(raw: unknown, expectedName: string): JobManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BrokerError(`job '${expectedName}' has an invalid manifest.json`);
  }
  const m = raw as Record<string, unknown>;
  if (m.name !== expectedName) {
    throw new BrokerError(`job '${expectedName}' manifest name mismatch`);
  }
  if (typeof m.description !== 'string' || !m.description.trim()) {
    throw new BrokerError(`job '${expectedName}' manifest must have a description`);
  }
  const entry = typeof m.entry === 'string' && m.entry.trim() ? m.entry.trim() : 'job.py';
  const requirements = typeof m.requirements === 'string' && m.requirements.trim() ? m.requirements.trim() : undefined;

  const defaultAccelRaw = typeof m.defaultAccelerator === 'string' ? m.defaultAccelerator.toUpperCase() : 'CPU';
  if (!VALID_ACCEL.has(defaultAccelRaw)) {
    throw new BrokerError(`job '${expectedName}' has unsupported defaultAccelerator '${defaultAccelRaw}'`);
  }
  const allowedRaw = Array.isArray(m.allowedAccelerators) ? m.allowedAccelerators : [defaultAccelRaw];
  const allowedAccelerators: ColabAccelerator[] = [];
  for (const a of allowedRaw) {
    const upper = typeof a === 'string' ? a.toUpperCase() : '';
    if (!VALID_ACCEL.has(upper)) {
      throw new BrokerError(`job '${expectedName}' has unsupported accelerator '${String(a)}'`);
    }
    if (!allowedAccelerators.includes(upper as ColabAccelerator)) {
      allowedAccelerators.push(upper as ColabAccelerator);
    }
  }
  const defaultAccelerator = defaultAccelRaw as ColabAccelerator;
  if (!allowedAccelerators.includes(defaultAccelerator)) {
    throw new BrokerError(`job '${expectedName}' defaultAccelerator must appear in allowedAccelerators`);
  }

  let params: Record<string, ParamSpec> | undefined;
  if (m.params !== undefined) {
    if (!m.params || typeof m.params !== 'object' || Array.isArray(m.params)) {
      throw new BrokerError(`job '${expectedName}' manifest params must be an object`);
    }
    params = {};
    for (const [key, specRaw] of Object.entries(m.params as Record<string, unknown>)) {
      if (!specRaw || typeof specRaw !== 'object' || Array.isArray(specRaw)) {
        throw new BrokerError(`job '${expectedName}' param '${key}' spec must be an object`);
      }
      const spec = specRaw as Record<string, unknown>;
      if (typeof spec.type !== 'string' || !VALID_PARAM_TYPES.has(spec.type)) {
        throw new BrokerError(`job '${expectedName}' param '${key}' has invalid type '${String(spec.type)}'`);
      }
      params[key] = spec as unknown as ParamSpec;
    }
  }

  return {
    name: expectedName,
    description: m.description.trim(),
    entry,
    ...(requirements ? { requirements } : {}),
    defaultAccelerator,
    allowedAccelerators,
    requiresFiles: Boolean(m.requiresFiles),
    ...(typeof m.maxFiles === 'number' ? { maxFiles: m.maxFiles } : {}),
    ...(typeof m.maxRuntimeSec === 'number' ? { maxRuntimeSec: m.maxRuntimeSec } : {}),
    ...(typeof m.idleTimeoutSec === 'number' ? { idleTimeoutSec: m.idleTimeoutSec } : {}),
    ...(params ? { params } : {}),
  };
}

/** List valid allowlisted job names under `jobsDir`. */
export function listJobNames(jobsDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!JOB_NAME_RE.test(entry.name)) continue;
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(jobsDir, entry.name, 'manifest.json');
    if (fs.existsSync(manifestPath)) names.push(entry.name);
  }
  return names.sort();
}

/** List all valid allowlisted job definitions under `jobsDir`. */
export function listJobs(jobsDir: string): JobDefinition[] {
  const out: JobDefinition[] = [];
  for (const name of listJobNames(jobsDir)) {
    out.push(loadJob(jobsDir, name));
  }
  return out;
}

/** Load and validate one allowlisted job from `jobsDir/<name>`. */
export function loadJob(jobsDir: string, name: string): JobDefinition {
  if (typeof name !== 'string' || !JOB_NAME_RE.test(name)) {
    throw new BrokerError(`invalid job name ${JSON.stringify(name)}`);
  }
  const available = listJobNames(jobsDir);
  if (!fs.existsSync(jobsDir)) {
    throw new BrokerError(`jobs directory '${jobsDir}' does not exist`);
  }
  const jobsReal = fs.realpathSync(jobsDir);
  const jobDir = path.join(jobsDir, name);
  const dirStat = fs.lstatSync(jobDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    const hint = available.length > 0 ? `available: ${available.join(', ')}` : 'no jobs installed';
    throw new BrokerError(`unknown Colab job '${name}' (${hint})`);
  }
  const jobReal = fs.realpathSync(jobDir);
  if (!jobReal.startsWith(jobsReal + path.sep)) {
    throw new BrokerError(`job '${name}' escapes jobs directory`);
  }

  const manifestPath = ensureInsideReal(jobReal, 'manifest.json', 'manifest');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    throw new BrokerError(`job '${name}' manifest.json is not valid JSON`, { cause: err });
  }

  const manifest = validateManifest(raw, name);
  const entryPath = ensureInsideReal(jobReal, manifest.entry, 'entry');
  const requirementsPath = manifest.requirements
    ? ensureInsideReal(jobReal, manifest.requirements, 'requirements')
    : null;

  return {
    ...manifest,
    dir: jobReal,
    entryPath,
    requirementsPath,
  };
}

function assertNoSecret(key: string, val: string): void {
  const secret = secretInContent(Buffer.from(val, 'utf8'));
  if (secret) {
    throw new BrokerError(`param '${key}' appears to contain ${secret}; the broker never sends credentials to Colab`);
  }
}

function validateString(key: string, val: unknown, spec: ParamSpec): string {
  if (typeof val !== 'string') throw new BrokerError(`param '${key}' must be a string`);
  const maxLen = spec.maxLength ?? 500;
  if (val.length > maxLen) throw new BrokerError(`param '${key}' exceeds max length (${maxLen})`);
  if (spec.pattern) {
    const re = new RegExp(spec.pattern);
    if (!re.test(val)) throw new BrokerError(`param '${key}' does not match expected format`);
  }
  if (spec.enum && !spec.enum.includes(val)) {
    throw new BrokerError(`param '${key}' must be one of: ${spec.enum.join(', ')}`);
  }
  assertNoSecret(key, val);
  return val;
}

function validateNumber(key: string, val: unknown, spec: ParamSpec, integerOnly: boolean): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new BrokerError(`param '${key}' must be a finite number`);
  }
  if (integerOnly && !Number.isInteger(val)) {
    throw new BrokerError(`param '${key}' must be an integer`);
  }
  if (spec.min !== undefined && val < spec.min) {
    throw new BrokerError(`param '${key}' must be >= ${spec.min}`);
  }
  if (spec.max !== undefined && val > spec.max) {
    throw new BrokerError(`param '${key}' must be <= ${spec.max}`);
  }
  if (spec.enum && !spec.enum.includes(val)) {
    throw new BrokerError(`param '${key}' must be one of: ${spec.enum.join(', ')}`);
  }
  return val;
}

/** Validate and normalize caller-supplied params against `def.params`. */
export function validateJobParams(def: JobDefinition, rawParams: unknown): Record<string, unknown> {
  let obj: Record<string, unknown>;
  if (rawParams === undefined || rawParams === null) {
    obj = {};
  } else if (typeof rawParams === 'object' && !Array.isArray(rawParams)) {
    obj = rawParams as Record<string, unknown>;
  } else {
    throw new BrokerError('params must be a JSON object');
  }

  const schema = def.params ?? {};
  for (const key of Object.keys(obj)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      throw new BrokerError(`unknown parameter '${key}' for job '${def.name}'`);
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(schema)) {
    const val = obj[key];
    if (val === undefined || val === null) {
      if (spec.default !== undefined) {
        out[key] = Array.isArray(spec.default) ? [...spec.default] : spec.default;
      } else if (spec.required) {
        throw new BrokerError(`missing required parameter '${key}' for job '${def.name}'`);
      }
      continue;
    }

    switch (spec.type) {
      case 'string':
        out[key] = validateString(key, val, spec);
        break;
      case 'number':
        out[key] = validateNumber(key, val, spec, false);
        break;
      case 'integer':
        out[key] = validateNumber(key, val, spec, true);
        break;
      case 'boolean':
        if (typeof val !== 'boolean') throw new BrokerError(`param '${key}' must be a boolean`);
        out[key] = val;
        break;
      case 'string[]': {
        if (!Array.isArray(val) || !val.every((x) => typeof x === 'string')) {
          throw new BrokerError(`param '${key}' must be an array of strings`);
        }
        const maxItems = spec.maxItems ?? 50;
        if (val.length > maxItems) throw new BrokerError(`param '${key}' exceeds ${maxItems} items`);
        const maxLen = spec.maxLength ?? 200;
        for (const item of val) {
          if (item.length > maxLen) throw new BrokerError(`param '${key}' item exceeds max length (${maxLen})`);
          if (spec.pattern && !new RegExp(spec.pattern).test(item)) {
            throw new BrokerError(`param '${key}' item '${item}' does not match expected format`);
          }
          assertNoSecret(key, item);
        }
        out[key] = [...val];
        break;
      }
    }
  }

  return out;
}

/** Pick and validate the target accelerator against both job and host policies. */
export function resolveAccelerator(def: JobDefinition, cfg: ColabBrokerConfig, requested: unknown): ColabAccelerator {
  let acc: ColabAccelerator;
  if (requested === undefined || requested === null || requested === '') {
    acc = def.defaultAccelerator;
  } else if (typeof requested === 'string') {
    const upper = requested.trim().toUpperCase();
    if (!VALID_ACCEL.has(upper)) {
      throw new BrokerError(`unsupported accelerator '${requested}'; use one of ${COLAB_ACCELERATORS.join(', ')}`);
    }
    acc = upper as ColabAccelerator;
  } else {
    throw new BrokerError('accelerator must be a string');
  }

  if (!def.allowedAccelerators.includes(acc)) {
    throw new BrokerError(
      `job '${def.name}' does not allow accelerator '${acc}' (allowed: ${def.allowedAccelerators.join(', ')})`,
    );
  }
  if (!cfg.allowedAccelerators.includes(acc)) {
    throw new BrokerError(`host policy disables accelerator '${acc}' (allowed: ${cfg.allowedAccelerators.join(', ')})`);
  }
  return acc;
}
