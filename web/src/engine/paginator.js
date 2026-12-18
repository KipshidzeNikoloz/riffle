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
      const imgH = Math.min(220, Math.max(140, effectiveVp * 0.24));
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

// Slice text into chunks that fit `fits`, preferring sentence then word boundaries.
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
    let lo = 1;
    let hi = remaining.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fits(remaining.slice(0, mid))) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best <= 0) best = Math.min(remaining.length, 1);
    let cut = best;
    const windowText = remaining.slice(0, best);
    const minCut = Math.max(1, Math.floor(best * 0.5));

    let sentenceCut = -1;
    for (let i = windowText.length - 1; i >= minCut; i -= 1) {
      if (/[.!?]/.test(windowText[i])) {
        sentenceCut = i + 1;
        break;
      }
    }
    if (sentenceCut > 0) {
      cut = sentenceCut;
    } else {
      let wordCut = -1;
      for (let i = windowText.length - 1; i >= minCut; i -= 1) {
        if (/\s/.test(windowText[i])) {
          wordCut = i;
          break;
        }
      }
      if (wordCut > 0) cut = wordCut;
    }

    const piece = remaining.slice(0, cut).trim();
    chunks.push(piece || remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\s+/, '');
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
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);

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
  return chunks.map((items) => ({ ...block, items }));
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
      const line = String(rawLine);
      for (let i = 0; i < line.length; i += maxLineChars) {
        lines.push(line.slice(i, i + maxLineChars));
      }
      if (line.length === 0) lines.push('');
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
      out.push(block);
      const next = blocks[i + 1];
      if (next && SPLITTABLE_TYPES.has(next.type)) {
        const headingHeight = estimateBlockHeight(block, metrics, viewportHeight);
        const nextHeight = estimateBlockHeight(next, metrics, viewportHeight);
        if (headingHeight + BLOCK_GAP + nextHeight > budget) {
          // Keep the heading with its first content chunk instead of orphaning it.
          const reducedLimit = Math.max(80, budget - headingHeight - BLOCK_GAP);
          out.push(...splitBlockToFit(next, metrics, reducedLimit, viewportHeight));
          i += 1;
        }
      }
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

function selectHighlightGroups(blocks) {
  const resumeIdx = blocks.findIndex((b) => Boolean(b?.isResumeAnchor || b?.resumeAnchor));
  const pool = resumeIdx > 0 ? blocks.slice(0, resumeIdx) : blocks;

  const indexed = pool
    .map((block, idx) => ({ block, idx }))
    .filter(({ block }) => block && block.type !== 'heading');

  if (indexed.length === 0) {
    return pool.length > 0 ? [pool.slice(0, 3)] : [];
  }

  const targetCount = Math.min(4, Math.max(1, indexed.length));
  const opening = indexed[0];
  const rest = indexed.slice(1).sort((a, b) => {
    const scoreDiff = (Number(b.block.highlightScore) || 0) - (Number(a.block.highlightScore) || 0);
    return scoreDiff !== 0 ? scoreDiff : a.idx - b.idx;
  });

  const chosen = [opening, ...rest.slice(0, targetCount - 1)].sort((a, b) => a.idx - b.idx);

  // Group each selected highlight block with its immediately preceding section heading.
  return chosen.map((entry) => {
    const group = [];
    if (entry.idx > 0 && pool[entry.idx - 1]?.type === 'heading') {
      group.push(pool[entry.idx - 1]);
    }
    group.push(entry.block);
    return group;
  });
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
    return article.slides.map((s, idx) => ({ ...s, index: s.index ?? idx + 1 }));
  }

  const metrics = getMetrics(fontSize, viewportWidth, contentWidth);
  const measuredBudget = Number(contentBudget);
  const budget =
    Number.isFinite(measuredBudget) && measuredBudget > 0
      ? Math.max(140, measuredBudget)
      : getContentBudget(viewportHeight);
  const isTrailer = article.carouselMode === 'highlight-trailer';

  if (isTrailer) {
    const resumeIdx = blocks.findIndex((b) => Boolean(b?.isResumeAnchor || b?.resumeAnchor));
    const resumeAnchorId =
      (resumeIdx >= 0 && blocks[resumeIdx]?.id) || article.resumeAnchorId || 'resume-anchor';
    const remainingMinutes = Number.isFinite(Number(article.remainingMinutes))
      ? Math.max(1, Number(article.remainingMinutes))
      : Math.max(1, Math.round((Number(article.estimatedReadMinutes) || 6) * 0.7));

    const highlightGroups = selectHighlightGroups(blocks);
    const highlightBlocks = highlightGroups.flat();
    const highlightPages = packBlocksIntoPages(highlightBlocks, metrics, budget, viewportHeight);
    const contentSlides = highlightPages.map((pageBlocks, idx) => ({
      index: idx + 1,
      kind: 'content',
      eyebrow: highlightPages.length > 1 ? `Highlights · ${idx + 1}/${highlightPages.length}` : 'Highlights',
      blocks: pageBlocks
    }));

    return [
      ...contentSlides,
      {
        index: contentSlides.length + 1,
        kind: 'reader-handoff',
        blocks: [],
        remainingMinutes,
        resumeAnchorId
      }
    ];
  }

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
