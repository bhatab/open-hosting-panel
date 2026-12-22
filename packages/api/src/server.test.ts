import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { WebsiteRow } from './database.js';
const testData = mkdtempSync(path.join(os.tmpdir(), 'hosting-panel-test-'));
const panelEnvFile = path.join(testData, 'panel.env');
writeFileSync(panelEnvFile, 'PANEL_TEST_SETTING=before-backup\n', { mode: 0o600 });
process.env.PANEL_DATA_DIR = testData;
process.env.PANEL_WEB_DIST = path.join(testData, 'web-dist');
process.env.NODE_ENV = 'production';
process.env.PANEL_ENV_FILE = panelEnvFile;
process.env.PANEL_DIRECT_HTTPS_ENABLED = 'true';
process.env.PANEL_TRUST_PROXY = '127.0.0.1,::1';
mkdirSync(process.env.PANEL_WEB_DIST, { recursive: true });
writeFileSync(path.join(process.env.PANEL_WEB_DIST, 'index.html'), '<!doctype html><title>Test panel</title>');

const database = await import('./database.js');
const { initializeStorage, migrate, closeDatabase } = database;
const { buildServer } = await import('./server.js');
const { hashPassword, verifyPassword } = await import('./auth.js');
const { assertDomain, renderServerBlock } = await import('./nginx.js');
const { normalizeRelativePath } = await import('./filesystem.js');
const { siteRoot } = await import('./database.js');
const { composerInstallCommand, dependencyInstallCommand } = await import('./deployments.js');
const { readWebsitePhpErrorLog } = await import('./runtime.js');
const { createBackup, listBackups, restoreBackup } = await import('./backup.js');
const { purgeExpiredUploads, removeUploadSession } = await import('./uploadSessions.js');

let app: Awaited<ReturnType<typeof buildServer>>;

function zipFile(name: string, contents: string) {
  const filename = Buffer.from(name);
  const data = Buffer.from(contents);
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30 + filename.length + data.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30);
  data.copy(local, 30 + filename.length);
  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(filename.length, 28);
  central.writeUInt32LE(0x81a40000, 38);
  filename.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

async function multipartChunk(fields: Record<string, string>, contents: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set('chunk', new Blob([contents]), 'upload.bin');
  const request = new Request('http://localhost/upload', { method: 'POST', body: form });
  return { contentType: request.headers.get('content-type')!, payload: Buffer.from(await request.arrayBuffer()) };
}

beforeAll(async () => {
  process.umask(0o077);
  await initializeStorage();
  migrate();
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
  closeDatabase();
  rmSync(testData, { recursive: true, force: true });
});

describe('security primitives', () => {
  it('hashes passwords and rejects a mismatch', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash).not.toContain('correct horse');
    await expect(verifyPassword('correct horse battery staple', hash)).resolves.toBe(true);
    await expect(verifyPassword('different password', hash)).resolves.toBe(false);
  });

  it('normalizes domains and rejects invalid hostnames', () => {
    expect(assertDomain('Example.COM')).toBe('example.com');
    expect(assertDomain('*.example.org')).toBe('*.example.org');
    expect(() => assertDomain('example.com/path')).toThrow();
    expect(() => assertDomain('-bad.example.com')).toThrow();
  });

  it('renders apex and wildcard hostnames for an Nginx website route', () => {
    const rendered = renderServerBlock({
      id: randomUUID(), type: 'static', domains_json: '["example.org","*.example.org"]',
      tls_certificate: null, tls_key: null, force_https: 0,
      index_files_json: '["index.html"]', error_page_404: null,
      document_root: '', spa_fallback: 0,
    } as WebsiteRow);
    expect(rendered).toContain('server_name example.org *.example.org;');
  });

  it('rejects path traversal and backslash paths', () => {
    expect(normalizeRelativePath('assets/logo.svg')).toBe('assets/logo.svg');
    expect(() => normalizeRelativePath('../secret')).toThrow();
    expect(() => normalizeRelativePath('assets\\secret')).toThrow();
  });
});

describe('deployment package manager selection', () => {
  it('uses clean or frozen installs for recognized lockfiles', () => {
    expect(dependencyInstallCommand(new Set(['package.json', 'package-lock.json']))).toEqual(['npm', 'ci']);
    expect(dependencyInstallCommand(new Set(['package.json', 'pnpm-lock.yaml']))).toEqual(['pnpm', 'install', '--frozen-lockfile']);
    expect(dependencyInstallCommand(new Set(['package.json', 'yarn.lock']))).toEqual(['yarn', 'install', '--frozen-lockfile']);
    expect(dependencyInstallCommand(new Set(['package.json', 'bun.lock']))).toEqual(['bun', 'install', '--frozen-lockfile']);
  });

  it('does not run a package manager when there is no manifest', () => {
    expect(dependencyInstallCommand(new Set(['index.html']))).toBeNull();
  });

  it('installs locked PHP dependencies without development packages', () => {
    expect(composerInstallCommand(new Set(['composer.json', 'composer.lock']))).toEqual([
      '/usr/bin/composer', 'install', '--no-interaction', '--prefer-dist', '--no-dev', '--optimize-autoloader',
    ]);
    expect(composerInstallCommand(new Set(['index.php']))).toBeNull();
  });
});

describe('PHP Nginx access rules', () => {
  it('places protected source and private paths ahead of the general PHP handler', () => {
    const site = {
      id: randomUUID(), name: 'PHP app', type: 'php' as const, domains_json: '["php.example.test"]',
      enabled: 1, document_root: 'public', spa_fallback: 0, runtime_port: null, start_command: null, build_command: null,
      environment_json: '{}', tls_certificate: null, tls_key: null, force_https: 0,
      index_files_json: '["index.php","index.html"]', error_page_404: null,
      php_upload_limit_mb: 64, php_execution_limit_seconds: 60,
      status: 'configured', runtime_desired: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    const rendered = renderServerBlock(site);
    const protectedSources = rendered.indexOf('location ~* ^/(?:\\.env');
    const protectedExtensions = rendered.indexOf('location ~* \\.');
    const phpHandler = rendered.indexOf('location ~ \\.php$');
    expect(protectedSources).toBeGreaterThan(-1);
    expect(protectedExtensions).toBeGreaterThan(-1);
    expect(protectedSources).toBeLessThan(phpHandler);
    expect(protectedExtensions).toBeLessThan(phpHandler);
    expect(rendered).toContain('location ~* ^/(?:vendor|storage|cache)/.*\\.(?:php[0-9]+|phtml|phar|phps)');
    expect(rendered).toContain('client_max_body_size 128m;');
  });
});

describe('PHP error log access', () => {
  it('reads website-scoped PHP output and ignores a symbolic link', async () => {
    const siteId = randomUUID();
    const directory = path.join(testData, 'logs', 'php', siteId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'error.log'), 'PHP warning from the site');
    await expect(readWebsitePhpErrorLog(siteId)).resolves.toContain('PHP warning from the site');
    rmSync(path.join(directory, 'error.log'));
    await import('node:fs/promises').then(({ symlink }) => symlink('/etc/passwd', path.join(directory, 'error.log')));
    await expect(readWebsitePhpErrorLog(siteId)).resolves.toBe('');
  });

  it('caps large PHP logs while retaining one recent snapshot', async () => {
    const siteId = randomUUID();
    const directory = path.join(testData, 'logs', 'php', siteId);
    mkdirSync(directory, { recursive: true });
    const logPath = path.join(directory, 'error.log');
    writeFileSync(logPath, Buffer.alloc(10 * 1024 * 1024 + 1, 'x'));
    const recent = await readWebsitePhpErrorLog(siteId);
    expect(recent).toHaveLength(100_000);
    expect(statSync(logPath).size).toBe(0);
    expect(statSync(`${logPath}.1`).size).toBe(10 * 1024 * 1024);
  });
});

describe('administrator and website API', () => {
  it('serves the production interface from the configured static directory', async () => {
    const response = await app.inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<title>Test panel</title>');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('serves allowed static assets and rejects non-canonical paths outside the asset root', async () => {
    mkdirSync(path.join(process.env.PANEL_WEB_DIST!, 'assets'), { recursive: true });
    writeFileSync(path.join(process.env.PANEL_WEB_DIST!, 'assets', 'app.js'), 'window.appReady = true;');
    writeFileSync(path.join(process.env.PANEL_WEB_DIST!, 'morrow-panel.svg'), '<svg></svg>');
    writeFileSync(path.join(testData, 'private.txt'), 'private data');
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain('window.appReady');
    const icon = await app.inject({ method: 'GET', url: '/morrow-panel.svg' });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['content-type']).toContain('image/svg+xml');

    for (const url of ['/assets/../private.txt', '/assets/%2e%2e/private.txt', '/assets/%252e%252e/private.txt']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.body).not.toContain('private data');
    }
  });

  it('requires setup before login, then enforces session and CSRF for changes', async () => {
    const beforeSetup = await app.inject({ method: 'GET', url: '/api/auth/session' });
    expect(beforeSetup.json()).toMatchObject({ setupComplete: false, authenticated: false });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'a sufficiently long password' } });
    expect(setup.statusCode).toBe(201);
    const csrfToken = setup.json().csrfToken as string;
    const cookie = setup.cookies.find((item) => item.name === 'panel_session')?.value;
    expect(cookie).toBeTruthy();
    const sessionCookie = String(setup.headers['set-cookie']);
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=Strict');

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const failedLogin = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'incorrect password' }, remoteAddress: '127.0.0.5',
      });
      expect(failedLogin.statusCode).toBe(401);
    }
    const limitedLogin = await app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'incorrect password' }, remoteAddress: '127.0.0.5',
    });
    expect(limitedLogin.statusCode).toBe(429);
    expect(limitedLogin.json().error).toBe('Too many requests. Try again later.');

    const anonymous = await app.inject({ method: 'GET', url: '/api/websites' });
    expect(anonymous.statusCode).toBe(401);
    const noCsrf = await app.inject({ method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, payload: { name: 'Docs', type: 'static', domains: ['docs.example.com'] } });
    expect(noCsrf.statusCode).toBe(403);

    const unavailableRuntime = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'Runtime site', type: 'node', domains: ['runtime.example.test'] },
    });
    expect(unavailableRuntime.statusCode).toBe(501);
    expect(unavailableRuntime.json().error).toContain('Node.js hosting is not available');
    const unavailablePhp = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'PHP site', type: 'php', domains: ['php.example.test'] },
    });
    expect(unavailablePhp.statusCode).toBe(501);
    const unavailableDatabaseList = await app.inject({ method: 'GET', url: '/api/databases', cookies: { panel_session: cookie! } });
    expect(unavailableDatabaseList.statusCode).toBe(501);

    const created = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'Docs', type: 'static', domains: ['docs.example.com', 'www.docs.example.com'] },
    });
    expect(created.statusCode).toBe(201);
    const website = created.json() as { id: string; domains: string[]; status: string };
    expect(website.domains).toEqual(['docs.example.com', 'www.docs.example.com']);
    expect(website.status).toBe('configured');
    expect(created.json()).toMatchObject({ phpUploadLimitMb: 64, phpExecutionLimitSeconds: 60 });
    const simultaneousCreates = await Promise.all([1, 2].map(() => app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'Concurrent website', type: 'static', domains: ['concurrent.example.com'] },
    })));
    expect(simultaneousCreates.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    const concurrentWinner = simultaneousCreates.find((response) => response.statusCode === 201)!.json() as { id: string };
    const concurrentCleanup = await app.inject({ method: 'DELETE', url: `/api/websites/${concurrentWinner.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken } });
    expect(concurrentCleanup.statusCode).toBe(204);
    const nonPhpErrorLog = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/php/logs`, cookies: { panel_session: cookie! } });
    expect(nonPhpErrorLog.statusCode).toBe(400);
    const invalidPhpSettings = await app.inject({
      method: 'PATCH', url: `/api/websites/${website.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { phpUploadLimitMb: 128 },
    });
    expect(invalidPhpSettings.statusCode).toBe(400);
    const unsafeIndex = await app.inject({
      method: 'PATCH', url: `/api/websites/${website.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { indexFiles: ['../outside.html'] },
    });
    expect(unsafeIndex.statusCode).toBe(400);
    const unavailableDatabase = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/database`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
    });
    expect(unavailableDatabase.statusCode).toBe(501);

    const tlsSettings = await app.inject({
      method: 'PATCH', url: `/api/websites/${website.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { tlsCertificatePath: '/etc/ssl/example/fullchain.pem', tlsKeyPath: '/etc/ssl/example/privkey.pem', forceHttps: true,
        indexFiles: ['home.html', 'index.html'], errorPage404: 'not-found.html', spaFallback: true },
    });
    expect(tlsSettings.statusCode).toBe(200);
    expect(tlsSettings.json()).toMatchObject({ tlsCertificatePath: '/etc/ssl/example/fullchain.pem', forceHttps: true });
    const nginxConfig = readFileSync(path.join(testData, 'nginx', 'sites', `${website.id}.conf`), 'utf8');
    expect(nginxConfig).toContain('listen 443 ssl;');
    expect(nginxConfig).toContain('ssl_certificate_key "/etc/ssl/example/privkey.pem";');
    expect(nginxConfig).toContain('geo $remote_addr $panel_trusted_proxy_');
    expect(nginxConfig).toContain('127.0.0.1 1;');
    expect(nginxConfig).toContain('::1 1;');
    expect(nginxConfig).toContain('"http:https:1" 0;');
    expect(nginxConfig).toContain('index home.html index.html;');
    expect(nginxConfig).toContain('error_page 404 /not-found.html;');
    expect(nginxConfig).toContain('add_header Cache-Control "public";');
    expect(nginxConfig).toContain('try_files $uri $uri/ /home.html;');

    const deploymentHistory = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/deployments`, cookies: { panel_session: cookie! } });
    expect(deploymentHistory.statusCode).toBe(200);
    expect(deploymentHistory.json()).toEqual([]);
    const unavailableDeployment = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/deployments`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
    });
    expect(unavailableDeployment.statusCode).toBe(400);

    const createFile = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/text`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { path: 'public/index.html', content: '<h1>hello</h1>', createOnly: true },
    });
    expect(createFile.statusCode).toBe(200);
    const readFile = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files/text?path=public%2Findex.html`, cookies: { panel_session: cookie! } });
    expect(readFile.json().content).toBe('<h1>hello</h1>');
    const renameFile = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/rename`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { path: 'public/index.html', newPath: 'public/home.html' },
    });
    expect(renameFile.statusCode).toBe(200);
    const download = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files/download?path=public%2Fhome.html`, cookies: { panel_session: cookie! } });
    expect(download.body).toBe('<h1>hello</h1>');
    const uploadId = randomUUID();
    const firstChunk = await multipartChunk({ uploadId, path: 'public/chunked.txt', offset: '0', total: '10' }, 'hello');
    const firstUpload = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/upload/chunk`, cookies: { panel_session: cookie! },
      headers: { 'x-csrf-token': csrfToken, 'content-type': firstChunk.contentType }, payload: firstChunk.payload,
    });
    expect(firstUpload.statusCode).toBe(202);
    expect(firstUpload.json()).toMatchObject({ receivedBytes: 5, complete: false });
    const duplicateChunk = await multipartChunk({ uploadId, path: 'public/chunked.txt', offset: '0', total: '10' }, 'world');
    const wrongOffset = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/upload/chunk`, cookies: { panel_session: cookie! },
      headers: { 'x-csrf-token': csrfToken, 'content-type': duplicateChunk.contentType }, payload: duplicateChunk.payload,
    });
    expect(wrongOffset.statusCode).toBe(409);
    const resumeState = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files/upload/${uploadId}`, cookies: { panel_session: cookie! } });
    expect(resumeState.json()).toMatchObject({ receivedBytes: 5, totalBytes: 10 });
    const secondChunk = await multipartChunk({ uploadId, path: 'public/chunked.txt', offset: '5', total: '10' }, 'world');
    const secondUpload = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/upload/chunk`, cookies: { panel_session: cookie! },
      headers: { 'x-csrf-token': csrfToken, 'content-type': secondChunk.contentType }, payload: secondChunk.payload,
    });
    expect(secondUpload.statusCode).toBe(201);
    const uploadedText = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files/text?path=public%2Fchunked.txt`, cookies: { panel_session: cookie! } });
    expect(uploadedText.json().content).toBe('helloworld');
    const uploadDirectory = path.join(testData, 'tmp', 'uploads');
    mkdirSync(uploadDirectory, { recursive: true });
    const staleUploadId = randomUUID();
    const stalePart = path.join(uploadDirectory, `${staleUploadId}.part`);
    const staleChunk = path.join(uploadDirectory, `${staleUploadId}.${randomUUID()}.chunk`);
    const activeUploadId = randomUUID();
    const activePart = path.join(uploadDirectory, `${activeUploadId}.part`);
    const activeChunk = path.join(uploadDirectory, `${activeUploadId}.${randomUUID()}.chunk`);
    writeFileSync(stalePart, 'abandoned upload');
    writeFileSync(staleChunk, 'abandoned chunk');
    writeFileSync(activePart, 'active upload');
    writeFileSync(activeChunk, 'in-flight chunk');
    const expiredTime = new Date(Date.now() - 25 * 3600_000);
    utimesSync(stalePart, expiredTime, expiredTime);
    utimesSync(staleChunk, expiredTime, expiredTime);
    utimesSync(activePart, expiredTime, expiredTime);
    utimesSync(activeChunk, expiredTime, expiredTime);
    const createdAt = new Date();
    database.db.prepare(`INSERT INTO upload_sessions(id, website_id, relative_path, total_bytes, received_bytes, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, 100, 5, ?, ?, ?)`).run(activeUploadId, website.id, 'public/active.bin', createdAt.toISOString(), createdAt.toISOString(), new Date(createdAt.getTime() + 24 * 3600_000).toISOString());
    await purgeExpiredUploads();
    expect(existsSync(stalePart)).toBe(false);
    expect(existsSync(staleChunk)).toBe(false);
    expect(existsSync(activePart)).toBe(true);
    expect(existsSync(activeChunk)).toBe(true);
    await removeUploadSession(activeUploadId, website.id);
    await purgeExpiredUploads();
    expect(existsSync(activeChunk)).toBe(false);
    const listing = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files?path=public&limit=1`, cookies: { panel_session: cookie! } });
    expect(listing.json()).toMatchObject({ total: 2, offset: 0, limit: 1, items: [{ name: 'chunked.txt', type: 'file' }] });
    writeFileSync(path.join(siteRoot(website.id), 'public', 'bundle.zip'), zipFile('nested/readme.txt', 'archive content'));
    const extraction = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/extract`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { path: 'public/bundle.zip' },
    });
    expect(extraction.statusCode).toBe(201);
    const extracted = await app.inject({ method: 'GET', url: `/api/websites/${website.id}/files/text?path=public%2Fbundle%2Fnested%2Freadme.txt`, cookies: { panel_session: cookie! } });
    expect(extracted.json().content).toBe('archive content');
    const unsafeArchivePath = path.join(siteRoot(website.id), 'public', 'unsafe.zip');
    writeFileSync(unsafeArchivePath, zipFile('../escaped.txt', 'must not escape'));
    const unsafeExtraction = await app.inject({
      method: 'POST', url: `/api/websites/${website.id}/files/extract`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { path: 'public/unsafe.zip' },
    });
    expect(unsafeExtraction.statusCode).toBe(400);
    expect(existsSync(path.join(siteRoot(website.id), 'escaped.txt'))).toBe(false);

    const duplicate = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'Duplicate', type: 'static', domains: ['docs.example.com'] },
    });
    expect(duplicate.statusCode).toBe(400);
    const duplicateName = await app.inject({
      method: 'POST', url: '/api/websites', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { name: 'docs', type: 'static', domains: ['other.example.com'] },
    });
    expect(duplicateName.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/api/websites', cookies: { panel_session: cookie! } })).json()).toHaveLength(1);

    const disabled = await app.inject({
      method: 'PATCH', url: `/api/websites/${website.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken }, payload: { enabled: false },
    });
    expect(disabled.json()).toMatchObject({ enabled: false });
    const deleted = await app.inject({ method: 'DELETE', url: `/api/websites/${website.id}`, cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken } });
    expect(deleted.statusCode).toBe(204);

    const rejectedPassword = await app.inject({
      method: 'POST', url: '/api/auth/password', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { currentPassword: 'wrong password', newPassword: 'a different sufficiently long password' },
    });
    expect(rejectedPassword.statusCode).toBe(401);
    const changedPassword = await app.inject({
      method: 'POST', url: '/api/auth/password', cookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
      payload: { currentPassword: 'a sufficiently long password', newPassword: 'a different sufficiently long password' },
    });
    expect(changedPassword.statusCode).toBe(200);
    const newCsrfToken = changedPassword.json().csrfToken as string;
    const newCookie = changedPassword.cookies.find((item) => item.name === 'panel_session')?.value;
    expect(newCookie).toBeTruthy();
    expect((await app.inject({ method: 'GET', url: '/api/websites', cookies: { panel_session: cookie! } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/websites', cookies: { panel_session: newCookie! } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'a sufficiently long password' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'a different sufficiently long password' } })).statusCode).toBe(200);
    expect(newCsrfToken).toBeTruthy();
  });

  it('persists SQLite data atomically across process-style reopen', async () => {
    database.db.prepare('INSERT OR IGNORE INTO administrator(id, password_hash, created_at) VALUES (1, ?, ?)')
      .run('test-hash', new Date().toISOString());
    const row = database.db.prepare('SELECT password_hash FROM administrator WHERE id = 1').get();
    expect(row?.password_hash).toBeTruthy();
    database.closeDatabase();
    await database.initializeStorage();
    database.migrate();
    const reopened = database.db.prepare('SELECT password_hash FROM administrator WHERE id = 1').get();
    expect(reopened?.password_hash).toBeTruthy();
  });

  it('restores a consistent SQLite snapshot and site files while offline', async () => {
    const fixtureDir = path.join(testData, 'sites', 'backup-fixture');
    const tlsDirectory = path.join(testData, 'tls-fixture');
    const certificatePath = path.join(tlsDirectory, 'certificate.pem');
    const privateKeyPath = path.join(tlsDirectory, 'private-key.pem');
    mkdirSync(fixtureDir, { recursive: true });
    mkdirSync(tlsDirectory, { recursive: true });
    writeFileSync(path.join(fixtureDir, 'index.html'), 'original');
    writeFileSync(certificatePath, 'original certificate\n', { mode: 0o640 });
    chmodSync(certificatePath, 0o640);
    writeFileSync(privateKeyPath, 'original private key\n', { mode: 0o600 });
    database.db.prepare(`INSERT INTO websites(id, name, type, domains_json, document_root, environment_json, tls_certificate, tls_key, created_at, updated_at)
      VALUES (?, ?, 'static', ?, '', '{}', ?, ?, ?, ?)`)
      .run(randomUUID(), 'backup TLS fixture', '["backup.example.test"]', certificatePath, privateKeyPath, new Date().toISOString(), new Date().toISOString());
    closeDatabase();
    closeDatabase();
    try {
      const snapshot = await createBackup();
      const manifest = JSON.parse(readFileSync(path.join(snapshot.path, 'manifest.json'), 'utf8')) as { version: number; hostFiles: Array<{ path: string; mode: number }> };
      expect(manifest.version).toBe(3);
      expect(manifest.hostFiles.some((entry) => entry.path === realpathSync(panelEnvFile))).toBe(true);
      expect(manifest.hostFiles.some((entry) => entry.path === realpathSync(certificatePath) && entry.mode === 0o640)).toBe(true);
      expect(manifest.hostFiles.some((entry) => entry.path === realpathSync(privateKeyPath) && entry.mode === 0o600)).toBe(true);
      writeFileSync(path.join(fixtureDir, 'index.html'), 'modified');
      writeFileSync(panelEnvFile, 'PANEL_TEST_SETTING=after-backup\n');
      writeFileSync(certificatePath, 'modified certificate\n');
      writeFileSync(privateKeyPath, 'modified private key\n');
      mkdirSync(path.join(fixtureDir, 'new-directory'), { recursive: true });

      const restored = await restoreBackup(snapshot.id);
      expect(restored.safetyBackupId).toBeTruthy();
      expect(existsSync(path.join(testData, '.restore-required'))).toBe(true);
      expect(readFileSync(path.join(fixtureDir, 'index.html'), 'utf8')).toBe('original');
      expect(readFileSync(panelEnvFile, 'utf8')).toBe('PANEL_TEST_SETTING=before-backup\n');
      expect(readFileSync(certificatePath, 'utf8')).toBe('original certificate\n');
      expect(readFileSync(privateKeyPath, 'utf8')).toBe('original private key\n');
      expect(statSync(certificatePath).mode & 0o777).toBe(0o640);
      expect(statSync(privateKeyPath).mode & 0o777).toBe(0o600);
      expect(() => readFileSync(path.join(fixtureDir, 'new-directory'))).toThrow();

      await initializeStorage();
      migrate();
      const backups = await listBackups();
      expect(backups.map((backup) => backup.id)).toContain(snapshot.id);
      expect(backups.some((backup) => backup.id === restored.safetyBackupId)).toBe(true);
    } finally {
      closeDatabase();
      await initializeStorage();
      migrate();
    }
  });
});
