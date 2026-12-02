// Run against a disposable local installation with a configured test account.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  digitalPdf,
  simpleDigitalPdf,
  scannedPdf,
} from '../test/support/pdfFixtures.ts';
import { parseStructuredKnowledge } from '../src/core/structured.ts';
const origin = process.env.LOREFERRY_PUBLIC_URL || 'http://127.0.0.1:4280';
if (new URL(origin).hostname !== '127.0.0.1')
  throw new Error('Use a local benchmark workspace');
let cookie = '';
async function api(path, method = 'GET', body) {
  const form = body instanceof FormData;
  const response = await fetch(origin + '/api' + path, {
    method,
    headers: {
      cookie,
      ...(body && !form ? { 'content-type': 'application/json' } : {}),
    },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok)
    throw new Error(method + ' ' + path + ' HTTP ' + response.status);
  if (path === '/auth/login')
    cookie = response.headers.get('set-cookie').split(';')[0];
  return response.status === 204 ? null : response.json();
}
await api('/auth/login', 'POST', {
  email: process.env.BENCH_EMAIL,
  password: process.env.BENCH_PASSWORD,
});
const base = await api('/knowledge-bases', 'POST', {
  name: 'Benchmark ' + randomUUID(),
  description: 'Synthetic one-page PDF measurements',
});
const endpoint = '/knowledge-bases/' + base.id + '/documents';
const samples = [
  ['simple.pdf', simpleDigitalPdf()],
  ['table.pdf', digitalPdf()],
  ['scan.pdf', scannedPdf()],
];
try {
  for (const [filename, buffer] of samples) {
    const parseStart = performance.now();
    const parsed = await parseStructuredKnowledge(buffer, filename, {
      parseStructuredPdf: async ({ buffer: bytes, filename: name }) => {
        const form = new FormData();
        form.append('file', new Blob([bytes]), name);
        const r = await fetch(
          (process.env.PARSER_URL || 'http://127.0.0.1:8012') + '/parse/pdf',
          {
            method: 'POST',
            headers: { authorization: 'Bearer ' + process.env.INTERNAL_TOKEN },
            body: form,
          },
        );
        assert(r.ok);
        return r.json();
      },
    });
    const parseMs = Math.round(performance.now() - parseStart),
      form = new FormData();
    form.append('files', new Blob([buffer]), filename);
    const start = performance.now();
    const [uploaded] = await api(endpoint, 'POST', form);
    let observedIndex, ready;
    for (let n = 0; n < 6000; n++) {
      const d = (await api(endpoint)).find((d) => d.id === uploaded.id);
      if (d.status === 'error') throw new Error('Indexing failed');
      if (d.status === 'indexing') observedIndex ??= performance.now();
      if (d.status === 'ready') {
        ready = performance.now();
        break;
      }
      await wait(15);
    }
    assert(ready);
    const res = await api('/search', 'POST', {
      query: 'monitoring frequency samples',
      knowledgeBaseIds: [base.id],
      documentIds: [uploaded.id],
    });
    assert(res.results.length);
    console.log(
      JSON.stringify({
        filename,
        bytes: buffer.length,
        pages: parsed.pageCount,
        parser: parsed.parserName,
        ocr: parsed.parserCapabilities?.ocrUsed ?? false,
        parseMs,
        uploadToReadyMs: Math.round(ready - start),
        observedPublishMs: observedIndex
          ? Math.round(ready - observedIndex)
          : null,
        searchMs: res.elapsedMs,
      }),
    );
  }
} finally {
  await api('/knowledge-bases/' + base.id, 'DELETE');
  await api('/auth/logout', 'POST');
}
