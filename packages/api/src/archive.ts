import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { ensureSafeDirectory, normalizeRelativePath, resolveSitePath } from './filesystem.js';
import { siteRoot } from './database.js';

function openZip(filename: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error || !zip) reject(error ?? new Error('Could not open ZIP archive'));
      else resolve(zip);
    });
  });
}

function fileStream(zip: ZipFile, entry: Entry) {
  return new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error || !stream ? reject(error ?? new Error('Could not read archive entry')) : resolve(stream));
  });
}

function safeEntryName(name: string) {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw new Error('Archive contains an unsafe path');
  }
  const directory = name.endsWith('/');
  const clean = normalizeRelativePath(directory ? name.slice(0, -1) : name);
  if (!clean) throw new Error('Archive contains an empty path');
  return { clean, directory };
}

export async function extractZip(websiteId: string, archiveRelative: string, destinationRelative?: string) {
  const archivePath = await resolveSitePath(websiteId, archiveRelative);
  const archiveInfo = await lstat(archivePath);
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) throw new Error('Only regular ZIP files can be extracted');
  if (archiveInfo.size > config.maxUploadBytes) throw new Error('ZIP file exceeds the configured upload size limit');
  const parentRelative = path.posix.dirname(normalizeRelativePath(archiveRelative));
  const baseName = path.posix.basename(archiveRelative).replace(/\.zip$/i, '') || 'extracted';
  const destination = destinationRelative === undefined
    ? path.posix.join(parentRelative === '.' ? '' : parentRelative, baseName)
    : normalizeRelativePath(destinationRelative);
  if (!destination) throw new Error('An extraction destination is required');
  const destinationParent = path.posix.dirname(destination);
  const parent = destinationParent === '.' ? siteRoot(websiteId) : await ensureSafeDirectory(websiteId, destinationParent);
  const finalRoot = path.join(parent, path.posix.basename(destination));
  try { await lstat(finalRoot); throw new Error('The extraction destination already exists'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const tempRoot = path.join(parent, `.${path.basename(finalRoot)}.extract-${randomUUID()}`);
  await mkdir(tempRoot, { mode: 0o770 });
  let zip: ZipFile | undefined;
  try {
    zip = await openZip(archivePath);
    const openedZip = zip;
    await new Promise<void>((resolve, reject) => {
      let entries = 0;
      let totalBytes = 0;
      let finished = false;
      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        try { openedZip.close(); } catch { /* Closing an already closed archive is harmless. */ }
        reject(error instanceof Error ? error : new Error('ZIP extraction failed'));
      };
      openedZip.on('error', fail);
      openedZip.on('end', () => {
        if (!finished) { finished = true; resolve(); }
      });
      openedZip.on('entry', (entry) => {
        void (async () => {
          entries += 1;
          if (entries > config.maxArchiveEntries) throw new Error('Archive contains too many entries');
          totalBytes += entry.uncompressedSize;
          if (totalBytes > config.maxArchiveBytes) throw new Error('Archive expands beyond the configured size limit');
          const unixMode = entry.externalFileAttributes >>> 16;
          const { clean, directory } = safeEntryName(entry.fileName);
          const fileType = unixMode & 0o170000;
          if (fileType === 0o120000) throw new Error('Archive symbolic links are not allowed');
          if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) throw new Error('Archive special files are not allowed');
          const output = path.resolve(tempRoot, ...clean.split('/'));
          if (output !== tempRoot && !output.startsWith(tempRoot + path.sep)) throw new Error('Archive path escapes the extraction directory');
          if (directory) {
            await mkdir(output, { recursive: true, mode: 0o770 });
          } else {
            await mkdir(path.dirname(output), { recursive: true, mode: 0o770 });
            const stream = await fileStream(openedZip, entry);
            await pipeline(stream, createWriteStream(output, { flags: 'wx', mode: 0o660 }));
          }
          if (!finished) openedZip.readEntry();
        })().catch(fail);
      });
      openedZip.readEntry();
    });
    await rename(tempRoot, finalRoot);
    return { path: path.relative(siteRoot(websiteId), finalRoot), entries: 'complete' as const };
  } catch (error) {
    await rm(tempRoot, { recursive: true, force: true });
    throw error;
  } finally {
    try { zip?.close(); } catch { /* Archive may have closed on error. */ }
  }
}
