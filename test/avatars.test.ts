import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { MAX_AVATAR_DATA_LENGTH, normalizeKnowledgeAvatar } from '../src/server/avatars.ts';

const png = await readFile(new URL('../client/public/favicon-32x32.png', import.meta.url));
const image = `data:image/png;base64,${png.toString('base64')}`;

test('avatar normalization retains valid pixels, emits only PNG image chunks, and supports removal', () => {
  const normalized = normalizeKnowledgeAvatar(image)!;
  assert.equal(normalizeKnowledgeAvatar(normalized), normalized);
  const bytes = Buffer.from(normalized.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(bytes.readUInt32BE(16), 32);
  assert.equal(bytes.readUInt32BE(20), 32);
  const names: string[] = [];
  for (let offset = 8; offset < bytes.length; offset += bytes.readUInt32BE(offset) + 12) names.push(bytes.toString('ascii', offset + 4, offset + 8));
  assert.deepEqual(names, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(normalizeKnowledgeAvatar(null), null);
  assert.equal(normalizeKnowledgeAvatar(undefined), undefined);
});

test('avatar validation rejects remote URLs, active content, corrupt/truncated PNG and oversized images', async () => {
  const corrupt = Buffer.from(png);
  corrupt[corrupt.length - 1] ^= 1;
  const large = await readFile(new URL('../client/public/apple-touch-icon.png', import.meta.url));
  for (const value of ['https://example.test/avatar.png', 'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png;base64,PHNjcmlwdD4=', image.slice(0, -16), `${image}AAAA`,
    `data:image/png;base64,${corrupt.toString('base64')}`, `data:image/png;base64,${large.toString('base64')}`,
    `data:image/png;base64,${'A'.repeat(MAX_AVATAR_DATA_LENGTH)}`]) {
    assert.throws(() => normalizeKnowledgeAvatar(value), { code: 'AVATAR_INVALID' });
  }
});
