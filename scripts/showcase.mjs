import {
  digitalPdf,
  simpleDigitalPdf,
  scannedPdf,
} from '../test/support/pdfFixtures.ts';
import path from 'node:path';
import { chromium } from 'playwright';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
const url = process.env.LOREFERRY_PUBLIC_URL || 'http://127.0.0.1:4280';
if (
  new URL(url).hostname !== '127.0.0.1' ||
  !(await (await fetch(url + '/api/system')).json()).demo
)
  throw new Error('Use a disposable local demo Compose project.');
fs.mkdirSync('.local', { recursive: true, mode: 0o700 });
const demo = fs.mkdtempSync('.local/showcase-'),
  creds = {
    name: 'Alex Morgan',
    email: 'showcase-' + randomBytes(8).toString('hex') + '@example.test',
    password: randomBytes(24).toString('base64url'),
  };
const samples = {
  'Monitoring field protocol.pdf': simpleDigitalPdf(),
  'Quarterly field sheet.pdf': scannedPdf(),
  'Reference table.pdf': digitalPdf(),
  'Field handbook.md':
    '# Field handbook\n\n## Sample collection\nCollect samples once every quarter. Record the site, operator and collection date in the field log.',
  'Reading the field sheet.txt':
    'The field sheet records daily and annual observations. Check the headings against the original page.',
};
for (const [name, content] of Object.entries(samples))
  fs.writeFileSync(path.join(demo, name), content);
const b = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await b.newContext({
  viewport: { width: 1440, height: 960 },
  locale: 'en-US',
  permissions: ['clipboard-write', 'clipboard-read'],
});
const p = await ctx.newPage();
p.setDefaultTimeout(12000);
p.on('pageerror', (err) => console.error('Browser error', err.message));
const shots = 'docs/assets/screenshots/';
const shot = async (name) => {
  await p.screenshot({ path: shots + name + '.png', animations: 'disabled' });
  console.log('Captured', name);
};
async function req(path, body, method) {
  const r = await ctx.request.fetch(url + '/api' + path, {
    method: method || (body ? 'POST' : 'GET'),
    ...(body ? { data: body } : {}),
  });
  assert(
    r.ok(),
    path +
      ' ' +
      r.status() +
      ' ' +
      (r.ok() ? '' : (await r.text()).substring(0, 180)),
  );
  return r.status() === 204 ? null : r.json();
}
const browse = async (hash) => {
  await p.goto(url + '/#/' + hash);
  await p.waitForSelector('.lf-main');
};
const button = (name) => p.getByRole('button', { name, exact: true });
try {
  await p.goto(url);
  await button('Create an account').click();
  await shot('01-login');
  await p.locator('#auth-name').fill(creds.name);
  await p.locator('#auth-email').fill(creds.email);
  await p.locator('#auth-password').fill(creds.password);
  await p.getByTestId('auth-submit').click();
  await p.waitForSelector('.lf-hero');
  await browse('models');
  if (!(await req('/providers')).length) {
    await button('Add connection').click();
    const f = p.getByRole('dialog');
    await f.getByLabel('Connection name').fill('Local demonstration adapter');
    await f
      .getByLabel('API Base URL')
      .fill('http://models.example.test:8080/v1');
    await f
      .getByLabel('API Key', { exact: true })
      .fill(randomBytes(24).toString('hex'));
    await f.getByLabel('Chat model ID').fill('fixture-chat');
    await f.getByLabel('Embedding model ID').fill('fixture-embedding');
    await button('Save as default models').click();
    await p.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  await button('Test').last().click();
  await p
    .getByRole('status')
    .filter({ hasText: 'Connection verified' })
    .waitFor();
  await shot('10-model-settings');
  let bases = await req('/knowledge-bases');
  for (const [name, description] of [
    [
      'Field operations',
      'Protocols, reference tables and scanned records from the field.',
    ],
    [
      'Research notebook',
      'Working notes and source material for the research team.',
    ],
    ['Team handbook', 'Onboarding, shared practices and operational guidance.'],
  ]) {
    if (!bases.some((b) => b.name === name)) {
      await browse('library');
      await button('Create knowledge base').click();
      await p
        .getByRole('dialog')
        .getByLabel('Name', { exact: true })
        .fill(name);
      await p.getByLabel('Description (optional)').fill(description);
      await p
        .getByRole('dialog')
        .getByRole('button', { name: 'Create knowledge base' })
        .click();
      await p.getByRole('heading', { name, exact: true }).waitFor();
    }
  }
  bases = await req('/knowledge-bases');
  const base = bases.find((b) => b.name === 'Field operations'),
    prefix = '/knowledge-bases/' + base.id;
  await browse('library/' + base.id);
  let categories = await req(prefix + '/categories');
  if (!categories.length) {
    await button('Add category').click();
    const f = p.getByRole('dialog');
    await f.getByLabel('Name', { exact: true }).fill('Field records');
    await f
      .getByLabel('When should this category be searched?')
      .fill('Field sampling, observations and monitoring intervals.');
    await f
      .getByLabel(/Example questions/)
      .fill(
        'How often do we collect samples?\nWhat is recorded in the field log?\nWhat are the daily reference values?',
      );
    await button('Save category').click();
    await f.waitFor({ state: 'hidden' });
  }
  const files = fs.readdirSync(demo);
  let docs = await req(prefix + '/documents');
  for (const name of files
    .filter((n) => n !== 'Quarterly field sheet.pdf')
    .concat('Quarterly field sheet.pdf')) {
    if (docs.some((d) => d.filename === name)) continue;
    await p.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(
        (e) => e.textContent === 'Upload files' && !e.disabled,
      ),
    );
    await p.locator('input[type=file]').setInputFiles(path.join(demo, name));
    await p.waitForFunction(
      (n) =>
        document.querySelector('.lf-docname') &&
        [...document.querySelectorAll('.lf-docname')].some((e) =>
          e.textContent.includes(n),
        ),
      name,
    );
    if (name === 'Quarterly field sheet.pdf') {
      await shot('05-document-ingestion');
    }
  }
  let finished = false;
  for (let i = 0; i < 130; i++) {
    docs = await req(prefix + '/documents');
    assert(
      !docs.some((d) => d.status === 'error'),
      JSON.stringify(docs.map((d) => [d.filename, d.status, d.error])),
    );
    if (docs.length === 5 && docs.every((d) => d.status === 'ready')) {
      finished = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert(finished);
  await browse('library/' + base.id);
  await p.getByText('Quarterly field sheet.pdf', { exact: true }).waitFor();
  await shot('04-document-management');
  await p.getByText('Quarterly field sheet.pdf', { exact: true }).click();
  await p.getByRole('dialog').getByText('OCR', { exact: true }).waitFor();
  await shot('06-pdf-ocr');
  await p.keyboard.press('Escape');
  await browse('library');
  await p.getByText('Field operations', { exact: true }).waitFor();
  await shot('03-knowledge-bases');
  await browse('search');
  await p
    .getByPlaceholder('What do you want to find?')
    .fill('How often are monitoring samples collected?');
  await button('Search').click();
  await p.locator('.lf-hit').first().waitFor();
  await shot('07-retrieval');
  await p
    .getByPlaceholder('What do you want to find?')
    .fill('Quarterly field sheet PM2.5 daily average');
  await button('Search').click();
  const hit = p
    .locator('.lf-hit')
    .filter({ hasText: 'Quarterly field sheet.pdf' })
    .first();
  await hit.click();
  await p.locator('.lf-source img').waitFor();
  await shot('08-evidence-tracking');
  await browse('mcp');
  if (!(await req('/tokens')).length) {
    await button('Create token').click();
    await p.getByLabel('Client name').fill('Field research client');
    const f = p.getByRole('dialog');
    await f.getByRole('combobox').click();
    await p.getByRole('option', { name: 'Field operations' }).click();
    await f.getByRole('button', { name: 'Create token' }).click();
    await p.getByRole('heading', { name: 'Save your token' }).waitFor();
    await p.keyboard.press('Escape');
  }
  await p.getByText('Field research client', { exact: true }).waitFor();
  const transient = await req('/tokens', {
    name: 'Temporary browser check',
    scope: { knowledgeBaseIds: [base.id] },
  });
  try {
    await button('Test MCP connection').click();
    await p.getByLabel('Access token', { exact: true }).fill(transient.token);
    await button('Discover tools and list sources').click();
    await p.getByText(/Authorized source listing succeeded/).waitFor();
  } finally {
    await req('/tokens/' + transient.id, null, 'DELETE');
  }
  await shot('09-mcp-management');
  for (const b of [...bases].reverse()) {
    await browse('library/' + b.id);
    await p.getByRole('heading', { name: b.name, exact: true }).waitFor();
  }
  await browse('home');
  await p.getByText('Indexed documents', { exact: true }).waitFor();
  await p
    .getByRole('button', { name: /Field operations/ })
    .first()
    .waitFor();
  await shot('02-dashboard');
  await button('简体中文').click();
  await p.getByRole('heading', { name: '知识工作台' }).waitFor();
  await button('切换主题').click();
  await p.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark',
  );
  await p.setViewportSize({ width: 390, height: 844 });
  assert(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  await button('导航').click();
  await button('检索与证据').click();
  await p.getByRole('heading', { name: '检索与证据' }).waitFor();
  await button('切换主题').click();
  await button('English').click();
  await p.setViewportSize({ width: 1440, height: 960 });
  await button('Sign out').click();
  await button('Sign in').waitFor();
  console.log('mobile / language / theme / logout passed');
} catch (e) {
  console.error(
    'Page at failure:',
    (await p.locator('body').innerText())
      .slice(0, 1300)
      .replace(/lf_[A-Za-z0-9_-]+/g, '[redacted]'),
  );
  throw e;
} finally {
  await b.close();
  fs.rmSync(demo, { recursive: true, force: true });
}
