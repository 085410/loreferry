import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { after } from 'node:test';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { Agent, fetch, FormData } from 'undici';

// Receiver tests must never create staging files in the running application's directory.
const directory = path.resolve(`data/test-uploads-${randomUUID()}`);
const previousDirectory = process.env.DATA_DIRECTORY;
process.env.DATA_DIRECTORY = directory;
const { normalizeMultipartFilename, uploadContentHash, uploadDocumentId, createUploadReceiver } = await import('../src/server/uploads.ts');
if (previousDirectory === undefined) delete process.env.DATA_DIRECTORY;
else process.env.DATA_DIRECTORY = previousDirectory;
after(async () => rm(directory, { recursive: true, force: true }));

test('multipart filenames recover browser UTF-8 without double-decoding Unicode or invalid legacy bytes', () => {
  for (const original of ['大气企业监测报告.pdf', '水处理.txt', 'résumé.docx', 'Ångström.md', '文件📄.markdown', 'cafÃ©.txt']) {
    assert.equal(normalizeMultipartFilename(Buffer.from(original).toString('latin1')), original);
  }
  for (const original of ['已经正确的文件名.txt', 'café.txt', 'ascii.pdf']) {
    assert.equal(normalizeMultipartFilename(original), original);
  }
});

test('upload retry identity is deterministic within an account and knowledge base', () => {
  const retry = randomUUID();
  const document = uploadDocumentId('account-a', 'kb-a', retry);
  assert.match(document, /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(uploadDocumentId('account-a', 'kb-a', retry), document);
  assert.notEqual(uploadDocumentId('account-b', 'kb-a', retry), document);
  assert.notEqual(uploadDocumentId('account-a', 'kb-b', retry), document);
  assert.notEqual(uploadDocumentId('account-a', 'kb-a', randomUUID()), document);
});

test('streamed and in-memory upload hashes agree and detect content replacement', async () => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'hash-input');
  const buffer = Buffer.from('企业监测资料\nPM2.5 75 35\n');
  await writeFile(file, buffer, { mode: 0o600 });
  assert.equal(await uploadContentHash({ path: file }), await uploadContentHash({ buffer }));
  assert.notEqual(await uploadContentHash({ path: file }), await uploadContentHash({ buffer: Buffer.from('Changed document') }));
  await assert.rejects(uploadContentHash({}), (error: unknown) => (error as { code?: string }).code === 'FILE_INVALID');
  await rm(file);
});

test('multipart receiver streams private files, bounds batches, releases request slots and removes staging files', { timeout: 30_000 }, async () => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const app = express();
  const staged: Array<{ filename: string; bytes: number; directory: string }> = [];
  const holds: Response[] = [];
  let onHeld: (() => void) | undefined;
  app.post('/upload', createUploadReceiver(request => String(request.headers['x-test-owner'] ?? 'account-a')), async (request, response, next) => {
    try {
      const files = request.files as Express.Multer.File[];
      for (const file of files) {
        assert.equal(file.buffer, undefined, 'Multipart contents must remain on disk');
        assert.ok(path.resolve(file.path).startsWith(path.join(directory, 'uploads') + path.sep));
        const details = await stat(file.path);
        const parent = await stat(path.dirname(file.path));
        assert.equal(parent.mode & 0o077, 0, 'Staging directory must be private');
        assert.equal(details.mode & 0o077, 0, 'Staging file must be private');
        assert.equal(details.size, file.size);
        assert.equal((await readFile(file.path)).length, file.size);
        staged.push({ filename: file.originalname, bytes: file.size, directory: path.dirname(file.path) });
      }
      if (request.query.hold) { holds.push(response); onHeld?.(); return; }
      response.status(202).json({ files: files.length, categoryId: request.body.categoryId, uploadIds: request.body.uploadIds });
    } catch (error) { next(error); }
  });
  app.use((error: Error & { code?: string; status?: number }, _request: Request, response: Response, _next: NextFunction) => {
    response.status(error.status ?? 400).json({ code: error.code ?? error.name, message: error.message });
  });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const dispatcher = new Agent({ connections: 5 });
  const post = async (count: number, options: { bytes?: number; hold?: boolean; owner?: string } = {}) => {
    const form = new FormData();
    for (let index = 0; index < count; index++) form.append('files', new Blob([new Uint8Array(options.bytes ?? 4)]), `file-${index}.txt`);
    form.append('categoryId', 'category-a');
    form.append('uploadIds', JSON.stringify(Array.from({ length: count }, () => randomUUID())));
    const response = await fetch(`${base}/upload${options.hold ? '?hold=1' : ''}`, {
      method: 'POST', dispatcher, headers: { 'x-test-owner': options.owner ?? 'account-a' }, body: form,
    });
    return { status: response.status, body: await response.json() as { code?: string; files?: number; categoryId?: string } };
  };
  const waitForCleanup = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const entries = await readdir(path.join(directory, 'uploads')).catch(() => []);
      if (!entries.length) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Multipart staging directories were not cleaned after response/error');
  };
  try {
    const accepted = await post(10);
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.files, 10);
    assert.equal(accepted.body.categoryId, 'category-a');
    assert.equal(staged.length, 10);
    await waitForCleanup();
    const tooMany = await post(11);
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.code, 'LIMIT_FILE_COUNT');
    const tooLarge = await post(1, { bytes: 15 * 1024 * 1024 + 1 });
    assert.equal(tooLarge.status, 400);
    assert.equal(tooLarge.body.code, 'LIMIT_FILE_SIZE');
    await waitForCleanup();
    const boundary = await post(1, { bytes: 15 * 1024 * 1024 });
    assert.equal(boundary.status, 202, JSON.stringify(boundary));
    assert.equal(staged.at(-1)!.bytes, 15 * 1024 * 1024);
    await waitForCleanup();

    let resolveHeld: (() => void) | undefined;
    const bothHeld = new Promise<void>(resolve => { resolveHeld = resolve; });
    onHeld = () => { if (holds.length === 2) resolveHeld?.(); };
    const first = post(1, { hold: true });
    const second = post(1, { hold: true });
    await Promise.race([bothHeld, new Promise((_, reject) => setTimeout(() => reject(new Error('Upload slots were not acquired')), 3000).unref())]);
    const busy = await post(1);
    assert.equal(busy.status, 429);
    assert.equal(busy.body.code, 'UPLOAD_BUSY');
    const otherAccount = await post(1, { owner: 'account-b' });
    assert.equal(otherAccount.status, 202);
    for (const response of holds.splice(0)) response.status(202).json({ files: 1 });
    assert.equal((await first).status, 202);
    assert.equal((await second).status, 202);
    await waitForCleanup();
    assert.equal((await post(1)).status, 202, 'Completed uploads must release their account slots');
    await waitForCleanup();
  } finally {
    for (const response of holds) response.destroy();
    await dispatcher.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    const check = createTCPServer();
    check.listen(address.port, '127.0.0.1');
    await once(check, 'listening');
    await new Promise<void>(resolve => check.close(() => resolve()));
  }
});
