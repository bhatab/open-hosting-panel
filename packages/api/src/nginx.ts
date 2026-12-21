import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import type { WebsiteRow } from './database.js';
import { siteRoot } from './database.js';

const nginxDir = path.resolve(process.env.PANEL_NGINX_SITES_DIR?.trim() || path.join(config.dataDir, 'nginx', 'sites'));
const nginxMainConfig = process.env.PANEL_NGINX_CONFIG?.trim() ? path.resolve(process.env.PANEL_NGINX_CONFIG) : undefined;
const nginxEnabled = process.env.PANEL_NGINX_ENABLED === 'true';
const nginxHostOps = process.env.PANEL_NGINX_HOSTOPS === 'true';
const hostOpsPath = process.env.PANEL_HOSTOPS_PATH?.trim() || '/usr/local/libexec/hosting-panel-hostops';

function internalHttpPort() {
  const value = Number(process.env.PANEL_INTERNAL_HTTP_PORT ?? 8081);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('PANEL_INTERNAL_HTTP_PORT must be between 1 and 65535');
  return value;
}

function httpsPort() {
  const value = Number(process.env.PANEL_HTTPS_PORT ?? 443);
  if (!Number.isInteger(value) || value < 1 || value > 65535 || value === internalHttpPort()) {
    throw new Error('PANEL_HTTPS_PORT must be a valid port different from PANEL_INTERNAL_HTTP_PORT');
  }
  return value;
}

function quote(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function trustedProxyRanges() {
  const values = (process.env.PANEL_TRUST_PROXY ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  for (const value of values) {
    const [address, prefix, extra] = value.split('/');
    const version = isIP(address ?? '');
    const limit = version === 4 ? 32 : version === 6 ? 128 : -1;
    if (limit < 0 || extra !== undefined || (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > limit))) {
      throw new Error(`PANEL_TRUST_PROXY contains an invalid IP address or CIDR: ${value}`);
    }
  }
  return values;
}

function assertSafePort(port: number | null) {
  if (port !== null && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('Invalid internal port');
}

export function renderServerBlock(site: WebsiteRow) {
  const domains = JSON.parse(site.domains_json) as string[];
  const certificate = site.tls_certificate?.trim() || null;
  const key = site.tls_key?.trim() || null;
  const indexFiles = JSON.parse(site.index_files_json) as unknown;
  if (!Array.isArray(indexFiles) || indexFiles.length < 1 || indexFiles.length > 20 || indexFiles.some((file) => typeof file !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(file) || file === '.' || file === '..')) {
    throw new Error('Website index files contain an invalid filename');
  }
  const errorPage404 = site.error_page_404?.trim() || null;
  if (errorPage404 && (!/^[A-Za-z0-9._-]{1,128}$/.test(errorPage404) || errorPage404 === '.' || errorPage404 === '..')) {
    throw new Error('The 404 page must be a filename inside the website document root');
  }
  if (Boolean(certificate) !== Boolean(key)) throw new Error('Both certificate and private key paths are required to enable HTTPS');
  if (site.force_https && !certificate) throw new Error('Configure a certificate and private key before enabling HTTPS redirects');
  for (const value of [certificate, key]) {
    if (value && (!value.startsWith('/') || /[\r\n;$]/.test(value))) throw new Error('TLS paths must be absolute file paths without Nginx syntax characters');
  }
  const lines: string[] = [];
  const maxRequestMb = site.type === 'php'
    ? Math.max(site.php_upload_limit_mb * 2, site.php_upload_limit_mb + 8)
    : 1024;
  const redirectVariable = `$panel_https_redirect_${site.id.replaceAll('-', '_')}`;
  const forwardedProtoVariable = `$panel_forwarded_proto_${site.id.replaceAll('-', '_')}`;
  const trustedProxyVariable = `$panel_trusted_proxy_${site.id.replaceAll('-', '_')}`;
  const usesForwardedProto = (certificate && key && site.force_https) || site.type === 'node' || site.type === 'nextjs';
  if (usesForwardedProto) {
    lines.push(`geo $remote_addr ${trustedProxyVariable} {`);
    lines.push('    default 0;');
    for (const range of trustedProxyRanges()) lines.push(`    ${range} 1;`);
    lines.push('}', '');
  }
  if (certificate && key && site.force_https) {
    lines.push(`map "$scheme:$http_x_forwarded_proto:${trustedProxyVariable}" ${redirectVariable} {`);
    lines.push('    default 1;');
    lines.push('    "~^https:" 0;');
    lines.push('    "http:https:1" 0;');
    lines.push('}', '');
  }
  if (site.type === 'node' || site.type === 'nextjs') {
    lines.push(`map "$http_x_forwarded_proto:${trustedProxyVariable}" ${forwardedProtoVariable} {`);
    lines.push('    "~*^https:1$" https;');
    lines.push('    "~*^http:1$" http;');
    lines.push('    default $scheme;');
    lines.push('}', '');
  }
  lines.push(
    'server {',
    `    listen ${internalHttpPort()};`,
    `    server_name ${domains.join(' ')};`,
    `    root ${quote(path.join(siteRoot(site.id), site.document_root))};`,
    `    index ${indexFiles.join(' ')};`,
    `    client_max_body_size ${maxRequestMb}m;`,
    '    location ~ /\\.(?!well-known(?:/|$)) { deny all; }',
    '',
  );
  if (errorPage404) lines.push(`    error_page 404 /${errorPage404};`);
  if (certificate && key) {
    lines.push(`    listen ${httpsPort()} ssl;`);
    lines.push(`    ssl_certificate ${quote(certificate)};`);
    lines.push(`    ssl_certificate_key ${quote(key)};`);
    lines.push('    ssl_protocols TLSv1.2 TLSv1.3;');
    if (site.force_https) {
      const portSuffix = httpsPort() === 443 ? '' : `:${httpsPort()}`;
      lines.push(`    if (${redirectVariable}) { return 301 https://$host${portSuffix}$request_uri; }`);
    }
  }
  if (site.type === 'static') {
    lines.push('    location / {');
    lines.push(site.spa_fallback ? `        try_files $uri $uri/ /${indexFiles[0]};` : '        try_files $uri $uri/ =404;');
    lines.push('    }');
    lines.push('    location ~* \\.(?:css|js|mjs|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf)$ {');
    lines.push('        expires 1h;', '        add_header Cache-Control "public";', '        try_files $uri =404;', '    }');
  } else if (site.type === 'php') {
    // Nginx evaluates regex locations in declaration order. Keep deny rules
    // ahead of the PHP handler so sensitive source and backup paths cannot
    // fall through to PHP-FPM.
    lines.push('    location ~* ^/(?:\\.env(?:\\..*)?|composer\\.(?:json|lock)|\\.git(?:/|$)|(?:config|private|logs|backups)/) { deny all; }');
    lines.push('    location ~* ^/(?:vendor|storage|cache)/.*\\.(?:php[0-9]+|phtml|phar|phps)(?:/|$) { deny all; }');
    lines.push('    location ~* \\.(?:php[0-9]+|phtml|phar|phps)(?:/|$) { deny all; }');
    lines.push('    location ~ \\.php$ {');
    lines.push('        try_files $uri =404;');
    lines.push('        include fastcgi_params;');
    lines.push('        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;');
    lines.push(`        fastcgi_pass unix:${path.join(config.dataDir, 'run', `${site.id}.sock`)};`);
    lines.push('    }');
    lines.push('    location / { try_files $uri $uri/ /index.php?$query_string; }');
  } else {
    assertSafePort(site.runtime_port);
    if (!site.runtime_port) throw new Error('Application port is missing');
    lines.push('    location / {');
    lines.push(`        proxy_pass http://127.0.0.1:${site.runtime_port};`);
    lines.push('        proxy_http_version 1.1;');
    lines.push('        proxy_set_header Host $host;');
    lines.push('        proxy_set_header X-Real-IP $remote_addr;');
    lines.push('        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    lines.push(`        proxy_set_header X-Forwarded-Proto ${forwardedProtoVariable};`);
    lines.push('        proxy_set_header Upgrade $http_upgrade;');
    lines.push('        proxy_set_header Connection "upgrade";');
    lines.push('    }');
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

async function runNginx(args: string[]) {
  if (!nginxMainConfig) throw new Error('PANEL_NGINX_CONFIG must point to the active Nginx configuration');
  if (nginxHostOps) {
    let operation: string;
    if (args.length === 1 && args[0] === '-t') operation = 'nginx-test';
    else if (args.length === 2 && args[0] === '-s' && args[1] === 'reload') operation = 'nginx-reload';
    else throw new Error('Unsupported privileged Nginx operation');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/sudo', ['-n', hostOpsPath, operation], { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr += chunk.slice(0, 4096); });
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `privileged Nginx operation exited with status ${code}`)));
    });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('nginx', [...args, '-c', nginxMainConfig], { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk.slice(0, 4096); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `nginx exited with status ${code}`)));
  });
}

export async function reconcileWebsite(site: WebsiteRow) {
  await mkdir(nginxDir, { recursive: true, mode: 0o750 });
  const target = path.join(nginxDir, `${site.id}.conf`);
  const temp = `${target}.${randomUUID()}.tmp`;
  const contents = site.enabled ? renderServerBlock(site) : '';
  let previous: Buffer | undefined;
  try { previous = await readFile(target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await writeFile(temp, contents, { mode: 0o640, flag: 'wx' });
  try {
    await rename(temp, target);
    if (nginxEnabled) {
      await runNginx(['-t']);
      await runNginx(['-s', 'reload']);
    }
  } catch (error) {
    if (previous) {
      await writeFile(temp, previous, { mode: 0o640 });
      await rename(temp, target);
    } else {
      await rm(target, { force: true });
    }
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
  return { applied: nginxEnabled, configPath: target };
}

export async function reconcileAllWebsites(sites: WebsiteRow[]) {
  await mkdir(nginxDir, { recursive: true, mode: 0o750 });
  const previous = new Map<string, Buffer>();
  const desired = new Map(sites.map((site) => [`${site.id}.conf`, site.enabled ? renderServerBlock(site) : '']));
  const existing = (await readdir(nginxDir)).filter((name) => name.endsWith('.conf'));
  for (const name of existing) previous.set(name, await readFile(path.join(nginxDir, name)));
  try {
    for (const [name, content] of desired) {
      const target = path.join(nginxDir, name);
      const temp = `${target}.${randomUUID()}.tmp`;
      await writeFile(temp, content, { mode: 0o640, flag: 'wx' });
      await rename(temp, target);
    }
    for (const name of existing) if (!desired.has(name)) await rm(path.join(nginxDir, name), { force: true });
    if (nginxEnabled) { await runNginx(['-t']); await runNginx(['-s', 'reload']); }
  } catch (error) {
    for (const name of await readdir(nginxDir)) {
      if (name.endsWith('.conf') && !previous.has(name)) await rm(path.join(nginxDir, name), { force: true });
    }
    for (const [name, contents] of previous) await writeFile(path.join(nginxDir, name), contents, { mode: 0o640 });
    if (nginxEnabled) {
      await runNginx(['-t']).catch(() => undefined);
      await runNginx(['-s', 'reload']).catch(() => undefined);
    }
    throw error;
  }
}

export function assertDomain(domain: string) {
  const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
  const name = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
  if (!name || name.length > 253 || name.includes('*') || name.includes('/') || name.includes(':')) throw new Error(`Invalid domain: ${domain}`);
  const labels = name.split('.');
  if (labels.some((label) => label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error(`Invalid domain: ${domain}`);
  }
  return normalized;
}

export function formatWebsiteStatus(site: WebsiteRow) {
  if (!site.enabled) return 'disabled';
  if (['running', 'starting', 'restarting', 'stopping', 'stopped', 'failed'].includes(site.status)) return site.status;
  return 'configured';
}
