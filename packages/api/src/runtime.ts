import { createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { Transform, type Readable, type Writable } from 'node:stream';
import { db, siteRoot, type WebsiteRow } from './database.js';
import { spawnSiteRunner } from './hostOperations.js';
import { config } from './config.js';
import { monitorTcpHealth } from './healthMonitor.js';

type RuntimeCommand = string[];
type RuntimeConfig = { startCommand: RuntimeCommand; environment: Record<string, string>; port: number; workingDirectory?: string };
type ManagedProcess = { child: ChildProcess; log: ReturnType<typeof createWriteStream>; stopping: boolean; startedAt: number; healthTimer?: () => void };
type RestartState = { attempts: number; timer: NodeJS.Timeout | undefined; launching: boolean };
const managed = new Map<string, ManagedProcess>();
const restartStates = new Map<string, RestartState>();
let shuttingDown = false;
const RUNTIME_LOG_LIMIT = 10 * 1024 * 1024;
const RUNTIME_RESTART_LIMIT = 5;
const PHP_LOG_LIMIT = 10 * 1024 * 1024;

function pipeBounded(source: Readable | null, target: Writable, state: { remaining: number; truncated: boolean }) {
  if (!source) return;
  const limiter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const accepted = bytes.subarray(0, state.remaining);
      state.remaining = Math.max(0, state.remaining - accepted.length);
      if (accepted.length < bytes.length && !state.truncated) {
        state.truncated = true;
        target.write('\n[runtime output truncated at the 10 MiB log limit]\n');
      }
      callback(null, accepted);
    },
  });
  source.pipe(limiter).pipe(target, { end: false });
}

async function prepareRuntimeLog(siteId: string) {
  const logPath = path.join(config.logsDir, 'sites', `${siteId}.runtime.log`);
  const prior = await open(logPath, 'a').then(async (handle) => {
    const size = (await handle.stat()).size;
    await handle.close();
    return size;
  }).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? 0 : Promise.reject(error));
  if (prior > RUNTIME_LOG_LIMIT / 2) {
    await rm(`${logPath}.1`, { force: true });
    await rename(logPath, `${logPath}.1`);
    return 0;
  }
  return prior;
}

function runtimeCommand(encoded: string | null) {
  if (!encoded) throw new Error('Set a start command before starting this application');
  const value: unknown = JSON.parse(encoded);
  if (!Array.isArray(value) || value.length < 1 || value.some((part) => typeof part !== 'string' || part.length > 4096)) {
    throw new Error('The saved application command is invalid');
  }
  return value as RuntimeCommand;
}

async function writeRuntimeConfig(site: WebsiteRow) {
  if (!site.runtime_port) throw new Error('The application port is not allocated');
  const root = siteRoot(site.id);
  const current = path.join(root, '.hosting-panel', 'current');
  let workingDirectory: string | undefined;
  try { await lstat(current); workingDirectory = current; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const data: RuntimeConfig = {
    startCommand: runtimeCommand(site.start_command),
    environment: JSON.parse(site.environment_json) as Record<string, string>,
    port: site.runtime_port,
    ...(workingDirectory ? { workingDirectory } : {}),
  };
  const target = path.join(root, '.hosting-panel-runtime.json');
  const temp = `${target}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o640);
  try { await handle.writeFile(JSON.stringify(data), 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, target).catch(async (error) => { await rm(temp, { force: true }); throw error; });
}

export async function prepareWebsiteRuntime(site: WebsiteRow) {
  await writeRuntimeConfig(site);
}

function setWebsiteStatus(id: string, status: string, desired?: boolean) {
  if (desired === undefined) db.prepare('UPDATE websites SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
  else db.prepare('UPDATE websites SET status = ?, runtime_desired = ?, updated_at = ? WHERE id = ?').run(status, Number(desired), new Date().toISOString(), id);
}

function attachProcess(site: WebsiteRow, child: ChildProcess, initialLogBytes: number, stopping = false) {
  const logDir = path.join(config.logsDir, 'sites');
  const logPath = path.join(logDir, `${site.id}.runtime.log`);
  const log = createWriteStream(logPath, { flags: 'a', mode: 0o600 });
  const current: ManagedProcess = { child, log, stopping, startedAt: Date.now() };
  managed.set(site.id, current);
  const budget = { remaining: Math.max(0, RUNTIME_LOG_LIMIT - initialLogBytes), truncated: false };
  pipeBounded(child.stdout, log, budget);
  pipeBounded(child.stderr, log, budget);
  child.once('error', (error) => {
    log.write(`\n[runtime manager error] ${error.message}\n`);
  });
  child.once('close', (code, signal) => {
    current.healthTimer?.();
    log.write(`\n[runtime exited] code=${code ?? 'null'} signal=${signal ?? 'none'}\n`);
    log.end();
    if (managed.get(site.id) !== current) return;
    managed.delete(site.id);
    const row = db.prepare('SELECT runtime_desired, enabled FROM websites WHERE id = ?').get(site.id) as { runtime_desired: number; enabled: number } | undefined;
    if (!row) return;
    if (current.stopping || shuttingDown) {
      if (!shuttingDown) setWebsiteStatus(site.id, 'stopped', false);
      return;
    }
    if (Date.now() - current.startedAt >= 60_000) {
      const restartState = restartStates.get(site.id);
      if (restartState) restartState.attempts = 0;
    }
    setWebsiteStatus(site.id, 'failed', Boolean(row.runtime_desired));
    if (row.runtime_desired && row.enabled) scheduleRuntimeRestart(site);
  });
}

function scheduleRuntimeRestart(site: WebsiteRow) {
  if (shuttingDown) return;
  let state = restartStates.get(site.id);
  if (!state) { state = { attempts: 0, timer: undefined, launching: false }; restartStates.set(site.id, state); }
  if (state.timer || state.launching) return;
  if (state.attempts >= RUNTIME_RESTART_LIMIT) {
    setWebsiteStatus(site.id, 'failed', true);
    return;
  }
  const delay = Math.min(1000 * 2 ** state.attempts, 30_000);
  state.attempts += 1;
  setWebsiteStatus(site.id, 'restarting', true);
  state.timer = setTimeout(async () => {
    state!.timer = undefined;
    state!.launching = true;
    try {
      const latest = db.prepare('SELECT * FROM websites WHERE id = ?').get(site.id) as WebsiteRow | undefined;
      if (!latest || !latest.enabled || !latest.runtime_desired) { restartStates.delete(site.id); return; }
      await launchWebsiteRuntime(latest);
    } catch {
      setWebsiteStatus(site.id, 'failed', true);
    } finally {
      state!.launching = false;
      const latest = db.prepare('SELECT * FROM websites WHERE id = ?').get(site.id) as WebsiteRow | undefined;
      if (latest?.enabled && latest.runtime_desired && !managed.has(site.id)) scheduleRuntimeRestart(latest);
    }
  }, delay);
}

function portAcceptsConnections(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 500);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

async function launchWebsiteRuntime(site: WebsiteRow) {
  if (site.type !== 'node' && site.type !== 'nextjs') throw new Error('Only Node.js and Next.js applications have a process runtime');
  if (!site.enabled) throw new Error('Enable this website before starting its application');
  const port = site.runtime_port;
  if (!port) throw new Error('The application port is not allocated');
  const existing = managed.get(site.id);
  if (existing && existing.child.exitCode === null && existing.child.signalCode === null) return { status: 'running' };
  await mkdir(path.join(config.logsDir, 'sites'), { recursive: true, mode: 0o700 });
  await writeRuntimeConfig(site);
  const initialLogBytes = await prepareRuntimeLog(site.id);
  const child = spawnSiteRunner(site.id, 'start');
  attachProcess(site, child, initialLogBytes);
  setWebsiteStatus(site.id, 'starting', true);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    if (await portAcceptsConnections(port)) {
      setWebsiteStatus(site.id, 'running', true);
      startPortHealthMonitor(site, managed.get(site.id)!);
      return { status: 'running' };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopWebsiteRuntimeInternal(site, true);
  setWebsiteStatus(site.id, 'failed', true);
  throw new Error('The application did not open its assigned port within 15 seconds');
}

function startPortHealthMonitor(site: WebsiteRow, process: ManagedProcess) {
  process.healthTimer = monitorTcpHealth({
    probe: () => managed.get(site.id) === process && process.child.exitCode === null && process.child.signalCode === null
      ? portAcceptsConnections(site.runtime_port!)
      : Promise.resolve(true),
    onUnhealthy: () => {
    process.log.write('\n[health check failed] The assigned application port did not accept connections for three consecutive checks. Restarting the process.\n');
    setWebsiteStatus(site.id, 'unhealthy', true);
    process.child.kill('SIGTERM');
    },
  });
}

export async function startWebsiteRuntime(site: WebsiteRow) {
  const prior = restartStates.get(site.id);
  if (prior?.timer) clearTimeout(prior.timer);
  restartStates.delete(site.id);
  try { return await launchWebsiteRuntime(site); }
  catch (error) {
    const latest = db.prepare('SELECT * FROM websites WHERE id = ?').get(site.id) as WebsiteRow | undefined;
    if (latest?.enabled && latest.runtime_desired) scheduleRuntimeRestart(latest);
    throw error;
  }
}

async function stopWebsiteRuntimeInternal(site: WebsiteRow, preserveDesired = false) {
  if (!preserveDesired) {
    const state = restartStates.get(site.id);
    if (state?.timer) clearTimeout(state.timer);
    restartStates.delete(site.id);
  }
  const process = managed.get(site.id);
  setWebsiteStatus(site.id, 'stopping', preserveDesired ? undefined : false);
  if (!process || process.child.exitCode !== null || process.child.signalCode !== null) {
    managed.delete(site.id);
    setWebsiteStatus(site.id, 'stopped', preserveDesired ? undefined : false);
    return { status: 'stopped' };
  }
  process.stopping = true;
  const ended = new Promise<void>((resolve) => process.child.once('close', () => resolve()));
  process.child.kill('SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000); });
  if (await Promise.race([ended.then(() => 'ended' as const), timeout]) === 'timeout') process.child.kill('SIGKILL');
  if (timer) clearTimeout(timer);
  await ended;
  setWebsiteStatus(site.id, 'stopped', preserveDesired ? undefined : false);
  return { status: 'stopped' };
}

export const stopWebsiteRuntime = (site: WebsiteRow) => stopWebsiteRuntimeInternal(site);

export async function restartWebsiteRuntime(site: WebsiteRow) {
  await stopWebsiteRuntime(site);
  return startWebsiteRuntime(site);
}

export async function restoreDesiredRuntimes() {
  const rows = db.prepare("SELECT * FROM websites WHERE runtime_desired = 1 AND enabled = 1 AND type IN ('node', 'nextjs')").all() as unknown as WebsiteRow[];
  for (const site of rows) {
    try { await startWebsiteRuntime(site); }
    catch (error) {
      db.prepare('UPDATE websites SET status = ? WHERE id = ?').run('failed', site.id);
      process.stderr.write(`Could not restore website runtime ${site.id}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

export async function stopAllWebsiteRuntimes() {
  shuttingDown = true;
  for (const state of restartStates.values()) if (state.timer) clearTimeout(state.timer);
  restartStates.clear();
  const current = [...managed.values()];
  for (const process of current) {
    process.stopping = true;
    process.child.kill('SIGTERM');
  }
  await Promise.all(current.map((process) => new Promise<void>((resolve) => {
    if (process.child.exitCode !== null || process.child.signalCode !== null) return resolve();
    const timeout = setTimeout(() => { process.child.kill('SIGKILL'); resolve(); }, 5000);
    process.child.once('close', () => { clearTimeout(timeout); resolve(); });
  })));
  managed.clear();
}

export async function readWebsiteRuntimeLog(siteId: string, maxBytes = 100_000) {
  const logPath = path.join(config.logsDir, 'sites', `${siteId}.runtime.log`);
  const handle = await open(logPath, 'r').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!handle) return '';
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

async function rotatePhpErrorLog(siteId: string) {
  const logPath = path.join(config.logsDir, 'php', siteId, 'error.log');
  const entry = await lstat(logPath).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!entry?.isFile() || entry.isSymbolicLink()) return false;
  const handle = await open(logPath, 'r').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= PHP_LOG_LIMIT) return false;
    const buffer = Buffer.alloc(PHP_LOG_LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, info.size - buffer.length));
    await writeFile(`${logPath}.1`, buffer.subarray(0, bytesRead), { mode: 0o640 });
    await truncate(logPath, 0);
    return true;
  } finally { await handle.close(); }
}

export async function readWebsitePhpErrorLog(siteId: string, maxBytes = 100_000) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(siteId)) {
    throw new Error('Invalid website identifier');
  }
  const currentPath = path.join(config.logsDir, 'php', siteId.toLowerCase(), 'error.log');
  const rotated = await rotatePhpErrorLog(siteId.toLowerCase());
  const logPath = rotated ? `${currentPath}.1` : currentPath;
  const entry = await lstat(logPath).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!entry?.isFile() || entry.isSymbolicLink()) return '';
  const handle = await open(logPath, 'r').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!handle) return '';
  try {
    const info = await handle.stat();
    if (!info.isFile()) return '';
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

export async function maintainPhpErrorLogs() {
  const rows = db.prepare("SELECT id FROM websites WHERE type = 'php'").all() as Array<{ id: string }>;
  for (const row of rows) await rotatePhpErrorLog(row.id);
}
