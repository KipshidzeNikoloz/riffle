export const HIGHLIGHT_SKIP_SELECTOR =
  '.reader-highlights, .reader-highlights-state, .reader-kicker, .reader-byline-row, .reader-footer-nav';
export const HIGHLIGHT_BLOCK_SELECTOR =
  'p, li, blockquote, figcaption, h2, h3, h4, h5, h6, pre, td, th, dt, dd';

export function normalizeHighlightText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

export function escapeHighlightRegex(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildHighlightBlockTexts(article) {
  const blockTexts = new Map();
  for (const block of Array.isArray(article?.blocks) ? article.blocks : []) {
    if (block?.blockId) blockTexts.set(block.blockId, normalizeHighlightText(block.text || ''));
  }
  return blockTexts;
}

export function collectReadableText(
  articleEl,
  {
    skipSelector = HIGHLIGHT_SKIP_SELECTOR,
    blockSelector = HIGHLIGHT_BLOCK_SELECTOR,
    doc = document,
    nodeFilter = typeof NodeFilter !== 'undefined' ? NodeFilter : null
  } = {}
) {
  const walker = doc.createTreeWalker(articleEl, nodeFilter?.SHOW_TEXT ?? 4);
  const entries = [];
  const blockTextCache = new WeakMap();
  const blockTextFor = (blockEl) => {
    if (!blockTextCache.has(blockEl)) {
      blockTextCache.set(blockEl, normalizeHighlightText(blockEl?.textContent || ''));
    }
    return blockTextCache.get(blockEl);
  };
  let full = '';
  let lastBlock = null;
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || !node.nodeValue || parent.closest(skipSelector)) continue;
    if (parent.closest('mark.reader-highlight')) continue;
    const blockEl = parent.closest(blockSelector) || articleEl;
    if (lastBlock && blockEl !== lastBlock && full) full += '\n';
    lastBlock = blockEl;
    const start = full.length;
    full += node.nodeValue;
    entries.push({ node, blockEl, blockText: blockTextFor(blockEl), start, end: full.length });
  }
  return { entries, full };
}

export function findEntryAt(entries, offset) {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = entries[mid];
    if (offset < entry.start) hi = mid - 1;
    else if (offset >= entry.end) lo = mid + 1;
    else return entry;
  }
  return null;
}

export function findHighlightCandidates(full, quote) {
  const words = quote.split(' ').filter(Boolean);
  if (!words.length) return [];
  let re;
  try {
    re = new RegExp(words.map(escapeHighlightRegex).join('\\s+'), 'g');
  } catch {
    return [];
  }
  const matches = [];
  let match;
  while ((match = re.exec(full)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    matches.push({ start: match.index, end: match.index + match[0].length });
    if (matches.length >= 200) break;
  }
  return matches;
}

function overlapsAccepted(accepted, start, end) {
  for (const range of accepted) {
    if (start < range.end && end > range.start) return true;
  }
  return false;
}

export function scoreHighlightCandidate({ full, candidate, prefix, suffix, blockText, entry }) {
  const before = normalizeHighlightText(full.slice(Math.max(0, candidate.start - 200), candidate.start));
  const after = normalizeHighlightText(full.slice(candidate.end, Math.min(full.length, candidate.end + 200)));
  let score = 0;
  if (prefix && before.endsWith(prefix)) score += 3;
  else if (prefix && before.includes(prefix.slice(-Math.min(prefix.length, 40)))) score += 1;
  if (suffix && after.startsWith(suffix)) score += 3;
  else if (suffix && after.includes(suffix.slice(0, Math.min(suffix.length, 40)))) score += 1;
  if (blockText) {
    const domBlock = entry?.blockText || '';
    if (
      domBlock &&
      (domBlock === blockText ||
        domBlock.includes(blockText.slice(0, 40)) ||
        blockText.includes(domBlock.slice(0, 40)))
    ) {
      score += 2;
    }
  }
  return score;
}

export function resolveHighlightRanges({
  full,
  entries = [],
  highlights = [],
  blockTexts = new Map()
}) {
  if (!full || !entries.length || !Array.isArray(highlights) || !highlights.length) return [];
  const accepted = [];
  for (const highlight of highlights) {
    const quote = normalizeHighlightText(highlight?.quote);
    if (!quote) continue;
    const matches = findHighlightCandidates(full, quote);
    if (!matches.length) continue;
    const prefix = normalizeHighlightText(highlight.prefix || '');
    const suffix = normalizeHighlightText(highlight.suffix || '');
    const blockText = highlight.blockId ? blockTexts.get(highlight.blockId) || '' : '';
    let best = null;
    let bestScore = -1;
    for (const candidate of matches) {
      if (overlapsAccepted(accepted, candidate.start, candidate.end)) continue;
      const entry = blockText ? findEntryAt(entries, candidate.start) : null;
      const score = scoreHighlightCandidate({ full, candidate, prefix, suffix, blockText, entry });
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
        if (score >= 8) break;
      }
    }
    if (!best) continue;
    accepted.push({ id: highlight.id, start: best.start, end: best.end });
  }
  return accepted;
}

export function applyRangesToEntries(entries, ranges, doc = document) {
  if (!Array.isArray(ranges) || !ranges.length) return;
  const spansByEntry = new Map();
  const sortedRanges = [...ranges].sort((a, b) => a.start - b.start);
  for (const range of sortedRanges) {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].end <= range.start) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < entries.length && entries[i].start < range.end; i += 1) {
      const entry = entries[i];
      if (entry.end <= range.start) continue;
      const localStart = Math.max(0, range.start - entry.start);
      const localEnd = Math.min(entry.end - entry.start, range.end - entry.start);
      if (localEnd <= localStart) continue;
      let spans = spansByEntry.get(entry);
      if (!spans) {
        spans = [];
        spansByEntry.set(entry, spans);
      }
      spans.push({ id: range.id, localStart, localEnd });
    }
  }
  for (const [entry, spans] of spansByEntry) {
    const node = entry.node;
    if (!node || !node.parentNode) continue;
    const text = node.nodeValue || '';
    if (!text) continue;
    spans.sort((a, b) => a.localStart - b.localStart || a.localEnd - b.localEnd);
    const fragment = doc.createDocumentFragment();
    let cursor = 0;
    for (const span of spans) {
      const start = Math.max(cursor, Math.min(text.length, span.localStart));
      const end = Math.max(start, Math.min(text.length, span.localEnd));
      if (end <= cursor) continue;
      if (start > cursor) fragment.appendChild(doc.createTextNode(text.slice(cursor, start)));
      const mark = doc.createElement('mark');
      mark.className = 'reader-highlight';
      mark.setAttribute('data-highlight-id', span.id);
      mark.textContent = text.slice(start, end);
      fragment.appendChild(mark);
      cursor = end;
    }
    if (!fragment.childNodes.length) continue;
    if (cursor < text.length) fragment.appendChild(doc.createTextNode(text.slice(cursor)));
    node.parentNode.replaceChild(fragment, node);
  }
}

export function unwrapReaderHighlights(articleEl, doc = document) {
  articleEl.querySelectorAll('mark.reader-highlight').forEach((mark) => {
    const parent = mark.parentNode;
    mark.replaceWith(doc.createTextNode(mark.textContent || ''));
    parent?.normalize?.();
  });
}

export function applyReaderHighlights(
  articleEl,
  highlights,
  {
    article = null,
    doc = document,
    nodeFilter = typeof NodeFilter !== 'undefined' ? NodeFilter : null,
    skipSelector = HIGHLIGHT_SKIP_SELECTOR,
    blockSelector = HIGHLIGHT_BLOCK_SELECTOR
  } = {}
) {
  if (!articleEl) return;
  unwrapReaderHighlights(articleEl, doc);
  if (!Array.isArray(highlights) || !highlights.length) return;
  const { entries, full } = collectReadableText(articleEl, {
    skipSelector,
    blockSelector,
    doc,
    nodeFilter
  });
  if (!entries.length || !full) return;
  const blockTexts = buildHighlightBlockTexts(article);
  const ranges = resolveHighlightRanges({ full, entries, highlights, blockTexts });
  applyRangesToEntries(entries, ranges, doc);
}
