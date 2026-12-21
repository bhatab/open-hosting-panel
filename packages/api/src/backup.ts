import { spawn, execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, realpathSync } from 'node:fs';
import { chmod, chown, cp, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { closeDatabase, closeDatabaseForRestore, db, initializeStorage, migrate, releaseRestoreLock } from './database.js';
import { config } from './config.js';

const execFile = promisify(nodeExecFile);
type MariaDbManifest = { databases: string[]; users: string[] };
type HostFile = { path: string; archivePath: string; mode: number; uid: number; gid: number; sha256: string };
type Manifest = { format: 'open-hosting-panel-backup'; version: 1 | 2 | 3; id: string; createdAt: string; mariadb?: MariaDbManifest; hostFiles?: HostFile[] };
const components = [
  { name: 'panel.sqlite', source: config.databasePath, directory: false },
  { name: 'sites', source: config.sitesDir, directory: true },
  { name: 'nginx-sites', source: path.join(config.dataDir, 'nginx', 'sites'), directory: true },
  { name: 'logs', source: config.logsDir, directory: true },
] as const;
const hostOpsPath = process.env.PANEL_HOSTOPS_PATH?.trim() || '/usr/local/libexec/hosting-panel-hostops';

function backupId() {
  return `backup-${new Date().toISOString().replaceAll(':', '').replaceAll('.', '')}-${randomUUID()}`;
}

function validateId(id: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,120}$/.test(id) || id.includes('..')) throw new Error('Backup identifier is invalid');
  return id;
}

async function exists(target: string) {
  try { await lstat(target); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

async function copyComponent(source: string, destination: string, directory: boolean) {
  if (await exists(source)) {
    await cp(source, destination, { recursive: directory, force: false, errorOnExist: true, dereference: false, preserveTimestamps: true });
  } else if (directory) await mkdir(destination, { recursive: true, mode: 0o700 });
  else throw new Error(`Required data file is missing: ${source}`);
}

async function managedHostFiles(extraPaths: string[] = []) {
  const candidates = new Set<string>();
  if (config.envFile) candidates.add(config.envFile);
  for (const value of extraPaths) candidates.add(value);
  for (const row of db.prepare('SELECT tls_certificate, tls_key FROM websites WHERE tls_certificate IS NOT NULL OR tls_key IS NOT NULL').all()) {
    for (const value of [row.tls_certificate, row.tls_key]) if (typeof value === 'string' && value) candidates.add(value);
  }
  const result: string[] = [];
  for (const candidate of [...candidates].sort()) {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) throw new Error(`Backup host file is not a regular file: ${candidate}`);
    if (info.size > 64 * 1024 * 1024) throw new Error(`Backup host file exceeds the 64 MiB limit: ${candidate}`);
    result.push(resolved);
  }
  return [...new Set(result)];
}

async function captureHostFiles(destination: string, extraPaths: string[] = []): Promise<HostFile[]> {
  const paths = await managedHostFiles(extraPaths);
  const directory = path.join(destination, 'host-files');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const entries: HostFile[] = [];
  for (const [index, source] of paths.entries()) {
    const info = await stat(source);
    const bytes = await readFile(source);
    const archivePath = `host-files/file-${String(index).padStart(4, '0')}`;
    await writeFile(path.join(destination, archivePath), bytes, { mode: 0o600, flag: 'wx' });
    entries.push({ path: source, archivePath, mode: info.mode & 0o7777, uid: info.uid, gid: info.gid, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return entries;
}

function validHostFiles(value: unknown): value is HostFile[] {
  if (!Array.isArray(value)) return false;
  return value.every((entry, index) => entry && typeof entry === 'object'
    && typeof entry.path === 'string' && path.isAbsolute(entry.path) && path.resolve(entry.path) === entry.path && entry.path !== path.parse(entry.path).root
    && entry.archivePath === `host-files/file-${String(index).padStart(4, '0')}`
    && Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o7777
    && Number.isInteger(entry.uid) && entry.uid >= 0 && Number.isInteger(entry.gid) && entry.gid >= 0
    && typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256));
}

async function restoreHostFiles(directory: string, entries: HostFile[]) {
  for (const entry of entries) {
    const source = path.join(directory, entry.archivePath);
    const bytes = await readFile(source);
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(`Backup host file checksum failed: ${entry.archivePath}`);
    const parent = path.dirname(entry.path);
    await mkdir(parent, { recursive: true, mode: 0o755 });
    try {
      const current = await lstat(entry.path);
      if (!current.isFile()) throw new Error(`Restore target is not a regular file: ${entry.path}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = `${entry.path}.${process.pid}.${randomUUID()}.restore`;
    try {
      await copyFile(source, temporary);
      if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(temporary, entry.uid, entry.gid);
      await chmod(temporary, entry.mode);
      await rename(temporary, entry.path);
    } finally { await rm(temporary, { force: true }); }
  }
}

function validateManagedDatabase(name: string, user: string) {
  if (!/^hp_[a-f0-9]{32}$/.test(name) || !/^hp[a-f0-9]{32}$/.test(user)) {
    throw new Error('Panel database metadata contains an invalid MariaDB identifier');
  }
}

function managedDatabases() {
  return db.prepare('SELECT database_name AS name, database_user AS user FROM website_databases ORDER BY database_name').all()
    .map((row) => {
      const name = String(row.name);
      const user = String(row.user);
      validateManagedDatabase(name, user);
      return { name, user };
    });
}

function assertRootForMariaDb() {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new Error('MariaDB backups require root socket access; run hosting-panel-backup with sudo');
  }
}

async function ensureMariaDbRunning() {
  assertRootForMariaDb();
  await execFile(hostOpsPath, ['mariadb-ensure'], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
}

async function runMariaDbSql(sql: string) {
  assertRootForMariaDb();
  const child = spawn('mariadb', ['--protocol=socket', '--user=root', '--batch', '--raw', '--skip-column-names'], {
    shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-8 * 1024 * 1024); });
  child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `MariaDB client exited with status ${code}`)));
  });
  child.stdin!.end(sql);
  await closed;
  return stdout.trimEnd();
}

async function mariaDbAccountSql(records: Array<{ name: string; user: string }>) {
  const sql: string[] = [];
  for (const record of records) {
    const createRows = await runMariaDbSql(`SHOW CREATE USER '${record.user}'@'localhost';`);
    const createStatement = createRows.split('\n').at(-1)?.split('\t').find((column) => column.startsWith('CREATE USER '));
    if (!createStatement?.startsWith('CREATE USER ')) {
      const responseHint = createRows ? `; response began with ${JSON.stringify(createRows.slice(0, 24))}` : '; response was empty';
      throw new Error(`MariaDB did not return a restorable definition for ${record.user}${responseHint}`);
    }
    const grants = await runMariaDbSql(`SHOW GRANTS FOR '${record.user}'@'localhost';`);
    const grantStatements = grants.split('\n').filter((statement) => statement.startsWith('GRANT '));
    if (grantStatements.length === 0) throw new Error(`MariaDB did not return grants for ${record.user}`);
    sql.push(`DROP USER IF EXISTS '${record.user}'@'localhost';`, `${createStatement};`, ...grantStatements.map((statement) => `${statement};`));
  }
  return sql.length ? `${sql.join('\n')}\n` : '';
}

async function dumpMariaDb(destination: string, records: Array<{ name: string; user: string }>) {
  await ensureMariaDbRunning();
  const accountSql = await mariaDbAccountSql(records);
  await writeFile(path.join(destination, 'mariadb-users.sql'), accountSql, { mode: 0o600, flag: 'wx' });
  const dumpPath = path.join(destination, 'mariadb-databases.sql');
  if (records.length === 0) {
    await writeFile(dumpPath, '', { mode: 0o600, flag: 'wx' });
    return { databases: [], users: [] } satisfies MariaDbManifest;
  }
  const names = records.map((record) => record.name);
  const args = ['--protocol=socket', '--user=root', '--lock-all-tables', '--add-drop-database', '--routines', '--events', '--databases', ...names];
  const child = spawn('mariadb-dump', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  const closed = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
  await pipeline(child.stdout!, createWriteStream(dumpPath, { flags: 'wx', mode: 0o600 }));
  const code = await closed;
  if (code !== 0) throw new Error(stderr.trim() || `MariaDB dump exited with status ${code}`);
  return { databases: names, users: records.map((record) => record.user) } satisfies MariaDbManifest;
}

async function importMariaDbFile(filePath: string) {
  const child = spawn('mariadb', ['--protocol=socket', '--user=root'], { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `MariaDB restore exited with status ${code}`)));
  });
  await pipeline(createReadStream(filePath), child.stdin!);
  await closed;
}

async function restoreMariaDb(directory: string, manifest: MariaDbManifest, current: Array<{ name: string; user: string }>, dropNames = current.map((record) => record.name)) {
  await ensureMariaDbRunning();
  const names = new Set(manifest.databases);
  const users = new Set(manifest.users);
  const currentByName = new Map(current.map((record) => [record.name, record]));
  const stale = dropNames.filter((name) => !names.has(name)).map((name) => currentByName.get(name) ?? ({ name, user: `hp${name.slice(3)}` }));
  if (stale.length) {
    await runMariaDbSql(stale.flatMap(({ name, user }) => [
      `DROP USER IF EXISTS '${user}'@'localhost';`,
      `DROP DATABASE IF EXISTS \`${name}\`;`,
    ]).join('\n'));
  }
  const userFile = path.join(directory, 'mariadb-users.sql');
  const dumpFile = path.join(directory, 'mariadb-databases.sql');
  if (await exists(userFile)) await importMariaDbFile(userFile);
  if (await exists(dumpFile) && manifest.databases.length) await importMariaDbFile(dumpFile);
  // A backup's database and user lists are generated from the same SQLite lock.
  if (manifest.databases.length !== manifest.users.length || [...users].length !== manifest.users.length) {
    throw new Error('MariaDB backup metadata is inconsistent');
  }
}

async function writeManifest(directory: string, id: string, mariadb: MariaDbManifest | undefined, hostFiles: HostFile[]) {
  const manifest: Manifest = { format: 'open-hosting-panel-backup', version: 3, id, createdAt: new Date().toISOString(), ...(mariadb ? { mariadb } : {}), hostFiles };
  await writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return manifest;
}

async function createSnapshot(destination: string, id: string, extraHostPaths: string[] = []) {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const component of components) await copyComponent(component.source, path.join(destination, component.name), component.directory);
  const mariadb = config.mariadbEnabled ? await dumpMariaDb(destination, managedDatabases()) : undefined;
  const hostFiles = await captureHostFiles(destination, extraHostPaths);
  return writeManifest(destination, id, mariadb, hostFiles);
}

export async function createBackup() {
  const panelDatabaseInfo = await stat(config.databasePath);
  await initializeStorage();
  try {
    migrate();
    const id = backupId();
    const staging = path.join(config.backupsDir, `.${id}.partial`);
    const target = path.join(config.backupsDir, id);
    try {
      await createSnapshot(staging, id);
      await rename(staging, target);
      await pruneBackups();
      return { id, createdAt: new Date().toISOString(), path: target };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  } finally {
    try { closeDatabase(); }
    finally {
      await chown(config.databasePath, panelDatabaseInfo.uid, panelDatabaseInfo.gid);
      await chmod(config.databasePath, panelDatabaseInfo.mode & 0o7777);
    }
  }
}

function isMariaDbManifest(value: unknown): value is MariaDbManifest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as MariaDbManifest;
  return Array.isArray(candidate.databases) && Array.isArray(candidate.users)
    && candidate.databases.every((name) => typeof name === 'string' && /^hp_[a-f0-9]{32}$/.test(name))
    && candidate.users.every((user) => typeof user === 'string' && /^hp[a-f0-9]{32}$/.test(user))
    && candidate.databases.every((name, index) => candidate.users[index] === `hp${name.slice(3)}`)
    && candidate.databases.length === candidate.users.length
    && new Set(candidate.databases).size === candidate.databases.length
    && new Set(candidate.users).size === candidate.users.length;
}

async function readManifest(directory: string, id: string) {
  const manifestPath = path.join(directory, 'manifest.json');
  let value: unknown;
  try { value = JSON.parse(await readFile(manifestPath, 'utf8')); }
  catch { throw new Error('Backup manifest is missing or invalid'); }
  if (!value || typeof value !== 'object' || (value as Manifest).format !== 'open-hosting-panel-backup'
    || ![1, 2, 3].includes((value as Manifest).version) || (value as Manifest).id !== id
    || typeof (value as Manifest).createdAt !== 'string' || !Number.isFinite(Date.parse((value as Manifest).createdAt))) {
    throw new Error('Backup format or identifier is not supported');
  }
  const manifest = value as Manifest;
  if (manifest.version >= 2 && manifest.mariadb !== undefined && !isMariaDbManifest(manifest.mariadb)) {
    throw new Error('MariaDB backup metadata is invalid');
  }
  if (manifest.version === 3 && !validHostFiles(manifest.hostFiles)) throw new Error('Backup host file metadata is invalid');
  for (const component of components) if (!(await exists(path.join(directory, component.name)))) throw new Error(`Backup is missing ${component.name}`);
  if (manifest.mariadb && (!(await exists(path.join(directory, 'mariadb-users.sql')))
    || !(await exists(path.join(directory, 'mariadb-databases.sql'))))) throw new Error('Backup is missing MariaDB data');
  if (manifest.hostFiles) for (const entry of manifest.hostFiles) if (!(await exists(path.join(directory, entry.archivePath)))) throw new Error(`Backup is missing ${entry.archivePath}`);
  return manifest;
}

export async function listBackups() {
  await mkdir(config.backupsDir, { recursive: true, mode: 0o700 });
  const entries = await readdir(config.backupsDir, { withFileTypes: true });
  const result: Array<Manifest & { sizeBytes: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      const directory = path.join(config.backupsDir, entry.name);
      const manifest = await readManifest(directory, validateId(entry.name));
      const sizeBytes = await directorySize(directory);
      result.push({ ...manifest, sizeBytes });
    } catch { /* Ignore incomplete directories and unrecognized files. */ }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function pruneBackups() {
  const backups = await listBackups();
  for (const backup of backups.slice(config.backupRetention)) await rm(path.join(config.backupsDir, backup.id), { recursive: true, force: true });
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    const info = await lstat(target);
    if (info.isSymbolicLink()) continue;
    total += info.isDirectory() ? await directorySize(target) : info.size;
  }
  return total;
}

export async function restoreBackup(inputId: string) {
  const id = validateId(inputId);
  const backupDirectory = path.join(config.backupsDir, id);
  const manifest = await readManifest(backupDirectory, id);
  const panelDatabaseInfo = await stat(config.databasePath);
  await initializeStorage();
  const restoreId = randomUUID();
  const staging = path.join(config.dataDir, `.restore-${restoreId}`);
  const previous = path.join(staging, 'previous');
  const snapshotId = `before-restore-${backupId().slice('backup-'.length)}`;
  const snapshotDirectory = path.join(config.backupsDir, snapshotId);
  const moved: Array<{ target: string; old: string; installed: boolean }> = [];
  let safetyManifest: Manifest | undefined;
  let currentMariaDb: Array<{ name: string; user: string }>;
  try {
    migrate();
    currentMariaDb = config.mariadbEnabled ? managedDatabases() : [];
    if (config.mariadbEnabled && !manifest.mariadb) {
      throw new Error('This backup does not contain MariaDB data; refusing a partial restore while MariaDB management is enabled');
    }
    await mkdir(staging, { recursive: true, mode: 0o700 });
    for (const component of components) {
      const source = path.join(backupDirectory, component.name);
      const target = component.name === 'panel.sqlite' ? config.databasePath
        : component.name === 'sites' ? config.sitesDir
          : component.name === 'nginx-sites' ? path.join(config.dataDir, 'nginx', 'sites') : config.logsDir;
      const staged = path.join(staging, component.name);
      const targetInfo = await stat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      await copyComponent(source, staged, component.directory);
      if (component.name === 'panel.sqlite') {
        await chown(staged, panelDatabaseInfo.uid, panelDatabaseInfo.gid);
        await chmod(staged, panelDatabaseInfo.mode & 0o7777);
      } else if (component.directory) {
        await chown(staged, targetInfo?.uid ?? panelDatabaseInfo.uid, targetInfo?.gid ?? panelDatabaseInfo.gid);
        await chmod(staged, (targetInfo?.mode ?? 0o750) & 0o7777);
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      moved.push({ target, old: path.join(previous, component.name), installed: false });
    }
    safetyManifest = await createSnapshot(snapshotDirectory, snapshotId, manifest.hostFiles?.map((entry) => entry.path));
    await pruneBackups();
    closeDatabaseForRestore();
    try {
      for (let index = 0; index < components.length; index += 1) {
        const component = components[index]!;
        const change = moved[index]!;
        await mkdir(path.dirname(change.old), { recursive: true, mode: 0o700 });
        if (await exists(change.target)) await rename(change.target, change.old);
        const staged = path.join(staging, component.name);
        await rename(staged, change.target);
        change.installed = true;
      }
      if (manifest.mariadb) await restoreMariaDb(backupDirectory, manifest.mariadb, currentMariaDb);
      if (manifest.hostFiles?.length) await restoreHostFiles(backupDirectory, manifest.hostFiles);
    } catch (error) {
      for (const change of [...moved].reverse()) {
        if (change.installed) await rm(change.target, { recursive: true, force: true });
        if (await exists(change.old)) await rename(change.old, change.target);
      }
      if (manifest.mariadb && safetyManifest?.mariadb) {
        try { await restoreMariaDb(snapshotDirectory, safetyManifest.mariadb, currentMariaDb, [
          ...currentMariaDb.map((record) => record.name),
          ...manifest.mariadb.databases,
        ]); }
        catch (safetyError) { throw new Error(`Restore failed (${String(error)}); MariaDB safety restore also failed (${String(safetyError)})`, { cause: safetyError }); }
      }
      if (safetyManifest?.hostFiles?.length) {
        try { await restoreHostFiles(snapshotDirectory, safetyManifest.hostFiles); }
        catch (safetyError) { throw new Error(`Restore failed (${String(error)}); host file safety restore also failed (${String(safetyError)})`, { cause: safetyError }); }
      }
      const preservedHostPaths = new Set(safetyManifest?.hostFiles?.map((entry) => entry.path) ?? []);
      for (const entry of manifest.hostFiles ?? []) {
        if (preservedHostPaths.has(entry.path)) continue;
        try {
          const current = await lstat(entry.path);
          if (current.isFile() && createHash('sha256').update(await readFile(entry.path)).digest('hex') === entry.sha256) await rm(entry.path);
        } catch (cleanupError) { if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanupError; }
      }
      throw error;
    }
    await writeFile(path.join(config.dataDir, '.restore-required'), `${new Date().toISOString()}\n`, { mode: 0o600 });
    return { id, restoredAt: new Date().toISOString(), safetyBackupId: snapshotId, createdAt: manifest.createdAt };
  } finally {
    await rm(staging, { recursive: true, force: true });
    releaseRestoreLock();
  }
}

async function main() {
  const [action, id, ...extra] = process.argv.slice(2);
  if (extra.length || !['backup', 'list', 'restore'].includes(action ?? '') || (action === 'restore' && !id) || (action !== 'restore' && id)) {
    throw new Error('Usage: node backup.js backup | list | restore BACKUP_ID');
  }
  const result = action === 'backup' ? await createBackup() : action === 'list' ? await listBackups() : await restoreBackup(id!);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Backup operation failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
