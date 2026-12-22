import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rm, stat, truncate, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { config } from './config.js';
import { db, publicWebsite, siteRoot, type WebsiteRow } from './database.js';
import { attachSession, clearSession, createSession, hashPassword, isSetupComplete, purgeExpiredSessions, requireCsrf, requireUser, verifyPassword } from './auth.js';
import { assertDomain, formatWebsiteStatus, reconcileWebsite } from './nginx.js';
import { ensureSafeDirectory, normalizeRelativePath, resolveSitePath } from './filesystem.js';
import { extractZip } from './archive.js';
import { getUploadSession, removeUploadSession, removeWebsiteUploadSessions, uploadPartPath, withUploadLock } from './uploadSessions.js';
import { createWebsiteDatabase, ensurePhpPool, ensureSiteAccount, hostOperationsAvailable, removePhpPool, removeSiteAccount, removeWebsiteDatabase, runtimeCapabilities } from './hostOperations.js';
import { readWebsitePhpErrorLog, readWebsiteRuntimeLog, restartWebsiteRuntime, startWebsiteRuntime, stopWebsiteRuntime } from './runtime.js';
import { cancelDeployment, deploymentRow, enqueueDeployment, enqueueRollback, listDeployments, readDeploymentLog } from './deployments.js';
import { createRuntimePortAllocator } from './runtimePorts.js';

const usernameSchema = z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9._-]+$/);
const setupSchema = z.object({ username: usernameSchema, password: z.string().min(12).max(256) });
const typeLabel = (type: WebsiteRow['type']) => ({ static: 'Static', php: 'PHP', node: 'Node.js', nextjs: 'Next.js' })[type];
const websiteSchema = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/),
  type: z.enum(['static', 'php', 'node', 'nextjs']),
  domains: z.array(z.string().min(1).max(253)).min(1).max(100),
  documentRoot: z.string().max(512).optional(),
  spaFallback: z.boolean().default(false),
});

function getWebsite(id: string) {
  return db.prepare('SELECT * FROM websites WHERE id = ?').get(id) as WebsiteRow | undefined;
}

function ensureNameAvailable(name: string, excludingId?: string) {
  const row = db.prepare('SELECT id FROM websites WHERE name = ? COLLATE NOCASE').get(name) as { id: string } | undefined;
  if (row && row.id !== excludingId) throw new Error('A website with this name is already in use');
}

function normalizeDomains(domains: string[]) {
  const result = [...new Set(domains.map(assertDomain))];
  if (!result.length) throw new Error('At least one domain is required');
  return result;
}

function ensureNoDomainConflict(domains: string[], excludingId?: string) {
  const rows = db.prepare('SELECT id, domains_json FROM websites').all() as Array<{ id: string; domains_json: string }>;
  const overlaps = (left: string, right: string) => {
    if (left === right) return true;
    const leftWildcard = left.startsWith('*.');
    const rightWildcard = right.startsWith('*.');
    const leftBase = leftWildcard ? left.slice(2) : left;
    const rightBase = rightWildcard ? right.slice(2) : right;
    if (leftWildcard && !rightWildcard) return rightBase !== leftBase && rightBase.endsWith(`.${leftBase}`);
    if (rightWildcard && !leftWildcard) return leftBase !== rightBase && leftBase.endsWith(`.${rightBase}`);
    return leftWildcard && rightWildcard && (leftBase.endsWith(`.${rightBase}`) || rightBase.endsWith(`.${leftBase}`));
  };
  for (const row of rows) {
    if (row.id === excludingId) continue;
    const present = JSON.parse(row.domains_json) as string[];
    const conflict = present.find((domain) => domains.some((candidate) => overlaps(domain, candidate)));
    if (conflict) throw new Error(`Domain ${conflict} is already assigned to another website`);
  }
}

async function isPortAvailable(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

const runtimePortAllocator = createRuntimePortAllocator(
  (port) => Boolean(db.prepare('SELECT 1 FROM websites WHERE runtime_port = ?').get(port)),
  isPortAvailable,
);

function normalizeDocumentRoot(value: string | undefined, type: WebsiteRow['type']) {
  if (value === undefined) return type === 'php' ? 'public' : '';
  if (value === '' || value === '.') return '';
  return normalizeRelativePath(value);
}

function parseRouteError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE') return { statusCode: 413, message: 'Upload chunk exceeds the configured chunk size' };
  if (code === 'EEXIST') return { statusCode: 409, message: 'A file already exists at this path' };
  if (code === 'ENOENT') return { statusCode: 404, message: 'The requested file or directory was not found' };
  const message = error instanceof Error ? error.message : 'Operation failed';
  if (/MariaDB preflight check failed/i.test(message)) {
    return { statusCode: 503, message: 'MariaDB is running, but local root authentication is unavailable. Check the MariaDB socket permissions and confirm the panel service uses its hosting-panel account.' };
  }
  if (/Upload session|upload offset|Unexpected upload offset|already exists|already in use/i.test(message)) return { statusCode: 409, message };
  if (/deployment is already running|deployment queue is full/i.test(message)) return { statusCode: 409, message };
  if (/Invalid domain|Invalid path|invalid relative path|Path traversal|outside this website|Symbolic links|already assigned|Missing website|not found|Invalid upload|website-relative|Upload metadata|not a directory|only available for Node|Enable this website|successful deployment|release path is invalid|Archive contains|Archive symbolic links|Archive special files|Archive expands/i.test(message)) {
    return { statusCode: 400, message };
  }
  return { statusCode: 500, message: 'The operation failed. Check the panel logs for details.' };
}

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.PANEL_LOG_LEVEL ?? 'info' },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: config.trustProxy.length > 0 ? config.trustProxy : false,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 100, fields: 100 } });
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => { attachSession(request); });
  app.addHook('preHandler', async (request, reply) => { requireCsrf(request, reply); });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (_request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    else if (process.env.NODE_ENV === 'production') {
      reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    }
    return payload;
  });
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.statusCode === 413) return reply.code(413).send({ error: 'Request exceeds the configured size limit' });
    if (error.statusCode === 429) return reply.code(429).send({ error: 'Too many requests. Try again later.' });
    if (error.validation) return reply.code(400).send({ error: 'Invalid request data', details: error.validation });
    request.log.error({ err: error }, 'Request failed');
    const result = parseRouteError(error);
    return reply.code(result.statusCode).send({ error: result.message });
  });

  app.get('/api/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));
  app.get('/api/config', { preHandler: requireUser }, async () => ({ uploadChunkBytes: config.maxUploadChunkBytes, maxUploadBytes: config.maxUploadBytes, runtimes: runtimeCapabilities() }));
  app.get('/api/auth/session', async (request) => ({ setupComplete: isSetupComplete(), authenticated: Boolean(request.user), csrfToken: request.user?.csrfToken ?? null }));
  app.post('/api/auth/setup', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    if (isSetupComplete()) return reply.code(409).send({ error: 'Administrator setup is already complete' });
    const parsed = setupSchema.parse(request.body);
    const encoded = await hashPassword(parsed.password);
    const now = new Date().toISOString();
    try {
      db.prepare('INSERT INTO administrator(id, username, password_hash, created_at) VALUES (1, ?, ?, ?)').run(parsed.username, encoded, now);
    } catch {
      return reply.code(409).send({ error: 'Administrator setup is already complete' });
    }
    return reply.code(201).send({ csrfToken: createSession(reply) });
  });
  app.post('/api/auth/login', { config: { rateLimit: { max: 8, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const parsed = z.object({ username: usernameSchema, password: z.string().min(1).max(256) }).parse(request.body);
    const row = db.prepare('SELECT password_hash FROM administrator WHERE id = 1 AND username = ? COLLATE NOCASE').get(parsed.username) as { password_hash: string } | undefined;
    if (!row || !(await verifyPassword(parsed.password, row.password_hash))) {
      return reply.code(401).send({ error: 'Username or password is incorrect' });
    }
    purgeExpiredSessions();
    return { csrfToken: createSession(reply) };
  });
  app.post('/api/auth/logout', { preHandler: requireUser }, async (request, reply) => {
    clearSession(request, reply);
    return { ok: true };
  });
  app.post('/api/auth/password', { preHandler: requireUser, config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const data = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(12).max(256) }).parse(request.body);
    const administrator = db.prepare('SELECT password_hash FROM administrator WHERE id = 1').get() as { password_hash: string } | undefined;
    if (!administrator || !(await verifyPassword(data.currentPassword, administrator.password_hash))) {
      return reply.code(401).send({ error: 'Current password is incorrect' });
    }
    const passwordHash = await hashPassword(data.newPassword);
    db.transaction(() => {
      db.prepare('UPDATE administrator SET password_hash = ? WHERE id = 1').run(passwordHash);
      db.prepare('DELETE FROM sessions').run();
    })();
    return { csrfToken: createSession(reply) };
  });

  app.get('/api/websites', { preHandler: requireUser }, async () => {
    const rows = db.prepare('SELECT * FROM websites ORDER BY name COLLATE NOCASE').all() as WebsiteRow[];
    return rows.map((row) => ({ ...publicWebsite(row), status: formatWebsiteStatus(row) }));
  });
  app.get('/api/databases', { preHandler: requireUser }, async (request, reply) => {
    if (!runtimeCapabilities().mariadb) return reply.code(501).send({ error: 'MariaDB management is not enabled in this environment' });
    const rows = db.prepare(`SELECT w.id AS websiteId, w.name AS websiteName, w.domains_json AS domainsJson,
      d.database_name AS name, d.database_user AS username, d.created_at AS createdAt
      FROM website_databases d JOIN websites w ON w.id = d.website_id ORDER BY w.name COLLATE NOCASE`).all() as Array<{
        websiteId: string; websiteName: string; domainsJson: string; name: string; username: string; createdAt: string;
      }>;
    return rows.map((row) => ({ websiteId: row.websiteId, websiteName: row.websiteName,
      domain: (JSON.parse(row.domainsJson) as string[])[0] ?? '', name: row.name, username: row.username, host: 'localhost', createdAt: row.createdAt }));
  });
  app.post('/api/websites', { preHandler: requireUser }, async (request, reply) => {
    const data = websiteSchema.parse(request.body);
    if (!runtimeCapabilities()[data.type]) {
      return reply.code(501).send({ error: `${typeLabel(data.type)} hosting is not available until its runtime manager is installed` });
    }
    ensureNameAvailable(data.name);
    const domains = normalizeDomains(data.domains);
    ensureNoDomainConflict(domains);
    const id = randomUUID();
    const root = siteRoot(id);
    const docRoot = normalizeDocumentRoot(data.documentRoot, data.type);
    let runtimePort: number | null = null;
    if (data.type === 'node' || data.type === 'nextjs') runtimePort = await runtimePortAllocator.reserve();
    const startCommand = data.type === 'node' ? ['node', 'server.js'] : data.type === 'nextjs' ? ['npm', 'run', 'start'] : null;
    const buildCommand = data.type === 'node' || data.type === 'nextjs' ? ['npm', 'run', 'build'] : null;
    const now = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO websites(id, name, type, domains_json, document_root, spa_fallback, runtime_port, start_command, build_command, environment_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`);
    const tx = db.transaction(() => {
      ensureNameAvailable(data.name);
      ensureNoDomainConflict(domains);
      insert.run(id, data.name, data.type, JSON.stringify(domains), docRoot, Number(data.spaFallback), runtimePort,
        startCommand ? JSON.stringify(startCommand) : null, buildCommand ? JSON.stringify(buildCommand) : null, now, now);
    });
    try {
      await mkdir(root, { recursive: true, mode: 0o770 });
      await mkdir(path.join(root, '.hosting-panel', 'data'), { recursive: true, mode: 0o770 });
      if (docRoot) await mkdir(path.join(root, docRoot), { recursive: true, mode: 0o770 });
      if (hostOperationsAvailable()) {
        await ensureSiteAccount(id);
        if (data.type === 'php') await ensurePhpPool(id, 64, 60);
      }
      tx();
      const row = getWebsite(id)!;
      await reconcileWebsite(row);
      return reply.code(201).send(publicWebsite(row));
    } catch (error) {
      db.prepare('DELETE FROM websites WHERE id = ?').run(id);
      if (data.type === 'php' && hostOperationsAvailable()) await removePhpPool(id).catch(() => undefined);
      if (hostOperationsAvailable()) await removeSiteAccount(id).catch(() => undefined);
      await import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true }));
      throw error;
    } finally {
      if (runtimePort !== null) runtimePortAllocator.release(runtimePort);
    }
  });
  app.get('/api/websites/:id', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = getWebsite(id);
    if (!row) return reply.code(404).send({ error: 'Website not found' });
    return { ...publicWebsite(row), status: formatWebsiteStatus(row) };
  });
  app.get('/api/websites/:id/database', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const row = db.prepare('SELECT database_name, database_user, created_at FROM website_databases WHERE website_id = ?').get(id) as
      { database_name: string; database_user: string; created_at: string } | undefined;
    return { database: row ? { name: row.database_name, username: row.database_user, host: 'localhost', createdAt: row.created_at } : null };
  });
  app.post('/api/websites/:id/database', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    if (!runtimeCapabilities().mariadb) return reply.code(501).send({ error: 'MariaDB management is not enabled in this environment' });
    const existing = db.prepare('SELECT database_name FROM website_databases WHERE website_id = ?').get(id);
    if (existing) return reply.code(409).send({ error: 'This website already has a managed database' });
    const suffix = id.replaceAll('-', '').toLowerCase().slice(0, 32);
    const name = `hp_${suffix}`;
    const username = `hp${suffix}`;
    const password = randomBytes(24).toString('hex');
    try {
      db.prepare('INSERT INTO website_databases(website_id, database_name, database_user, created_at) VALUES (?, ?, ?, ?)')
        .run(id, name, username, new Date().toISOString());
    } catch (error) {
      const exists = db.prepare('SELECT website_id FROM website_databases WHERE website_id = ?').get(id);
      if (exists) return reply.code(409).send({ error: 'This website already has a managed database' });
      throw error;
    }
    try { await createWebsiteDatabase(id, password); }
    catch (error) { db.prepare('DELETE FROM website_databases WHERE website_id = ?').run(id); throw error; }
    return reply.code(201).send({ database: { name, username, host: 'localhost', password } });
  });
  app.delete('/api/websites/:id/database', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    if (!runtimeCapabilities().mariadb) return reply.code(501).send({ error: 'MariaDB management is not enabled in this environment' });
    const existing = db.prepare('SELECT website_id FROM website_databases WHERE website_id = ?').get(id);
    if (!existing) return reply.code(404).send({ error: 'Managed database not found' });
    await removeWebsiteDatabase(id);
    db.prepare('DELETE FROM website_databases WHERE website_id = ?').run(id);
    return reply.code(204).send();
  });
  app.patch('/api/websites/:id', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = getWebsite(id);
    if (!existing) return reply.code(404).send({ error: 'Website not found' });
    const data = z.object({
      name: websiteSchema.shape.name.optional(),
      domains: websiteSchema.shape.domains.optional(),
      enabled: z.boolean().optional(),
      spaFallback: z.boolean().optional(),
      documentRoot: z.string().max(512).optional(),
      startCommand: z.array(z.string().min(1).max(4096)).min(1).max(64).optional(),
      buildCommand: z.array(z.string().min(1).max(4096)).min(1).max(64).nullable().optional(),
      environment: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192))
        .refine((env) => Object.keys(env).length <= 100)
        .refine((env) => !['HOST', 'HOSTNAME', 'PORT', 'PANEL_WEBSITE_ID'].some((key) => Object.hasOwn(env, key))).optional(),
      tlsCertificatePath: z.string().max(1024).optional(),
      tlsKeyPath: z.string().max(1024).optional(),
      forceHttps: z.boolean().optional(),
      indexFiles: z.array(z.string().trim().min(1).max(128)).min(1).max(20).optional(),
      errorPage404: z.string().max(128).optional(),
      phpUploadLimitMb: z.number().int().min(1).max(1024).optional(),
      phpExecutionLimitSeconds: z.number().int().min(10).max(600).optional(),
    }).parse(request.body);
    if ((data.startCommand || data.buildCommand || data.environment) && existing.type !== 'node' && existing.type !== 'nextjs') {
      return reply.code(400).send({ error: 'Runtime settings are only available for Node.js and Next.js websites' });
    }
    if ((data.phpUploadLimitMb !== undefined || data.phpExecutionLimitSeconds !== undefined) && existing.type !== 'php') {
      return reply.code(400).send({ error: 'PHP settings are only available for PHP websites' });
    }
    if (data.name !== undefined) ensureNameAvailable(data.name, id);
    const domains = data.domains ? normalizeDomains(data.domains) : JSON.parse(existing.domains_json) as string[];
    ensureNoDomainConflict(domains, id);
    const documentRoot = data.documentRoot === undefined ? existing.document_root : normalizeDocumentRoot(data.documentRoot, existing.type);
    if (documentRoot) await ensureSafeDirectory(id, documentRoot);
    const tlsCertificatePath = data.tlsCertificatePath === undefined ? existing.tls_certificate : data.tlsCertificatePath.trim() || null;
    const tlsKeyPath = data.tlsKeyPath === undefined ? existing.tls_key : data.tlsKeyPath.trim() || null;
    const forceHttps = data.forceHttps === undefined ? existing.force_https : Number(data.forceHttps);
    const indexFiles = data.indexFiles === undefined ? existing.index_files_json : JSON.stringify([...new Set(data.indexFiles.map((file) => file.trim()))]);
    const errorPage404 = data.errorPage404 === undefined ? existing.error_page_404 : data.errorPage404.trim() || null;
    const phpUploadLimitMb = data.phpUploadLimitMb ?? existing.php_upload_limit_mb;
    const phpExecutionLimitSeconds = data.phpExecutionLimitSeconds ?? existing.php_execution_limit_seconds;
    const validIndexFiles = JSON.parse(indexFiles) as string[];
    if (validIndexFiles.some((file) => !/^[A-Za-z0-9._-]{1,128}$/.test(file) || file === '.' || file === '..')) {
      return reply.code(400).send({ error: 'Index files must be simple filenames inside the document root' });
    }
    if (errorPage404 && (!/^[A-Za-z0-9._-]{1,128}$/.test(errorPage404) || errorPage404 === '.' || errorPage404 === '..')) {
      return reply.code(400).send({ error: 'The 404 page must be a filename inside the document root' });
    }
    if ((data.tlsCertificatePath !== undefined || data.tlsKeyPath !== undefined || data.forceHttps !== undefined) && !runtimeCapabilities().directHttps) {
      return reply.code(501).send({ error: 'Direct HTTPS listeners are disabled in this environment; configure TLS at the external reverse proxy' });
    }
    for (const value of [tlsCertificatePath, tlsKeyPath]) {
      if (value && (!value.startsWith('/') || value.length > 1024 || /[\r\n;$]/.test(value))) return reply.code(400).send({ error: 'TLS files must use absolute paths without Nginx syntax characters' });
    }
    if (Boolean(tlsCertificatePath) !== Boolean(tlsKeyPath)) return reply.code(400).send({ error: 'Set both a certificate and private key path, or clear both fields' });
    if (forceHttps && !tlsCertificatePath) return reply.code(400).send({ error: 'Configure a certificate and private key before enabling HTTPS redirects' });
    const now = new Date().toISOString();
    const startCommand = data.startCommand ? JSON.stringify(data.startCommand) : existing.start_command;
    const buildCommand = data.buildCommand === undefined ? existing.build_command : data.buildCommand ? JSON.stringify(data.buildCommand) : null;
    const environment = data.environment ? JSON.stringify(data.environment) : existing.environment_json;
    const apply = db.transaction(() => {
      ensureNameAvailable(data.name ?? existing.name, id);
      ensureNoDomainConflict(domains, id);
      db.prepare(`UPDATE websites SET name = ?, domains_json = ?, enabled = ?, spa_fallback = ?, document_root = ?, start_command = ?, build_command = ?, environment_json = ?, tls_certificate = ?, tls_key = ?, force_https = ?, index_files_json = ?, error_page_404 = ?, php_upload_limit_mb = ?, php_execution_limit_seconds = ?, updated_at = ? WHERE id = ?`)
        .run(data.name ?? existing.name, JSON.stringify(domains), data.enabled === undefined ? existing.enabled : Number(data.enabled),
          data.spaFallback === undefined ? existing.spa_fallback : Number(data.spaFallback), documentRoot,
          startCommand, buildCommand, environment, tlsCertificatePath, tlsKeyPath, forceHttps, indexFiles, errorPage404,
          phpUploadLimitMb, phpExecutionLimitSeconds, now, id);
    });
    apply();
    const updated = getWebsite(id)!;
    try {
      if (existing.type === 'php' && hostOperationsAvailable() && (data.phpUploadLimitMb !== undefined || data.phpExecutionLimitSeconds !== undefined)) {
        await ensurePhpPool(id, phpUploadLimitMb, phpExecutionLimitSeconds);
      }
      await reconcileWebsite(updated);
    } catch (error) {
      db.prepare('UPDATE websites SET name = ?, domains_json = ?, enabled = ?, spa_fallback = ?, document_root = ?, start_command = ?, build_command = ?, environment_json = ?, tls_certificate = ?, tls_key = ?, force_https = ?, index_files_json = ?, error_page_404 = ?, php_upload_limit_mb = ?, php_execution_limit_seconds = ?, updated_at = ? WHERE id = ?')
        .run(existing.name, existing.domains_json, existing.enabled, existing.spa_fallback, existing.document_root, existing.start_command,
          existing.build_command, existing.environment_json, existing.tls_certificate, existing.tls_key, existing.force_https,
          existing.index_files_json, existing.error_page_404, existing.php_upload_limit_mb, existing.php_execution_limit_seconds, existing.updated_at, id);
      if (existing.type === 'php' && hostOperationsAvailable() && (data.phpUploadLimitMb !== undefined || data.phpExecutionLimitSeconds !== undefined)) {
        await ensurePhpPool(id, existing.php_upload_limit_mb, existing.php_execution_limit_seconds).catch(() => undefined);
      }
      throw error;
    }
    if (data.enabled === false && (existing.type === 'node' || existing.type === 'nextjs')) await stopWebsiteRuntime(updated);
    return publicWebsite(updated);
  });
  app.delete('/api/websites/:id', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = getWebsite(id);
    if (!existing) return reply.code(404).send({ error: 'Website not found' });
    const managedDatabase = db.prepare('SELECT website_id FROM website_databases WHERE website_id = ?').get(id);
    if (managedDatabase && !runtimeCapabilities().mariadb) return reply.code(501).send({ error: 'Enable MariaDB management before deleting this website so its database can be removed safely' });
    if (existing.type === 'node' || existing.type === 'nextjs') await stopWebsiteRuntime(existing);
    await reconcileWebsite({ ...existing, enabled: 0 });
    try {
      if (existing.type === 'php' && hostOperationsAvailable()) await removePhpPool(id);
      if (hostOperationsAvailable()) await removeSiteAccount(id);
      if (managedDatabase) await removeWebsiteDatabase(id);
    } catch (error) {
      if (hostOperationsAvailable()) await ensureSiteAccount(id).catch(() => undefined);
      if (existing.type === 'php' && hostOperationsAvailable()) await ensurePhpPool(id, existing.php_upload_limit_mb, existing.php_execution_limit_seconds).catch(() => undefined);
      await reconcileWebsite(existing).catch(() => undefined);
      throw error;
    }
    await removeWebsiteUploadSessions(id);
    if (managedDatabase) db.prepare('DELETE FROM website_databases WHERE website_id = ?').run(id);
    const deleteSite = db.transaction(() => db.prepare('DELETE FROM websites WHERE id = ?').run(id));
    deleteSite();
    const { rm } = await import('node:fs/promises');
    await rm(siteRoot(id), { recursive: true, force: true });
    return reply.code(204).send();
  });

  app.post('/api/websites/:id/runtime/:action', { preHandler: requireUser }, async (request, reply) => {
    const { id, action } = request.params as { id: string; action: string };
    const site = getWebsite(id);
    if (!site) return reply.code(404).send({ error: 'Website not found' });
    if (site.type !== 'node' && site.type !== 'nextjs') return reply.code(400).send({ error: 'This website has no managed application process' });
    if (!runtimeCapabilities().node) return reply.code(501).send({ error: 'Node.js runtime management is unavailable' });
    if (action === 'start') return startWebsiteRuntime(site);
    if (action === 'stop') return stopWebsiteRuntime(site);
    if (action === 'restart') return restartWebsiteRuntime(site);
    return reply.code(404).send({ error: 'Runtime action not found' });
  });
  app.get('/api/websites/:id/runtime/logs', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    return { log: await readWebsiteRuntimeLog(id) };
  });
  app.get('/api/websites/:id/php/logs', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const website = getWebsite(id);
    if (!website) return reply.code(404).send({ error: 'Website not found' });
    if (website.type !== 'php') return reply.code(400).send({ error: 'PHP error logs are only available for PHP websites' });
    return { log: await readWebsitePhpErrorLog(id) };
  });
  app.get('/api/websites/:id/deployments', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    return listDeployments(id).map((row) => ({ id: row.id, state: row.state, releasePath: row.release_path, startedAt: row.started_at,
      finishedAt: row.finished_at, exitCode: row.exit_code, message: row.message }));
  });
  app.post('/api/websites/:id/deployments', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const site = getWebsite(id);
    if (!site) return reply.code(404).send({ error: 'Website not found' });
    if (site.type === 'php' && !runtimeCapabilities().php) return reply.code(501).send({ error: 'PHP Composer deployments are unavailable in this environment' });
    if ((site.type === 'node' || site.type === 'nextjs') && !runtimeCapabilities().node) return reply.code(501).send({ error: 'Node.js deployment support is unavailable in this environment' });
    if (site.type === 'static') return reply.code(400).send({ error: 'Static websites do not have a build deployment' });
    return reply.code(202).send(enqueueDeployment(site));
  });
  app.get('/api/websites/:id/deployments/:deploymentId', { preHandler: requireUser }, async (request, reply) => {
    const { id, deploymentId } = request.params as { id: string; deploymentId: string };
    const row = deploymentRow(deploymentId, id);
    if (!row) return reply.code(404).send({ error: 'Deployment not found' });
    return { id: row.id, state: row.state, releasePath: row.release_path, startedAt: row.started_at, finishedAt: row.finished_at,
      exitCode: row.exit_code, message: row.message, log: await readDeploymentLog(row.id) };
  });
  app.post('/api/websites/:id/deployments/:deploymentId/cancel', { preHandler: requireUser }, async (request, reply) => {
    const { id, deploymentId } = request.params as { id: string; deploymentId: string };
    if (!deploymentRow(deploymentId, id)) return reply.code(404).send({ error: 'Deployment not found' });
    if (!cancelDeployment(deploymentId, id)) return reply.code(409).send({ error: 'This deployment can no longer be canceled' });
    return reply.code(202).send({ id: deploymentId, state: 'canceling' });
  });
  app.post('/api/websites/:id/deployments/:deploymentId/rollback', { preHandler: requireUser }, async (request, reply) => {
    const { id, deploymentId } = request.params as { id: string; deploymentId: string };
    const site = getWebsite(id);
    if (!site) return reply.code(404).send({ error: 'Website not found' });
    if (site.type === 'php' && !runtimeCapabilities().php) return reply.code(501).send({ error: 'PHP Composer deployments are unavailable in this environment' });
    if ((site.type === 'node' || site.type === 'nextjs') && !runtimeCapabilities().node) return reply.code(501).send({ error: 'Node.js deployment support is unavailable in this environment' });
    if (site.type === 'static') return reply.code(400).send({ error: 'Static websites do not have a build deployment' });
    const deployment = deploymentRow(deploymentId, id);
    if (!deployment) return reply.code(404).send({ error: 'Deployment not found' });
    return reply.code(202).send(enqueueRollback(site, deployment));
  });

  app.get('/api/websites/:id/files', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const site = getWebsite(id);
    if (!site) return reply.code(404).send({ error: 'Website not found' });
    const query = z.object({ path: z.string().max(1024).default(''), offset: z.coerce.number().int().min(0).max(10_000_000).default(0), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(request.query);
    const { path: requested, offset, limit } = query;
    const target = await resolveSitePath(id, requested);
    const entries = (await readdir(target, { withFileTypes: true })).filter((entry) => !entry.name.startsWith('.hosting-panel'));
    const listing = await Promise.all(entries.map(async (entry) => {
      const itemPath = path.join(target, entry.name);
      const info = await lstat(itemPath);
      const type = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : 'file';
      return { name: entry.name, type, size: info.size, modifiedAt: info.mtime.toISOString() };
    }));
    const sorted = listing.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { items: sorted.slice(offset, offset + limit), total: sorted.length, offset, limit };
  });
  app.post('/api/websites/:id/files/directory', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const { path: requested } = z.object({ path: z.string().min(1).max(1024) }).parse(request.body);
    const target = await ensureSafeDirectory(id, requested);
    return reply.code(201).send({ path: path.relative(siteRoot(id), target) });
  });
  app.post('/api/websites/:id/files/upload', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    let requestedPath: string | null = null;
    let uploaded = false;
    for await (const part of request.parts()) {
      if (part.type === 'field' && part.fieldname === 'path' && typeof part.value === 'string') {
        requestedPath = part.value;
        continue;
      }
      if (part.type !== 'file') continue;
      if (!requestedPath) {
        part.file.resume();
        throw new Error('Upload path must be provided before the file');
      }
      const clean = normalizeRelativePath(requestedPath);
      if (!clean) throw new Error('A file path is required');
      const directory = path.posix.dirname(clean);
      if (directory !== '.') await ensureSafeDirectory(id, directory);
      const target = await resolveSitePath(id, clean, true);
      const temporary = `${target}.${randomUUID()}.upload`;
      try {
        await pipeline(part.file, createWriteStream(temporary, { flags: 'wx', mode: 0o660 }));
        if (part.file.truncated) throw new Error('Upload exceeded the configured file size limit');
        await link(temporary, target);
        uploaded = true;
      } catch (error) {
        await rm(temporary, { force: true });
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return reply.code(409).send({ error: 'A file already exists at this path' });
        throw error;
      } finally {
        await rm(temporary, { force: true });
      }
    }
    if (!uploaded) return reply.code(400).send({ error: 'No file was uploaded' });
    return reply.code(201).send({ uploaded: true });
  });
  app.post('/api/websites/:id/files/upload/chunk', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    let metadata: { uploadId: string; path: string; offset: number; total: number } | undefined;
    let result: { receivedBytes: number; complete: boolean } | undefined;
    let fileSeen = false;
    const fields: Record<string, string> = {};
    for await (const part of request.parts({ limits: { fileSize: config.maxUploadChunkBytes, files: 1, fields: 5 } })) {
      if (part.type === 'field') {
        if (typeof part.value !== 'string') throw new Error('Invalid upload metadata');
        if (Object.hasOwn(fields, part.fieldname)) throw new Error('Upload metadata fields must not be repeated');
        fields[part.fieldname] = part.value;
        continue;
      }
      if (fileSeen) { part.file.resume(); throw new Error('Only one chunk file is accepted per request'); }
      fileSeen = true;
      if (part.fieldname !== 'chunk') { part.file.resume(); throw new Error('Upload file field must be named chunk'); }
      try {
        metadata = z.object({ uploadId: z.string().uuid(), path: z.string().min(1).max(1024), offset: z.coerce.number().int().min(0), total: z.coerce.number().int().min(0).max(config.maxUploadBytes) }).parse(fields);
      } catch { part.file.resume(); throw new Error('Upload metadata is invalid or incomplete'); }
      const upload = metadata;
      const clean = normalizeRelativePath(upload.path);
      if (!clean) { part.file.resume(); throw new Error('A website-relative file path is required'); }
      const parentRelative = path.posix.dirname(clean);
      if (parentRelative !== '.') await ensureSafeDirectory(id, parentRelative);
      const target = await resolveSitePath(id, clean, true);
      result = await withUploadLock(upload.uploadId, async () => {
        const chunkPath = path.join(config.tempDir, 'uploads', `${upload.uploadId}.${randomUUID()}.chunk`);
        const partPath = await uploadPartPath(upload.uploadId);
        try {
          await pipeline(part.file, createWriteStream(chunkPath, { flags: 'wx', mode: 0o600 }));
          if (part.file.truncated) throw new Error('Upload chunk exceeded the configured chunk size');
          const chunkInfo = await stat(chunkPath);
          if (chunkInfo.size > config.maxUploadChunkBytes || upload.offset + chunkInfo.size > upload.total || (chunkInfo.size === 0 && upload.total !== 0)) {
            throw new Error('Invalid upload chunk size');
          }
          let session = getUploadSession(upload.uploadId);
          if (session && session.expires_at <= new Date().toISOString()) {
            await removeUploadSession(upload.uploadId, id);
            session = undefined;
          }
          if (!session) {
            if (upload.offset !== 0) throw new Error('Upload session expired; restart the upload');
            await rm(partPath, { force: true });
            const handle = await open(partPath, 'wx', 0o600);
            await handle.close();
            const now = new Date();
            db.prepare(`INSERT INTO upload_sessions(id, website_id, relative_path, total_bytes, received_bytes, created_at, updated_at, expires_at)
              VALUES (?, ?, ?, ?, 0, ?, ?, ?)`).run(upload.uploadId, id, clean, upload.total, now.toISOString(), now.toISOString(), new Date(now.getTime() + 24 * 3600_000).toISOString());
            session = getUploadSession(upload.uploadId);
          }
          if (!session || session.website_id !== id || session.relative_path !== clean || session.total_bytes !== upload.total) {
            throw new Error('Upload session does not match this website or file');
          }
          if (session.received_bytes !== upload.offset) throw new Error(`Unexpected upload offset; expected ${session.received_bytes}`);
          const current = await stat(partPath).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
          if (!current || current.size < upload.offset) throw new Error('Upload data is missing; restart the upload');
          if (current.size > upload.offset) await truncate(partPath, upload.offset);
          await pipeline(createReadStream(chunkPath), createWriteStream(partPath, { flags: 'a', mode: 0o600 }));
          const partHandle = await open(partPath, 'r+');
          try { await partHandle.sync(); } finally { await partHandle.close(); }
          const receivedBytes = upload.offset + chunkInfo.size;
          const now = new Date();
          db.prepare('UPDATE upload_sessions SET received_bytes = ?, updated_at = ?, expires_at = ? WHERE id = ? AND website_id = ?')
            .run(receivedBytes, now.toISOString(), new Date(now.getTime() + 24 * 3600_000).toISOString(), upload.uploadId, id);
          if (receivedBytes === upload.total) {
            const completed = `${target}.${randomUUID()}.upload`;
            try {
              await pipeline(createReadStream(partPath), createWriteStream(completed, { flags: 'wx', mode: 0o660 }));
              await link(completed, target);
            }
            catch (error) {
              await rm(completed, { force: true });
              await removeUploadSession(upload.uploadId, id);
              if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('A file already exists at this path', { cause: error });
              throw error;
            }
            await rm(completed, { force: true });
            await removeUploadSession(upload.uploadId, id);
            return { receivedBytes, complete: true };
          }
          return { receivedBytes, complete: false };
        } finally {
          await rm(chunkPath, { force: true });
        }
      });
    }
    if (!fileSeen || !result) return reply.code(400).send({ error: 'No upload chunk was provided' });
    return reply.code(result.complete ? 201 : 202).send(result);
  });
  app.get('/api/websites/:id/files/upload/:uploadId', { preHandler: requireUser }, async (request, reply) => {
    const { id, uploadId } = request.params as { id: string; uploadId: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const validId = z.string().uuid().safeParse(uploadId);
    if (!validId.success) return reply.code(400).send({ error: 'Upload identifier is invalid' });
    const session = getUploadSession(uploadId);
    if (!session || session.website_id !== id) return reply.code(404).send({ error: 'Upload session not found' });
    if (session.expires_at <= new Date().toISOString()) {
      await withUploadLock(uploadId, async () => removeUploadSession(uploadId, id));
      return reply.code(404).send({ error: 'Upload session not found' });
    }
    return { uploadId, path: session.relative_path, receivedBytes: session.received_bytes, totalBytes: session.total_bytes };
  });
  app.delete('/api/websites/:id/files/upload/:uploadId', { preHandler: requireUser }, async (request, reply) => {
    const { id, uploadId } = request.params as { id: string; uploadId: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const validId = z.string().uuid().safeParse(uploadId);
    if (!validId.success) return reply.code(400).send({ error: 'Upload identifier is invalid' });
    const session = getUploadSession(uploadId);
    if (!session || session.website_id !== id) return reply.code(404).send({ error: 'Upload session not found' });
    await withUploadLock(uploadId, async () => removeUploadSession(uploadId, id));
    return reply.code(204).send();
  });
  app.get('/api/websites/:id/files/download', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const { path: requested } = request.query as { path?: string };
    if (!requested) return reply.code(400).send({ error: 'File path is required' });
    const target = await resolveSitePath(id, requested);
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) return reply.code(400).send({ error: 'Only regular files can be downloaded' });
    return reply.header('Content-Disposition', `attachment; filename="${path.basename(target).replace(/["\r\n]/g, '_')}"`).type('application/octet-stream').send(createReadStream(target));
  });
  app.post('/api/websites/:id/files/text', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const data = z.object({ path: z.string().min(1).max(1024), content: z.string().max(1024 * 1024), createOnly: z.boolean().default(false) }).parse(request.body);
    const clean = normalizeRelativePath(data.path);
    if (!clean) return reply.code(400).send({ error: 'A file path is required' });
    const parent = path.posix.dirname(clean);
    if (parent !== '.') await ensureSafeDirectory(id, parent);
    const target = await resolveSitePath(id, clean, true);
    if (data.createOnly) {
      const { open } = await import('node:fs/promises');
      const handle = await open(target, 'wx', 0o660);
      try { await handle.writeFile(data.content, 'utf8'); } finally { await handle.close(); }
    } else {
      const info = await lstat(target).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
      if (info && (!info.isFile() || info.isSymbolicLink())) return reply.code(400).send({ error: 'Only regular files can be edited' });
      const temporary = `${target}.${randomUUID()}.edit`;
      try {
        const { open } = await import('node:fs/promises');
        const handle = await open(temporary, 'wx', 0o660);
        try { await handle.writeFile(data.content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
        await import('node:fs/promises').then(({ rename }) => rename(temporary, target));
      } finally { await rm(temporary, { force: true }); }
    }
    return reply.code(200).send({ path: clean });
  });
  app.get('/api/websites/:id/files/text', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const { path: requested } = request.query as { path?: string };
    if (!requested) return reply.code(400).send({ error: 'File path is required' });
    const target = await resolveSitePath(id, requested);
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) return reply.code(400).send({ error: 'Only regular files can be edited' });
    if (info.size > 1024 * 1024) return reply.code(413).send({ error: 'Text editing is limited to files up to 1 MiB' });
    const { readFile } = await import('node:fs/promises');
    const content = await readFile(target, 'utf8');
    if (content.includes('\u0000')) return reply.code(415).send({ error: 'Binary files cannot be edited as text' });
    return { path: normalizeRelativePath(requested), content };
  });
  app.post('/api/websites/:id/files/rename', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const data = z.object({ path: z.string().min(1).max(1024), newPath: z.string().min(1).max(1024) }).parse(request.body);
    const sourcePath = normalizeRelativePath(data.path);
    const destinationPath = normalizeRelativePath(data.newPath);
    if (!sourcePath || !destinationPath) return reply.code(400).send({ error: 'Website root cannot be renamed' });
    const source = await resolveSitePath(id, sourcePath);
    const sourceInfo = await lstat(source);
    if (sourceInfo.isSymbolicLink()) return reply.code(400).send({ error: 'Symbolic links cannot be renamed' });
    const destinationParentRelative = path.posix.dirname(destinationPath);
    const destinationParent = destinationParentRelative === '.' ? siteRoot(id) : await ensureSafeDirectory(id, destinationParentRelative);
    const destination = path.join(destinationParent, path.posix.basename(destinationPath));
    try { await lstat(destination); return reply.code(409).send({ error: 'A file already exists at the destination' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (sourceInfo.isDirectory() && destinationPath.startsWith(`${sourcePath}/`)) return reply.code(400).send({ error: 'A directory cannot be moved inside itself' });
    const { rename } = await import('node:fs/promises');
    await rename(source, destination);
    return { path: destinationPath };
  });
  app.post('/api/websites/:id/files/extract', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const data = z.object({ path: z.string().min(1).max(1024), destination: z.string().max(1024).optional() }).parse(request.body);
    return reply.code(201).send(await extractZip(id, data.path, data.destination));
  });
  app.delete('/api/websites/:id/files', { preHandler: requireUser }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getWebsite(id)) return reply.code(404).send({ error: 'Website not found' });
    const { path: requested } = request.query as { path?: string };
    if (!requested) return reply.code(400).send({ error: 'File path is required' });
    const clean = normalizeRelativePath(requested);
    if (!clean) return reply.code(400).send({ error: 'The website root cannot be deleted' });
    const parentRelative = path.posix.dirname(clean);
    const parent = parentRelative === '.' ? siteRoot(id) : await resolveSitePath(id, parentRelative);
    const target = path.join(parent, path.posix.basename(clean));
    const info = await lstat(target);
    if (info.isSymbolicLink()) await unlink(target);
    else await rm(target, { recursive: info.isDirectory(), force: false });
    return reply.code(204).send();
  });

  if (process.env.NODE_ENV === 'production') {
    try {
      await app.register(fastifyStatic, { root: path.join(config.webDistDir, 'assets'), prefix: '/assets/', immutable: true, maxAge: '1y' });
      app.get('/morrow-panel.svg', async (_request, reply) => reply.type('image/svg+xml').sendFile('morrow-panel.svg', config.webDistDir));
      app.get('/*', async (request, reply) => {
        if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
        return reply.type('text/html; charset=utf-8').sendFile('index.html', config.webDistDir);
      });
    } catch (error) {
      app.log.error({ err: error }, 'Web assets could not be registered');
    }
  }

  app.addHook('onClose', async () => { db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString()); });
  return app;
}
