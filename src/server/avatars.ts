import { deflateSync, inflateSync } from 'node:zlib';
import { AppError } from './security.ts';

export const MAX_AVATAR_DATA_LENGTH = 96 * 1024;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const invalid = () => new AppError('AVATAR_INVALID', '头像图片无效，请重新选择 PNG、JPG 或 WebP 图片。');
const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(name: string, bytes: Buffer): Buffer {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length, 0);
  result.write(name, 4, 4, 'ascii');
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

/** The browser crops/resizes to PNG; independently validate and strip metadata here. */
export function normalizeKnowledgeAvatar(value: string | null | undefined): string | null | undefined {
  if (value == null) return value;
  if (value.length > MAX_AVATAR_DATA_LENGTH || !/^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw invalid();
  try {
    const bytes = Buffer.from(value.slice('data:image/png;base64,'.length), 'base64');
    if (!bytes.subarray(0, 8).equals(signature)) throw invalid();
    let header: Buffer | undefined;
    let ended = false;
    let offset = 8;
    let count = 0;
    const data: Buffer[] = [];
    while (offset < bytes.length) {
      if (++count > 512 || offset + 12 > bytes.length || ended) throw invalid();
      const length = bytes.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > bytes.length) throw invalid();
      const name = bytes.toString('ascii', offset + 4, offset + 8);
      if (!/^[A-Za-z]{4}$/.test(name) || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalid();
      const payload = bytes.subarray(offset + 8, end - 4);
      if (!header && name !== 'IHDR') throw invalid();
      if (name === 'IHDR') {
        if (header || length !== 13) throw invalid();
        header = payload;
      } else if (name === 'IDAT') data.push(payload);
      else if (name === 'IEND') { if (length || !data.length) throw invalid(); ended = true; }
      else if (name[0] === name[0].toUpperCase()) throw invalid();
      offset = end;
    }
    if (!header || !ended) throw invalid();
    const width = header.readUInt32BE(0);
    const height = header.readUInt32BE(4);
    const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[header[9]];
    if (!width || width > 128 || width !== height || header[8] !== 8 || !channels || header[10] || header[11] || header[12]) throw invalid();
    const stride = width * channels + 1;
    const pixels = inflateSync(Buffer.concat(data), { maxOutputLength: stride * height });
    if (pixels.length !== stride * height) throw invalid();
    for (let row = 0; row < height; row++) if (pixels[row * stride] > 4) throw invalid();
    const png = Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch { throw invalid(); }
}
