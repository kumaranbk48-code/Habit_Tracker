import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('F18: Reports.jsx replaces arrow/em-dash in PDF text and renders Hindi/Tamil names cleanly via canvas', async () => {
  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reports.jsx'), 'utf8');
  const exportIdx = reportsSrc.indexOf('const exportPDF');
  assert.ok(exportIdx !== -1, 'exportPDF must exist in Reports.jsx');
  const exportSection = reportsSrc.slice(exportIdx, reportsSrc.indexOf('doc.save', exportIdx) + 80);

  assert.equal(exportSection.includes('→'), false, 'PDF export must not use Unicode arrow "→"');
  assert.equal(exportSection.includes('—'), false, 'PDF export must not use Unicode em-dash "—"');

  const pdfUtils = await import('../src/lib/pdfExportUtils.js').catch(() => null);
  assert.ok(pdfUtils, 'src/lib/pdfExportUtils.js must exist');
  assert.equal(typeof pdfUtils.formatReportPdfHeaderCopy, 'function');
  assert.equal(typeof pdfUtils.exportUnicodeReportToPdf, 'function');

  const copy = pdfUtils.formatReportPdfHeaderCopy({
    reportType: 'weekly',
    fromDate: '2026-12-01',
    toDate: '2026-12-07',
    completionRate: 85,
    totalCompletions: 17,
    totalPossible: 20,
  });
  assert.equal(copy.title, 'HabiZ - Weekly Report');
  assert.equal(copy.periodLine, 'Period: 2026-12-01 to 2026-12-07');
  assert.equal(copy.title.includes('—'), false);
  assert.equal(copy.periodLine.includes('→'), false);

  // Mock Canvas & jsPDF to prove Hindi/Tamil names render via Canvas 2D and embed as images
  const drawnTexts = [];
  const addedImages = [];
  let pagesAdded = 0;
  let savedName = '';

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
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        measureText(txt) {
          return { width: String(txt || '').length * 7 };
        },
        fillText(txt) {
          drawnTexts.push(String(txt));
        },
      };
    },
    toDataURL() {
      return 'data:image/png;base64,MOCKPNG';
    },
  });

  const mockDoc = {
    internal: { pageSize: { getWidth: () => 210, getHeight: () => 297 } },
    addPage() { pagesAdded += 1; },
    addImage(img) { addedImages.push(img); },
    save(name) { savedName = name; },
  };

  const sampleData = {
    fromDate: '2026-12-01',
    toDate: '2026-12-07',
    completionRate: 75,
    totalCompletions: 6,
    totalPossible: 8,
    habitStats: [
      { name: 'ध्यान लगाना', category: 'स्वास्थ्य', count: 5, rate: 71, status: 'active' },
      { name: 'தமிழ் வாசிப்பு', category: 'கல்வி', count: 6, rate: 86, status: 'active' },
    ],
    goals: [
      { goal_name: 'रोज़ 30 मिनट योग — लक्ष्य', target_date: '2026-12-31', status: 'In Progress' },
      { goal_name: 'தினசரி உடற்பயிற்சி → வெற்றி', target_date: '2026-12-25', status: 'Completed' },
    ],
  };

  await pdfUtils.exportUnicodeReportToPdf({
    reportType: 'weekly',
    data: sampleData,
    createDoc: () => mockDoc,
    createCanvas,
  });

  assert.equal(savedName, 'habiz-report-weekly-2026-12-01.pdf');
  assert.ok(addedImages.length >= 1, 'Canvas-rendered report pages must be added to jsPDF via addImage');
  assert.equal(pagesAdded, addedImages.length - 1);

  const joinedDrawn = drawnTexts.join('\n');
  assert.ok(joinedDrawn.includes('HabiZ - Weekly Report'));
  assert.ok(joinedDrawn.includes('Period: 2026-12-01 to 2026-12-07'));
  assert.ok(joinedDrawn.includes('ध्यान लगाना'), 'Hindi habit name must be drawn via Canvas');
  assert.ok(joinedDrawn.includes('தமிழ் வாசிப்பு'), 'Tamil habit name must be drawn via Canvas');
  assert.ok(joinedDrawn.includes('रोज़ 30 मिनट योग - लक्ष्य'), 'Hindi goal name with plain "-" must be drawn via Canvas');
  assert.ok(joinedDrawn.includes('தினசரி உடற்பயிற்சி to வெற்றி'), 'Tamil goal name with plain "to" must be drawn via Canvas');
  assert.equal(joinedDrawn.includes('→'), false);
  assert.equal(joinedDrawn.includes('—'), false);
});
