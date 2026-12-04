// A two-page PDF with an xref table; each page has a distinct colored rectangle.
export function previewPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>',
    stream('1 0 0 rg 20 20 200 100 re f'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 6 0 R >>',
    stream('0 0 1 rg 20 20 100 200 re f'),
  ];
  return pdfObjects(objects);
}
function stream(text) { return `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`; }

// A plot-sized floor plan with borders, a title block, room outlines and service runs.
export function planPdf(width, height, { raster, rotation = 0 } = {}) {
  const content = ['q', `${width / 1000} 0 0 ${height / 1000} 0 0 cm`];
  if (raster) content.push('q 800 0 0 720 80 190 cm /Map Do Q');
  content.push('0.5 w 0.1 G 30 30 940 940 re S', '30 130 m 970 130 l S', '700 30 m 700 130 l S');
  for (let x = 90; x < 860; x += 55) {
    content.push(`${x} 165 m ${x} 935 l S`);
    for (let y = 180; y < 900; y += 65) content.push(`${x} ${y} 40 50 re S`);
  }
  content.push('0.65 0.1 0.1 RG 5 w 65 200 m 935 900 l S', '0.2 0.4 0.8 RG 5 w 935 210 m 65 910 l S', 'Q');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Rotate ${rotation} /Contents 4 0 R${raster ? ' /Resources << /XObject << /Map 5 0 R >> >>' : ''} >>`,
    stream(content.join('\n')),
  ];
  if (raster) objects.push(Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${raster.width} /Height ${raster.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${raster.bytes.length} >>\nstream\n`),
    raster.bytes,
    Buffer.from('\nendstream'),
  ]));
  return pdfObjects(objects);
}

function pdfObjects(objects) {
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0];
  let length = chunks[0].length;
  for (const [i, object] of objects.entries()) {
    offsets.push(length);
    const parts = [Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')];
    chunks.push(...parts);
    length += parts.reduce((sum, part) => sum + part.length, 0);
  }
  const entries = offsets.slice(1).map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(chunks);
}
