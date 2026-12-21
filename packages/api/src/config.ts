import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envFile = process.env.PANEL_ENV_FILE ?? [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
].find((candidate) => existsSync(candidate));
if (envFile) process.loadEnvFile(envFile);

const integer = (value: string | undefined, fallback: number, min: number, max: number) => {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Expected an integer from ${min} to ${max}`);
  }
  return parsed;
};

const dataDir = path.resolve(process.env.PANEL_DATA_DIR ?? './data');

export const config = {
  envFile: envFile ? path.resolve(envFile) : undefined,
  host: process.env.PANEL_HOST ?? '127.0.0.1',
  port: integer(process.env.PANEL_PORT, 8080, 1, 65535),
  dataDir,
  databasePath: path.join(dataDir, 'panel.sqlite'),
  sitesDir: path.join(dataDir, 'sites'),
  backupsDir: path.resolve(process.env.PANEL_BACKUP_DIR ?? path.join(dataDir, 'backups')),
  tempDir: path.join(dataDir, 'tmp'),
  logsDir: path.join(dataDir, 'logs'),
  sessionTtlHours: integer(process.env.PANEL_SESSION_TTL_HOURS, 12, 1, 168),
  secureCookies: process.env.PANEL_SECURE_COOKIES === undefined
    ? process.env.NODE_ENV === 'production'
    : process.env.PANEL_SECURE_COOKIES === 'true',
  trustProxy: (process.env.PANEL_TRUST_PROXY ?? '').split(',').map((v) => v.trim()).filter(Boolean),
  maxUploadBytes: integer(process.env.PANEL_MAX_UPLOAD_BYTES, 1024 * 1024 * 1024, 1024, 10 * 1024 ** 3),
  maxUploadChunkBytes: integer(process.env.PANEL_MAX_UPLOAD_CHUNK_BYTES, 8 * 1024 * 1024, 256 * 1024, 64 * 1024 ** 2),
  maxArchiveEntries: integer(process.env.PANEL_MAX_ARCHIVE_ENTRIES, 10_000, 1, 100_000),
  maxArchiveBytes: integer(process.env.PANEL_MAX_ARCHIVE_UNCOMPRESSED_BYTES, 5 * 1024 ** 3, 1024, 100 * 1024 ** 3),
  maxConcurrentDeployments: integer(process.env.PANEL_MAX_CONCURRENT_DEPLOYMENTS, 1, 1, 4),
  deploymentTimeoutMs: integer(process.env.PANEL_DEPLOYMENT_TIMEOUT_SECONDS, 600, 30, 3600) * 1000,
  releaseRetention: integer(process.env.PANEL_RELEASE_RETENTION, 5, 1, 20),
  backupRetention: integer(process.env.PANEL_BACKUP_RETENTION, 10, 1, 100),
  mariadbEnabled: process.env.PANEL_MARIADB_ENABLED === 'true',
  webDistDir: process.env.PANEL_WEB_DIST
    ? path.resolve(process.env.PANEL_WEB_DIST)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist'),
};
