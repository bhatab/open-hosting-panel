import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const testData = mkdtempSync(path.join(os.tmpdir(), 'hosting-panel-deploy-test-'));
const helperDir = path.join(testData, 'helpers');
const hostopsPath = path.join(helperDir, 'hostops');
const sudoPath = path.join(helperDir, 'sudo');
const webDist = path.join(testData, 'web-dist');
mkdirSync(helperDir, { recursive: true });
mkdirSync(webDist, { recursive: true });
writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><title>Deployment test</title>');
writeFileSync(hostopsPath, `#!/bin/sh
set -eu
case "$1" in
  site-ensure|site-remove|nginx-test|nginx-reload) exit 0 ;;
  run-site)
    shift 2
    node_bin=$1
    shift 2
    exec "$node_bin" --import "$PANEL_TEST_TSX_LOADER" "$PANEL_TEST_SITE_RUNNER" "$@"
    ;;
  *) echo "Unexpected host operation: $1" >&2; exit 64 ;;
esac
`);
writeFileSync(sudoPath, `#!/bin/sh
set -eu
[ "$1" = -n ] || exit 64
shift
exec "$@"
`);
chmodSync(hostopsPath, 0o700);
chmodSync(sudoPath, 0o700);

process.env.PANEL_DATA_DIR = testData;
process.env.PANEL_WEB_DIST = webDist;
process.env.PANEL_ENV_FILE = '';
process.env.NODE_ENV = 'production';
process.env.PANEL_HOSTOPS_ENABLED = 'true';
process.env.PANEL_NODE_ENABLED = 'true';
process.env.PANEL_HOSTOPS_PATH = hostopsPath;
process.env.PANEL_SUDO_BIN = sudoPath;
process.env.PANEL_NODE_BIN = process.execPath;
process.env.PANEL_TEST_TSX_LOADER = fileURLToPath(import.meta.resolve('tsx'));
process.env.PANEL_TEST_SITE_RUNNER = fileURLToPath(new URL('./siteRunner.ts', import.meta.url));
process.env.PANEL_NGINX_ENABLED = 'false';
process.env.PANEL_DEPLOYMENT_TIMEOUT_SECONDS = '30';

const database = await import('./database.js');
const { initializeStorage, migrate, closeDatabase } = database;
const { buildServer } = await import('./server.js');
const { stopWebsiteRuntime } = await import('./runtime.js');
let app: Awaited<ReturnType<typeof buildServer>>;
let websiteId: string | undefined;
let runtimePort: number | undefined;

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDeployment(cookie: string, id: string, expected: string) {
  let detail: { state: string; log?: string } | undefined;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await app.inject({ method: 'GET', url: `/api/websites/${websiteId}/deployments/${id}`, cookies: { panel_session: cookie } });
    expect(response.statusCode).toBe(200);
    detail = response.json();
    if (detail.state === expected) return;
    if (detail.state === 'failed' || detail.state === 'canceled') break;
    await sleep(50);
  }
  throw new Error(`Deployment ${id} ended in ${detail?.state}; expected ${expected}.\n${detail?.log ?? ''}`);
}

async function expectRuntimeResponse(expected: string) {
  if (!runtimePort) throw new Error('The test website has no runtime port');
  let lastError = 'No response';
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${runtimePort}/`);
      const body = await response.text();
      if (response.ok && body === expected) return;
      lastError = `HTTP ${response.status}: ${body}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(50);
  }
  throw new Error(`Expected Node runtime to serve ${expected}; got ${lastError}`);
}

beforeAll(async () => {
  process.umask(0o077);
  await initializeStorage();
  migrate();
  app = await buildServer();
});

afterAll(async () => {
  if (websiteId) {
    const site = database.db.prepare('SELECT * FROM websites WHERE id = ?').get(websiteId) as import('./database.js').WebsiteRow | undefined;
    if (site) await stopWebsiteRuntime(site).catch(() => undefined);
  }
  await app.close();
  closeDatabase();
  rmSync(testData, { recursive: true, force: true });
});

describe('native Node deployment lifecycle', () => {
  it('builds releases, switches live traffic, and restores a previous release', async () => {
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'a sufficiently long password' } });
    expect(setup.statusCode).toBe(201);
    const cookie = setup.cookies.find((item) => item.name === 'panel_session')?.value;
    const csrf = setup.json().csrfToken as string;
    expect(cookie).toBeTruthy();
    const headers = { 'x-csrf-token': csrf };

    const created = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers,
      payload: { name: 'Node deployment test', type: 'node', domains: ['node-deployment.example.test'] },
    });
    expect(created.statusCode).toBe(201);
    websiteId = created.json().id as string;
    runtimePort = created.json().runtimePort as number;

    const settings = await app.inject({
      method: 'PATCH', url: `/api/websites/${websiteId}`, cookies: { panel_session: cookie! }, headers,
      payload: { startCommand: [process.execPath, 'server.js'], buildCommand: [process.execPath, 'build.js'], environment: { BUILD_MARKER: 'release-one' } },
    });
    expect(settings.statusCode).toBe(200);
    for (const [file, content] of [
      ['server.js', "const http=require('node:http');const fs=require('node:fs');http.createServer((_req,res)=>res.end(fs.readFileSync('built.txt','utf8'))).listen(Number(process.env.PORT),process.env.HOST);"],
      ['build.js', "const fs=require('node:fs');const path=require('node:path');fs.writeFileSync('built.txt',process.env.BUILD_MARKER);fs.mkdirSync(process.env.PANEL_WEBSITE_DATA_DIR,{recursive:true});const db=path.join(process.env.PANEL_WEBSITE_DATA_DIR,'app.sqlite');if(!fs.existsSync(db))fs.writeFileSync(db,'persistent-state');"],
    ]) {
      const saved = await app.inject({
        method: 'POST', url: `/api/websites/${websiteId}/files/text`, cookies: { panel_session: cookie! }, headers,
        payload: { path: file, content, createOnly: true },
      });
      expect(saved.statusCode).toBe(200);
    }

    const first = await app.inject({
      method: 'POST', url: `/api/websites/${websiteId}/deployments`, cookies: { panel_session: cookie! }, headers, payload: {},
    });
    expect(first.statusCode).toBe(202);
    await waitForDeployment(cookie!, first.json().id as string, 'succeeded');
    await expectRuntimeResponse('release-one');
    const dataFile = path.join(database.siteRoot(websiteId), '.hosting-panel', 'data', 'app.sqlite');
    expect(readFileSync(dataFile, 'utf8')).toBe('persistent-state');

    const update = await app.inject({
      method: 'PATCH', url: `/api/websites/${websiteId}`, cookies: { panel_session: cookie! }, headers,
      payload: { environment: { BUILD_MARKER: 'release-two' } },
    });
    expect(update.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST', url: `/api/websites/${websiteId}/deployments`, cookies: { panel_session: cookie! }, headers, payload: {},
    });
    expect(second.statusCode).toBe(202);
    await waitForDeployment(cookie!, second.json().id as string, 'succeeded');
    await expectRuntimeResponse('release-two');
    expect(readFileSync(dataFile, 'utf8')).toBe('persistent-state');

    const rollback = await app.inject({
      method: 'POST', url: `/api/websites/${websiteId}/deployments/${first.json().id}/rollback`,
      cookies: { panel_session: cookie! }, headers, payload: {},
    });
    expect(rollback.statusCode).toBe(202);
    await waitForDeployment(cookie!, rollback.json().id as string, 'rolled_back');
    await expectRuntimeResponse('release-one');
  }, 30_000);
});
