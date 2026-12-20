import assert from 'node:assert/strict';
import {
  normalizeHighlightText,
  escapeHighlightRegex,
  buildHighlightBlockTexts,
  collectReadableText,
  resolveHighlightRanges,
  applyReaderHighlights
} from '../web/src/features/highlights.js';

// --- Pure helpers ---
assert.equal(normalizeHighlightText('  a\n\t b   c  '), 'a b c');
assert.equal(normalizeHighlightText(null), '');
assert.equal(escapeHighlightRegex('a.b*c?'), 'a\\.b\\*c\\?');

// --- resolveHighlightRanges: scoring, non-overlap, duplicates, blockId ---
{
  const entries = [
    { start: 0, end: 10, blockText: 'First block alpha' },
    { start: 11, end: 30, blockText: 'Second block target' }
  ];
  const full = 'alpha beta alpha beta';
  const ranges = resolveHighlightRanges({
    full,
    entries,
    highlights: [
      { id: 'h1', quote: 'alpha', prefix: 'start ', suffix: ' beta' },
      { id: 'h2', quote: 'alpha' }
    ]
  });
  assert.deepEqual(ranges, [
    { id: 'h1', start: 0, end: 5 },
    { id: 'h2', start: 11, end: 16 }
  ]);
}

// BlockId scoring disambiguates repeated quotes across blocks.
{
  const full = 'target alpha\nbeta target';
  const entries = [
    { start: 0, end: 12, blockText: 'target alpha' },
    { start: 13, end: 24, blockText: 'beta target' }
  ];
  const ranges = resolveHighlightRanges({
    full,
    entries,
    blockTexts: new Map([['b2', 'beta target']]),
    highlights: [{ id: 'h1', quote: 'target', blockId: 'b2' }]
  });
  assert.deepEqual(ranges, [{ id: 'h1', start: 18, end: 24 }]);
}

// Prefix/suffix disambiguation prefers the matching context.
{
  const full = 'one two three ... one two three ... one two three';
  const ranges = resolveHighlightRanges({
    full,
    entries: [{ start: 0, end: full.length, blockText: full }],
    highlights: [{ id: 'ctx', quote: 'one two', prefix: '... ', suffix: ' three ...' }]
  });
  // Both the 2nd and 3rd occurrences have context; first match with score 3+3? The
  // second occurrence has prefix "three ... "? It ends with "... " and suffix " three".
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0].start === full.indexOf('one two', full.indexOf('one two') + 1));
}

// Overlapping highlights preserve previous non-overlap behavior without corrupting offsets.
{
  const full = 'alpha beta gamma delta';
  const ranges = resolveHighlightRanges({
    full,
    entries: [{ start: 0, end: full.length, blockText: full }],
    highlights: [
      { id: 'a', quote: 'alpha beta' },
      { id: 'b', quote: 'beta gamma' },
      { id: 'c', quote: 'gamma delta' }
    ]
  });
  assert.deepEqual(ranges, [
    { id: 'a', start: 0, end: 10 },
    { id: 'c', start: 11, end: 22 }
  ]);
}

// Pending/offline highlights use the same matching path; empty quotes are skipped.
{
  const ranges = resolveHighlightRanges({
    full: 'offline sentence',
    entries: [{ start: 0, end: 16, blockText: 'offline sentence' }],
    highlights: [
      { id: 'pending-1', quote: '  ' },
      { id: 'pending-2', quote: 'offline   sentence' }
    ]
  });
  assert.deepEqual(ranges, [{ id: 'pending-2', start: 0, end: 16 }]);
}

// --- Minimal DOM fake for end-to-end applyReaderHighlights ---
function matchesSimpleSelector(el, selector) {
  return selector.split(',').some((part) => {
    const compound = part.trim();
    if (!compound) return false;
    const pieces = compound.split('.');
    const tag = pieces[0];
    const classes = pieces.slice(1).filter(Boolean);
    if (tag && el.tagName.toLowerCase() !== tag) return false;
    return classes.every((name) => el.className.split(/\s+/).includes(name));
  });
}

class FakeNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  appendChild(child) {
    if (child.nodeType === 11) {
      for (const item of [...child.childNodes]) this.appendChild(item);
      child.childNodes = [];
      return child;
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  get textContent() {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.childNodes = [];
    if (value) this.appendChild(new FakeText(value));
  }
}

class FakeText extends FakeNode {
  constructor(value) {
    super(3);
    this.nodeValue = value;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(value) {
    this.nodeValue = String(value);
  }
}

class FakeFragment extends FakeNode {
  constructor() {
    super(11);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, { className = '', attributes = {} } = {}) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.className = className;
    this.attributes = new Map(Object.entries(attributes));
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (matchesSimpleSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSimpleSelector(child, selector)) found.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return found;
  }
  replaceChild(next, old) {
    const index = this.childNodes.indexOf(old);
    if (index < 0) throw new Error('replaceChild: missing child');
    const incoming = next.nodeType === 11 ? [...next.childNodes] : [next];
    for (const child of incoming) child.parentNode = this;
    old.parentNode = null;
    this.childNodes.splice(index, 1, ...incoming);
    return old;
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (parent) parent.replaceChild(node, this);
  }
  normalize() {
    const merged = [];
    for (const child of this.childNodes) {
      if (child.nodeType === 1) {
        child.normalize();
        merged.push(child);
      } else if (child.nodeType === 3) {
        if (!child.nodeValue) continue;
        const last = merged[merged.length - 1];
        if (last && last.nodeType === 3) last.nodeValue += child.nodeValue;
        else merged.push(child);
      } else {
        merged.push(child);
      }
    }
    this.childNodes = merged;
    for (const child of merged) child.parentNode = this;
  }
}

const fakeDocument = {
  createTreeWalker(root) {
    const nodes = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) nodes.push(child);
        else if (child.nodeType === 1) visit(child);
      }
    };
    visit(root);
    let index = 0;
    return {
      nextNode() {
        return nodes[index++] || null;
      }
    };
  },
  createTextNode(value) {
    return new FakeText(value);
  },
  createElement(tagName) {
    return new FakeElement(tagName);
  },
  createDocumentFragment() {
    return new FakeFragment();
  }
};

function text(value) {
  return new FakeText(value);
}
function el(tag, className, children = [], attributes = {}) {
  const node = new FakeElement(tag, { className, attributes });
  for (const child of children) node.appendChild(child);
  return node;
}

{
  const paragraph = el('p', '', [
    text('Alpha beta gamma. '),
    el('mark', 'reader-highlight', [text('beta')], { 'data-highlight-id': 'stale' }),
    text(' delta beta gamma.')
  ]);
  const skip = el('div', 'reader-kicker', [text('alpha beta gamma')]);
  const item = el('li', '', [text('gamma delta list')]);
  const pre = el('pre', '', [text('beta gamma code')]);
  const cell = el('td', '', [text('beta gamma cell')]);
  const article = el('div', 'reader-article', [
    paragraph,
    skip,
    el('ul', '', [item]),
    pre,
    el('table', '', [el('tr', '', [cell])])
  ]);

  const articleData = {
    blocks: [
      { blockId: 'b1', text: 'Alpha beta gamma. beta delta beta gamma.' },
      { blockId: 'b2', text: 'gamma delta list' }
    ]
  };
  const highlights = [
    {
      id: 'h-span',
      quote: 'beta gamma.',
      prefix: 'Alpha ',
      suffix: ' delta',
      blockId: 'b1'
    },
    { id: 'h-list', quote: 'gamma delta list', blockId: 'b2' },
    { id: 'h-code', quote: 'beta gamma code' },
    { id: 'h-cell', quote: 'beta gamma cell' },
    { id: 'h-overlap', quote: 'beta gamma. beta', blockId: 'b1' },
    { id: 'h-second', quote: 'beta' }
  ];

  applyReaderHighlights(article, highlights, {
    article: articleData,
    doc: fakeDocument,
    nodeFilter: { SHOW_TEXT: 4 }
  });

  const marks = article.querySelectorAll('mark.reader-highlight');
  assert.equal(
    article.textContent,
    'Alpha beta gamma. beta delta beta gamma.alpha beta gammagamma delta listbeta gamma codebeta gamma cell'
  );
  assert.ok(
    !marks.some((mark) => mark.getAttribute('data-highlight-id') === 'stale'),
    'existing marks are normalized away before re-applying'
  );
  const byId = (id) => marks.filter((mark) => mark.getAttribute('data-highlight-id') === id);
  assert.equal(byId('h-span').map((m) => m.textContent).join(''), 'beta gamma.');
  assert.equal(byId('h-list').map((m) => m.textContent).join(''), 'gamma delta list');
  assert.equal(byId('h-code').map((m) => m.textContent).join(''), 'beta gamma code');
  assert.equal(byId('h-cell').map((m) => m.textContent).join(''), 'beta gamma cell');
  assert.equal(byId('h-overlap').length, 0, 'overlapping highlight must not corrupt ranges');
  // "beta" appears multiple times; stale mark was unwrapped so both occurrences can be highlighted.
  assert.equal(byId('h-second').map((m) => m.textContent).join(''), 'beta');
  assert.ok(
    !skip.querySelectorAll('mark.reader-highlight').length,
    'skipSelector blocks must not receive marks'
  );

  // Re-applying is idempotent (marks normalize first) and still preserves the text.
  applyReaderHighlights(article, highlights, {
    article: articleData,
    doc: fakeDocument,
    nodeFilter: { SHOW_TEXT: 4 }
  });
  assert.equal(
    article.textContent,
    'Alpha beta gamma. beta delta beta gamma.alpha beta gammagamma delta listbeta gamma codebeta gamma cell'
  );
  assert.equal(
    article.querySelectorAll('mark.reader-highlight').length,
    marks.length,
    're-applying must not duplicate marks'
  );

  // Empty highlight list unwraps existing marks.
  applyReaderHighlights(article, [], { doc: fakeDocument, nodeFilter: { SHOW_TEXT: 4 } });
  assert.equal(article.querySelectorAll('mark.reader-highlight').length, 0);
}

// collectReadableText inserts block separators and skips excluded blocks.
{
  const article = el('div', 'reader-article', [
    el('p', '', [text('one')]),
    el('p', '', [text('two')]),
    el('div', 'reader-footer-nav', [text('footer')]),
    el('pre', '', [text('code')])
  ]);
  const { entries, full } = collectReadableText(article, {
    doc: fakeDocument,
    nodeFilter: { SHOW_TEXT: 4 }
  });
  assert.equal(full, 'one\ntwo\ncode');
  assert.equal(entries.length, 3);
  assert.equal(entries[2].blockEl.tagName, 'PRE');
}

assert.deepEqual(buildHighlightBlockTexts({ blocks: [{ blockId: 'a', text: ' one  two ' }, { text: 'x' }] }), new Map([['a', 'one two']]));

console.log('frontend highlight module tests passed');
