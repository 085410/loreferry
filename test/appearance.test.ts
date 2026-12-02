import assert from 'node:assert/strict';
import test from 'node:test';
import { ACCENTS, accentTokens, DEFAULT_ACCENT } from '../client/src/appearance.ts';
import { tableCsv } from '../client/src/tableExport.ts';

function luminance(color: string) {
  return [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
}
function contrast(a: string, b: string) {
  const values = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (values[1] + .05) / (values[0] + .05);
}
test('accent palettes keep text and primary controls readable across presets, custom extremes and both modes', () => {
  for (const dark of [false, true]) for (const color of [...ACCENTS.map(item => item.color), '#ffffff', '#000000', '#ffff00', '#00ff00', '#ff00ff']) {
    const tokens = accentTokens(color, dark);
    const surface = dark ? '#1b2427' : '#ffffff';
    assert.ok(contrast(tokens['--lf-accent'], surface) >= 4.5, `accent on ${dark ? 'dark' : 'light'}: ${color}`);
    for (const background of ['--lf-accent', '--lf-accent-strong']) {
      assert.ok(contrast(tokens[background], tokens['--accent-contrast']) >= 4.5, `${background} label: ${color}`);
    }
    for (const soft of ['--lf-accent-soft', '--lf-accent-faint']) {
      assert.ok(contrast(tokens['--lf-accent-strong'], tokens[soft]) >= 4.5, `${soft} label: ${color}`);
    }
  }
  assert.equal(accentTokens(DEFAULT_ACCENT, false)['--lf-accent'], '#19776a');
  assert.equal(accentTokens(DEFAULT_ACCENT, true)['--lf-accent'], '#46b6a4');
});
test('table CSV preserves Unicode, numeric limits and quotes while neutralizing spreadsheet formulas', () => {
  const csv = tableCsv([['污染物', '浓度', '备注'], ['PM₂.₅', '-10.5', '含逗号,与"引号"\n换行'], ['=SUM(A1:A2)', '+cmd', '\t@formula'], ['-name', '0', 'μg/m³']]);
  assert.ok(csv.startsWith('\uFEFF"污染物","浓度","备注"\r\n'));
  assert.ok(csv.includes('"PM₂.₅","-10.5","含逗号,与""引号""\n换行"'));
  assert.ok(csv.includes('"\'=SUM(A1:A2)","\'+cmd","\'\t@formula"'));
  assert.ok(csv.endsWith('"\'-name","0","μg/m³"'));
});
