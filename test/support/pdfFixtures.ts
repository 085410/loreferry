import { execFileSync } from 'node:child_process';

function pdfFile(objects: Buffer[]): Buffer {
  const parts = [Buffer.from('%PDF-1.4\n%\xff\xff\xff\xff\n', 'latin1')];
  const offsets = [0];
  let offset = parts[0].length;
  for (let index = 0; index < objects.length; index++) {
    offsets.push(offset);
    const entry = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), objects[index], Buffer.from('\nendobj\n')]);
    parts.push(entry);
    offset += entry.length;
  }
  const xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((value) => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(xref)]);
}
const stream = (body: Buffer, attributes = '') => Buffer.concat([Buffer.from(`<< /Length ${body.length} ${attributes} >>\nstream\n`), body, Buffer.from('\nendstream')]);

export function digitalPdf(): Buffer {
  const text = (x: number, y: number, value: string, size = 12) => `BT /F1 ${size} Tf ${x} ${y} Td (${value}) Tj ET`;
  const content = [text(50, 745, 'LoreFerry Air Monitoring', 20), text(50, 708, '1. Air emission limits', 16),
    text(50, 680, 'Test fixture only. Unit: mg/m3.'),
    ...[650, 620, 590, 560].map((y) => `50 ${y} m 510 ${y} l S`),
    ...[50, 210, 360, 510].map((x) => `${x} 560 m ${x} 650 l S`),
    text(60, 630, 'Pollutant'), text(220, 630, 'Daily average'), text(370, 630, 'Annual average'),
    text(60, 600, 'PM2.5'), text(220, 600, '75'), text(370, 600, '35'),
    text(60, 570, 'SO2'), text(220, 570, '150'), text(370, 570, '60'), text(50, 520, 'Monitoring frequency: once per quarter.')].join('\n');
  return pdfFile([Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), stream(Buffer.from(content))]);
}

export function simpleDigitalPdf(): Buffer {
  const content = ['Air monitoring report.', 'Test fixture only. Samples are collected once every quarter.',
    'This document has a single text column and no tables.']
    .map((value, index) => `BT /F1 12 Tf 50 ${730 - index * 24} Td (${value}) Tj ET`).join('\n');
  return pdfFile([Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), stream(Buffer.from(content))]);
}

export function scannedPdf(): Buffer {
  // Pillow is already part of the private parser dependency image. Its embedded
  // default font avoids both host font mounts and additional dependencies.
  const python = `from PIL import Image, ImageDraw, ImageFont
import sys,zlib
image=Image.new('RGB',(1200,1600),'white')
draw=ImageDraw.Draw(image)
font=ImageFont.load_default(size=32)
draw.text((90,90),'LoreFerry Air Monitoring',font=ImageFont.load_default(size=46),fill='black')
draw.text((90,170),'Test fixture only. Unit: mg/m3.',font=font,fill='black')
for y in [260,330,400,470]: draw.line((80,y,1120,y),fill='black',width=3)
for x in [80,440,800,1120]: draw.line((x,260,x,470),fill='black',width=3)
for row,values in enumerate([['Pollutant','Daily average','Annual average'],['PM2.5','75','35'],['SO2','150','60']]):
 for col,value in enumerate(values): draw.text(([100,460,820][col],275+row*70),value,font=font,fill='black')
draw.text((90,550),'Monitoring frequency: once per quarter.',font=font,fill='black')
sys.stdout.buffer.write(zlib.compress(image.tobytes()))`;
  const pixels = execFileSync('docker', ['compose', 'exec', '-T', 'parser', 'python', '-c', python], { maxBuffer: 4 * 1024 * 1024 });
  return pdfFile([Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>'),
    stream(pixels, '/Type /XObject /Subtype /Image /Width 1200 /Height 1600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode'),
    stream(Buffer.from('q 600 0 0 800 0 0 cm /Im0 Do Q'))]);
}
