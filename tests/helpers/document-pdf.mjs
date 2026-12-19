/** A PDF of A4 pages, one content stream per page: fixed vector marks, no fonts. */
export function pagesPdf(pageStreams, { mediaBox = '0 0 595 842' } = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', null];
  const kids = [];
  for (const stream of pageStreams) {
    const pageId = objects.length + 1, contentId = objects.length + 2;
    kids.push(`${pageId} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageStreams.length} >>`;
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0];
  let length = chunks[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(length);
    const part = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
    chunks.push(part);
    length += part.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

const TEXT = '0 0 0 rg\n50 760 495 4 re f';
/** Pages whose colour sits at the edges the tiers turn on: hairlines, a dot, pale and strong fills. */
export const NEAR_THRESHOLD_PAGES = [
  `${TEXT}\n0.85 0.1 0.1 rg\n50 400 495 0.3 re f`,
  `${TEXT}\n0.85 0.1 0.1 rg\n200 400 0.3 0.3 re f`,
  `${TEXT}\n0.45 0.55 0.75 rg\n50 500 495 0.3 re f`,
  `${TEXT}\n0.98 0.96 0.55 rg\n50 600 180 18 re f`,
  `${TEXT}\n0.1 0.4 0.85 rg\n50 790 220 35 re f`,
  TEXT,
  `${TEXT}\n0.85 0.15 0.1 rg\n50 400 495 211 re f`,
  `${TEXT}\n0.85 0.15 0.1 rg\n50 400 495 350 re f`,
];

/** `count` pages cycling black text, a small blue header and a large red block. */
export function mixedDocumentPdf(count, { salt = '' } = {}) {
  return pagesPdf(Array.from({ length: count }, (_, i) => {
    const ops = ['0 0 0 rg', '0.5 w'];
    for (let y = 780; y >= 80; y -= 14) ops.push(`50 ${y} 495 4 re f`);
    if ((i + 1) % 3 === 1) ops.push('0.1 0.4 0.85 rg 50 790 220 35 re f');
    else if ((i + 1) % 3 === 2) ops.push('0.85 0.15 0.1 rg 50 400 495 350 re f');
    if (salt) ops.push(`% ${salt}`);
    return ops.join('\n');
  }));
}
