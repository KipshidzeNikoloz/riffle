export const READER_FONTS = [
  ['serif', 'Newsreader'],
  ['book', 'Charter'],
  ['sans', 'Inter'],
  ['hyperlegible', 'Atkinson (sys)'],
  ['mono', 'Plex']
];
export const READER_FONT_TITLES = {
  serif: 'Newsreader (bundled)',
  book: 'Charter / Georgia (system)',
  sans: 'Inter Tight (bundled)',
  hyperlegible: 'Atkinson Hyperlegible (system if installed)',
  mono: 'IBM Plex Mono (bundled)'
};
export const READER_FONT_ALIASES = {
  newsreader: 'serif',
  charter: 'book',
  georgia: 'book',
  inter: 'sans',
  'inter-tight': 'sans',
  system: 'sans',
  plex: 'mono',
  atkinson: 'hyperlegible'
};
export const READER_SIZES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'];
export const READER_SIZE_REM = {
  xs: '0.875rem',
  sm: '1rem',
  md: '1.125rem',
  lg: '1.25rem',
  xl: '1.375rem',
  '2xl': '1.5rem',
  '3xl': '1.625rem'
};
export const READER_SIZE_PX = { xs: 14, sm: 16, md: 18, lg: 20, xl: 22, '2xl': 24, '3xl': 26 };
export const READER_LINE_HEIGHTS = ['1.52', '1.72', '1.92'];
export const READER_COLUMN_WIDTHS = ['58ch', '66ch', '76ch'];
export const READER_PAPER_TINTS = [
  ['paper', 'Paper'],
  ['sepia', 'Sepia'],
  ['espresso', 'Espresso']
];
export const READER_FONT_CSS_VARS = {
  serif: 'var(--font-serif)',
  book: 'var(--font-book)',
  sans: 'var(--font-sans)',
  mono: 'var(--font-mono)',
  hyperlegible: 'var(--font-hyperlegible)'
};
export const THEME_COLORS = {
  light: '#F4EEE3',
  dark: '#17130F'
};

const DEFAULT_READER_PREFS = {
  fontFamily: 'serif',
  fontSize: 'md',
  lineHeight: '1.72',
  columnWidth: '66ch',
  paperTint: 'paper',
  showCardMeta: true,
  reduceMotion: false
};

export function normalizeReaderPrefs(raw) {
  const base = { ...DEFAULT_READER_PREFS };
  if (!raw || typeof raw !== 'object') return base;
  const rawFamily = String(raw.fontFamily || '').trim().toLowerCase();
  const fontFamily = READER_FONT_ALIASES[rawFamily] || rawFamily;
  const fontSize = String(raw.fontSize || '').trim();
  const lineHeightText = typeof raw.lineHeight === 'number' || typeof raw.lineHeight === 'string'
    ? String(raw.lineHeight).trim()
    : '';
  const lineHeight = READER_LINE_HEIGHTS.includes(lineHeightText) ? lineHeightText : base.lineHeight;
  const colRaw = String(raw.columnWidth ?? '').trim().toLowerCase();
  const colNum = colRaw.replace(/ch$/, '');
  const columnWidth = READER_COLUMN_WIDTHS.includes(`${colNum}ch`) ? `${colNum}ch` : base.columnWidth;
  const paperRaw = String(raw.paperTint || '').trim().toLowerCase();
  const paperTint = READER_PAPER_TINTS.some(([val]) => val === paperRaw) ? paperRaw : base.paperTint;
  return {
    fontFamily: READER_FONTS.some(([val]) => val === fontFamily) ? fontFamily : base.fontFamily,
    fontSize: READER_SIZES.includes(fontSize) ? fontSize : base.fontSize,
    lineHeight,
    columnWidth,
    paperTint,
    showCardMeta: typeof raw.showCardMeta === 'boolean' ? raw.showCardMeta : base.showCardMeta,
    reduceMotion: typeof raw.reduceMotion === 'boolean' ? raw.reduceMotion : base.reduceMotion
  };
}

export function normalizeTheme(value) {
  return value === 'dark' ? 'dark' : 'light';
}

export function themeColorFor(theme) {
  return THEME_COLORS[normalizeTheme(theme)];
}

export function readerFontCssVar(fontFamily) {
  return READER_FONT_CSS_VARS[fontFamily] || 'var(--font-serif)';
}

export function stepReaderFontSize(current, direction) {
  const idx = Math.max(0, READER_SIZES.indexOf(current));
  const delta = Number(direction) || 0;
  const nextIdx = Math.max(0, Math.min(READER_SIZES.length - 1, idx + delta));
  return nextIdx === idx ? null : READER_SIZES[nextIdx];
}
