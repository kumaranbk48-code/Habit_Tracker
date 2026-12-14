import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { exportUnicodeReportToPdf } from '../src/lib/pdfExportUtils.js';

function buildValidPngDataUrl(width = 32, height = 32) {
  const raw = Buffer.alloc((width * 4 + 1) * height, 255);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

test('Item 7: patched lockfile removes dompurify advisories and jsPDF renders real Tamil & Hindi reports cleanly', async () => {
  const lockfile = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8')
  );
  const dompurifyVersion = lockfile.packages?.['node_modules/dompurify']?.version;
  assert.ok(dompurifyVersion, 'dompurify must be present in package-lock.json');
  const [major, minor, patch] = dompurifyVersion.split('.').map(Number);
  assert.ok(
    major > 3 || (major === 3 && (minor > 5 || (minor === 5 && patch >= 1))),
    `Expected dompurify >= 3.5.1 after patch, got ${dompurifyVersion}`
  );

  // Exercise both the canvas-backed Unicode PDF path and the fallback jsPDF + jspdf-autotable path
  const drawnTexts = [];
  const createCanvas = () => ({
    width: 0,
    height: 0,
    getContext() {
      return {
        font: '',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        scale() {},
        fillRect() {},
        strokeRect() {},
        measureText(str) {
          return { width: String(str || '').length * 6.5 };
        },
        fillText(txt) {
          drawnTexts.push(String(txt));
        },
      };
    },
    toDataURL() {
      return buildValidPngDataUrl(64, 90);
    },
  });

  const savedOutputs = [];
  const reportData = {
    fromDate: '2026-12-07',
    toDate: '2026-12-13',
    completionRate: 88,
    totalCompletions: 14,
    totalPossible: 16,
    daysCount: 7,
    habitStats: [
      { name: 'தமிழ் வாசிப்பு', category: 'கல்வி', count: 7, rate: 100, status: 'active' },
      { name: 'ध्यान लगाना', category: 'स्वास्थ्य', count: 7, rate: 78, status: 'active' },
    ],
    goals: [
      { goal_name: 'தினசரி உடற்பயிற்சி — இலக்கு', target_date: '2026-12-31', status: 'Completed' },
      { goal_name: 'रोज़ 30 मिनट योग → प्रगति', target_date: '2026-12-31', status: 'In Progress' },
    ],
  };

  await exportUnicodeReportToPdf({
    reportType: 'weekly',
    data: reportData,
    createDoc: (opts) => {
      const doc = new jsPDF(opts);
      doc.save = (filename) => {
        const ab = doc.output('arraybuffer');
        savedOutputs.push({ filename, bytes: Buffer.from(ab) });
      };
      return doc;
    },
    autoTableImpl: autoTable,
    createCanvas,
  });

  // Also test the headless autotable fallback path directly with patched jsPDF + jspdf-autotable
  await exportUnicodeReportToPdf({
    reportType: 'weekly',
    data: reportData,
    createDoc: (opts) => {
      const doc = new jsPDF(opts);
      doc.save = (filename) => {
        const ab = doc.output('arraybuffer');
        savedOutputs.push({ filename, bytes: Buffer.from(ab) });
      };
      return doc;
    },
    autoTableImpl: autoTable,
    createCanvas: () => null,
  });

  assert.equal(savedOutputs.length, 2);
  for (const out of savedOutputs) {
    assert.equal(out.filename, 'habiz-report-weekly-2026-12-07.pdf');
    assert.ok(out.bytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'), 'Output must be valid PDF bytes');
    assert.ok(out.bytes.length > 500, 'PDF output must be non-empty');
  }
  assert.ok(drawnTexts.some((t) => t.includes('தமிழ் வாசிப்பு')));
  assert.ok(drawnTexts.some((t) => t.includes('ध्यान लगाना')));
});
