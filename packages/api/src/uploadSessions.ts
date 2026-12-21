import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { db } from './database.js';

const uploadDirectory = path.join(config.tempDir, 'uploads');
const locks = new Map<string, Promise<void>>();

export type UploadSessionRow = {
  id: string;
  website_id: string;
  relative_path: string;
  total_bytes: number;
  received_bytes: number;
  expires_at: string;
};

export async function withUploadLock<T>(id: string, callback: () => Promise<T>): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve();
  let unlock = () => {};
  const current = new Promise<void>((resolve) => { unlock = resolve; });
  locks.set(id, current);
  await previous;
  try { return await callback(); }
  finally {
    unlock();
    if (locks.get(id) === current) locks.delete(id);
  }
}

export async function uploadPartPath(id: string) {
  await mkdir(uploadDirectory, { recursive: true, mode: 0o700 });
  return path.join(uploadDirectory, `${id}.part`);
}

export function getUploadSession(id: string) {
  return db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(id) as UploadSessionRow | undefined;
}

export async function removeUploadSession(id: string, websiteId?: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const partPath = path.join(uploadDirectory, `${id}.part`);
  const deleted = websiteId
    ? db.prepare('DELETE FROM upload_sessions WHERE id = ? AND website_id = ?').run(id, websiteId)
    : db.prepare('DELETE FROM upload_sessions WHERE id = ?').run(id);
  if (websiteId && deleted.changes === 0) return;
  await rm(partPath, { force: true });
}

export async function purgeExpiredUploads() {
  const now = new Date().toISOString();
  const rows = db.prepare('SELECT id FROM upload_sessions WHERE expires_at <= ?').all(now) as Array<{ id: string }>;
  for (const row of rows) await removeUploadSession(row.id);
  const activeRows = db.prepare('SELECT id FROM upload_sessions WHERE expires_at > ?').all(now) as Array<{ id: string }>;
  const activeIds = new Set(activeRows.map((row) => row.id));
  const entries = await readdir(uploadDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const staleBefore = Date.now() - 24 * 3600_000;
  for (const entry of entries) {
    const partMatch = /^([0-9a-f-]{36})\.part$/i.exec(entry);
    const chunkMatch = /^([0-9a-f-]{36})\.[0-9a-f-]{36}\.chunk$/i.exec(entry);
    if (!partMatch && !chunkMatch) continue;
    const uploadId = partMatch?.[1] ?? chunkMatch?.[1];
    if (!uploadId) continue;
    if (activeIds.has(uploadId)) continue;
    const filePath = path.join(uploadDirectory, entry);
    const info = await lstat(filePath).catch(() => undefined);
    if (info?.isFile() && info.mtimeMs <= staleBefore) await rm(filePath, { force: true });
  }
}

export async function removeWebsiteUploadSessions(websiteId: string) {
  const rows = db.prepare('SELECT id FROM upload_sessions WHERE website_id = ?').all(websiteId) as Array<{ id: string }>;
  for (const row of rows) await removeUploadSession(row.id, websiteId);
}
