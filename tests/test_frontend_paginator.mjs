import assert from 'node:assert/strict';
import {
  paginateArticle,
  getLayoutMetrics,
  readerLayoutKey,
  imageBlockKey
} from '../web/src/engine/paginator.js';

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


function contentSlides(article, options) {
  return paginateArticle(article, options).filter((slide) => slide.kind === 'content');
}

const CARD = { viewportHeight: 620, viewportWidth: 390, contentBudget: 459, contentWidth: 342, fontSize: 'md' };

// Headings never float alone on a slide; consecutive short headings pair with content.
{
  const slides = contentSlides(
    {
      blocks: [
        { type: 'paragraph', text: 'Intro paragraph '.repeat(26) },
        { type: 'heading', text: 'Section heading' },
        { type: 'heading', text: 'tweets' },
        { type: 'paragraph', text: 'Following content that belongs with the heading. '.repeat(8) },
        { type: 'heading', text: 'Next heading' },
        { type: 'paragraph', text: 'More body copy for the next section. '.repeat(9) }
      ]
    },
    CARD
  );
  assert.ok(slides.length >= 2);
  for (const slide of slides) {
    assert.ok(slide.blocks.some((block) => block.type !== 'heading'), 'slide must not be heading-only');
    assert.notEqual(slide.blocks[slide.blocks.length - 1].type, 'heading', 'heading must not trail a slide');
  }
  const tweetsSlide = slides.find((slide) => slide.blocks.some((b) => b.text === 'tweets'));
  assert.ok(tweetsSlide.blocks.some((b) => b.type === 'heading' && b.text === 'Section heading'));
}

// Paragraph after a heading is split to fill the remaining space; only the first
// chunk shares the heading page and continuation chunks are not shrunk.
{
  const longBody =
    'A very long continuation paragraph with plenty of carefully written sentences so it needs multiple slides. '.repeat(18);
  const slides = contentSlides(
    {
      blocks: [
        { type: 'paragraph', text: 'Short opener '.repeat(14) },
        { type: 'heading', text: 'Heading before long body' },
        { type: 'paragraph', text: longBody }
      ]
    },
    CARD
  );
  const headingSlideIndex = slides.findIndex((slide) =>
    slide.blocks.some((b) => b.type === 'heading')
  );
  assert.ok(headingSlideIndex >= 0);
  const headingSlide = slides[headingSlideIndex];
  assert.ok(headingSlide.blocks.some((b) => b.type === 'paragraph' && b.text.length > 80));
  const following = slides[headingSlideIndex + 1];
  assert.ok(following, 'long paragraph continues on the next slide');
  assert.equal(following.blocks.some((b) => b.type === 'heading'), false);
  const followingChars = following.blocks.reduce((n, b) => n + String(b.text || '').length, 0);
  assert.ok(followingChars > 350, 'continuation chunk should use full page budget');
  const joined = slides
    .flatMap((slide) => slide.blocks)
    .filter((b) => b.type === 'paragraph' && !(b.text || '').startsWith('Short opener'))
    .map((b) => b.text)
    .join(' ')
    .replace(/\s+/g, '');
  assert.equal(joined, longBody.replace(/\s+/g, ''));
}

// Global rebalance merges over-split pages and avoids sparse single-paragraph slides.
{
  const p1 = { type: 'paragraph', text: 'Alpha beta gamma delta epsilon. '.repeat(10) };
  const p2 = { type: 'paragraph', text: 'Zeta eta theta iota kappa. '.repeat(8) };
  const slides = contentSlides({ blocks: [p1, p2] }, CARD);
  assert.equal(slides.length, 1, 'two pages that fit in the budget merge');

  const many = Array.from({ length: 7 }, (_, i) => ({
    type: 'paragraph',
    text: `Paragraph ${i + 1} with enough words to take up space on the page for balancing checks. `.repeat(4)
  }));
  const balanced = contentSlides({ blocks: many }, CARD);
  assert.ok(balanced.length >= 2);
  for (const slide of balanced.slice(0, -1)) {
    const paragraphs = slide.blocks.filter((b) => b.type === 'paragraph');
    assert.ok(paragraphs.length >= 2 || paragraphs[0].text.length > 250, 'no sparse one-paragraph slide');
  }
}

// Ordered lists keep their numbering when split; no fabricated extra list items.
{
  const items = Array.from({ length: 12 }, (_, i) => `Numbered entry ${i + 1} with a reasonably long sentence inside it.`);
  const listSlides = contentSlides(
    { blocks: [{ type: 'list', ordered: true, items }] },
    { ...CARD, contentBudget: 300 }
  );
  assert.ok(listSlides.length > 1);
  let expected = 1;
  let count = 0;
  for (const slide of listSlides) {
    for (const block of slide.blocks) {
      assert.equal(block.start, expected);
      assert.ok(block.items.every((item) => item.startsWith('Numbered entry ')));
      expected += block.items.length;
      count += block.items.length;
    }
  }
  assert.equal(count, items.length);
}

// Font family, line height, column width and CJK width change layout metrics and cache keys.
{
  const base = readerLayoutKey(CARD);
  const mono = readerLayoutKey({ ...CARD, fontFamily: 'mono' });
  const tall = readerLayoutKey({ ...CARD, lineHeight: '1.92' });
  const narrow = readerLayoutKey({ ...CARD, columnWidth: '58ch' });
  assert.notEqual(base, mono);
  assert.notEqual(base, tall);
  assert.notEqual(base, narrow);
  const serifMetrics = getLayoutMetrics({ ...CARD, fontFamily: 'serif', contentWidth: 320 });
  const monoMetrics = getLayoutMetrics({ ...CARD, fontFamily: 'mono', contentWidth: 320 });
  assert.ok(monoMetrics.charsPerLine < serifMetrics.charsPerLine);
  assert.ok(
    getLayoutMetrics({ ...CARD, fontSize: '3xl' }).sizePx >
      getLayoutMetrics({ ...CARD, fontSize: 'xs' }).sizePx
  );

  const latinText = 'Quiet reading on the open web with measured type and calm pages. '.repeat(16);
  const cjkText = '静かな読書と丁寧な文章組版のための長い段落です。'.repeat(28);
  const latinSlides = contentSlides({ blocks: [{ type: 'paragraph', text: latinText }] }, CARD);
  const cjkSlides = contentSlides({ blocks: [{ type: 'paragraph', text: cjkText }] }, CARD);
  assert.ok(cjkSlides.length > latinSlides.length, 'wide CJK glyphs consume more lines');

  const compact = contentSlides({ blocks: [{ type: 'paragraph', text: latinText }] }, { ...CARD, lineHeight: '1.52' });
  const relaxed = contentSlides({ blocks: [{ type: 'paragraph', text: latinText }] }, { ...CARD, lineHeight: '1.92' });
  assert.ok(relaxed.length >= compact.length);
}

// Hero excerpted blocks are skipped so Slide 1 does not repeat the cover verbatim.
{
  const p1 = { type: 'paragraph', text: 'Opening block already shown in the hero excerpt for readers.' };
  const p2 = { type: 'paragraph', text: 'Second preview block that is also shown in the hero excerpt.' };
  const p3 = { type: 'paragraph', text: 'Actual carousel content that follows the hero preview.' };
  const slides = contentSlides({ blocks: [p1, p2, p3] }, { ...CARD, skipBlockIndexes: [0, 1] });
  const allText = slides.flatMap((slide) => slide.blocks).map((b) => b.text).join(' ');
  assert.ok(allText.includes('Actual carousel content'));
  assert.ok(!allText.includes('Opening block'));
  assert.ok(!allText.includes('Second preview block'));
}

// Failed image blocks are excluded and pagination reflows without a blank slide.
{
  const imageA = { type: 'image', id: 'img-a', url: 'https://example.org/a.jpg' };
  const imageB = { type: 'image', id: 'img-b', url: 'https://example.org/b.jpg' };
  const slides = contentSlides(
    {
      blocks: [
        { type: 'heading', text: 'Photo section' },
        imageA,
        imageB,
        { type: 'paragraph', text: 'Caption-adjacent text that remains readable after failures. '.repeat(6) }
      ]
    },
    { ...CARD, failedImageKeys: [imageBlockKey(imageA)] }
  );
  assert.ok(slides.length >= 1);
  for (const slide of slides) {
    assert.ok(slide.blocks.length > 0);
    assert.equal(slide.blocks.some((b) => b.id === 'img-a'), false);
  }
  const withHeading = slides.find((slide) => slide.blocks.some((b) => b.type === 'heading'));
  assert.ok(withHeading.blocks.some((b) => b.type === 'paragraph' || b.type === 'image'));
}


// Punctuation-only and single-word fragment slides are merged/dropped, never emitted.
{
  const countWords = (text) => {
    if (!/\p{L}/u.test(text)) return 0;
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text))
      .filter((part) => part.isWordLike).length;
  };
  const assertNoOrphanSlides = (slides, label) => {
    for (const slide of slides.filter((s) => s.kind === 'content')) {
      assert.ok(Array.isArray(slide.blocks) && slide.blocks.length > 0, `${label}: blank slide`);
      if (slide.blocks.some((b) => !['heading', 'paragraph', 'blockquote'].includes(b.type))) continue;
      const text = slide.blocks.map((b) => String(b.text || '')).join(' ').trim();
      assert.ok(countWords(text) >= 2, `${label}: orphan slide ${JSON.stringify(text)}`);
    }
  };

  for (const fragment of ['!', 'UTC).', 'menu.']) {
    const slides = contentSlides(
      {
        blocks: [
          {
            type: 'paragraph',
            text: 'A full paragraph with enough sentences to fill the first slide of the article. '.repeat(16)
          },
          { type: 'paragraph', text: fragment }
        ]
      },
      CARD
    );
    assertNoOrphanSlides(slides, `fragment ${fragment}`);
    const allText = slides.flatMap((slide) => slide.blocks).map((b) => b.text || '').join(' ');
    assert.ok(allText.includes(fragment), `fragment ${fragment} should not be dropped when adjacent content exists`);
  }

  const fixtureSlides = contentSlides(
    {
      blocks: [
        {
          type: 'paragraph',
          text:
            'Here’s an eye-opening snippet from an essay about the expansion of the universe and the cold glow of the Big Bang. '.repeat(20)
        },
        { type: 'blockquote', text: 'The light from that long-burned-out fire has been traveling to us all this time. '.repeat(24) },
        { type: 'paragraph', text: '!' },
        { type: 'paragraph', text: 'UTC).' },
        { type: 'paragraph', text: 'menu.' },
        { type: 'paragraph', text: 'A closing paragraph with enough words to remain meaningful on its own.' }
      ]
    },
    CARD
  );
  assert.ok(fixtureSlides.length >= 2);
  assertNoOrphanSlides(fixtureSlides, 'fixture');

  // Precomputed content slides with an orphan fragment also merge.
  const precomputed = paginateArticle({
    slides: [
      { index: 1, kind: 'content', blocks: [{ type: 'paragraph', text: 'A real paragraph with several words.' }] },
      { index: 2, kind: 'content', blocks: [{ type: 'paragraph', text: '!' }] },
      { index: 3, kind: 'content', blocks: [{ type: 'paragraph', text: 'menu.' }] }
    ]
  });
  assert.equal(precomputed.filter((s) => s.kind === 'content').length, 1);
  assertNoOrphanSlides(precomputed, 'precomputed');

  // A lone punctuation-only article produces no content slide rather than a blank one.
  const lone = contentSlides({ blocks: [{ type: 'paragraph', text: '!' }] }, CARD);
  assert.equal(lone.length, 0);
}

// Oversized >250-word text blocks split into multiple slides even when height would fit.
{
  const sentences = Array.from(
    { length: 60 },
    (_, i) => `Sentence ${i} has several gentle words here.`
  ).join(' ');
  const words = (block) => {
    const text = block?.text || '';
    if (!/\p{L}/u.test(text)) return 0;
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text))
      .filter((part) => part.isWordLike).length;
  };
  const slides = contentSlides(
    { blocks: [{ type: 'paragraph', text: sentences }] },
    { viewportHeight: 900, viewportWidth: 800, contentBudget: 5000, contentWidth: 700, fontSize: 'xs' }
  );
  assert.ok(slides.length >= 2, 'long block should split by word chunk limit');
  for (const slide of slides) {
    for (const block of slide.blocks) {
      assert.ok(words(block) <= 250, `slide block should stay <=250 words, got ${words(block)}`);
    }
  }
  assert.equal(
    slides.flatMap((slide) => slide.blocks).map((b) => b.text).join(' ').replace(/\s+/g, ' ').trim(),
    sentences.replace(/\s+/g, ' ').trim(),
    'word-cap split preserves every sentence'
  );
}

// Oversized ordered list items split while repeating the original item number.
{
  const longItem = Array.from(
    { length: 42 },
    (_, i) => `Point ${i + 1} has a few carefully chosen words.`
  ).join(' ');
  const slides = contentSlides(
    { blocks: [{ type: 'list', ordered: true, start: 4, items: [longItem, 'Short follow-up item.'] }] },
    { viewportHeight: 900, viewportWidth: 800, contentBudget: 5000, contentWidth: 700, fontSize: 'xs' }
  );
  assert.ok(slides.length >= 2, 'oversized list should split across slides');
  assert.equal(slides[0].blocks[0].start, 4);
  const continuation = slides.find((slide) =>
    slide.blocks.some((block) => (block.items || []).some((item) => item.includes('Short follow-up')))
  );
  assert.ok(continuation, 'remaining original items stay in order');
  assert.equal(continuation.blocks[0].start, 4, 'continuation of split item 4 keeps number 4');
  const combined = slides
    .flatMap((slide) => slide.blocks)
    .flatMap((block) => block.items || [])
    .join(' ')
    .replace(/\s+/g, '');
  assert.equal(
    combined,
    [longItem, 'Short follow-up item.'].join(' ').replace(/\s+/g, ''),
    'no list item text is lost or duplicated'
  );
}

// Tall multi-item lists split instead of staying crammed on one slide.
{
  const items = ['about', 'education', 'market'].map(
    (topic) => `A ${topic} item. ` + `${topic} work sentence. `.repeat(11)
  );
  const slides = contentSlides({ blocks: [{ type: 'list', items }] }, CARD);
  assert.ok(slides.length >= 2, 'tall multi-item list should not stay as one crammed slide');
  const merged = slides.flatMap((slide) => slide.blocks).flatMap((block) => block.items || []);
  assert.equal(merged.join(' '), items.join(' '));
}

// Sparse <30-word prose slides absorb part of the next splittable block.
{
  const listItems = Array.from(
    { length: 20 },
    (_, i) => `Ingredient note ${i + 1} with a useful explanatory sentence for the recipe.`
  );
  const slides = contentSlides(
    {
      blocks: [
        { type: 'heading', text: 'Recipe' },
        { type: 'paragraph', text: 'Short intro ten words here.' },
        { type: 'list', items: listItems }
      ]
    },
    CARD
  );
  const firstWords = slides[0].blocks
    .filter((block) => block.type !== 'list')
    .map((block) => block.text)
    .concat(slides[0].blocks.flatMap((block) => block.items || []))
    .join(' ')
    .split(/\s+/)
    .filter(Boolean).length;
  assert.ok(firstWords >= 30, `sparse first slide should absorb list content, got ${firstWords} words`);
  const allItems = slides.flatMap((slide) => slide.blocks).flatMap((block) => block.items || []);
  assert.equal(allItems.length, listItems.length);
  assert.ok(slides.every((slide) => slide.blocks.length > 0));
}

// Hero prefix remainders keep the unshown tail of a trimmed leading block.
{
  const slides = contentSlides(
    {
      blocks: [
        { type: 'paragraph', text: 'Hero prefix words here. Remaining unique tail sentence here.' },
        { type: 'paragraph', text: 'Fully skipped hero paragraph.' },
        { type: 'paragraph', text: 'Later carousel content remains.' }
      ]
    },
    {
      ...CARD,
      skipBlockIndexes: [1],
      leadingBlockRemainders: { 0: 'Remaining unique tail sentence here.' }
    }
  );
  const allText = slides.flatMap((slide) => slide.blocks).map((b) => b.text).join(' ');
  assert.ok(allText.includes('Remaining unique tail sentence here.'));
  assert.ok(!allText.includes('Hero prefix words here.'));
  assert.ok(!allText.includes('Fully skipped hero paragraph.'));
  assert.ok(allText.includes('Later carousel content remains.'));
}

// Failed images still reflow with leading remainders and no blank slide.
{
  const image = { type: 'image', id: 'hero-img', url: 'https://example.org/hero.jpg' };
  const slides = contentSlides(
    {
      blocks: [
        { type: 'paragraph', text: 'Hero prefix words. Tail of opening block stays.' },
        image,
        { type: 'paragraph', text: 'Following paragraph after failed image.'.repeat(2) }
      ]
    },
    {
      ...CARD,
      leadingBlockRemainders: { 0: 'Tail of opening block stays.' },
      failedImageKeys: [imageBlockKey(image)]
    }
  );
  assert.ok(slides.length >= 1);
  assert.ok(slides.every((slide) => slide.blocks.length > 0));
  const allText = slides.flatMap((slide) => slide.blocks).map((b) => b.text || '').join(' ');
  assert.ok(allText.includes('Tail of opening block stays.'));
  assert.ok(allText.includes('Following paragraph'));
}

console.log('frontend paginator tests passed');
