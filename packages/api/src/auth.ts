import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from './database.js';
import { config } from './config.js';

function scrypt(password: string, salt: Buffer, keylen: number, options: ScryptOptions) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (error, derived) => error ? reject(error) : resolve(derived));
  });
}
const COOKIE_NAME = 'panel_session';
const passwordPattern = /^scrypt\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

export type SessionUser = { administrator: true; csrfToken: string };
declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const N = 32768;
  const derived = await scrypt(password, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }) as Buffer;
  return `scrypt$${N}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string) {
  const match = passwordPattern.exec(encoded);
  if (!match) return false;
  const salt = Buffer.from(match[2]!, 'base64url');
  const expected = Buffer.from(match[3]!, 'base64url');
  const N = Number(match[1]);
  if (salt.length !== 16 || expected.length !== 64 || ![16384, 32768, 65536].includes(N)) return false;
  const actual = await scrypt(password, salt, expected.length, { N, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }) as Buffer;
  return timingSafeEqual(actual, expected);
}

export function isSetupComplete() {
  return Boolean(db.prepare('SELECT 1 FROM administrator WHERE id = 1').get());
}

export function attachSession(request: FastifyRequest) {
  request.user = null;
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return;
  const session = db.prepare('SELECT csrf_token, expires_at FROM sessions WHERE token_hash = ?').get(tokenHash(token)) as
    | { csrf_token: string; expires_at: string }
    | undefined;
  if (!session || session.expires_at <= new Date().toISOString()) return;
  request.user = { administrator: true, csrfToken: session.csrf_token };
}

export async function requireUser(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.user) {
    reply.code(401).send({ error: 'Authentication required' });
    return;
  }
}

export async function requireCsrf(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  if (!request.user) return;
  const supplied = request.headers['x-csrf-token'];
  if (typeof supplied !== 'string' || supplied.length !== request.user.csrfToken.length ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(request.user.csrfToken))) {
    reply.code(403).send({ error: 'Invalid CSRF token' });
    return;
  }
}

export function createSession(reply: FastifyReply) {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(24).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.sessionTtlHours * 3600_000);
  db.prepare('INSERT INTO sessions(token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash(token), csrfToken, expiresAt.toISOString(), now.toISOString());
  reply.setCookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'strict',
    path: '/',
    expires: expiresAt,
  });
  return csrfToken;
}

export function clearSession(request: FastifyRequest, reply: FastifyReply) {
  const token = request.cookies[COOKIE_NAME];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
  reply.clearCookie(COOKIE_NAME, { httpOnly: true, secure: config.secureCookies, sameSite: 'strict', path: '/' });
}

export function purgeExpiredSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
}
