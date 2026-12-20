import {
  READER_FONT_ALIASES,
  READER_SIZE_PX,
  READER_LINE_HEIGHTS,
  READER_COLUMN_WIDTHS
} from './reader-prefs.js';

const FONT_SIZE_PX = READER_SIZE_PX;
const FONT_FAMILY_METRICS = {
  serif: { charFactor: 0.48, headingFactor: 1.24 },
  book: { charFactor: 0.5, headingFactor: 1.24 },
  sans: { charFactor: 0.465, headingFactor: 1.2 },
  mono: { charFactor: 0.6, headingFactor: 1.2 },
  hyperlegible: { charFactor: 0.54, headingFactor: 1.22 }
};

const FONT_FAMILY_ALIASES = READER_FONT_ALIASES;
const LINE_HEIGHT_VALUES = {
  compact: Number(READER_LINE_HEIGHTS[0]) || 1.52,
  default: Number(READER_LINE_HEIGHTS[1]) || 1.72,
  relaxed: Number(READER_LINE_HEIGHTS[2]) || 1.92
};
const DEFAULT_LINE_HEIGHT = LINE_HEIGHT_VALUES.default;
const DEFAULT_COLUMN_WIDTH_CH = Number(String(READER_COLUMN_WIDTHS[1] || '66ch').replace(/ch$/, '')) || 66;
const MAX_BLOCK_WORDS = 250;
const SPARSE_PAGE_WORDS = 30;
const BLOCK_GAP = 12;
const CODE_OVERHEAD = 38;
const WIDE_GLYPH_RE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
let splitCounter = 0;

function parseLineHeight(raw) {
  if (typeof raw === 'string' && LINE_HEIGHT_VALUES[raw.toLowerCase()]) {
    return LINE_HEIGHT_VALUES[raw.toLowerCase()];
  }
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 1.2 && value <= 2.4) return value;
  return DEFAULT_LINE_HEIGHT;
}

function parseColumnWidthCh(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  const match = String(raw ?? '').trim().match(/^(\d{2,3})(?:ch)?$/i);
  if (match) {
    const value = Number(match[1]);
    if (value >= 40 && value <= 100) return value;
  }
  return DEFAULT_COLUMN_WIDTH_CH;
}

/**
 * Exported so callers/tests can inspect font-aware layout metrics. Width and
 * line height here mirror the reader/carousel CSS variables.
 */
export function getLayoutMetrics({
  fontSize = 'md',
  fontFamily = 'serif',
  lineHeight = '1.72',
  columnWidth = '66ch',
  viewportWidth = 420,
  contentWidth = null
} = {}) {
  const rawFamily = String(fontFamily || 'serif').trim().toLowerCase();
  const family = FONT_FAMILY_METRICS[rawFamily]
    ? rawFamily
    : FONT_FAMILY_ALIASES[rawFamily] || 'serif';
  const familyMetrics = FONT_FAMILY_METRICS[family] || FONT_FAMILY_METRICS.serif;
  const sizePx = FONT_SIZE_PX[fontSize] || FONT_SIZE_PX.md;
  const lineHeightRatio = parseLineHeight(lineHeight);
  const lineHeightPx = sizePx * lineHeightRatio;
  const vw = Number.isFinite(Number(viewportWidth)) && Number(viewportWidth) > 0
    ? Number(viewportWidth)
    : 420;
  const measuredWidth = Number(contentWidth);
  const cardTextWidth =
    Number.isFinite(measuredWidth) && measuredWidth > 0
      ? measuredWidth
      : Math.max(240, Math.min(vw, 500) - 40);
  const chUnits = parseColumnWidthCh(columnWidth);
  // CSS `ch` is close to half an em for these reading faces.
  const measureCapPx = chUnits * sizePx * 0.5;
  const effectiveWidth = Math.max(200, Math.min(cardTextWidth, measureCapPx));
  const avgCharPx = Math.max(4, sizePx * familyMetrics.charFactor);
  const charsPerLine = Math.max(16, Math.floor(effectiveWidth / avgCharPx));
  return {
    fontSize,
    fontFamily: family,
    sizePx,
    lineHeight: lineHeightRatio,
    lineHeightPx,
    headingLineHeight: sizePx * familyMetrics.headingFactor,
    charsPerLine,
    columnWidth: `${chUnits}ch`,
    chUnits,
    contentWidth: effectiveWidth
  };
}

export function readerLayoutKey(options = {}) {
  const metrics = getLayoutMetrics(options);
  const vh = Number(options.viewportHeight) || 800;
  const budget = options.contentBudget ?? 'auto';
  const width = options.contentWidth ?? 'auto';
  return [
    metrics.fontSize,
    metrics.fontFamily,
    metrics.lineHeight.toFixed(2),
    metrics.columnWidth,
    `${Math.round(Number(options.viewportWidth) || 420)}x${Math.round(vh)}`,
    `b:${budget}`,
    `w:${width}`
  ].join(':');
}

export function imageBlockKey(block, cardId = '') {
  const base = String(block?.id || block?.url || block?.proxiedUrl || '').trim();
  if (!base) return '';
  return cardId ? `${cardId}|${base}` : base;
}

function getContentBudget(viewportHeight) {
  const vh = Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0
    ? Number(viewportHeight)
    : 800;
  const effectiveViewport = Math.min(vh, 860);
  return Math.max(180, effectiveViewport - 210);
}

function getCodeMetrics(metrics) {
  const codeFontPx = metrics.sizePx * 0.84;
  const codeLineHeight = codeFontPx * 1.42;
  const cpl = Math.max(20, Math.floor(metrics.contentWidth / Math.max(4, codeFontPx * 0.6)));
  return { codeFontPx, codeLineHeight, cpl };
}

function countUnits(text) {
  let units = 0;
  for (const ch of splitGraphemes(String(text ?? ''))) {
    if (/\s/.test(ch)) units += 0.55;
    else if (WIDE_GLYPH_RE.test(ch) || EMOJI_RE.test(ch)) units += 2;
    else units += 1;
  }
  return units;
}

function wrappedLines(text, charsPerLine) {
  const capacity = Math.max(8, charsPerLine);
  const units = countUnits(text);
  return Math.max(1, Math.ceil(units / capacity));
}

function estimateCodeHeight(code, metrics) {
  const { cpl, codeLineHeight } = getCodeMetrics(metrics);
  const rawLines = String(code || '').split('\n');
  let visualLines = 0;
  for (const line of rawLines) {
    visualLines += Math.max(1, Math.ceil(countUnits(line) / cpl));
  }
  return Math.max(1, visualLines) * codeLineHeight + CODE_OVERHEAD;
}

function estimateBlockHeight(block, metrics, viewportHeight, { dropCap = false } = {}) {
  if (!block || typeof block !== 'object') return 0;
  const effectiveVp = Math.min(Number(viewportHeight) || 800, 860);

  switch (block.type) {
    case 'heading': {
      const lines = wrappedLines(block.text, Math.max(12, metrics.charsPerLine - 8));
      return lines * metrics.headingLineHeight + 8;
    }
    case 'paragraph': {
      const lines = wrappedLines(block.text, metrics.charsPerLine);
      // A floated drop cap narrows the opening lines; reserve a small fixed amount.
      return lines * metrics.lineHeightPx + (dropCap ? metrics.lineHeightPx * 0.12 : 0);
    }
    case 'blockquote': {
      const lines = wrappedLines(block.text, Math.max(14, metrics.charsPerLine - 5));
      return lines * (metrics.lineHeightPx * 0.94) + 26;
    }
    case 'code':
      return estimateCodeHeight(block.code, metrics);
    case 'image': {
      const compact = Number(block.compactHeight);
      const imgH = Number.isFinite(compact) && compact > 0
        ? Math.max(60, Math.min(220, compact))
        : Math.min(220, Math.max(140, effectiveVp * 0.24));
      return imgH + (block.caption ? 34 : 0) + 6;
    }
    case 'list': {
      const items = Array.isArray(block.items) ? block.items : [];
      const listLineHeight = metrics.lineHeightPx * 0.89;
      const linesHeight = items.reduce(
        (sum, item) =>
          sum + wrappedLines(item, Math.max(14, metrics.charsPerLine - 2)) * listLineHeight,
        0
      );
      return linesHeight + Math.max(0, items.length - 1) * 6;
    }
    default:
      return metrics.lineHeightPx * 2;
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
  'dept', 'approx', 'inc', 'ltd', 'co'
]);

function endsWithAbbreviation(beforeLower) {
  const text = String(beforeLower || '');
  if (/(?:^|[^a-z])(?:e\.g|i\.e|etc|vs|approx|dept|fig)\.$/.test(text)) return true;
  if (/(?:[a-z]\.){2,}$/.test(text)) return true;
  const match = text.match(/([a-z]+)\.$/);
  return Boolean(match && SENTENCE_ABBREVIATIONS.has(match[1]));
}

function isAbbreviationPeriodAt(value, periodIndex) {
  const before = value.slice(Math.max(0, periodIndex - 16), periodIndex + 1).toLowerCase();
  if (endsWithAbbreviation(before)) return true;
  // Single initial like "J." before a name.
  return /(?:^|[^a-z])[a-z]\.$/.test(before);
}

function splitSentenceText(text) {
  const value = String(text || '');
  const sentences = [];
  let start = 0;
  const boundaryRe = /[.!?]+["'”’)\]]*\s+/g;
  let match;
  while ((match = boundaryRe.exec(value)) !== null) {
    if (isAbbreviationPeriodAt(value, match.index)) continue;
    const end = match.index + match[0].length;
    const piece = value.slice(start, end).trim();
    if (piece) sentences.push(piece);
    start = end;
  }
  const tail = value.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

/**
 * Take the largest prefix of text that fits, preferring a real sentence end and
 * then a word boundary. Used for oversized sentences / long words.
 */
function takeFittingPrefix(text, fits) {
  const units = splitGraphemes(text);
  if (units.length === 0) return { piece: '', rest: '' };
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
  for (let i = bestUnits - 1; i >= minUnits; i -= 1) {
    if (/[.!?]/.test(units[i])) {
      const prefix = units.slice(0, i + 1).join('');
      if (!isAbbreviationPeriodAt(prefix, prefix.length - 1)) {
        cut = i + 1;
        break;
      }
    }
  }
  if (cut === bestUnits) {
    let wordCut = -1;
    for (let i = bestUnits - 1; i >= minUnits; i -= 1) {
      if (/^\s+$/.test(units[i])) {
        wordCut = i;
        break;
      }
    }
    if (wordCut > 0) cut = wordCut;
  }
  let piece = units.slice(0, cut).join('').trim();
  // Never let a chunk end on a known abbreviation or single initial.
  if (endsWithAbbreviation(piece.toLowerCase())) {
    const spaceIdx = piece.lastIndexOf(' ');
    if (spaceIdx > 0) {
      const nextCut = splitGraphemes(piece.slice(0, spaceIdx)).length;
      cut = Math.max(1, Math.min(cut, nextCut));
      piece = units.slice(0, cut).join('').trim();
    }
  }
  const rest = units.slice(cut).join('').replace(/^\s+/, '');
  return { piece: piece || units.slice(0, cut).join(''), rest };
}

function splitLongTextBlock(block, metrics, firstLimit, viewportHeight, restLimit = firstLimit) {
  const text = String(block.text || '').trim();
  if (!text) return [];
  const heightOf = (t) =>
    estimateBlockHeight({ ...block, text: t }, metrics, viewportHeight);
  if (heightOf(text) <= firstLimit && countTextWords(text) <= MAX_BLOCK_WORDS) return [block];

  let limit = firstLimit;
  const effectiveLimit = () => Math.max(metrics.lineHeightPx, limit * 0.98);

  const chunks = [];
  let acc = '';
  const flush = () => {
    if (acc) {
      chunks.push(acc);
      acc = '';
      if (limit !== restLimit) limit = restLimit;
    }
  };

  for (const sentence of splitSentenceText(text)) {
    let remaining = sentence;
    let guard = 0;
    while (remaining && guard < 5000) {
      guard += 1;
      const currentFits = (t) =>
        heightOf(t) <= effectiveLimit() && countTextWords(t) <= MAX_BLOCK_WORDS;
      if (acc) {
        const candidate = `${acc} ${remaining}`;
        if (currentFits(candidate)) {
          acc = candidate;
          remaining = '';
          break;
        }
        // Fill the remaining space on this page with a prefix of the next sentence.
        const { piece, rest } = takeFittingPrefix(
          remaining,
          (t) => currentFits(`${acc} ${t}`)
        );
        if (piece && rest && piece.trim().length >= 20) {
          acc = `${acc} ${piece}`.trim();
          flush();
          remaining = rest;
          continue;
        }
        flush();
        continue;
      }
      if (currentFits(remaining)) {
        acc = remaining;
        remaining = '';
        break;
      }
      const { piece, rest } = takeFittingPrefix(remaining, currentFits);
      if (!piece) break;
      chunks.push(piece);
      if (limit !== restLimit) limit = restLimit;
      if (!rest || rest === remaining) {
        remaining = '';
        break;
      }
      remaining = rest;
    }
  }
  flush();
  const chunksOut = chunks.filter(Boolean);
  if (chunksOut.length <= 1) return chunksOut.map((chunkText) => ({ ...block, text: chunkText }));
  const splitKey = block._splitKey || `split-${++splitCounter}`;
  return chunksOut.map((chunkText) => ({ ...block, text: chunkText, _splitKey: splitKey }));
}

function splitLongList(block, metrics, firstLimit, viewportHeight, restLimit = firstLimit) {
  const rawItems = Array.isArray(block.items) ? block.items.map((item) => String(item ?? '')) : [];
  if (rawItems.length === 0) return [block];
  const heightFor = (items) => estimateBlockHeight({ ...block, items }, metrics, viewportHeight);
  const wordsFor = (items) =>
    items.reduce((sum, item) => sum + countTextWords(item), 0);
  if (heightFor(rawItems) <= firstLimit && wordsFor(rawItems) <= MAX_BLOCK_WORDS) return [block];

  const baseStart =
    Number.isInteger(Number(block.start)) && Number(block.start) > 0 ? Number(block.start) : 1;
  const numbered = Boolean(block.ordered || block.start != null);

  // Oversized list entries are split into continuation pieces that keep the
  // original item index so ordered lists repeat the same number across slides.
  const entries = [];
  rawItems.forEach((item, itemIndex) => {
    const itemHeight = heightFor([item]);
    if (itemHeight <= restLimit * 0.9 && countTextWords(item) <= MAX_BLOCK_WORDS) {
      entries.push({ text: item, itemIndex, breakBefore: false });
      return;
    }
    const pieces = splitLongTextBlock(
      { type: 'paragraph', text: item },
      metrics,
      Math.max(metrics.lineHeightPx * 2, Math.min(firstLimit, restLimit) * 0.86),
      viewportHeight,
      Math.max(metrics.lineHeightPx * 2, restLimit * 0.86)
    );
    if (pieces.length <= 1) {
      entries.push({ text: item, itemIndex, breakBefore: false });
      return;
    }
    pieces.forEach((piece, pieceIdx) => {
      entries.push({
        text: String(piece.text || '').trim(),
        itemIndex,
        breakBefore: pieceIdx > 0
      });
    });
  });

  let limit = firstLimit;
  const chunks = [];
  let acc = [];
  let accFirstItem = 0;
  const flush = () => {
    if (acc.length > 0) {
      chunks.push({ items: acc, firstItemIndex: accFirstItem });
      acc = [];
      if (limit !== restLimit) limit = restLimit;
    }
  };
  for (const entry of entries) {
    if (!entry.text) continue;
    if (entry.breakBefore && acc.length > 0) flush();
    if (acc.length === 0) accFirstItem = entry.itemIndex;
    if (acc.length > 0) {
      const candidateItems = [...acc, entry.text];
      const packLimit = Math.max(metrics.lineHeightPx * 2, limit * 0.94);
      if (
        heightFor(candidateItems) > packLimit ||
        wordsFor(candidateItems) > MAX_BLOCK_WORDS
      ) {
        flush();
        accFirstItem = entry.itemIndex;
      }
    }
    acc.push(entry.text);
  }
  flush();
  if (chunks.length === 0) return [{ ...block, items: rawItems }];
  if (chunks.length === 1) {
    const out = { ...block, items: chunks[0].items };
    if (numbered) out.start = baseStart + chunks[0].firstItemIndex;
    return [out];
  }
  const splitKey = block._splitKey || `split-${++splitCounter}`;
  return chunks.map((chunk) => {
    const out = { ...block, items: chunk.items, _splitKey: splitKey };
    if (numbered) out.start = baseStart + chunk.firstItemIndex;
    return out;
  });
}
function splitLongCode(block, metrics, firstLimit, viewportHeight, restLimit = firstLimit) {
  const code = String(block.code || '');
  const heightFor = (value) => estimateCodeHeight(value, metrics);
  if (heightFor(code) <= firstLimit) return [block];

  let limit = firstLimit;
  const maxHeightFor = () => Math.max(60, limit * 0.94);
  const { cpl, codeLineHeight } = getCodeMetrics(metrics);

  const lines = [];
  for (const rawLine of code.split('\n')) {
    const maxLineChars = Math.max(1, Math.max(1, Math.floor(Math.max(codeLineHeight, maxHeightFor() - CODE_OVERHEAD) / codeLineHeight)) * cpl);
    if (heightFor(rawLine) <= maxHeightFor()) {
      lines.push(rawLine);
      continue;
    }
    let current = '';
    let currentUnits = 0;
    for (const unit of splitGraphemes(String(rawLine))) {
      const unitLen = countUnits(unit);
      if (current && currentUnits + unitLen > maxLineChars) {
        lines.push(current);
        current = '';
        currentUnits = 0;
      }
      current += unit;
      currentUnits += unitLen;
    }
    if (current || splitGraphemes(String(rawLine)).length === 0) lines.push(current);
  }

  const chunks = [];
  let acc = [];
  const flush = () => {
    if (acc.length > 0) {
      chunks.push(acc.join('\n'));
      acc = [];
      if (limit !== restLimit) limit = restLimit;
    }
  };
  for (const line of lines) {
    const candidate = acc.length > 0 ? [...acc, line] : [line];
    if (acc.length > 0 && heightFor(candidate.join('\n')) > maxHeightFor()) flush();
    if (acc.length === 0 && heightFor(line) > maxHeightFor()) {
      chunks.push(line);
      if (limit !== restLimit) limit = restLimit;
      continue;
    }
    acc.push(line);
  }
  flush();
  if (chunks.length <= 1) return chunks.map((codeChunk) => ({ ...block, code: codeChunk }));
  const splitKey = block._splitKey || `split-${++splitCounter}`;
  return chunks.map((codeChunk) => ({ ...block, code: codeChunk, _splitKey: splitKey }));
}

function splitBlockToFit(block, metrics, firstLimit, viewportHeight, restLimit = firstLimit) {
  if (!block || typeof block !== 'object') return [];
  if (block.type === 'paragraph' || block.type === 'blockquote') {
    return splitLongTextBlock(block, metrics, firstLimit, viewportHeight, restLimit);
  }
  if (block.type === 'list') {
    return splitLongList(block, metrics, firstLimit, viewportHeight, restLimit);
  }
  if (block.type === 'code') {
    return splitLongCode(block, metrics, firstLimit, viewportHeight, restLimit);
  }
  return [block];
}

const SPLITTABLE_TYPES = new Set(['paragraph', 'blockquote', 'list', 'code']);

function normalizeBlocks(blocks, metrics, budget, viewportHeight) {
  const out = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;

    if (block.type === 'heading') {
      const next = blocks[i + 1];
      const headingHeight = estimateBlockHeight(block, metrics, viewportHeight);
      if (next && next.type === 'image') {
        const nextHeight = estimateBlockHeight(next, metrics, viewportHeight);
        if (headingHeight + BLOCK_GAP + nextHeight > budget) {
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
      }
      out.push(block);
      continue;
    }

    if (block.type === 'image') {
      const imgSrc = block.proxiedUrl || block.url;
      if (!imgSrc) continue;
      if (estimateBlockHeight(block, metrics, viewportHeight) > budget * 0.99) {
        const captionHeight = block.caption ? 34 : 0;
        const compactHeight = Math.max(60, Math.floor(budget * 0.9 - captionHeight - 6));
        out.push({ ...block, compactHeight: Math.min(220, compactHeight) });
      } else {
        out.push(block);
      }
      continue;
    }

    out.push(block);
  }
  return out;
}

function pageHeight(blocks, metrics, viewportHeight, dropCapFirst = false) {
  if (!blocks || blocks.length === 0) return 0;
  let seenParagraph = false;
  return blocks.reduce((sum, block, idx) => {
    const dropCap = dropCapFirst && !seenParagraph && block.type === 'paragraph';
    if (block.type === 'paragraph') seenParagraph = true;
    return sum +
      estimateBlockHeight(block, metrics, viewportHeight, { dropCap }) +
      (idx > 0 ? BLOCK_GAP : 0);
  }, 0);
}

function joinSplitBlocks(blocks) {
  const out = [];
  for (const block of blocks) {
    const prev = out[out.length - 1];
    if (prev && block && prev._splitKey && prev._splitKey === block._splitKey) {
      if (prev.type === 'paragraph' || prev.type === 'blockquote') {
        const merged = { ...prev, text: `${prev.text} ${block.text}`.trim() };
        if (blockWordCount(merged) <= MAX_BLOCK_WORDS) {
          out[out.length - 1] = merged;
          continue;
        }
      }
      if (prev.type === 'code') {
        out[out.length - 1] = { ...prev, code: `${prev.code}\n${block.code}` };
        continue;
      }
      if (prev.type === 'list') {
        const merged = { ...prev, items: [...(prev.items || []), ...(block.items || [])] };
        if (blockWordCount(merged) <= MAX_BLOCK_WORDS) {
          out[out.length - 1] = merged;
          continue;
        }
      }
    }
    out.push(block);
  }
  return out;
}

function minContentHeight(block, metrics, viewportHeight, minSplitFill) {
  if (!block) return 0;
  if (SPLITTABLE_TYPES.has(block.type)) {
    return Math.min(estimateBlockHeight(block, metrics, viewportHeight), minSplitFill);
  }
  return estimateBlockHeight(block, metrics, viewportHeight);
}

function leadingHeadingRunHeight(queue, metrics, viewportHeight) {
  let idx = 0;
  let height = 0;
  while (idx < queue.length && queue[idx]?.type === 'heading') {
    height += estimateBlockHeight(queue[idx], metrics, viewportHeight) + (idx > 0 ? BLOCK_GAP : 0);
    idx += 1;
  }
  return { idx, height };
}

function blockWordCount(block) {
  if (!block || typeof block !== 'object') return 0;
  if (block.type === 'paragraph' || block.type === 'blockquote' || block.type === 'heading') {
    return countTextWords(block.text);
  }
  if (block.type === 'list') {
    return (Array.isArray(block.items) ? block.items : []).reduce(
      (sum, item) => sum + countTextWords(item),
      0
    );
  }
  return 0;
}

function pageWordCount(page) {
  return (Array.isArray(page) ? page : []).reduce(
    (sum, block) => sum + blockWordCount(block),
    0
  );
}

function isSparseTextPage(page) {
  if (!Array.isArray(page) || page.length === 0) return false;
  if (!page.every((block) => block && ['heading', 'paragraph', 'blockquote'].includes(block.type))) {
    return false;
  }
  const words = pageWordCount(page);
  return words > 0 && words < SPARSE_PAGE_WORDS;
}

function blockSignature(block) {
  if (!block) return '';
  if (block.type === 'list') {
    return `list:${block.start ?? ''}:${(block.items || []).join('\u0001')}`;
  }
  if (block.type === 'code') return `code:${block.code || ''}`;
  if (block.type === 'image') return `image:${block.id || block.url || block.proxiedUrl || ''}`;
  return `${block.type}:${block.text || ''}`;
}

function packBlocksIntoPages(rawBlocks, metrics, budget, viewportHeight) {
  const blocks = normalizeBlocks(rawBlocks, metrics, budget, viewportHeight);
  if (blocks.length === 0) return [];

  const pages = [];
  const queue = [...blocks];
  const minSplitFill = Math.max(metrics.lineHeightPx * 2.4, budget * 0.16);

  while (queue.length > 0) {
    const page = [];
    let height = 0;
    let guard = 0;

    while (queue.length > 0 && guard < 4000) {
      guard += 1;
      const block = queue[0];
      const gap = page.length > 0 ? BLOCK_GAP : 0;
      const dropCap =
        pages.length === 0 && !page.some((b) => b.type === 'paragraph') && block.type === 'paragraph';
      const blockHeight = estimateBlockHeight(block, metrics, viewportHeight, { dropCap });

      if (block.type === 'heading') {
        const run = leadingHeadingRunHeight(queue, metrics, viewportHeight);
        const nextBlock = queue[run.idx];
        if (page.length > 0 && nextBlock) {
          const minNext = minContentHeight(nextBlock, metrics, viewportHeight, minSplitFill);
          if (height + gap + run.height + BLOCK_GAP + minNext > budget) break;
        }
        if (height + gap + blockHeight <= budget || page.length === 0) {
          page.push(block);
          height += gap + blockHeight;
          queue.shift();
          continue;
        }
        break;
      }

      if (
        height + gap + blockHeight <= budget &&
        blockWordCount(block) <= MAX_BLOCK_WORDS &&
        pageWordCount(page) + blockWordCount(block) <= MAX_BLOCK_WORDS
      ) {
        page.push(block);
        height += gap + blockHeight;
        queue.shift();
        continue;
      }

      const remaining = budget - height - gap;
      const headingOnlyPage = page.length > 0 && page.every((b) => b.type === 'heading');
      const canSplit =
        SPLITTABLE_TYPES.has(block.type) &&
        (remaining >= minSplitFill ||
          (headingOnlyPage && remaining >= Math.max(metrics.lineHeightPx, 24)));
      if (canSplit) {
        const firstLimit = Math.max(metrics.lineHeightPx, remaining);
        const pieces = splitBlockToFit(block, metrics, firstLimit, viewportHeight, budget * 0.99);
        if (pieces.length > 1) {
          const firstHeight = estimateBlockHeight(pieces[0], metrics, viewportHeight, { dropCap });
          if (firstHeight <= remaining + 0.5 || headingOnlyPage || page.length === 0) {
            page.push(pieces[0]);
            height += gap + firstHeight;
            queue.splice(0, 1, ...pieces.slice(1));
            break;
          }
        }
      }
      if (page.length === 0) page.push(queue.shift());
      break;
    }

    if (page.length === 0 && queue.length > 0) page.push(queue.shift());
    pages.push(page);
  }

  return rebalancePages(pages, metrics, budget, viewportHeight);
}

function pageHasOnlyHeadings(page) {
  return page.length > 0 && page.every((block) => block?.type === 'heading');
}

const ORPHAN_TEXT_TYPES = new Set(['heading', 'paragraph', 'blockquote']);
let wordSegmenter = null;

function countTextWords(text) {
  const value = String(text || '');
  if (!/\p{L}/u.test(value)) return 0;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      wordSegmenter ||= new Intl.Segmenter(undefined, { granularity: 'word' });
      let count = 0;
      for (const part of wordSegmenter.segment(value)) {
        if (part.isWordLike) count += 1;
      }
      return count;
    }
  } catch {}
  const compactCjk = value.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/g, ' $& ');
  return (compactCjk.match(/[\p{L}\p{N}]+/gu) || []).length;
}

function isOrphanTextPage(page) {
  if (!Array.isArray(page) || page.length === 0) return true;
  // Media, lists and code blocks are real slide content even without prose.
  if (page.some((block) => !block || !ORPHAN_TEXT_TYPES.has(block.type))) return false;
  const text = page.map((block) => String(block.text || '')).join(' ').trim();
  if (!/\p{L}/u.test(text)) return true;
  return countTextWords(text) < 2;
}

function mergeOrphanPages(pages) {
  const out = pages.map((page) => [...page]);
  let i = 0;
  while (i < out.length && out.length > 1) {
    if (!isOrphanTextPage(out[i])) {
      i += 1;
      continue;
    }
    if (i > 0) {
      out[i - 1] = [...out[i - 1], ...out[i]];
      out.splice(i, 1);
      i = Math.max(0, i - 1);
    } else {
      out[1] = [...out[0], ...out[1]];
      out.splice(0, 1);
    }
  }
  if (out.length === 1 && isOrphanTextPage(out[0])) return [];
  return out;
}

function normalizePrecomputedSlides(slides) {
  const content = slides.map((slide) => ({ ...slide }));
  let i = 0;
  while (i < content.length) {
    const slide = content[i];
    if (slide.kind !== 'content' || !isOrphanTextPage(slide.blocks || [])) {
      i += 1;
      continue;
    }
    const prev = i > 0 ? content[i - 1] : null;
    const next = i + 1 < content.length ? content[i + 1] : null;
    if (prev && prev.kind === 'content') {
      prev.blocks = [...(prev.blocks || []), ...(slide.blocks || [])];
      content.splice(i, 1);
    } else if (next && next.kind === 'content') {
      next.blocks = [...(slide.blocks || []), ...(next.blocks || [])];
      content.splice(i, 1);
    } else {
      content.splice(i, 1);
    }
  }
  return content.map((slide, idx) => ({ ...slide, index: idx + 1 }));
}

function rebalancePages(pages, metrics, budget, viewportHeight) {
  if (pages.length < 2) {
    return mergeOrphanPages(pages).map((page) => page.map((block) => stripInternal(block)));
  }
  const heightOf = (page, index) => pageHeight(page, metrics, viewportHeight, index === 0);

  let changed = true;
  let pass = 0;
  while (changed && pass < 24) {
    changed = false;
    pass += 1;

    // 1. Merge pages whenever two adjacent pages would fit on one slide.
    for (let i = 0; i < pages.length - 1; i += 1) {
      const merged = joinSplitBlocks([...pages[i], ...pages[i + 1]]);
      if (
        !pageHasOnlyHeadings(merged) &&
        pageWordCount(merged) <= MAX_BLOCK_WORDS &&
        heightOf(merged, i) <= budget * 0.99
      ) {
        pages.splice(i, 2, merged);
        changed = true;
        break;
      }
    }
    if (changed) continue;

    // 2. Move whole blocks out of sparse pages or from the following page.
    for (let i = 0; i < pages.length; i += 1) {
      const currentHeight = heightOf(pages[i], i);
      if (currentHeight >= budget * 0.55 && !isSparseTextPage(pages[i])) continue;

      if (i + 1 < pages.length) {
        const next = pages[i + 1];
        let take = 1;
        if (next[0]?.type === 'heading') {
          const run = leadingHeadingRunHeight(next, metrics, viewportHeight);
          take = Math.min(next.length, run.idx + 1);
        }
        const remainingNext = next.slice(take);
        if (
          remainingNext.length > 0 &&
          !pageHasOnlyHeadings(remainingNext) &&
          remainingNext[remainingNext.length - 1]?.type !== 'heading'
        ) {
          const candidate = joinSplitBlocks([...pages[i], ...next.slice(0, take)]);
          if (
            pageWordCount(candidate) <= MAX_BLOCK_WORDS &&
            heightOf(candidate, i) <= budget * 0.97
          ) {
            pages[i] = candidate;
            pages[i + 1] = remainingNext;
            changed = true;
            break;
          }
        }
      }

      if (i > 0) {
        const prev = pages[i - 1];
        if (prev.length > 1) {
          const moved = prev[prev.length - 1];
          const prevWithout = prev.slice(0, -1);
          if (
            moved?.type !== 'heading' &&
            prevWithout[prevWithout.length - 1]?.type !== 'heading' &&
            !pageHasOnlyHeadings(prevWithout)
          ) {
            const candidate = joinSplitBlocks([moved, ...pages[i]]);
            if (
              pageWordCount(candidate) <= MAX_BLOCK_WORDS &&
              heightOf(candidate, i) <= budget * 0.97 &&
              heightOf(prevWithout, i - 1) >= budget * 0.3
            ) {
              pages[i - 1] = prevWithout;
              pages[i] = candidate;
              changed = true;
              break;
            }
          }
        }
      }
    }
    if (changed) continue;

    // 3. Rebalance adjacent pages that share a split paragraph chunk when one is sparse.
    for (let i = 0; i < pages.length - 1; i += 1) {
      const a = pages[i];
      const b = pages[i + 1];
      if (a.length === 0 || b.length === 0) continue;
      const aHeight = heightOf(a, i);
      const bHeight = heightOf(b, i + 1);
      if (Math.min(aHeight, bHeight) >= budget * 0.55) continue;
      const lastA = a[a.length - 1];
      const firstB = b[0];
      if (!lastA || !firstB || !lastA._splitKey || lastA._splitKey !== firstB._splitKey) continue;
      if (!SPLITTABLE_TYPES.has(lastA.type)) continue;
      const prefix = a.slice(0, -1);
      const suffix = b.slice(1);
      const combinedList = joinSplitBlocks([{ ...lastA }, { ...firstB }]);
      if (combinedList.length !== 1) continue;
      const combined = combinedList[0];
      const prefixHeight = prefix.length
        ? pageHeight(prefix, metrics, viewportHeight, i === 0) + BLOCK_GAP
        : 0;
      const suffixHeight = suffix.length
        ? pageHeight(suffix, metrics, viewportHeight, i + 1 === 0) + BLOCK_GAP
        : 0;
      const availA = Math.max(metrics.lineHeightPx * 2, budget * 0.95 - prefixHeight);
      const availB = Math.max(metrics.lineHeightPx * 2, budget * 0.95 - suffixHeight);
      const totalH = estimateBlockHeight(combined, metrics, viewportHeight);
      const targetA = Math.max(
        metrics.lineHeightPx,
        Math.min(availA, totalH * (availA / Math.max(1, availA + availB)))
      );
      const pieces = splitBlockToFit(combined, metrics, targetA, viewportHeight, availB);
      if (pieces.length === 2) {
        const h0 = estimateBlockHeight(pieces[0], metrics, viewportHeight);
        const h1 = estimateBlockHeight(pieces[1], metrics, viewportHeight);
        if (h0 <= availA + 0.5 && h1 <= availB + 0.5) {
          const sameSplit =
            blockSignature(pieces[0]) === blockSignature(lastA) &&
            blockSignature(pieces[1]) === blockSignature(firstB);
          const fitsWords =
            pageWordCount([...prefix, pieces[0]]) <= MAX_BLOCK_WORDS &&
            pageWordCount([pieces[1], ...suffix]) <= MAX_BLOCK_WORDS;
          if (!sameSplit && fitsWords) {
            pages[i] = [...prefix, pieces[0]];
            pages[i + 1] = [pieces[1], ...suffix];
            changed = true;
            break;
          }
        }
      }
    }
    if (changed) continue;

    // 4. Split the first block of a full next page into leftover space.
    for (let i = 0; i < pages.length - 1; i += 1) {
      const currentHeight = heightOf(pages[i], i);
      if (currentHeight > budget * 0.62 && !isSparseTextPage(pages[i])) continue;
      const next = pages[i + 1];
      if (!next || next.length === 0) continue;
      const first = next[0];
      if (!first || first.type === 'heading' || !SPLITTABLE_TYPES.has(first.type)) continue;
      const remaining = budget - currentHeight - BLOCK_GAP;
      if (remaining < Math.max(metrics.lineHeightPx * 2, budget * 0.2)) continue;
      const pieces = splitBlockToFit(
        first,
        metrics,
        remaining,
        viewportHeight,
        Math.max(budget, estimateBlockHeight(first, metrics, viewportHeight))
      );
      if (pieces.length > 1) {
        const firstHeight = estimateBlockHeight(pieces[0], metrics, viewportHeight);
        if (firstHeight <= remaining + 0.5) {
          const candidate = joinSplitBlocks([...pages[i], pieces[0]]);
          if (pageWordCount(candidate) <= MAX_BLOCK_WORDS) {
            pages[i] = candidate;
            pages[i + 1] = [...pieces.slice(1), ...next.slice(1)];
            changed = true;
            break;
          }
        }
      }
    }
  }

  // Final orphan-heading repairs.
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const page = pages[i];
    if (pageHasOnlyHeadings(page)) {
      if (i > 0) {
        pages[i - 1] = [...pages[i - 1], ...page];
        pages.splice(i, 1);
      } else if (pages.length > 1) {
        pages[1] = [...page, ...pages[1]];
        pages.splice(0, 1);
      }
    } else if (i > 0 && page.length > 1 && page[page.length - 1]?.type === 'heading') {
      let k = page.length - 1;
      while (k >= 0 && page[k].type === 'heading') k -= 1;
      if (k >= 0) {
        const trailing = page.slice(k + 1);
        pages[i] = page.slice(0, k + 1);
        if (i + 1 < pages.length) {
          pages[i + 1] = [...trailing, ...pages[i + 1]];
        } else {
          pages[i] = [...pages[i], ...trailing];
        }
      }
    }
  }

  // Final sparse-pass: fold any remaining <30-word prose slide into a neighbor
  // whenever the combined slide still fits the reading budget.
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    if (pages.length <= 1 || !isSparseTextPage(pages[i])) continue;
    if (i > 0) {
      const merged = joinSplitBlocks([...pages[i - 1], ...pages[i]]);
      if (
        !pageHasOnlyHeadings(merged) &&
        pageWordCount(merged) <= MAX_BLOCK_WORDS &&
        heightOf(merged, i - 1) <= budget * 0.99
      ) {
        pages.splice(i - 1, 2, merged);
        continue;
      }
    }
    if (i + 1 < pages.length) {
      const merged = joinSplitBlocks([...pages[i], ...pages[i + 1]]);
      if (
        !pageHasOnlyHeadings(merged) &&
        pageWordCount(merged) <= MAX_BLOCK_WORDS &&
        heightOf(merged, i) <= budget * 0.99
      ) {
        pages.splice(i, 2, merged);
      }
    }
  }

  return mergeOrphanPages(pages)
    .map((page) => page.map((block) => stripInternal(block)).filter(Boolean))
    .filter((page) => page.length > 0);
}

function stripInternal(block) {
  if (!block || !block._splitKey) return block;
  const { _splitKey, ...rest } = block;
  return rest;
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
    fontFamily = 'serif',
    lineHeight = '1.72',
    columnWidth = '66ch',
    contentBudget = null,
    contentWidth = null,
    skipLeadingBlocks = 0,
    skipBlockIndexes = [],
    leadingBlockRemainders = null,
    failedImageKeys = null
  } = {}
) {
  if (!article) return [];

  const rawBlocks = Array.isArray(article.blocks) ? article.blocks : [];
  if (rawBlocks.length === 0 && Array.isArray(article.slides) && article.slides.length > 0) {
    const slides = normalizePrecomputedSlides(
      article.slides.map((s, idx) => ({ ...s, index: s.index ?? idx + 1 }))
    );
    if (!slides.some((s) => s && s.kind === 'outtro')) {
      slides.push({ index: slides.length + 1, kind: 'outtro', blocks: [] });
    }
    return slides;
  }

  const skipIndexes = new Set(
    Array.isArray(skipBlockIndexes) ? skipBlockIndexes.map((n) => Number(n)) : []
  );
  const leadingSkip = Math.max(0, Number(skipLeadingBlocks) || 0);
  const failedSet =
    failedImageKeys instanceof Set
      ? failedImageKeys
      : new Set(Array.isArray(failedImageKeys) ? failedImageKeys : []);
  const remainderMap =
    leadingBlockRemainders instanceof Map
      ? leadingBlockRemainders
      : leadingBlockRemainders && typeof leadingBlockRemainders === 'object'
      ? new Map(Object.entries(leadingBlockRemainders))
      : null;
  const blocks = [];
  rawBlocks.forEach((block, index) => {
    if (!block || typeof block !== 'object') return;
    if (index < leadingSkip || skipIndexes.has(index)) return;
    let candidate = block;
    if (remainderMap && remainderMap.has(String(index))) {
      const remainder = String(remainderMap.get(String(index)) ?? '').trim();
      if (!remainder) return;
      candidate = { ...block, text: remainder };
    }
    if (candidate.type === 'image') {
      const key = imageBlockKey(candidate);
      if (failedSet.has(key) || failedSet.has(imageBlockKey(candidate, article.id || ''))) return;
      if (!candidate.proxiedUrl && !candidate.url) return;
    }
    blocks.push(candidate);
  });

  if (blocks.length === 0) {
    return [{ index: 1, kind: 'outtro', blocks: [] }];
  }

  const metrics = getLayoutMetrics({
    fontSize,
    fontFamily,
    lineHeight,
    columnWidth,
    viewportWidth,
    contentWidth
  });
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
