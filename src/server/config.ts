import path from 'node:path';
import { fileURLToPath } from 'node:url';
import release from '../../package.json' with { type: 'json' };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const integer = (name: string, fallback: number, minimum = 1, maximum = 64): number => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is outside its supported range`);
  return value;
};
const secret = (name: string, minimum = 24): string => {
  const value = process.env[name] ?? '';
  if (value.length < minimum) throw new Error(`${name} must be configured with at least ${minimum} characters`);
  return value;
};

export const config = Object.freeze({
  root,
  version: release.version,
  host: process.env.LOREFERRY_HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 4280),
  publicUrl: (process.env.LOREFERRY_PUBLIC_URL ?? 'http://127.0.0.1:4280').replace(/\/$/, ''),
  mongoUrl: process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27029',
  databaseName: process.env.MONGO_DATABASE ?? 'loreferry',
  meiliUrl: process.env.MEILI_URL ?? 'http://127.0.0.1:7712',
  meiliKey: secret('MEILI_KEY'),
  lexicalPrefix: process.env.LEXICAL_INDEX_PREFIX ?? 'loreferry',
  parserUrl: process.env.PARSER_URL ?? 'http://127.0.0.1:8012',
  internalToken: secret('INTERNAL_TOKEN'),
  encryptionKey: secret('ENCRYPTION_KEY', 64),
  dataDirectory: path.resolve(process.env.DATA_DIRECTORY ?? path.join(root, 'data')),
  registrationEnabled: process.env.REGISTRATION_ENABLED !== 'false',
  parseConcurrency: integer('LOREFERRY_PARSE_CONCURRENCY', 4, 1, 16),
  structureConcurrency: integer('LOREFERRY_STRUCTURE_CONCURRENCY', 4, 1, 16),
  embeddingConcurrency: integer('LOREFERRY_EMBEDDING_CONCURRENCY', 2, 1, 16),
  publishConcurrency: integer('LOREFERRY_PUBLISH_CONCURRENCY', 1, 1, 4),
  embeddingProviderConcurrency: integer('LOREFERRY_EMBEDDING_PROVIDER_CONCURRENCY', 2, 1, 8),
  maxQueuedDocuments: integer('LOREFERRY_MAX_QUEUED_DOCUMENTS', 10000, 100, 100000),
  maxPendingBytes: integer('LOREFERRY_MAX_PENDING_MIB', 20480, 150, 1048576) * 1024 * 1024,
  minDiskFreeBytes: integer('LOREFERRY_MIN_DISK_FREE_MIB', 1024, 32, 1048576) * 1024 * 1024,
  maxIntermediateBytes: integer('LOREFERRY_MAX_INTERMEDIATE_MIB', 1024, 64, 65536) * 1024 * 1024,
  maxIntermediateDocuments: integer('LOREFERRY_MAX_INTERMEDIATE_DOCUMENTS', 16, 2, 128),
  uploadConcurrency: integer('LOREFERRY_UPLOAD_CONCURRENCY', 4, 1, 16),
  taskPollMs: integer('LOREFERRY_TASK_POLL_MS', 500, 50, 10000),
  taskLeaseMs: integer('LOREFERRY_TASK_LEASE_MS', 60000, 5000, 300000),
  taskRetryMs: integer('LOREFERRY_TASK_RETRY_MS', 2000, 10, 60000),
});

if (!/^[a-f0-9]{64}$/i.test(config.encryptionKey)) throw new Error('ENCRYPTION_KEY must be 32 bytes encoded as hex');
if (config.port !== 4280 && !process.env.LOREFERRY_TEST_MODE) throw new Error('LoreFerry production port must remain 4280');
if (!/^loreferry(?:_[a-z0-9_]+)?$/.test(config.databaseName)) throw new Error('LoreFerry database name must use the loreferry prefix');
if (!/^loreferry(?:_[a-z0-9_]+)?$/.test(config.lexicalPrefix)) throw new Error('LoreFerry search indexes must use the loreferry prefix');
