'use strict';

// Synthetic, zero-privacy, zero-dependency test fixture generators for Phase E7.
// Covers normal, corrupt, malicious, and over-limit samples across Office, PDF,
// ZIP, OCR PNG, and audio/video formats.
const zlib = require('node:zlib');

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a valid ZIP buffer from entries: [{ name, data, compress?, flags?, externalAttr?, crcOverride?, uncompressedSizeOverride? }] */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const method = entry.compress ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(raw, { level: 9 }) : raw;
    const crc = entry.crcOverride !== undefined ? entry.crcOverride : crc32(raw);
    const flags = entry.flags ?? 0;
    const uncompSize = entry.uncompressedSizeOverride !== undefined ? entry.uncompressedSizeOverride : raw.length;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(payload.length >>> 0, 18);
    local.writeUInt32LE(uncompSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix creator so externalAttr mode bits work
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(payload.length >>> 0, 20);
    central.writeUInt32LE(uncompSize >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((entry.externalAttr ?? 0) >>> 0, 38);
    central.writeUInt32LE(offset >>> 0, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function buildDocx({ paragraphs = ['Project Plan', 'Quarterly target: 4200 units'], tableRows = [['Metric', 'Value'], ['Latency', '12ms']], xxe = false, macro = false, externalLink = false } = {}) {
  const pXml = paragraphs.map(p => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  const tXml = tableRows.length
    ? `<w:tbl>${tableRows.map(r => `<w:tr>${r.map(c => `<w:tc><w:p><w:r><w:t>${c}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`
    : '';
  const dtd = xxe ? '<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///C:/Windows/win.ini"> ]>' : '';
  const body = `<?xml version="1.0" encoding="UTF-8"?>${dtd}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${pXml}${tXml}</w:body></w:document>`;
  const entries = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>' },
    { name: 'word/document.xml', data: body, compress: true },
  ];
  if (externalLink) {
    entries.push({ name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://evil.example/leak" TargetMode="External"/></Relationships>' });
  }
  if (macro) entries.push({ name: 'word/vbaProject.bin', data: Buffer.from('FAKE_VBA_BINARY') });
  return buildZip(entries);
}

function buildXlsx({ sheets = [{ name: 'Q4', rows: [{ ref: 'A1', s: 'Item' }, { ref: 'B1', s: 'Amount' }, { ref: 'A2', s: 'Cloud' }, { ref: 'B2', v: '1250', f: 'SUM(B3:B4)' }] }], macro = false } = {}) {
  const shared = [];
  const sharedIndex = (str) => { const idx = shared.indexOf(str); if (idx >= 0) return idx; shared.push(str); return shared.length - 1; };
  const entries = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
  ];
  const sheetListXml = sheets.map((sh, i) => `<sheet name="${sh.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
  entries.push({ name: 'xl/workbook.xml', data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetListXml}</sheets></workbook>` });
  const relsXml = sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  entries.push({ name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml}</Relationships>` });
  sheets.forEach((sh, i) => {
    const cellsXml = sh.rows.map(c => {
      if (c.s !== undefined) return `<c r="${c.ref}" t="s"><v>${sharedIndex(c.s)}</v></c>`;
      return `<c r="${c.ref}">${c.f ? `<f>${c.f}</f>` : ''}<v>${c.v}</v></c>`;
    }).join('');
    entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${cellsXml}</row></sheetData></worksheet>`, compress: true });
  });
  entries.push({ name: 'xl/sharedStrings.xml', data: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map(s => `<si><t>${s}</t></si>`).join('')}</sst>` });
  if (macro) entries.push({ name: 'xl/vbaProject.bin', data: Buffer.from('FAKE_VBA') });
  return buildZip(entries);
}

function buildPptx({ slides = [{ title: 'Architecture', body: 'Isolated Worker', notes: 'Mention LPAC boundary' }], macro = false } = {}) {
  const entries = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
  ];
  slides.forEach((sl, i) => {
    const n = i + 1;
    entries.push({
      name: `ppt/slides/slide${n}.xml`,
      data: `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${sl.title}</a:t></a:r></a:p><a:p><a:r><a:t>${sl.body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      compress: true,
    });
    if (sl.notes) {
      entries.push({
        name: `ppt/notesSlides/notesSlide${n}.xml`,
        data: `<?xml version="1.0"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${sl.notes}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      });
    }
  });
  if (macro) entries.push({ name: 'ppt/vbaProject.bin', data: Buffer.from('FAKE_VBA') });
  return buildZip(entries);
}

function buildPdf({ pages = ['Hello PDF Page 1', 'Second Page Value 9876'], compress = false, encrypt = false, js = false, scanned = false } = {}) {
  const objects = [];
  const pageIds = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R' + (js ? ' /OpenAction << /S /JavaScript /JS (app.alert(1)) >>' : '') + ' >>\nendobj\n');
  objects.push(''); // placeholder for 2 0 obj (Pages)
  let nextId = 3;
  for (const text of pages) {
    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);
    const streamBody = scanned
      ? 'q 400 0 0 400 50 50 cm /Im1 Do Q'
      : `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    const streamBuf = compress ? zlib.deflateSync(Buffer.from(streamBody, 'latin1')) : Buffer.from(streamBody, 'latin1');
    const filter = compress ? ' /Filter /FlateDecode' : '';
    objects.push(Buffer.concat([
      Buffer.from(`${contentId} 0 obj\n<< /Length ${streamBuf.length}${filter} >>\nstream\n`, 'latin1'),
      streamBuf,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]));
    const extraRes = scanned ? ' /XObject << /Im1 << /Type /XObject /Subtype /Image /Width 800 /Height 600 >> >>' : '';
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${contentId} 0 R /Resources <<${extraRes} >> >>\nendobj\n`);
  }
  objects[1] = `2 0 obj\n<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>\nendobj\n`;
  if (encrypt) {
    const encId = nextId++;
    objects.push(`${encId} 0 obj\n<< /Filter /Standard /V 2 /R 3 >>\nendobj\n`);
  }
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  for (const obj of objects) chunks.push(Buffer.isBuffer(obj) ? obj : Buffer.from(obj, 'latin1'));
  const trailer = `trailer\n<< /Root 1 0 R${encrypt ? ` /Encrypt ${nextId - 1} 0 R` : ''} >>\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, 'latin1'));
  return Buffer.concat(chunks);
}

function buildWav({ durationMs = 2000, sampleRate = 8000, channels = 1, bitsPerSample = 16 } = {}) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const dataSize = Math.floor((byteRate * durationMs) / 1000);
  const actualData = Buffer.alloc(Math.min(dataSize, 64));
  const buf = Buffer.alloc(44 + actualData.length);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  actualData.copy(buf, 44);
  return buf;
}

function buildMp4({ durationMs = 5000, brand = 'isom', video = true } = {}) {
  const timescale = 1000;
  const box = (type, payload) => {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(b.length, 0);
    b.write(type, 4, 'ascii');
    payload.copy(b, 8);
    return b;
  };
  const ftyp = box('ftyp', Buffer.from(brand.padEnd(4, ' ') + '\x00\x00\x02\x00' + brand.padEnd(4, ' '), 'latin1'));
  const mvhdPayload = Buffer.alloc(28);
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(durationMs, 16);
  const mvhd = box('mvhd', mvhdPayload);
  const hdlrType = video ? 'vide' : 'soun';
  const hdlrPayload = Buffer.alloc(16);
  hdlrPayload.write(hdlrType, 8, 'ascii');
  const trak = box('trak', box('mdia', box('hdlr', hdlrPayload)));
  const moov = box('moov', Buffer.concat([mvhd, trak]));
  return Buffer.concat([ftyp, moov]);
}

function buildWebm({ durationMs = 4000 } = {}) {
  // Minimal EBML header + Segment + Info(TimestampScale=1000000, Duration=durationMs)
  const dur = Buffer.alloc(8);
  dur.writeDoubleBE(durationMs, 0);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
    Buffer.from('webm', 'ascii'),
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20]),
    Buffer.from([0x15, 0x49, 0xa9, 0x66, 0x94]),
    Buffer.from([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]),
    Buffer.from([0x44, 0x89, 0x88]),
    dur,
  ]);
}

module.exports = {
  buildZip,
  buildDocx,
  buildXlsx,
  buildPptx,
  buildPdf,
  buildWav,
  buildMp4,
  buildWebm,
};
