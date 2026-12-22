import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { WebsiteRow } from './database.js';
const testData = mkdtempSync(path.join(os.tmpdir(), 'hosting-panel-test-'));
const panelEnvFile = path.join(testData, 'panel.env');
writeFileSync(panelEnvFile, 'PANEL_TEST_SETTIN…4405 tokens truncated…ookies: { panel_session: cookie! }, headers: { 'x-csrf-token': csrfToken },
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
