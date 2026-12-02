import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import type { Request, Response, NextFunction } from 'express';
import { config } from './config.ts';
import { AppError } from './security.ts';

/**
 * Busboy/Multer decodes unextended multipart filenames as Latin-1, while browsers
 * send UTF-8. Repair only losslessly decodable UTF-8 bytes; leave genuine Unicode
 * and legacy single-byte names intact. Path/suffix validation remains in ingest.
 */
export function normalizeMultipartFilename(filename: string): string {
  if ([...filename].some(character => character.codePointAt(0)! > 255)) return filename;
  try {
    const bytes = Buffer.from(filename, 'latin1');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return Buffer.from(decoded, 'utf8').equals(bytes) ? decoded : filename;
  } catch { return filename; }
}

export async function uploadContentHash(file: { buffer?: Buffer; path?: string }): Promise<string> {
  const hash = createHash('sha256');
  if (file.buffer) hash.update(file.buffer);
  else if (file.path) for await (const part of createReadStream(file.path)) hash.update(part);
  else throw new AppError('FILE_INVALID', '上传文件不可读取。');
  return hash.digest('hex');
}

/** A browser retry identifies the same document, scoped to its account and KB. */
export function uploadDocumentId(ownerId: string, knowledgeBaseId: string, uploadId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify([ownerId, knowledgeBaseId, uploadId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Bound requests before multipart is consumed; buffers are streamed into private staging files. */
export function createUploadReceiver(owner: (request: Request) => string) {
  let active = 0;
  const accounts = new Map<string, number>();
  return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    const ownerId = owner(request);
    if (active >= config.uploadConcurrency || (accounts.get(ownerId) ?? 0) >= 2) {
      next(new AppError('UPLOAD_BUSY', '上传通道繁忙，请稍后重试。', 429));
      return;
    }
    active++;
    accounts.set(ownerId, (accounts.get(ownerId) ?? 0) + 1);
    let directory: string | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active--;
      const count = (accounts.get(ownerId) ?? 1) - 1;
      if (count) accounts.set(ownerId, count); else accounts.delete(ownerId);
      if (directory) void rm(directory, { recursive: true, force: true }).catch(() => {});
    };
    try {
      const bytes = Number(request.headers['content-length'] ?? 0);
      if (bytes > 151 * 1024 * 1024) throw new AppError('UPLOAD_LIMIT', '单次上传内容超过限制。', 413);
      const disk = await statfs(config.dataDirectory);
      if (disk.bavail * disk.bsize < config.minDiskFreeBytes + Math.max(bytes, 15 * 1024 * 1024)) throw new AppError('STORAGE_BUSY', '文件存储空间不足，请稍后重试或清理文件。', 507);
      const parent = path.join(config.dataDirectory, 'uploads');
      await mkdir(parent, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(path.join(parent, 'request-'));
      if (response.destroyed) { release(); return; }
      response.once('finish', release);
      response.once('close', release);
      const receive = multer({ dest: directory, limits: { fileSize: 15 * 1024 * 1024 + 1, files: 10, fields: 3, fieldNameSize: 32, fieldSize: 4096, parts: 13 } }).array('files', 10);
      receive(request, response, error => {
        if (error) { release(); next(error); return; }
        const files = Array.isArray(request.files) ? request.files : [];
        if (files.some(file => file.size > 15 * 1024 * 1024)) { release(); next(new AppError('LIMIT_FILE_SIZE', '单个文件不能超过 15 MiB')); return; }
        void Promise.all(files.map(file => chmod(file.path, 0o600))).then(() => next(), failure => { release(); next(failure); });
      });
    } catch (error) { release(); next(error); }
  };
}
