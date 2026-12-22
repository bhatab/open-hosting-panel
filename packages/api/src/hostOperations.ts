import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteRoot } from './database.js';

const hostOpsEnabled = process.env.PANEL_HOSTOPS_ENABLED === 'true';
const phpEnabled = process.env.PANEL_PHP_ENABLED === 'true';
const nodeEnabled = process.env.PANEL_NODE_ENABLED === 'true';
const mariadbEnabled = process.env.PANEL_MARIADB_ENABLED === 'true';
const hostOpsPath = process.env.PANEL_HOSTOPS_PATH?.trim() || '/usr/local/libexec/hosting-panel-hostops';
const sudoPath = process.env.PANEL_SUDO_BIN?.trim() || '/usr/bin/sudo';
const nodePath = process.env.PANEL_NODE_BIN?.trim() || '/usr/bin/node';
const runnerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'siteRunner.js');

export function runtimeCapabilities() {
  return {
    static: true,
    php: hostOpsEnabled && phpEnabled,
    node: hostOpsEnabled && nodeEnabled,
    nextjs: hostOpsEnabled && nodeEnabled,
    directHttps: process.env.PANEL_DIRECT_HTTPS_ENABLED === 'true',
    mariadb: hostOpsEnabled && mariadbEnabled,
  };
}

export function hostOperationsAvailable() {
  return hostOpsEnabled;
}

function checkedSiteId(siteId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(siteId)) {
    throw new Error('Invalid website identifier for host operation');
  }
  return siteId.toLowerCase();
}

async function run(operation: string, siteId?: string, input?: string, extraArgs: string[] = []) {
  if (!hostOpsEnabled) throw new Error('Host operations are not installed in this environment');
  const args = siteId === undefined ? [operation, ...extraArgs] : [operation, checkedSiteId(siteId), ...extraArgs];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(sudoPath, ['-n', hostOpsPath, ...args], {
      shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { stderr += chunk.slice(0, 4096); });
    if (input !== undefined) child.stdin!.end(input);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `Host operation ${operation} failed with status ${code}`)));
  });
}

export const ensureSiteAccount = (siteId: string) => run('site-ensure', siteId);
export const removeSiteAccount = (siteId: string) => run('site-remove', siteId);
export const ensurePhpPool = (siteId: string, uploadLimitMb: number, executionLimitSeconds: number) =>
  run('php-pool-ensure', siteId, undefined, [String(uploadLimitMb), String(executionLimitSeconds)]);
export const removePhpPool = (siteId: string) => run('php-pool-remove', siteId);
export const createWebsiteDatabase = (siteId: string, password: string) => run('mariadb-create', siteId, `${password}\n`);
export const removeWebsiteDatabase = (siteId: string) => run('mariadb-remove', siteId);

export function spawnSiteRunner(siteId: string, mode: 'start') {
  if (!hostOpsEnabled || !nodeEnabled) throw new Error('Node.js process management is not installed in this environment');
  return spawn(sudoPath, ['-n', hostOpsPath, 'run-site', checkedSiteId(siteId), nodePath, runnerPath, siteId, mode, siteRoot(siteId)], {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as ChildProcess;
}

export function spawnSiteCommand(siteId: string, command: string[], workingDirectory: string, environment: Record<string, string>) {
  if (!hostOpsEnabled) throw new Error('Host command management is not installed in this environment');
  return spawn(sudoPath, ['-n', hostOpsPath, 'run-site', checkedSiteId(siteId), nodePath, runnerPath,
    siteId, 'command', siteRoot(siteId), JSON.stringify(command), workingDirectory, JSON.stringify({
      ...environment,
      PANEL_WEBSITE_ID: siteId,
      PANEL_WEBSITE_DATA_DIR: path.join(siteRoot(siteId), '.hosting-panel', 'data'),
    })], {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as ChildProcess;
}
