import initSqlJs, { type Database as SqlDatabase, type SqlJsStatic, type SqlValue } from 'sql.js';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { config } from './config.js';

const require = createRequire(import.meta.url);
let sqlite: SqlDatabase | null = null;
let transactionDepth = 0;
let lockFd: number | null = null;

type RunResult = { changes: number; lastInsertRowid: number };
type StatementApi = {
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
  run: (...params: unknown[]) => RunResult;
};
export type PanelDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => StatementApi;
  transaction: <T>(callback: () => T) => () => T;
  close: () => void;
};

function liveDb() {
  if (!sqlite) throw new Error('Database has not been initialized');
  return sqlite;
}

function persist() {
  if (!sqlite || transactionDepth > 0) return;
  const tempPath = `${config.databasePath}.${process.pid}.tmp`;
  const bytes = Buffer.from(sqlite.export());
  const fd = openSync(tempPath, 'w', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tempPath, config.databasePath);
  try {
    const directoryFd = openSync(path.dirname(config.databasePath), 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch {
    // Some filesystems cannot sync directories; the database file has already been synced.
  }
}

function bind(statement: ReturnType<SqlDatabase['prepare']>, params: unknown[]) {
  if (params.length === 0) return;
  const values = params.length === 1 && params[0] !== null && typeof params[0] === 'object' ? params[0] : params;
  statement.bind(values as SqlValue[] | Record<string, SqlValue>);
}

export let db: PanelDatabase;

function createAdapter(): PanelDatabase {
  return {
    exec(sql) { liveDb().exec(sql); persist(); },
    prepare(sql) {
      return {
        get(...params) {
          const statement = liveDb().prepare(sql);
          try { bind(statement, params); return statement.step() ? statement.getAsObject() as Record<string, unknown> : undefined; }
          finally { statement.free(); }
        },
        all(...params) {
          const statement = liveDb().prepare(sql);
          const rows: Array<Record<string, unknown>> = [];
          try { bind(statement, params); while (statement.step()) rows.push(statement.getAsObject() as Record<string, unknown>); return rows; }
          finally { statement.free(); }
        },
        run(...params) {
          const database = liveDb();
          const statement = database.prepare(sql);
          try { bind(statement, params); while (statement.step()) { /* Finish any rows returned by this statement. */ } }
          finally { statement.free(); }
          const result = {
            changes: database.getRowsModified(),
            lastInsertRowid: Number(database.exec('SELECT last_insert_rowid() AS id')[0]?.values[0]?.[0] ?? 0),
          };
          persist();
          return result;
        },
      };
    },
    transaction(callback) {
      return () => {
        const database = liveDb();
        database.exec('BEGIN IMMEDIATE');
        transactionDepth += 1;
        try {
          const result = callback();
          transactionDepth -= 1;
          database.exec('COMMIT');
          persist();
          return result;
        } catch (error) {
          transactionDepth = Math.max(0, transactionDepth - 1);
          database.exec('ROLLBACK');
          throw error;
        }
      };
    },
    close() {
      persist();
      liveDb().close();
      sqlite = null;
      if (lockFd !== null) {
        closeSync(lockFd);
        lockFd = null;
        try { unlinkSync(`${config.databasePath}.lock`); } catch { /* Already removed. */ }
      }
    },
  };
}

export async function initializeStorage() {
  for (const dir of [config.dataDir, config.sitesDir, config.tempDir, config.logsDir, config.backupsDir, path.join(config.dataDir, 'run')]) {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
  }
  const lockPath = `${config.databasePath}.lock`;
  try {
    lockFd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(lockFd, String(process.pid));
    fsyncSync(lockFd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      let owner: number | undefined;
      try { owner = Number(readFileSync(lockPath, 'utf8').trim()); } catch { /* Keep malformed locks for manual review. */ }
      if (owner && Number.isSafeInteger(owner) && owner > 0) {
        let isPanelProcess = false;
        try {
          process.kill(owner, 0);
          const command = readFileSync(`/proc/${owner}/cmdline`, 'utf8').replaceAll('\0', ' ');
          isPanelProcess = /(?:api\/dist\/main\.js|api\/src\/main\.ts)(?:\s|$)/.test(command);
        } catch (probeError) {
          if ((probeError as NodeJS.ErrnoException).code !== 'ESRCH') {
            throw new Error(`Cannot verify the process recorded in ${lockPath}; inspect it before starting another panel instance`, { cause: probeError });
          }
        }
        if (!isPanelProcess) {
          unlinkSync(lockPath);
          return initializeStorage();
        }
      }
      throw new Error(`Another panel process may be using ${config.databasePath}; verify the process before removing ${lockPath}`, { cause: error });
    }
    throw error;
  }
  try {
    const SQL: SqlJsStatic = await initSqlJs({ locateFile: (file) => require.resolve(`sql.js/dist/${file}`) });
    let initial: Buffer | undefined;
    try { initial = readFileSync(config.databasePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    sqlite = initial ? new SQL.Database(new Uint8Array(initial)) : new SQL.Database();
    db = createAdapter();
    db.exec('PRAGMA foreign_keys = ON;');
  } catch (error) {
    if (lockFd !== null) closeSync(lockFd);
    lockFd = null;
    unlinkSync(lockPath);
    throw error;
  }
}

export function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS administrator (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL DEFAULT 'admin', password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, csrf_token TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS websites (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('static', 'php', 'node', 'nextjs')),
      domains_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      document_root TEXT NOT NULL, spa_fallback INTEGER NOT NULL DEFAULT 0 CHECK (spa_fallback IN (0, 1)),
      runtime_port INTEGER, start_command TEXT, build_command TEXT, environment_json TEXT NOT NULL DEFAULT '{}',
      tls_certificate TEXT, tls_key TEXT, force_https INTEGER NOT NULL DEFAULT 0 CHECK (force_https IN (0, 1)),
      index_files_json TEXT NOT NULL DEFAULT '["index.html","index.htm","index.php"]', error_page_404 TEXT,
      php_upload_limit_mb INTEGER NOT NULL DEFAULT 64, php_execution_limit_seconds INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'configured', runtime_desired INTEGER NOT NULL DEFAULT 0 CHECK (runtime_desired IN (0, 1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deployments (
      id TEXT PRIMARY KEY, website_id TEXT NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
      state TEXT NOT NULL, release_path TEXT, started_at TEXT NOT NULL, finished_at TEXT, exit_code INTEGER, message TEXT
    );
    CREATE TABLE IF NOT EXISTS website_databases (
      website_id TEXT PRIMARY KEY REFERENCES websites(id) ON DELETE CASCADE,
      database_name TEXT NOT NULL UNIQUE, database_user TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deployments_site_started_idx ON deployments(website_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS upload_sessions (
      id TEXT PRIMARY KEY, website_id TEXT NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL, total_bytes INTEGER NOT NULL CHECK (total_bytes > 0),
      received_bytes INTEGER NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS upload_sessions_expires_idx ON upload_sessions(expires_at);
  `);
  const administratorColumns = db.prepare('PRAGMA table_info(administrator)').all() as Array<{ name: string }>;
  if (!administratorColumns.some((column) => column.name === 'username')) {
    db.exec("ALTER TABLE administrator ADD COLUMN username TEXT NOT NULL DEFAULT 'admin';");
  }
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
  const websiteColumns = db.prepare('PRAGMA table_info(websites)').all() as Array<{ name: string }>;
  if (!websiteColumns.some((column) => column.name === 'runtime_desired')) {
    db.exec('ALTER TABLE websites ADD COLUMN runtime_desired INTEGER NOT NULL DEFAULT 0 CHECK (runtime_desired IN (0, 1));');
  }
  if (!websiteColumns.some((column) => column.name === 'tls_certificate')) db.exec('ALTER TABLE websites ADD COLUMN tls_certificate TEXT;');
  if (!websiteColumns.some((column) => column.name === 'tls_key')) db.exec('ALTER TABLE websites ADD COLUMN tls_key TEXT;');
  if (!websiteColumns.some((column) => column.name === 'force_https')) db.exec('ALTER TABLE websites ADD COLUMN force_https INTEGER NOT NULL DEFAULT 0 CHECK (force_https IN (0, 1));');
  if (!websiteColumns.some((column) => column.name === 'index_files_json')) db.exec(`ALTER TABLE websites ADD COLUMN index_files_json TEXT NOT NULL DEFAULT '["index.html","index.htm","index.php"]';`);
  if (!websiteColumns.some((column) => column.name === 'error_page_404')) db.exec('ALTER TABLE websites ADD COLUMN error_page_404 TEXT;');
  if (!websiteColumns.some((column) => column.name === 'php_upload_limit_mb')) db.exec('ALTER TABLE websites ADD COLUMN php_upload_limit_mb INTEGER NOT NULL DEFAULT 64;');
  if (!websiteColumns.some((column) => column.name === 'php_execution_limit_seconds')) db.exec('ALTER TABLE websites ADD COLUMN php_execution_limit_seconds INTEGER NOT NULL DEFAULT 60;');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS websites_runtime_port_idx ON websites(runtime_port) WHERE runtime_port IS NOT NULL;');
  db.exec('CREATE INDEX IF NOT EXISTS deployments_state_started_idx ON deployments(state, started_at DESC);');
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (4, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (5, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (6, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (7, ?)').run(new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (8, ?)').run(new Date().toISOString());
}

export function closeDatabase() {
  if (sqlite) db.close();
}

export function closeDatabaseForRestore() {
  if (sqlite) { sqlite.close(); sqlite = null; }
  if (lockFd !== null) { closeSync(lockFd); lockFd = null; }
}

export function releaseRestoreLock() {
  try { unlinkSync(`${config.databasePath}.lock`); } catch { /* Lock may already be absent. */ }
}

export type WebsiteType = 'static' | 'php' | 'node' | 'nextjs';
export type WebsiteRow = {
  id: string; name: string; type: WebsiteType; domains_json: string;
  enabled: number; document_root: string; spa_fallback: number; runtime_port: number | null;
  start_command: string | null; build_command: string | null; environment_json: string;
  tls_certificate: string | null; tls_key: string | null; force_https: number;
  index_files_json: string; error_page_404: string | null;
  php_upload_limit_mb: number; php_execution_limit_seconds: number;
  status: string; runtime_desired: number; created_at: string; updated_at: string;
};

export function publicWebsite(row: WebsiteRow) {
  return {
    id: row.id, name: row.name, type: row.type,
    domains: JSON.parse(row.domains_json) as string[], enabled: Boolean(row.enabled), documentRoot: row.document_root,
    spaFallback: Boolean(row.spa_fallback), runtimePort: row.runtime_port, startCommand: row.start_command,
    buildCommand: row.build_command, environment: JSON.parse(row.environment_json) as Record<string, string>,
    tlsCertificatePath: row.tls_certificate, tlsKeyPath: row.tls_key, forceHttps: Boolean(row.force_https),
    indexFiles: JSON.parse(row.index_files_json) as string[], errorPage404: row.error_page_404,
    phpUploadLimitMb: row.php_upload_limit_mb, phpExecutionLimitSeconds: row.php_execution_limit_seconds,
    status: row.status, runtimeDesired: Boolean(row.runtime_desired), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function siteRoot(id: string) {
  return path.join(config.sitesDir, id);
}
