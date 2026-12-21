import { createWriteStream } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { Transform, type Readable, type Writable } from 'node:stream';
import { db, siteRoot, type WebsiteRow } from './database.js';
import { ensureSiteAccount, spawnSiteCommand } from './hostOperations.js';
import { config } from './config.js';
import { prepareWebsiteRuntime, startWebsiteRuntime, stopWebsiteRuntime } from './runtime.js';
import { ensureSafeDirectory, normalizeRelativePath } from './filesystem.js';

type DeploymentRow = { id: string; website_id: string; state: string; release_path: string | null; started_at: string; finished_at: string | null; exit_code: number | null; message: string | null };
type Job = { siteId: string; child?: ChildProcess; canceled: boolean };
const jobs = new Map<string, Job>();
const siteLocks = new Set<string>();
const DEPLOYMENT_LOG_LIMIT = 10 * 1024 * 1024;

function pipeBounded(source: Readable | null, target: Writable, state: { remaining: number; truncated: boolean }) {
  if (!source) return;
  const limiter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const accepted = bytes.subarray(0, state.remaining);
      state.remaining = Math.max(0, state.remaining - accepted.length);
      if (accepted.length < bytes.length && !state.truncated) {
        state.truncated = true;
        target.write('\n[deployment output truncated at the 10 MiB log limit]\n');
      }
      callback(null, accepted);
    },
  });
  source.pipe(limiter).pipe(target, { end: false });
}

async function pruneDeploymentHistory(siteId: string) {
  const stale = db.prepare("SELECT id FROM deployments WHERE website_id = ? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT -1 OFFSET 50")
    .all(siteId) as Array<{ id: string }>;
  for (const row of stale) {
    db.prepare('DELETE FROM deployments WHERE id = ?').run(row.id);
    await rm(path.join(config.logsDir, 'deployments', `${row.id}.log`), { force: true });
  }
}

function commandValue(encoded: string | null) {
  if (!encoded) return null;
  const value: unknown = JSON.parse(encoded);
  if (!Array.isArray(value) || value.length === 0 || !value.every((part) => typeof part === 'string' && part.length <= 4096)) {
    throw new Error('The saved build command is invalid');
  }
  return value as string[];
}

function updateDeployment(id: string, state: string, fields: { releasePath?: string | null; exitCode?: number | null; message?: string | null; finished?: boolean } = {}) {
  const current = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as DeploymentRow | undefined;
  if (!current) return;
  db.prepare('UPDATE deployments SET state = ?, release_path = ?, exit_code = ?, message = ?, finished_at = ? WHERE id = ?')
    .run(state, fields.releasePath === undefined ? current.release_path : fields.releasePath,
      fields.exitCode === undefined ? current.exit_code : fields.exitCode,
      fields.message === undefined ? current.message : fields.message,
      fields.finished ? new Date().toISOString() : current.finished_at, id);
}

async function copyApplication(source: string, destination: string, excludedPaths: ReadonlySet<string> = new Set(), relative = '') {
  // Builds run as the website account, so the staged tree must be writable
  // even though the panel service creates and populates it.
  await mkdir(destination, { recursive: true, mode: 0o770 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const relativeEntry = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (entry.name === '.hosting-panel' || entry.name === '.hosting-panel-runtime.json' || entry.name === 'node_modules' || entry.name === '.git' || excludedPaths.has(relativeEntry)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Deployment source contains an unsupported symbolic link: ${entry.name}`);
    if (entry.isDirectory()) await copyApplication(from, to, excludedPaths, relativeEntry);
    else if (entry.isFile()) {
      const sourceInfo = await lstat(from);
      await cp(from, to, { errorOnExist: true, force: false, preserveTimestamps: true });
      await chmod(to, (sourceInfo.mode & 0o777) | 0o060);
    }
  }
}

function runCommand(jobId: string, site: WebsiteRow, command: string[], cwd: string, log: ReturnType<typeof createWriteStream>, budget: { remaining: number; truncated: boolean }) {
  const job = jobs.get(jobId);
  if (!job) return Promise.reject(new Error('Deployment job is no longer active'));
  return new Promise<number>((resolve, reject) => {
    const environment = JSON.parse(site.environment_json) as Record<string, string>;
    const child = spawnSiteCommand(site.id, command, cwd, environment);
    job.child = child;
    pipeBounded(child.stdout, log, budget);
    pipeBounded(child.stderr, log, budget);
    let settled = false;
    let timedOut = false;
    const finish = (error?: Error, code?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (job.child === child) delete job.child;
      if (error) reject(error);
      else resolve(code ?? 1);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      log.write('\n[deployment command timed out]\n');
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000).unref();
    }, config.deploymentTimeoutMs);
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (timedOut) finish(new Error('Deployment command exceeded the 10 minute timeout'));
      else if (job.canceled) finish(new Error('Deployment canceled'));
      else finish(undefined, code ?? 1);
    });
  });
}

async function installCommand(release: string) {
  const files = new Set(await readdir(release));
  return dependencyInstallCommand(files);
}

export function dependencyInstallCommand(files: ReadonlySet<string>) {
  if (!files.has('package.json')) return null;
  if (files.has('package-lock.json') || files.has('npm-shrinkwrap.json')) return ['npm', 'ci'];
  if (files.has('pnpm-lock.yaml')) return ['pnpm', 'install', '--frozen-lockfile'];
  if (files.has('yarn.lock')) return ['yarn', 'install', '--frozen-lockfile'];
  if (files.has('bun.lock') || files.has('bun.lockb')) return ['bun', 'install', '--frozen-lockfile'];
  return ['npm', 'install'];
}

export function composerInstallCommand(files: ReadonlySet<string>) {
  if (!files.has('composer.json')) return null;
  return ['/usr/bin/composer', 'install', '--no-interaction', '--prefer-dist', '--no-dev', '--optimize-autoloader'];
}

async function composerVendorDirectory(root: string) {
  const manifestPath = path.join(root, 'composer.json');
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) throw new Error('composer.json must be a regular file inside the website');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    config?: { 'vendor-dir'?: unknown };
  };
  const configured = manifest.config?.['vendor-dir'];
  const value = configured === undefined ? 'vendor' : configured;
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error('Composer vendor-dir must be a relative path inside the website');
  }
  const normalized = normalizeRelativePath(value);
  if (path.posix.normalize(normalized) !== normalized || normalized.endsWith('/') || normalized.startsWith('.hosting-panel/') || normalized === '.hosting-panel') {
    throw new Error('Composer vendor-dir must be inside the application and outside panel storage');
  }
  if (['composer.json', 'composer.lock'].includes(normalized)) throw new Error('Composer vendor-dir conflicts with a Composer manifest file');
  return normalized;
}

async function assertSafeComposerTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      throw new Error('Composer vendor directory contains an unsupported link or special file');
    }
    if (info.isDirectory()) await assertSafeComposerTree(fullPath);
  }
}

async function activatePhpRelease(siteId: string, release: string, deploymentId: string) {
  const root = siteRoot(siteId);
  const vendorDir = await composerVendorDirectory(release);
  const snapshot = path.join(release, vendorDir);
  const snapshotInfo = await lstat(snapshot).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!snapshotInfo?.isDirectory() || snapshotInfo.isSymbolicLink()) throw new Error('Composer did not produce a safe vendor directory');
  await assertSafeComposerTree(snapshot);
  const target = path.join(root, vendorDir);
  const parent = path.posix.dirname(vendorDir);
  if (parent !== '.') await ensureSafeDirectory(siteId, parent);
  const nextVendor = `${target}.panel-${deploymentId}.new`;
  const previousVendor = `${target}.panel-${deploymentId}.old`;
  const lock = path.join(root, 'composer.lock');
  const releaseLock = path.join(release, 'composer.lock');
  const nextLock = `${lock}.panel-${deploymentId}.new`;
  const previousLock = `${lock}.panel-${deploymentId}.old`;
  let hasPreviousVendor = false;
  let hasPreviousLock = false;
  let installedVendor = false;
  let installedLock = false;
  try {
    await cp(snapshot, nextVendor, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    const lockInfo = await lstat(releaseLock).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (lockInfo) {
      if (!lockInfo.isFile() || lockInfo.isSymbolicLink()) throw new Error('Composer lockfile is not a regular file');
      await cp(releaseLock, nextLock, { errorOnExist: true, force: false, preserveTimestamps: true });
    }
    const targetInfo = await lstat(target).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (targetInfo) {
      if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) throw new Error('Existing Composer vendor path is not a regular directory');
      await rename(target, previousVendor);
      hasPreviousVendor = true;
    }
    await rename(nextVendor, target);
    installedVendor = true;
    const currentLock = await lstat(lock).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (currentLock) {
      if (!currentLock.isFile() || currentLock.isSymbolicLink()) throw new Error('Existing Composer lockfile is not a regular file');
      await rename(lock, previousLock);
      hasPreviousLock = true;
    }
    if (lockInfo) {
      await rename(nextLock, lock);
      installedLock = true;
    }
    await rm(previousVendor, { recursive: true, force: true }).catch((error) => process.stderr.write(`Could not remove previous Composer vendor directory: ${String(error)}\n`));
    await rm(previousLock, { force: true }).catch((error) => process.stderr.write(`Could not remove previous Composer lockfile: ${String(error)}\n`));
  } catch (error) {
    if (installedVendor) await rm(target, { recursive: true, force: true });
    if (hasPreviousVendor) await rename(previousVendor, target).catch(() => undefined);
    if (installedLock) await rm(lock, { force: true });
    if (hasPreviousLock) await rename(previousLock, lock).catch(() => undefined);
    throw error;
  } finally {
    await rm(nextVendor, { recursive: true, force: true });
    await rm(nextLock, { force: true });
  }
}

async function replaceCurrent(siteRootPath: string, relativeTarget: string) {
  const internal = path.join(siteRootPath, '.hosting-panel');
  const current = path.join(internal, 'current');
  const next = path.join(internal, `.current-${randomUUID()}`);
  await symlink(relativeTarget, next, 'dir');
  await rename(next, current).catch(async (error) => { await rm(next, { force: true }); throw error; });
}

async function retainReleases(releasesDir: string) {
  const entries = await readdir(releasesDir, { withFileTypes: true });
  const releases = await Promise.all(entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.staging-')).map(async (entry) => {
    const full = path.join(releasesDir, entry.name);
    const info = await stat(full);
    return { name: entry.name, modified: info.mtimeMs };
  }));
  releases.sort((a, b) => b.modified - a.modified);
  for (const release of releases.slice(config.releaseRetention)) await rm(path.join(releasesDir, release.name), { recursive: true, force: true });
}

async function executePhpDeployment(site: WebsiteRow, id: string) {
  const root = siteRoot(site.id);
  const internal = path.join(root, '.hosting-panel');
  const releasesDir = path.join(internal, 'releases');
  const staging = path.join(releasesDir, `.staging-${id}`);
  const releaseName = `${Date.now()}-${id}`;
  const release = path.join(releasesDir, releaseName);
  const logDir = path.join(config.logsDir, 'deployments');
  const logPath = path.join(logDir, `${id}.log`);
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  await mkdir(releasesDir, { recursive: true, mode: 0o750 });
  const log = createWriteStream(logPath, { flags: 'wx', mode: 0o600 });
  const logBudget = { remaining: DEPLOYMENT_LOG_LIMIT, truncated: false };
  try {
    await ensureSiteAccount(site.id);
    let vendorDir: string;
    try { vendorDir = await composerVendorDirectory(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Upload a composer.json file before installing PHP dependencies', { cause: error });
      throw error;
    }
    updateDeployment(id, 'preparing');
    await copyApplication(root, staging, new Set([vendorDir]));
    const install = composerInstallCommand(new Set(await readdir(staging)));
    if (!install) throw new Error('Upload composer.json before installing PHP dependencies');
    const job = jobs.get(id);
    if (!job || job.canceled) throw new Error('Deployment canceled');
    updateDeployment(id, 'installing');
    log.write(`$ ${install.join(' ')}\n`);
    const code = await runCommand(id, site, install, staging, log, logBudget);
    if (code !== 0) throw new Error(`Composer install exited with status ${code}`);
    if (job.canceled) throw new Error('Deployment canceled');
    await rename(staging, release);
    updateDeployment(id, 'activating', { releasePath: release });
    await activatePhpRelease(site.id, release, id);
    updateDeployment(id, 'succeeded', { releasePath: release, exitCode: 0, message: 'Composer dependencies installed', finished: true });
    await retainReleases(releasesDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.write(`\n[Composer deployment failed] ${message}\n`);
    updateDeployment(id, jobs.get(id)?.canceled ? 'canceled' : 'failed', { exitCode: 1, message, finished: true });
  } finally {
    log.end();
    await rm(staging, { recursive: true, force: true });
    siteLocks.delete(site.id);
    jobs.delete(id);
    await pruneDeploymentHistory(site.id).catch((error) => process.stderr.write(`Could not prune deployment history for ${site.id}: ${error instanceof Error ? error.message : String(error)}\n`));
  }
}

async function executeDeployment(site: WebsiteRow, id: string) {
  if (site.type === 'php') { await executePhpDeployment(site, id); return; }
  const root = siteRoot(site.id);
  const internal = path.join(root, '.hosting-panel');
  const releasesDir = path.join(internal, 'releases');
  const staging = path.join(releasesDir, `.staging-${id}`);
  const releaseName = `${Date.now()}-${id}`;
  const release = path.join(releasesDir, releaseName);
  const logDir = path.join(config.logsDir, 'deployments');
  const logPath = path.join(logDir, `${id}.log`);
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  await mkdir(releasesDir, { recursive: true, mode: 0o750 });
  const log = createWriteStream(logPath, { flags: 'wx', mode: 0o600 });
  const logBudget = { remaining: DEPLOYMENT_LOG_LIMIT, truncated: false };
  let previousTarget: string | null = null;
  const previousWasRunning = site.status === 'running' || Boolean(site.runtime_desired);
  let switched = false;
  try {
    await ensureSiteAccount(site.id);
    await prepareWebsiteRuntime(site);
    updateDeployment(id, 'preparing');
    await copyApplication(root, staging);
    const job = jobs.get(id);
    if (!job || job.canceled) throw new Error('Deployment canceled');
    updateDeployment(id, 'installing');
    const install = await installCommand(staging);
    if (install) {
      log.write(`$ ${install.join(' ')}\n`);
      const code = await runCommand(id, site, install, staging, log, logBudget);
      if (code !== 0) throw new Error(`Dependency installation exited with status ${code}`);
    }
    const build = commandValue(site.build_command);
    if (build) {
      updateDeployment(id, 'building');
      log.write(`$ ${build.join(' ')}\n`);
      const code = await runCommand(id, site, build, staging, log, logBudget);
      if (code !== 0) throw new Error(`Build command exited with status ${code}`);
    }
    if (job.canceled) throw new Error('Deployment canceled');
    await rename(staging, release);
    updateDeployment(id, 'activating', { releasePath: release });
    try { previousTarget = await readlink(path.join(internal, 'current')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await stopWebsiteRuntime(site);
    await replaceCurrent(root, path.join('releases', releaseName));
    switched = true;
    await startWebsiteRuntime(site);
    if (jobs.get(id)?.canceled) throw new Error('Deployment canceled');
    updateDeployment(id, 'succeeded', { releasePath: release, exitCode: 0, message: 'Deployment is active', finished: true });
    await retainReleases(releasesDir);
  } catch (error) {
    if (switched) {
      try {
        if (previousTarget) {
          await replaceCurrent(root, previousTarget);
          if (previousWasRunning) await startWebsiteRuntime(site);
        } else {
          await rm(path.join(internal, 'current'), { force: true });
        }
      } catch (rollbackError) {
        log.write(`\n[rollback failed] ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}\n`);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    log.write(`\n[deployment failed] ${message}\n`);
    updateDeployment(id, jobs.get(id)?.canceled ? 'canceled' : 'failed', { exitCode: 1, message, finished: true });
  } finally {
    log.end();
    await rm(staging, { recursive: true, force: true });
    siteLocks.delete(site.id);
    jobs.delete(id);
    await pruneDeploymentHistory(site.id).catch((error) => process.stderr.write(`Could not prune deployment history for ${site.id}: ${error instanceof Error ? error.message : String(error)}\n`));
  }
}

export function enqueueDeployment(site: WebsiteRow) {
  if (site.type !== 'php' && site.type !== 'node' && site.type !== 'nextjs') throw new Error('Deployments are available only for PHP, Node.js, and Next.js websites');
  if (!site.enabled) throw new Error('Enable this website before deploying it');
  if (siteLocks.has(site.id)) throw new Error('A deployment is already running for this website');
  if (jobs.size >= config.maxConcurrentDeployments) throw new Error('The deployment queue is full; try again when the current build finishes');
  siteLocks.add(site.id);
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO deployments(id, website_id, state, release_path, started_at, finished_at, exit_code, message)
    VALUES (?, ?, 'queued', NULL, ?, NULL, NULL, NULL)`).run(id, site.id, now);
  jobs.set(id, { siteId: site.id, canceled: false });
  void executeDeployment(site, id).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    updateDeployment(id, 'failed', { exitCode: 1, message, finished: true });
    siteLocks.delete(site.id);
    jobs.delete(id);
  });
  return { id, state: 'queued', startedAt: now };
}

export function enqueueRollback(site: WebsiteRow, source: DeploymentRow) {
  if (site.type !== 'php' && site.type !== 'node' && site.type !== 'nextjs') throw new Error('Deployments are only available for PHP, Node.js, and Next.js websites');
  if (!site.enabled) throw new Error('Enable this website before rolling back a deployment');
  if (source.website_id !== site.id || !source.release_path || (source.state !== 'succeeded' && source.state !== 'rolled_back')) {
    throw new Error('Choose a successful deployment to roll back to');
  }
  if (siteLocks.has(site.id)) throw new Error('A deployment is already running for this website');
  if (jobs.size >= config.maxConcurrentDeployments) throw new Error('The deployment queue is full; try again when the current build finishes');
  const root = siteRoot(site.id);
  const internal = path.join(root, '.hosting-panel');
  const releasesDir = path.join(internal, 'releases');
  const release = path.resolve(source.release_path);
  if (!release.startsWith(`${releasesDir}${path.sep}`)) throw new Error('The saved release path is invalid');
  siteLocks.add(site.id);
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO deployments(id, website_id, state, release_path, started_at, finished_at, exit_code, message)
    VALUES (?, ?, 'queued', ?, ?, NULL, NULL, NULL)`).run(id, site.id, release, now);
  jobs.set(id, { siteId: site.id, canceled: false });
  void executeRollback(site, id, release).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    updateDeployment(id, 'failed', { exitCode: 1, message, finished: true });
    siteLocks.delete(site.id);
    jobs.delete(id);
  });
  return { id, state: 'queued', startedAt: now };
}

async function executeRollback(site: WebsiteRow, id: string, release: string) {
  const root = siteRoot(site.id);
  const internal = path.join(root, '.hosting-panel');
  const current = path.join(internal, 'current');
  const releaseInfo = await lstat(release);
  if (!releaseInfo.isDirectory() || releaseInfo.isSymbolicLink()) throw new Error('The selected release is missing or invalid');
  const logDir = path.join(config.logsDir, 'deployments');
  const logPath = path.join(logDir, `${id}.log`);
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const log = createWriteStream(logPath, { flags: 'wx', mode: 0o600 });
  if (site.type === 'php') {
    try {
      const job = jobs.get(id);
      if (!job || job.canceled) throw new Error('Rollback canceled before activation');
      updateDeployment(id, 'rolling-back', { releasePath: release });
      await activatePhpRelease(site.id, release, id);
      updateDeployment(id, 'rolled_back', { releasePath: release, exitCode: 0,
        message: 'Previous Composer dependency snapshot restored; website source files were left unchanged', finished: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.write(`\n[Composer rollback failed] ${message}\n`);
      updateDeployment(id, 'failed', { exitCode: 1, message, finished: true });
    } finally {
      log.end();
      siteLocks.delete(site.id);
      jobs.delete(id);
      await pruneDeploymentHistory(site.id).catch((error) => process.stderr.write(`Could not prune deployment history for ${site.id}: ${error instanceof Error ? error.message : String(error)}\n`));
    }
    return;
  }
  let previousTarget: string | null = null;
  const previousWasRunning = site.status === 'running' || Boolean(site.runtime_desired);
  let switched = false;
  try {
    const job = jobs.get(id);
    if (!job || job.canceled) throw new Error('Rollback canceled before activation');
    try { previousTarget = await readlink(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    updateDeployment(id, 'rolling-back', { releasePath: release });
    await stopWebsiteRuntime(site);
    await replaceCurrent(root, path.relative(internal, release));
    switched = true;
    await startWebsiteRuntime(site);
    updateDeployment(id, 'rolled_back', { releasePath: release, exitCode: 0, message: 'Previous release restored and started', finished: true });
  } catch (error) {
    if (switched && previousTarget) {
      try {
        await replaceCurrent(root, previousTarget);
        if (previousWasRunning) await startWebsiteRuntime(site);
      } catch (rollbackError) {
        log.write(`\n[rollback recovery failed] ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}\n`);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    log.write(`\n[rollback failed] ${message}\n`);
    updateDeployment(id, 'failed', { exitCode: 1, message, finished: true });
  } finally {
    log.end();
    siteLocks.delete(site.id);
    jobs.delete(id);
    await pruneDeploymentHistory(site.id).catch((error) => process.stderr.write(`Could not prune deployment history for ${site.id}: ${error instanceof Error ? error.message : String(error)}\n`));
  }
}

export function cancelDeployment(id: string, siteId: string) {
  const job = jobs.get(id);
  if (!job || job.siteId !== siteId) return false;
  const row = deploymentRow(id, siteId);
  if (!row || !['queued', 'preparing', 'installing', 'building'].includes(row.state)) return false;
  job.canceled = true;
  job.child?.kill('SIGTERM');
  return true;
}

export async function stopAllDeployments() {
  for (const job of jobs.values()) {
    job.canceled = true;
    job.child?.kill('SIGTERM');
  }
  const deadline = Date.now() + 30_000;
  while (jobs.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  for (const job of jobs.values()) job.child?.kill('SIGKILL');
}

export async function readDeploymentLog(id: string) {
  const logPath = path.join(config.logsDir, 'deployments', `${id}.log`);
  const handle = await open(logPath, 'r').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!handle) return '';
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, 100_000);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

export function deploymentRow(id: string, websiteId: string) {
  return db.prepare('SELECT * FROM deployments WHERE id = ? AND website_id = ?').get(id, websiteId) as DeploymentRow | undefined;
}

export function listDeployments(websiteId: string) {
  return db.prepare('SELECT * FROM deployments WHERE website_id = ? ORDER BY started_at DESC LIMIT 50').all(websiteId) as DeploymentRow[];
}

export function recoverInterruptedDeployments() {
  const now = new Date().toISOString();
  db.prepare("UPDATE deployments SET state = 'failed', finished_at = ?, exit_code = 1, message = 'Panel stopped before deployment finished' WHERE finished_at IS NULL")
    .run(now);
}
