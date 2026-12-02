/** CSV cells stay literal in spreadsheet software, including formula-like text. */
export function tableCsv(rows: string[][]): string {
  return '\uFEFF' + rows.map(row => row.map(cell => {
    const safe = /^[\s\u0000-\u001f]*[=+@-]/.test(cell) && !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(cell.trim()) ? "'" + cell : cell;
    return '"' + safe.replace(/"/g, '""') + '"';
  }).join(',')).join('\r\n');
}
