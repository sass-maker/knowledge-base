export function pdfFixture(options: { blank?: boolean; encrypted?: boolean; pages?: number; image?: boolean } = {}) {
  // Physical object order deliberately differs from page-tree order (page 4 before page 3).
  const stream = (text: string) => `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`;
  const objects: [number, string][] = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, `<< /Type /Pages /Kids [3 0 R 4 0 R] /Count ${options.pages ?? 2} >>`],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>'],
    [6, stream(options.blank ? '' : options.image ? 'q 100 0 0 100 0 0 cm /Im1 Do Q' : 'BT /F1 12 Tf 50 700 Td (Second page evidence) Tj ET')],
    [5, stream('BT /F1 12 Tf 50 700 Td (First page evidence) Tj ET')],
    [7, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  ];
  if (options.image) {
    objects[2] = [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 6 0 R >>'];
    objects.push([
      8,
      '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 7 >>\nstream\nFFFFFF>\nendstream',
    ]);
  }
  if (options.pages && options.pages > 2) {
    const extra = Array.from({ length: options.pages - 2 }, (_, index) => index + 8);
    objects[1] = [2, `<< /Type /Pages /Kids [3 0 R 4 0 R ${extra.map((id) => `${id} 0 R`).join(' ')}] /Count ${options.pages} >>`];
    for (const id of extra)
      objects.push([id, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>']);
  }
  if (options.encrypted) objects.push([8, `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`]);
  let text = '%PDF-1.4\n';
  const offsets = new Map<number, number>();
  for (const [id, body] of objects) {
    offsets.set(id, Buffer.byteLength(text));
    text += `${id} 0 obj\n${body}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objects.length; id++) text += `${String(offsets.get(id)).padStart(10, '0')} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${options.encrypted ? '/Encrypt 8 0 R /ID [<00000000000000000000000000000000><00000000000000000000000000000000>]' : ''} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(text);
}
