import assert from 'node:assert/strict';
import { paginateArticle } from '../web/src/engine/paginator.js';

const LONE_SURROGATE_RE =
  /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

function assertNoLoneSurrogates(text) {
  assert.equal(LONE_SURROGATE_RE.test(text), false, `lone surrogate in ${JSON.stringify(text)}`);
}

function contentBlocks(article, options) {
  return paginateArticle(article, options)
    .filter((slide) => slide.kind === 'content')
    .flatMap((slide) => slide.blocks || []);
}

const FAMILY = '👨‍👩‍👧‍👦';
const compact = (text) => String(text).replace(/\s+/g, '');

// Long paragraphs with ZWJ emoji stay grapheme-safe.
{
  const text = `Family ${FAMILY} time with a long paragraph that should wrap across several slides. `.repeat(24).trim();
  const blocks = contentBlocks(
    { blocks: [{ type: 'paragraph', text }] },
    { viewportHeight: 420, viewportWidth: 320, fontSize: 'lg' }
  );
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    assertNoLoneSurrogates(block.text);
    assert.equal(block.text.startsWith('\u200d'), false);
    assert.equal(block.text.endsWith('\u200d'), false);
    const families = block.text.split(FAMILY).length - 1;
    assert.equal(families, (block.text.match(/👨/g) || []).length);
  }
  assert.equal(compact(blocks.map((b) => b.text).join('')), compact(text));
}

// Oversized single sentences keep their tail exactly once when sliced.
{
  const sentence =
    'Ever since then, almost four years ago, we have tried tackling procurement and poor design separately, ' +
    'having some successes on the latter while nothing has gotten better and much has gotten worse on the former.';
  const text = `${sentence} ${sentence} ${sentence}`;
  const blocks = contentBlocks(
    { blocks: [{ type: 'paragraph', text }] },
    { viewportHeight: 420, viewportWidth: 320, fontSize: 'md' }
  );
  assert.ok(blocks.length > 1);
  const joined = blocks.map((b) => b.text).join(' ');
  assert.equal(joined.split('former.').length - 1, 3);
  assert.equal(compact(joined), compact(text));
}

// Long code lines do not slice surrogate pairs or grapheme clusters.
{
  const code = `const family = "${FAMILY.repeat(70)}";`;
  const blocks = contentBlocks(
    { blocks: [{ type: 'code', language: 'js', code }] },
    { viewportHeight: 360, viewportWidth: 320, fontSize: 'lg' }
  );
  assert.ok(blocks.length > 1);
  const joined = blocks.map((b) => b.code).join('');
  assertNoLoneSurrogates(joined);
  assert.equal(joined.split(FAMILY).length - 1, code.split(FAMILY).length - 1);
}

// Split ordered lists carry continuous start offsets for each chunk.
{
  const items = Array.from(
    { length: 18 },
    (_, i) => `Item ${i + 1}: a fairly long ordered list entry with enough words to wrap across lines.`
  );
  const blocks = contentBlocks(
    { blocks: [{ type: 'list', ordered: true, items }] },
    { viewportHeight: 420, viewportWidth: 360, fontSize: 'md' }
  );
  assert.ok(blocks.length > 1);
  let expectedStart = 1;
  for (const block of blocks) {
    assert.equal(block.start, expectedStart);
    expectedStart += block.items.length;
  }
  const withOffset = contentBlocks(
    { blocks: [{ type: 'list', ordered: true, start: 5, items }] },
    { viewportHeight: 420, viewportWidth: 360, fontSize: 'md' }
  );
  assert.equal(withOffset[0].start, 5);
  assert.equal(withOffset[1].start, 5 + withOffset[0].items.length);
}

// Abbreviations like "Dr." are not treated as sentence endings by the paginator.
{
  const text = Array.from(
    { length: 20 },
    (_, i) => `Dr. Smith wrote about careful reading example ${i + 1} for the archive today.`
  ).join(' ');
  const blocks = contentBlocks(
    { blocks: [{ type: 'paragraph', text }] },
    { viewportHeight: 400, viewportWidth: 340, fontSize: 'md' }
  );
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    assert.equal(/Dr\.$/.test(block.text), false);
  }
  assert.equal(compact(blocks.map((b) => b.text).join('')), compact(text));
}

// A heading followed by an oversized image keeps them together via a compact image height.
{
  const blocks = contentBlocks(
    {
      blocks: [
        { type: 'heading', text: 'Heading before image' },
        { type: 'image', url: 'https://example.org/pic.png', caption: 'A caption' }
      ]
    },
    { viewportHeight: 300, viewportWidth: 320, fontSize: 'md' }
  );
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[1].type, 'image');
  assert.ok(blocks[1].compactHeight > 0 && blocks[1].compactHeight <= 220);
}

// Precomputed slides without an outtro still receive one.
{
  const slides = paginateArticle({
    slides: [{ index: 1, kind: 'content', blocks: [{ type: 'paragraph', text: 'Hi there.' }] }]
  });
  assert.equal(slides[slides.length - 1].kind, 'outtro');
  const already = paginateArticle({
    slides: [
      { index: 1, kind: 'content', blocks: [{ type: 'paragraph', text: 'Hi there.' }] },
      { index: 2, kind: 'outtro', blocks: [] }
    ]
  });
  assert.equal(already.filter((s) => s.kind === 'outtro').length, 1);
}

console.log('frontend paginator tests passed');
