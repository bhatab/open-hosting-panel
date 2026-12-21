import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { siteRoot } from './database.js';

export function normalizeRelativePath(input: string) {
  if (input.includes('\0') || input.includes('\\') || input.startsWith('/')) throw new Error('Invalid path');
  const value = input;
  if (value.split('/').some((part) => part === '..' || part === '.')) throw new Error('Path traversal is not allowed');
  return value;
}

export async function resolveSitePath(websiteId: string, relative: string, allowMissing = false) {
  const root = path.resolve(siteRoot(websiteId));
  await mkdir(root, { recursive: true, mode: 0o770 });
  const rootReal = await realpath(root);
  const clean = normalizeRelativePath(relative);
  const candidate = path.resolve(rootReal, clean);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) throw new Error('Path is outside this website');

  let cursor = rootReal;
  for (const segment of clean.split('/').filter(Boolean)) {
    cursor = path.join(cursor, segment);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) throw new Error('Symbolic links are not allowed in website paths');
      if (cursor !== candidate && !info.isDirectory()) throw new Error('A path component is not a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) return candidate;
      throw error;
    }
  }
  return candidate;
}

export async function ensureSafeDirectory(websiteId: string, relative: string) {
  const target = await resolveSitePath(websiteId, relative, true);
  const root = await realpath(siteRoot(websiteId));
  const rel = path.relative(root, target);
  let cursor = root;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('A path component is not a safe directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(cursor, { mode: 0o770 });
    }
  }
  return target;
}
