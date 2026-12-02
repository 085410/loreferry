import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { parseStructuredKnowledge } from '../src/core/structured.ts';
import type { ParsedDocument } from '../src/core/manifest.ts';
import { createKnowledgeManifest } from '../src/core/manifest.ts';
import { config } from '../src/server/config.ts';
import { digitalPdf, simpleDigitalPdf, scannedPdf } from './support/pdfFixtures.ts';

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, contents] of Object.entries(files)) {
    const filename = Buffer.from(name);
    const body = Buffer.from(contents);
    const checksum = crc32(body);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);
    offset += header.length + filename.length + body.length;
  }
  const directoryBody = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directoryBody.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directoryBody, end]);
}

function docxFixture(): Buffer {
  const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const row = (cells: string[]) => `<w:tr>${cells.map((value) => `<w:tc>${paragraph(value)}</w:tc>`).join('')}</w:tr>`;
  return zipStored({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'word/styles.xml': '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>',
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Air Monitoring</w:t></w:r></w:p>${paragraph('Test fixture only. Unit: mg/m3.')}<w:tbl>${row(['Pollutant', 'Daily average', 'Annual average'])}${row(['PM2.5', '75', '35'])}${row(['SO2', '150', '60'])}</w:tbl><w:sectPr/></w:body></w:document>`,
  });
}

test('real PDF and DOCX parser capabilities', { skip: process.env.LOREFERRY_INTEGRATION_TESTS !== 'true', timeout: 120000 }, async (t) => {
  const parent = path.join(config.root, 'data', 'test-fixtures');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(parent, 'parser-'));
  const pdf = digitalPdf();
  const docx = docxFixture();
  const parseEnhanced = async ({ buffer, filename }: { buffer: Buffer; filename: string }): Promise<ParsedDocument> => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)], { type: 'application/pdf' }), filename);
    const start = Date.now();
    const response = await fetch(`${config.parserUrl}/parse/pdf`, { method: 'POST', headers: { authorization: `Bearer ${config.internalToken}` }, body: form, signal: AbortSignal.timeout(100000) });
    t.diagnostic(`${filename}: enhanced parse ${Date.now() - start} ms; HTTP ${response.status}`);
    if (!response.ok) throw new Error(`Enhanced parser returned HTTP ${response.status}`);
    return response.json() as Promise<ParsedDocument>;
  };
  try {
    await writeFile(path.join(directory, 'digital.pdf'), pdf, { mode: 0o600 });
    await writeFile(path.join(directory, 'table.docx'), docx, { mode: 0o600 });

    await t.test('DOCX preserves source table cells and heading path with declared limitations', async () => {
      const parsed = await parseStructuredKnowledge(docx, 'table.docx');
      assert.equal(parsed.parserName, 'mammoth');
      const table = parsed.blocks.find((block) => block.kind === 'table');
      assert.ok(table);
      assert.deepEqual(table.rows?.[1], ['PM2.5', '75', '35']);
      assert.deepEqual(table.sectionPath, ['Air Monitoring']);
      assert.ok(parsed.limitations.includes('NO_DOCX_PAGE_NUMBERS'));
      assert.ok(parsed.limitations.includes('TABLE_MERGES_NOT_PRESERVED'));
      const manifest = await createKnowledgeManifest(parsed, { tenantId: 'fixture', knowledgeBaseId: 'fixture-kb', documentId: 'fixture-doc', chunkSize: 1000, chunkOverlap: 100 });
      assert.ok(manifest.chunks.some((chunk) => chunk.sourceType === 'TABLE' && chunk.rawText.includes('PM2.5 | 75 | 35')));
    });

    await t.test('automatic PDF routing keeps a simple digital page on the fast path', async () => {
      const parsed = await parseStructuredKnowledge(simpleDigitalPdf(), 'simple.pdf', {
        parseStructuredPdf: async () => { throw new Error('Simple PDF should not invoke the structure service'); },
      });
      assert.equal(parsed.parserName, 'pdfjs');
      assert.match(parsed.fullText ?? '', /Samples are collected/);
      assert.ok(parsed.blocks.every((block) => block.pageStart === 1));
      assert.ok(parsed.limitations.includes('PDF_TABLE_STRUCTURE_NOT_PRESERVED'));
      assert.ok(!parsed.blocks.some((block) => block.kind === 'table'));
    });

    await t.test('automatic structure routing preserves table row/column values and physical page provenance', async () => {
      const parsed = await parseStructuredKnowledge(pdf, 'digital.pdf', { parseStructuredPdf: parseEnhanced });
      assert.equal(parsed.parserName, 'docling');
      const tables = parsed.blocks.filter((block) => block.kind === 'table');
      assert.ok(tables.length > 0);
      assert.ok(tables.some((table) => table.rows?.some((row) => row.includes('PM2.5') && row.includes('75') && row.includes('35'))));
      assert.equal(parsed.pageCount, 1);
      assert.ok(tables.some((table) => table.pageStart === 1));
      assert.equal(parsed.parserCapabilities?.ocrUsed, false);
      assert.equal(parsed.parserCapabilities?.nativeTextPageCount, 1);
      t.diagnostic(JSON.stringify({ tables: tables.length, rows: tables[0].rows, capabilities: parsed.parserCapabilities }));
    });

    await t.test('missing offline model capability cannot publish a flattened table as successful', async () => {
      await assert.rejects(parseStructuredKnowledge(pdf, 'digital.pdf', {
        parseStructuredPdf: async () => { throw Object.assign(new Error('DOCLING_MODELS_NOT_READY'), { code: 'DOCLING_MODELS_NOT_READY' }); },
      }), /DOCLING_MODELS_NOT_READY/);
    });

    await t.test('scanned PDF requires OCR and enhanced OCR recovers original numeric table cells', async () => {
      const scanned = scannedPdf();
      await writeFile(path.join(directory, 'scanned.pdf'), scanned, { mode: 0o600 });
      await assert.rejects(parseStructuredKnowledge(scanned, 'scanned.pdf'), /STRUCTURED_PARSER_UNAVAILABLE/);
      const parsed = await parseStructuredKnowledge(scanned, 'scanned.pdf', { parseStructuredPdf: parseEnhanced });
      t.diagnostic(JSON.stringify({ parserCapabilities: parsed.parserCapabilities, text: parsed.fullText, rows: parsed.blocks.filter((block) => block.kind === 'table').map((block) => block.rows) }));
      assert.equal(parsed.parserName, 'docling');
      assert.equal(parsed.parserCapabilities?.ocrUsed, true);
      assert.equal(parsed.parserCapabilities?.ocrPageCount, 1);
      const tables = parsed.blocks.filter((block) => block.kind === 'table');
      assert.ok(tables.some((table) => table.rows?.some((row) => row.includes('75') && row.includes('35'))));
      t.diagnostic(JSON.stringify({ tables: tables.length, rows: tables[0]?.rows, capabilities: parsed.parserCapabilities }));
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(parent).catch(() => {});
  }
});
