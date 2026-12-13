import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { jsPDF } from 'jspdf';
import {
  exportUnicodeReportToPdf,
  sanitizePdfPlainText,
  UNICODE_FONT_FAMILY,
} from '../src/lib/pdfExportUtils.js';

/** Build a real valid 1588x2246 RGBA PNG (matching SCALE=2 A4 canvas dimensions) in Node. */
function buildRealSizedPngDataUrl(width = 1588, height = 2246, seed = 1) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      const isHeader = y >= 96 && y <= 210 && x >= 96 && x <= width - 96;
      const isTextPixel =
        y % 44 >= 14 &&
        y % 44 <= 26 &&
        x >= 112 &&
        x <= width - 160 &&
        ((x * 7 + y * 13 + seed) % 11 < 4);
      if (isHeader) {
        raw[px] = 23;
        raw[px + 1] = 130;
        raw[px + 2] = 116;
        raw[px + 3] = 255;
      } else if (isTextPixel) {
        raw[px] = 15;
        raw[px + 1] = 23;
        raw[px + 2] = 42;
        raw[px + 3] = 255;
      } else {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      }
    }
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

function createFake2dCanvasHarness(onDrawText = null) {
  const canvases = [];
  const createCanvas = () => {
    const canvas = {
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
          fillText(text, x, y) {
            onDrawText?.({ text, x, y, font: this.font });
          },
        };
      },
      toDataURL() {
        return buildRealSizedPngDataUrl(this.width || 1588, this.height || 2246, canvases.length + 1);
      },
    };
    canvases.push(canvas);
    return canvas;
  };
  return { createCanvas, canvases };
}

test('Audit Item 7: one-page PDF with Tamil and Devanagari habits is valid, lossless compressed, and comfortably under 1 MB', async () => {
  const drawnTexts = [];
  const { createCanvas } = createFake2dCanvasHarness((entry) => drawnTexts.push(entry));
  let createdDoc = null;
  let capturedFilename = '';

  const fixtureData = {
    fromDate: '2026-12-07',
    toDate: '2026-12-13',
    completionRate: 86,
    totalCompletions: 12,
    totalPossible: 14,
    habitStats: [
      { name: 'தமிழ் வாசிப்பு — காலை', category: 'Learning', count: 6, rate: 86 },
      { name: 'हिन्दी ध्यान अभ्यास — सुबह', category: 'Mindfulness', count: 6, rate: 86 },
    ],
    goals: [
      { goal_name: 'குறிக்கோள் 100%', target_date: '2026-12-31', status: 'In Progress' },
      { goal_name: 'दैनिक लक्ष्य', target_date: '2026-12-31', status: 'Completed' },
    ],
  };

  await exportUnicodeReportToPdf({
    reportType: 'weekly',
    data: fixtureData,
    createDoc: (opts) => {
      createdDoc = new jsPDF(opts);
      const origSave = createdDoc.save.bind(createdDoc);
      createdDoc.save = (filename) => {
        capturedFilename = filename;
        return origSave(filename);
      };
      // Avoid actual file download side effects if jsPDF attempts fs/blob in Node
      createdDoc.save = (filename) => {
        capturedFilename = filename;
      };
      return createdDoc;
    },
    createCanvas,
  });

  assert.equal(capturedFilename, 'habiz-report-weekly-2026-12-07.pdf');
  const pdfBuffer = Buffer.from(createdDoc.output('arraybuffer'));
  assert.equal(pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');

  // Verify Tamil and Devanagari text actually flowed into the shaped canvas renderer intact
  const renderedAll = drawnTexts.map((d) => d.text).join('\n');
  assert.ok(renderedAll.includes('தமிழ் வாசிப்பு'), 'Tamil habit name must reach renderer intact');
  assert.ok(renderedAll.includes('हिन्दी ध्यान अभ्यास'), 'Devanagari habit name must reach renderer intact');
  assert.ok(renderedAll.includes('குறிக்கோள் 100%'), 'Tamil goal name must reach renderer intact');
  assert.ok(renderedAll.includes('दैनिक लक्ष्य'), 'Devanagari goal name must reach renderer intact');
  assert.equal(sanitizePdfPlainText('2026-12-07 → 2026-12-13'), '2026-12-07 to 2026-12-13');

  // Before fix this exact 1588x2246 PNG path emitted ~10,703,259 bytes!
  assert.ok(
    pdfBuffer.byteLength < 1_000_000,
    `Expected compressed 1-page PDF under 1 MB (1,000,000 bytes), got ${pdfBuffer.byteLength} bytes`
  );
  assert.ok(pdfBuffer.toString('latin1').includes('/FlateDecode'), 'PDF image stream must use FlateDecode');
});

test('Audit Item 7: empty report and multi-page report stay bounded cleanly under size target and preserve fonts', async () => {
  assert.ok(UNICODE_FONT_FAMILY.includes('Nirmala UI'), 'Windows Indic system font included');
  assert.ok(UNICODE_FONT_FAMILY.includes('Noto Sans Devanagari'), 'Android Devanagari font included');
  assert.ok(UNICODE_FONT_FAMILY.includes('Noto Sans Tamil'), 'Android Tamil font included');

  // 1. Empty report
  let emptyDoc = null;
  const emptyHarness = createFake2dCanvasHarness();
  await exportUnicodeReportToPdf({
    reportType: 'monthly',
    data: {
      fromDate: '2026-10-01',
      toDate: '2026-10-31',
      completionRate: 0,
      totalCompletions: 0,
      totalPossible: 0,
      habitStats: [],
      goals: [],
    },
    createDoc: (opts) => {
      emptyDoc = new jsPDF(opts);
      emptyDoc.save = () => {};
      return emptyDoc;
    },
    createCanvas: emptyHarness.createCanvas,
  });
  assert.equal(emptyDoc.internal.getNumberOfPages(), 1);
  const emptyBytes = emptyDoc.output('arraybuffer').byteLength;
  assert.ok(emptyBytes < 500_000, `Empty report too large: ${emptyBytes} bytes`);

  // 2. Multi-page report (45 habits spanning multiple A4 pages)
  let multiDoc = null;
  const multiHarness = createFake2dCanvasHarness();
  const manyHabits = Array.from({ length: 45 }, (_, idx) => ({
    name: idx % 2 === 0 ? `பழக்கம் ${idx + 1}` : `आदत ${idx + 1}`,
    category: 'Focus',
    count: idx + 1,
    rate: 80,
  }));
  await exportUnicodeReportToPdf({
    reportType: 'custom',
    data: {
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
      completionRate: 80,
      totalCompletions: 45,
      totalPossible: 60,
      habitStats: manyHabits,
      goals: [],
    },
    createDoc: (opts) => {
      multiDoc = new jsPDF(opts);
      multiDoc.save = () => {};
      return multiDoc;
    },
    createCanvas: multiHarness.createCanvas,
  });
  assert.ok(multiDoc.internal.getNumberOfPages() >= 2, '45 rows must paginate across multiple PDF pages');
  const multiBytes = multiDoc.output('arraybuffer').byteLength;
  assert.ok(multiBytes < 1_000_000, `Multi-page PDF should stay under 1 MB for 45 text rows, got ${multiBytes}`);
});
