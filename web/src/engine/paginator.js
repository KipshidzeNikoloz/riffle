const FONT_METRICS = {
  sm: { fontScale: 0.9, charsPerLine: 48, lineHeight: 25 },
  md: { fontScale: 1.0, charsPerLine: 42, lineHeight: 28 },
  lg: { fontScale: 1.15, charsPerLine: 36, lineHeight: 32 }
};

const BLOCK_GAP = 12;
const CODE_OVERHEAD = 38;

function getMetrics(fontSize, viewportWidth, contentWidth = null) {
  const base = FONT_METRICS[fontSize] || FONT_METRICS.md;
  const vw = Number.isFinite(Number(viewportWidth)) && Number(viewportWidth) > 0
    ? Number(viewportWidth)
    : 420;
  const measuredWidth = Number(contentWidth);
  const cardTextWidth =
    Number.isFinite(measuredWidth) && measuredWidth > 0
      ? measuredWidth
      : Math.max(240, Math.min(vw, 500) - 40);
  const charsPerLine = Math.max(18, Math.floor(cardTextWidth / (7.9 * base.fontScale)));
  return {
    fontScale: base.fontScale,
    lineHeight: base.lineHeight,
    charsPerLine
  };
}

function getContentBudget(viewportHeight) {
  const vh = Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0
    ? Number(viewportHeight)
    : 800;
  const effectiveViewport = Math.min(vh, 860);
  return Math.max(180, effectiveViewport - 210);
}

function getCodeCharsPerLine(metrics) {
  return Math.max(20, Math.round(metrics.charsPerLine * 1.05));
}

function estimateCodeHeight(code, metrics) {
  const cpl = getCodeCharsPerLine(metrics);
  const rawLines = String(code || '').split('\n');
  let visualLines = 0;
  for (const line of rawLines) {
    visualLines += Math.max(1, Math.ceil(String(line).length / cpl));
  }
  return Math.max(1, visualLines) * (19 * metrics.fontScale) + CODE_OVERHEAD;
}

function estimateBlockHeight(block, metrics, viewportHeight) {
  if (!block || typeof block !== 'object') return 0;
  const effectiveVp = Math.min(Number(viewportHeight) || 800, 860);

  switch (block.type) {
    case 'heading': {
      const len = String(block.text || '').length;
      const cpl = Math.max(18, metrics.charsPerLine - 8);
      const lines = Math.max(1, Math.ceil(len / cpl));
      return lines * (24 * metrics.fontScale) + 8;
    }
    case 'paragraph': {
      const len = String(block.text || '').length;
      const lines = Math.max(1, Math.ceil(len / metrics.charsPerLine));
      return lines * metrics.lineHeight;
    }
    case 'blockquote': {
      const len = String(block.text || '').length;
      const cpl = Math.max(18, metrics.charsPerLine - 5);
      const lines = Math.max(1, Math.ceil(len / cpl));
      return lines * (metrics.lineHeight * 0.94) + 26;
    }
    case 'code': {
      return estimateCodeHeight(block.code, metrics);
    }
    case 'image': {
      const compact = Number(block.compactHeight);
      const imgH = Number.isFinite(compact) && compact > 0
        ? Math.max(60, Math.min(220, compact))
        : Math.min(220, Math.max(140, effectiveVp * 0.24));
      return imgH + (block.caption ? 34 : 0) + 6;
    }
    case 'list': {
      const items = Array.isArray(block.items) ? block.items : [];
      const cpl = Math.max(18, metrics.charsPerLine - 2);
      const listLineHeight = metrics.lineHeight * 0.89;
      const linesHeight = items.reduce(
        (sum, item) =>
          sum + Math.max(1, Math.ceil(String(item || '').length / cpl)) * listLineHeight,
        0
      );
      return linesHeight + Math.max(0, items.length - 1) * 6;
    }
    default:
      return metrics.lineHeight * 2;
  }
}

function splitGraphemes(text) {
  const str = String(text ?? '');
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(str), (entry) => entry.segment);
    } catch {}
  }
  return Array.from(str);
}

const SENTENCE_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'fig', 'no',
  'dept', 'approx', 'inc', 'ltd', 'co', 'e.g', 'i.e'
]);

function splitSentenceText(text) {
  const value = String(text || '');
  const sentences = [];
  let start = 0;
  const boundaryRe = /[.!?]+["'”’)\]]*\s+/g;
  let match;
  while ((match = boundaryRe.exec(value)) !== null) {
    const dotPos = match.index;
    const before = value.slice(Math.max(0, dotPos - 12), dotPos + 1).toLowerCase();
    const abbrevMatch = before.match(/([a-z]+)\.$/);
    const endsWithInitialSeries = /(?:[a-z]\.){2,}$/.test(before);
    if (
      (abbrevMatch && SENTENCE_ABBREVIATIONS.has(abbrevMatch[1])) ||
      endsWithInitialSeries
    ) {
      continue;
    }
    const end = match.index + match[0].length;
    const piece = value.slice(start, end).trim();
    if (piece) sentences.push(piece);
    start = end;
  }
  const tail = value.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function sliceTextToFit(text, fits) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  if (fits(cleaned)) return [cleaned];

  const chunks = [];
  let remaining = cleaned;
  let guard = 0;
  while (remaining && guard < 5000) {
    guard += 1;
    if (fits(remaining)) {
      chunks.push(remaining);
      remaining = '';
      break;
    }
    const units = splitGraphemes(remaining);
    if (units.length === 0) break;
    let lo = 1;
    let hi = units.length;
    let bestUnits = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fits(units.slice(0, mid).join(''))) {
        bestUnits = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (bestUnits <= 0) bestUnits = 1;
    let cut = bestUnits;
    const minUnits = Math.max(1, Math.floor(bestUnits * 0.5));
    let sentenceCut = -1;
    for (let i = bestUnits - 1; i >= minUnits; i -= 1) {
      if (/[.!?]/.test(units[i])) {
        sentenceCut = i + 1;
        break;
      }
    }
    if (sentenceCut > 0) {
      cut = sentenceCut;
    } else {
      let wordCut = -1;
      for (let i = bestUnits - 1; i >= minUnits; i -= 1) {
        if (/^\s+$/.test(units[i])) {
          wordCut = i;
          break;
        }
      }
      if (wordCut > 0) cut = wordCut;
    }
    const piece = units.slice(0, cut).join('').trim();
    chunks.push(piece || units.slice(0, cut).join(''));
    remaining = units.slice(cut).join('').replace(/^\s+/, '');
  }
  if (remaining) chunks.push(remaining.trim());
  return chunks.filter(Boolean);
}

function splitLongTextBlock(block, metrics, limit, viewportHeight) {
  const text = String(block.text || '').trim();
  if (!text) return [];
  if (estimateBlockHeight(block, metrics, viewportHeight) <= limit) return [block];

  const fitLimit = limit * 0.98;
  const fits = (t) => estimateBlockHeight({ ...block, text: t }, metrics, viewportHeight) <= fitLimit;
  const sentences = splitSentenceText(text);

  const chunks = [];
  let acc = '';
  const flush = () => {
    if (acc) {
      chunks.push(acc);
      acc = '';
    }
  };

  for (const sentence of sentences) {
    if (fits(sentence)) {
      const candidate = acc ? `${acc} ${sentence}` : sentence;
      if (acc && !fits(candidate)) {
        flush();
        acc = sentence;
      } else {
        acc = candidate;
      }
    } else {
      flush();
      // Oversized sentence: split at sentence/word/char boundaries; each piece gets its own slide
      // so unbroken tokens are not altered by inserted spaces.
      for (const piece of sliceTextToFit(sentence, fits)) chunks.push(piece);
    }
  }
  flush();
  return chunks.filter(Boolean).map((chunkText) => ({ ...block, text: chunkText }));
}

function splitLongList(block, metrics, limit, viewportHeight) {
  const rawItems = Array.isArray(block.items) ? block.items.map((item) => String(item ?? '')) : [];
  if (rawItems.length === 0) return [block];
  if (estimateBlockHeight(block, metrics, viewportHeight) <= limit) return [block];

  const itemLimit = limit * 0.9;
  const itemFits = (t) =>
    estimateBlockHeight({ ...block, items: [t] }, metrics, viewportHeight) <= itemLimit;
  const expanded = [];
  for (const item of rawItems) {
    if (itemFits(item)) expanded.push(item);
    else expanded.push(...sliceTextToFit(item, itemFits));
  }

  const packLimit = limit * 0.94;
  const fitsPack = (items) =>
    estimateBlockHeight({ ...block, items }, metrics, viewportHeight) <= packLimit;
  const chunks = [];
  let acc = [];
  for (const item of expanded) {
    const candidate = [...acc, item];
    if (acc.length > 0 && !fitsPack(candidate)) {
      chunks.push(acc);
      acc = [item];
    } else {
      acc = candidate;
    }
  }
  if (acc.length > 0) chunks.push(acc);
  const baseStart =
    Number.isInteger(Number(block.start)) && Number(block.start) > 0 ? Number(block.start) : 1;
  let itemOffset = 0;
  return chunks.map((items) => {
    const out = { ...block, items };
    if (block.ordered || block.start != null) out.start = baseStart + itemOffset;
    itemOffset += items.length;
    return out;
  });
}

function splitLongCode(block, metrics, limit, viewportHeight) {
  const code = String(block.code || '');
  if (estimateBlockHeight(block, metrics, viewportHeight) <= limit) return [block];

  const maxHeight = Math.max(60, limit * 0.94);
  const cpl = getCodeCharsPerLine(metrics);
  const lineHeight = 19 * metrics.fontScale;
  const maxVisualLines = Math.max(1, Math.floor(Math.max(lineHeight, maxHeight - CODE_OVERHEAD) / lineHeight));
  const maxLineChars = Math.max(1, maxVisualLines * cpl);

  const lines = [];
  for (const rawLine of code.split('\n')) {
    if (estimateCodeHeight(rawLine, metrics) <= maxHeight) {
      lines.push(rawLine);
    } else {
      const lineUnits = splitGraphemes(String(rawLine));
      let current = '';
      let currentUnits = 0;
      for (const unit of lineUnits) {
        const unitLen = unit.length;
        if (current && currentUnits + unitLen > maxLineChars) {
          lines.push(current);
          current = '';
          currentUnits = 0;
        }
        current += unit;
        currentUnits += unitLen;
      }
      if (current) lines.push(current);
      if (lineUnits.length === 0) lines.push('');
    }
  }

  const chunks = [];
  let acc = [];
  for (const line of lines) {
    const candidate = acc.length > 0 ? [...acc, line] : [line];
    if (acc.length > 0 && estimateCodeHeight(candidate.join('\n'), metrics) > maxHeight) {
      chunks.push(acc.join('\n'));
      acc = [line];
    } else {
      acc = candidate;
    }
  }
  if (acc.length > 0) chunks.push(acc.join('\n'));
  return chunks.map((codeChunk) => ({ ...block, code: codeChunk }));
}

function splitBlockToFit(block, metrics, limit, viewportHeight) {
  if (!block || typeof block !== 'object') return [];
  if (block.type === 'paragraph' || block.type === 'blockquote') {
    return splitLongTextBlock(block, metrics, limit, viewportHeight);
  }
  if (block.type === 'list') {
    return splitLongList(block, metrics, limit, viewportHeight);
  }
  if (block.type === 'code') {
    return splitLongCode(block, metrics, limit, viewportHeight);
  }
  return [block];
}

const SPLITTABLE_TYPES = new Set(['paragraph', 'blockquote', 'list', 'code']);

function normalizeBlocks(blocks, metrics, budget, viewportHeight) {
  const out = [];
  const singleLimit = budget * 0.99;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;

    if (block.type === 'heading') {
      const next = blocks[i + 1];
      const headingHeight = estimateBlockHeight(block, metrics, viewportHeight);
      const nextHeight = next ? estimateBlockHeight(next, metrics, viewportHeight) : 0;
      if (next && SPLITTABLE_TYPES.has(next.type)) {
        out.push(block);
        if (headingHeight + BLOCK_GAP + nextHeight > budget) {
          // Keep the heading with its first content chunk instead of orphaning it.
          const reducedLimit = Math.max(80, budget - headingHeight - BLOCK_GAP);
          out.push(...splitBlockToFit(next, metrics, reducedLimit, viewportHeight));
          i += 1;
        }
        continue;
      }
      if (next && next.type === 'image' && headingHeight + BLOCK_GAP + nextHeight > budget) {
        const available = budget - headingHeight - BLOCK_GAP;
        const captionHeight = next.caption ? 34 : 0;
        const compactHeight = Math.min(220, Math.floor(available - captionHeight - 6));
        out.push(block, {
          ...next,
          compactHeight: Math.max(60, compactHeight)
        });
        i += 1;
        continue;
      }
      out.push(block);
      continue;
    }

    out.push(...splitBlockToFit(block, metrics, singleLimit, viewportHeight));
  }
  return out;
}

function pageHeight(blocks, metrics, viewportHeight) {
  if (!blocks || blocks.length === 0) return 0;
  return blocks.reduce(
    (sum, block, idx) =>
      sum + estimateBlockHeight(block, metrics, viewportHeight) + (idx > 0 ? BLOCK_GAP : 0),
    0
  );
}

function rebalancePages(pages, metrics, budget, viewportHeight) {
  if (pages.length < 2) return pages;
  const last = pages[pages.length - 1];
  const prev = pages[pages.length - 2];
  let lastHeight = pageHeight(last, metrics, viewportHeight);

  while (
    prev.length > 1 &&
    lastHeight < budget * 0.5
  ) {
    const moved = prev[prev.length - 1];
    const prevWithout = prev.slice(0, -1);
    if (prevWithout[prevWithout.length - 1]?.type === 'heading') break;
    const nextLast = [moved, ...last];
    const nextLastHeight = pageHeight(nextLast, metrics, viewportHeight);
    if (nextLastHeight > budget * 0.95) break;
    prev.pop();
    last.unshift(moved);
    lastHeight = nextLastHeight;
  }
  return pages;
}

function packBlocksIntoPages(rawBlocks, metrics, budget, viewportHeight) {
  const blocks = normalizeBlocks(rawBlocks, metrics, budget, viewportHeight);
  if (blocks.length === 0) return [];

  const pages = [];
  const queue = [...blocks];
  const minSplitFill = Math.max(metrics.lineHeight * 2.4, budget * 0.16);

  while (queue.length > 0) {
    const page = [];
    let pageHeight = 0;
    let guard = 0;

    while (queue.length > 0 && guard < 2000) {
      guard += 1;
      const block = queue[0];
      const blockHeight = estimateBlockHeight(block, metrics, viewportHeight);
      const gap = page.length > 0 ? BLOCK_GAP : 0;

      // Never orphan a heading at the bottom of a page without its following block.
      if (block.type === 'heading' && queue.length > 1 && page.length > 0) {
        const nextHeight = estimateBlockHeight(queue[1], metrics, viewportHeight);
        if (pageHeight + gap + blockHeight + BLOCK_GAP + nextHeight > budget) break;
      }

      if (pageHeight + gap + blockHeight <= budget) {
        page.push(block);
        pageHeight += gap + blockHeight;
        queue.shift();
        continue;
      }

      // Fill leftover space by splitting the next text/list/code block across pages.
      const remaining = budget - pageHeight - gap;
      if (page.length > 0 && remaining >= minSplitFill && SPLITTABLE_TYPES.has(block.type)) {
        const pieces = splitBlockToFit(block, metrics, remaining, viewportHeight);
        if (pieces.length > 1) {
          const firstHeight = estimateBlockHeight(pieces[0], metrics, viewportHeight);
          if (firstHeight <= remaining + 0.5) {
            page.push(pieces[0]);
            pageHeight += gap + firstHeight;
            queue.splice(0, 1, ...pieces.slice(1));
            break;
          }
        }
      }
      break;
    }

    if (page.length === 0) {
      page.push(queue.shift());
    }
    pages.push(page);
  }

  return rebalancePages(pages, metrics, budget, viewportHeight);
}

/**
 * Dynamically paginates an article's Block AST into viewport-safe Carousel slides.
 * Slide 0 (the Hero Card) is rendered separately; returned slides correspond to Slides 1..N.
 */
export function paginateArticle(
  article,
  {
    viewportHeight = 800,
    viewportWidth = 420,
    fontSize = 'md',
    contentBudget = null,
    contentWidth = null
  } = {}
) {
  if (!article) return [];

  const blocks = Array.isArray(article.blocks) ? article.blocks : [];
  if (blocks.length === 0 && Array.isArray(article.slides) && article.slides.length > 0) {
    const slides = article.slides.map((s, idx) => ({ ...s, index: s.index ?? idx + 1 }));
    if (!slides.some((s) => s && s.kind === 'outtro')) {
      slides.push({ index: slides.length + 1, kind: 'outtro', blocks: [] });
    }
    return slides;
  }

  const metrics = getMetrics(fontSize, viewportWidth, contentWidth);
  const measuredBudget = Number(contentBudget);
  const budget =
    Number.isFinite(measuredBudget) && measuredBudget > 0
      ? Math.max(140, measuredBudget)
      : getContentBudget(viewportHeight);
  const pages = packBlocksIntoPages(blocks, metrics, budget, viewportHeight);
  const totalContent = pages.length;

  const contentSlides = pages.map((pageBlocks, idx) => ({
    index: idx + 1,
    kind: 'content',
    eyebrow: `Page ${idx + 1} of ${Math.max(1, totalContent)}`,
    blocks: pageBlocks
  }));

  // Every post ends with an explicit outtro card (no implicit auto-jump at the end).
  return [
    ...contentSlides,
    {
      index: contentSlides.length + 1,
      kind: 'outtro',
      blocks: []
    }
  ];
}
