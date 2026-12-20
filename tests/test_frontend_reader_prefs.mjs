import assert from 'node:assert/strict';
import {
  READER_FONTS,
  READER_SIZES,
  READER_SIZE_REM,
  READER_SIZE_PX,
  READER_LINE_HEIGHTS,
  READER_COLUMN_WIDTHS,
  READER_PAPER_TINTS,
  READER_FONT_CSS_VARS,
  THEME_COLORS,
  normalizeReaderPrefs,
  normalizeTheme,
  themeColorFor,
  readerFontCssVar,
  stepReaderFontSize
} from '../web/src/engine/reader-prefs.js';

assert.deepEqual(normalizeReaderPrefs(null), {
  fontFamily: 'serif',
  fontSize: 'md',
  lineHeight: '1.72',
  columnWidth: '66ch',
  paperTint: 'paper',
  showCardMeta: true,
  reduceMotion: false
});

assert.deepEqual(
  normalizeReaderPrefs({
    fontFamily: 'Georgia',
    fontSize: '2xl',
    lineHeight: 1.92,
    columnWidth: '58',
    paperTint: 'SEPIA',
    showCardMeta: false,
    reduceMotion: true
  }),
  {
    fontFamily: 'book',
    fontSize: '2xl',
    lineHeight: '1.92',
    columnWidth: '58ch',
    paperTint: 'sepia',
    showCardMeta: false,
    reduceMotion: true
  }
);

assert.equal(normalizeReaderPrefs({ fontFamily: 'atkinson' }).fontFamily, 'hyperlegible');
assert.deepEqual(normalizeReaderPrefs({ fontFamily: 'unknown', fontSize: 'huge', lineHeight: '9' }), normalizeReaderPrefs(null));

assert.equal(normalizeTheme('dark'), 'dark');
assert.equal(normalizeTheme('anything'), 'light');
assert.equal(themeColorFor('dark'), THEME_COLORS.dark);
assert.equal(themeColorFor('light'), THEME_COLORS.light);
assert.equal(readerFontCssVar('mono'), READER_FONT_CSS_VARS.mono);
assert.equal(readerFontCssVar('missing'), 'var(--font-serif)');

assert.equal(stepReaderFontSize('md', -1), 'sm');
assert.equal(stepReaderFontSize('md', 1), 'lg');
assert.equal(stepReaderFontSize('xs', -1), null);
assert.equal(stepReaderFontSize('3xl', 1), null);
assert.equal(stepReaderFontSize('md', 0), null);
assert.equal(stepReaderFontSize('md', '1'), 'lg');

assert.ok(READER_FONTS.some(([value]) => value === 'serif'));
assert.equal(READER_SIZES.length, 7);
assert.equal(READER_SIZE_REM.md, '1.125rem');
assert.equal(READER_SIZE_PX.md, 18);
assert.ok(READER_LINE_HEIGHTS.includes('1.72'));
assert.ok(READER_COLUMN_WIDTHS.includes('66ch'));
assert.ok(READER_PAPER_TINTS.some(([value]) => value === 'paper'));

console.log('frontend reader prefs module tests passed');
