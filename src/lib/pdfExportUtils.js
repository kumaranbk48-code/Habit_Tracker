export const UNICODE_FONT_FAMILY =
  'system-ui, -apple-system, "Segoe UI", "Nirmala UI", "Noto Sans Devanagari", "Noto Sans Tamil", "Noto Sans", Roboto, Arial, sans-serif';

export function sanitizePdfPlainText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\s*→\s*/g, ' to ')
    .replace(/[—–]/g, '-');
}

export function formatReportPdfHeaderCopy({
  reportType = 'weekly',
  fromDate = '',
  toDate = '',
  completionRate = 0,
  totalCompletions = 0,
  totalPossible = 0,
} = {}) {
  const typeStr = String(reportType || 'weekly');
  const label = typeStr.charAt(0).toUpperCase() + typeStr.slice(1);
  return {
    title: sanitizePdfPlainText(`HabiZ - ${label} Report`),
    periodLine: sanitizePdfPlainText(`Period: ${fromDate} to ${toDate}`),
    summaryLine: sanitizePdfPlainText(
      `Completion Rate: ${completionRate ?? 0}%   |   Total Completions: ${totalCompletions ?? 0} / ${totalPossible ?? 0}`
    ),
  };
}

function wrapCanvasLines(ctx, rawText, maxWidth) {
  const text = sanitizePdfPlainText(rawText);
  if (!text) return [''];
  const paragraphs = text.split(/\r?\n/);
  const lines = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          current = '';
        }
        // Handle single very long unbroken tokens gracefully
        if (ctx.measureText(word).width > maxWidth) {
          let chunk = '';
          for (const ch of Array.from(word)) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }

  return lines.length > 0 ? lines : [''];
}

export async function exportUnicodeReportToPdf({
  reportType = 'weekly',
  data,
  createDoc,
  autoTableImpl = null,
  createCanvas = () => document.createElement('canvas'),
} = {}) {
  if (!data) return;
  if (data.isFutureRange || (data.fromDate && data.toDate && String(data.fromDate) > String(data.toDate))) {
    throw new Error('Cannot export a future-only or reversed date range to PDF.');
  }

  const headerCopy = formatReportPdfHeaderCopy({
    reportType,
    fromDate: data.fromDate,
    toDate: data.toDate,
    completionRate: data.completionRate,
    totalCompletions: data.totalCompletions,
    totalPossible: data.totalPossible,
  });

  const habitRows = (data.habitStats || []).map((h) => [
    sanitizePdfPlainText(
      h.archived_at ? `${h.name} (Deleted)` : h.status === 'paused' ? `${h.name} (Paused)` : (h.name || '')
    ),
    sanitizePdfPlainText(h.category || ''),
    String(h.count ?? 0),
    `${h.rate || 0}%`,
  ]);

  const goalRows = (data.goals || []).map((g) => [
    sanitizePdfPlainText(g.goal_name || ''),
    sanitizePdfPlainText(g.target_date || '-'),
    sanitizePdfPlainText(g.status || ''),
  ]);

  const doc = createDoc({ compress: true });
  const pageWidthMm = doc.internal?.pageSize?.getWidth?.() || 210;
  const pageHeightMm = doc.internal?.pageSize?.getHeight?.() || 297;

  const probeCanvas = createCanvas?.();
  const probeCtx = probeCanvas?.getContext?.('2d');

  if (!probeCtx) {
    // Headless fallback without 2D canvas
    doc.setFontSize?.(18);
    doc.text?.(headerCopy.title, 14, 20);
    doc.setFontSize?.(11);
    doc.text?.(headerCopy.periodLine, 14, 30);
    doc.text?.(headerCopy.summaryLine, 14, 38);
    if (typeof autoTableImpl === 'function') {
      autoTableImpl(doc, {
        startY: 46,
        head: [['Habit', 'Category', 'Completions', 'Period Rate']],
        body: habitRows,
        headStyles: { fillColor: [23, 130, 116] },
      });
      autoTableImpl(doc, {
        startY: (doc.lastAutoTable?.finalY ?? 46) + 10,
        head: [['Goal', 'Target Date', 'Current Status']],
        body: goalRows,
        headStyles: { fillColor: [23, 130, 116] },
      });
    }
    doc.save(`habiz-report-${reportType}-${data.fromDate}.pdf`);
    return;
  }

  // Crisp 2x-scaled A4 portrait canvases (~794x1123 CSS px) shaped via OS system Unicode fonts
  const PAGE_W = 794;
  const PAGE_H = 1123;
  const SCALE = 2;
  const MARGIN_X = 48;
  const MARGIN_TOP = 52;
  const MARGIN_BOTTOM = 48;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;
  const ROW_LINE_H = 18;
  const CELL_PAD_X = 10;
  const CELL_PAD_Y = 8;

  const pages = [];
  let ctx = null;
  let canvas = null;
  let cursorY = MARGIN_TOP;

  const startPage = () => {
    canvas = createCanvas();
    canvas.width = PAGE_W * SCALE;
    canvas.height = PAGE_H * SCALE;
    ctx = canvas.getContext('2d');
    ctx.scale(SCALE, SCALE);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    cursorY = MARGIN_TOP;
    pages.push(canvas);
  };

  const ensureSpace = (neededHeight) => {
    if (cursorY + neededHeight > PAGE_H - MARGIN_BOTTOM) {
      startPage();
      return true;
    }
    return false;
  };

  startPage();

  // Header block on first page
  ctx.fillStyle = '#178274';
  ctx.fillRect(MARGIN_X, cursorY, 6, 56);

  ctx.font = `bold 24px ${UNICODE_FONT_FAMILY}`;
  ctx.fillStyle = '#0f172a';
  ctx.fillText(headerCopy.title, MARGIN_X + 18, cursorY + 22);

  ctx.font = `13px ${UNICODE_FONT_FAMILY}`;
  ctx.fillStyle = '#475569';
  ctx.fillText(headerCopy.periodLine, MARGIN_X + 18, cursorY + 44);
  ctx.fillText(headerCopy.summaryLine, MARGIN_X + 18, cursorY + 64);

  cursorY += 86;

  const drawTable = (sectionTitle, headers, rows, colRatios) => {
    const colWidths = colRatios.map((r) => Math.floor(CONTENT_W * r));
    // Ensure sum equals exact CONTENT_W
    const diff = CONTENT_W - colWidths.reduce((s, w) => s + w, 0);
    if (diff !== 0) colWidths[0] += diff;

    const drawSectionAndHeader = () => {
      ctx.font = `bold 14px ${UNICODE_FONT_FAMILY}`;
      ctx.fillStyle = '#0f172a';
      ctx.fillText(sectionTitle, MARGIN_X, cursorY + 14);
      cursorY += 24;

      const headerHeight = 32;
      ctx.fillStyle = '#178274';
      ctx.fillRect(MARGIN_X, cursorY, CONTENT_W, headerHeight);

      ctx.font = `bold 12px ${UNICODE_FONT_FAMILY}`;
      ctx.fillStyle = '#ffffff';
      let colX = MARGIN_X;
      headers.forEach((headText, idx) => {
        ctx.fillText(headText, colX + CELL_PAD_X, cursorY + 20);
        colX += colWidths[idx];
      });
      cursorY += headerHeight;
    };

    ensureSpace(80);
    drawSectionAndHeader();

    if (rows.length === 0) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(MARGIN_X, cursorY, CONTENT_W, 32);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.strokeRect(MARGIN_X, cursorY, CONTENT_W, 32);
      ctx.font = `12px ${UNICODE_FONT_FAMILY}`;
      ctx.fillStyle = '#64748b';
      ctx.fillText('No records for this period.', MARGIN_X + CELL_PAD_X, cursorY + 20);
      cursorY += 46;
      return;
    }

    rows.forEach((row, rowIdx) => {
      ctx.font = `12px ${UNICODE_FONT_FAMILY}`;
      const wrappedCells = row.map((cellVal, idx) =>
        wrapCanvasLines(ctx, cellVal, Math.max(40, colWidths[idx] - CELL_PAD_X * 2))
      );
      const maxLines = Math.max(1, ...wrappedCells.map((lines) => lines.length));
      const rowHeight = Math.max(30, CELL_PAD_Y * 2 + maxLines * ROW_LINE_H);

      if (ensureSpace(rowHeight)) {
        drawSectionAndHeader();
        ctx.font = `12px ${UNICODE_FONT_FAMILY}`;
      }

      ctx.fillStyle = rowIdx % 2 === 0 ? '#ffffff' : '#f8fafc';
      ctx.fillRect(MARGIN_X, cursorY, CONTENT_W, rowHeight);

      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.strokeRect(MARGIN_X, cursorY, CONTENT_W, rowHeight);

      ctx.fillStyle = '#0f172a';
      let colX = MARGIN_X;
      wrappedCells.forEach((lines, idx) => {
        lines.forEach((line, lineIdx) => {
          ctx.fillText(
            line,
            colX + CELL_PAD_X,
            cursorY + CELL_PAD_Y + 13 + lineIdx * ROW_LINE_H
          );
        });
        colX += colWidths[idx];
      });

      cursorY += rowHeight;
    });

    cursorY += 24;
  };

  drawTable(
    'Habits Breakdown',
    ['Habit', 'Category', 'Completions', 'Period Rate'],
    habitRows,
    [0.44, 0.24, 0.16, 0.16]
  );

  drawTable(
    'Goals Summary',
    ['Goal', 'Target Date', 'Current Status'],
    goalRows,
    [0.56, 0.22, 0.22]
  );

  pages.forEach((pageCanvas, idx) => {
    if (idx > 0) doc.addPage();
    const imgData = pageCanvas.toDataURL('image/png');
    doc.addImage(imgData, 'PNG', 0, 0, pageWidthMm, pageHeightMm, undefined, 'SLOW');
  });

  doc.save(`habiz-report-${reportType}-${data.fromDate}.pdf`);
  return doc;
}
