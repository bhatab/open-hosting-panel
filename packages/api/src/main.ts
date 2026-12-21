import { buildServer } from './server.js';
import { closeDatabase, db, initializeStorage, migrate, type WebsiteRow } from './database.js';
import { config } from './config.js';
import { purgeExpiredUploads } from './uploadSessions.js';
import { maintainPhpErrorLogs, restoreDesiredRuntimes, stopAllWebsiteRuntimes } from './runtime.js';
import { recoverInterruptedDeployments, stopAllDeployments } from './deployments.js';
import { reconcileAllWebsites } from './nginx.js';
import { ensurePhpPool, ensureSiteAccount, hostOperationsAvailable, runtimeCapabilities } from './hostOperations.js';
import { access, rm } from 'node:fs/promises';
import path from 'node:path';

process.umask(0o007);
await initializeStorage();
migrate();
recoverInterruptedDeployments();
await purgeExpiredUploads();
const restoreMarker = path.join(config.dataDir, '.restore-required');
const restoreRequired = await access(restoreMarker).then(() => true).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
if (restoreRequired) {
  const websites = db.prepare('SELECT * FROM websites').all() as WebsiteRow[];
  if (hostOperationsAvailable()) {
    for (const website of websites) {
      await ensureSiteAccount(website.id);
    }
  }
  await reconcileAllWebsites(websites);
  await rm(restoreMarker, { force: true });
}
if (hostOperationsAvailable() && runtimeCapabilities().php) {
  const phpWebsites = db.prepare("SELECT * FROM websites WHERE type = 'php'").all() as WebsiteRow[];
  for (const website of phpWebsites) await ensurePhpPool(website.id, website.php_upload_limit_mb, website.php_execution_limit_seconds);
}
const server = await buildServer();
await server.listen({ host: config.host, port: config.port });
await restoreDesiredRuntimes();
void maintainPhpErrorLogs().catch((error) => server.log.error({ err: error }, 'PHP log maintenance failed'));
const phpLogMaintenanceTimer = setInterval(() => {
  void maintainPhpErrorLogs().catch((error) => server.log.error({ err: error }, 'PHP log maintenance failed'));
}, 60_000);
phpLogMaintenanceTimer.unref();
server.log.info({ host: config.host, port: config.port, dataDir: config.dataDir }, 'Panel started');

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(phpLogMaintenanceTimer);
  server.log.info({ signal }, 'Panel shutting down');
  try {
    await stopAllDeployments();
    await stopAllWebsiteRuntimes();
    await server.close();
    closeDatabase();
    process.exitCode = 0;
  } catch (error) {
    server.log.error({ err: error }, 'Graceful shutdown failed');
    process.exitCode = 1;
  }
}
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });
