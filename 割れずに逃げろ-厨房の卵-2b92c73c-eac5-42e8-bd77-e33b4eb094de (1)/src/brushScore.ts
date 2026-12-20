// Authentic Japanese shodo (習字の筆) brush-calligraphy SVG glyphs.
// Each glyph is a filled variable-width calligraphic silhouette (height 80)
// with angled brush entry (nyuhitsu), thick-to-thin stroke pressure, and tapered sweeps (harai).

interface BrushGlyph {
  d: string;
  advance: number;
}

const BRUSH_GLYPHS: Record<string, BrushGlyph> = {
  '0': {
    advance: 54,
    d:
      'M36 9 C22 10 11 22 9 40 C7 58 16 71 31 72 C46 73 56 59 56 41 C56 23 47 10 36 9 Z ' +
      'M34 18 C42 19 46 28 45 41 C44 54 38 63 30 63 C22 62 18 53 19 40 C20 27 26 17 34 18 Z',
  },
  '1': {
    advance: 48,
    d:
      'M20 23 C26 19 32 14 37 8 C40 7 44 10 43 15 C40 31 39 49 41 64 C42 68 45 70 43 72 ' +
      'C39 74 31 73 29 69 C28 65 30 56 30 44 C30 33 30 25 29 22 C26 24 22 27 19 26 C17 25 18 24 20 23 Z',
  },
  '2': {
    advance: 54,
    d:
      'M16 25 C17 16 26 9 37 9 C48 9 55 16 54 26 C53 36 45 44 33 54 C28 58 24 61 23 62 ' +
      'C32 61 43 60 51 59 C55 59 57 63 55 67 C53 70 47 71 36 71 C24 71 15 72 12 69 ' +
      'C9 66 11 61 16 56 C27 46 41 35 42 25 C43 19 39 16 33 17 C27 17 22 21 19 27 C17 29 15 28 16 25 Z',
  },
  '3': {
    advance: 54,
    d:
      'M18 20 C21 13 29 9 39 9 C49 9 55 15 54 23 C53 30 47 35 40 38 C49 40 56 46 55 56 ' +
      'C54 66 44 73 30 73 C21 73 14 69 12 64 C11 60 15 58 19 60 C23 63 27 65 33 64 ' +
      'C40 63 44 59 44 53 C44 47 38 43 29 43 C26 43 24 41 25 38 C26 36 29 35 33 34 ' +
      'C39 32 43 28 43 23 C43 18 39 16 34 16 C28 16 24 19 21 23 C19 25 16 23 18 20 Z',
  },
  '4': {
    advance: 54,
    d:
      'M39 9 C42 8 46 11 45 16 C44 26 44 37 44 45 C48 45 52 44 55 44 C58 44 59 49 56 52 ' +
      'C53 54 48 54 44 54 C44 60 44 65 45 69 C45 72 41 74 37 73 C33 72 33 68 34 62 ' +
      'C34 59 34 56 34 54 C24 54 15 55 10 54 C7 53 6 48 9 44 C17 33 28 19 36 10 Z ' +
      'M34 45 C34 38 34 29 35 23 C29 30 22 38 17 45 Z',
  },
  '5': {
    advance: 54,
    d:
      'M20 12 C28 11 41 10 49 9 C53 9 55 13 53 16 C51 19 45 19 37 20 C31 20 27 20 25 21 ' +
      'C24 25 23 30 22 34 C26 32 31 31 36 31 C48 31 56 39 55 51 C54 64 44 73 29 73 ' +
      'C20 73 13 69 11 63 C10 59 14 57 18 59 C22 62 26 64 32 63 C40 62 44 57 44 50 ' +
      'C44 42 39 38 31 39 C26 39 22 41 19 44 C16 46 13 44 13 40 C14 31 16 21 17 15 C17 13 18 12 20 12 Z',
  },
  '6': {
    advance: 54,
    d:
      'M43 9 C47 9 49 13 46 16 C37 21 28 29 24 39 C28 36 33 35 38 35 C49 36 56 44 55 55 ' +
      'C54 66 45 73 33 73 C19 73 11 63 11 47 C11 29 24 14 43 9 Z ' +
      'M33 43 C26 43 21 48 21 55 C21 61 26 65 33 65 C40 65 45 60 45 54 C45 47 40 43 33 43 Z',
  },
  '7': {
    advance: 54,
    d:
      'M13 15 C14 11 18 10 25 10 C35 10 46 9 52 9 C56 9 58 13 55 18 C46 31 36 50 32 68 ' +
      'C31 72 27 74 23 72 C20 71 20 67 22 61 C26 46 34 31 43 19 C34 19 24 20 18 21 C14 21 12 18 13 15 Z',
  },
  '8': {
    advance: 54,
    d:
      'M33 9 C45 9 52 15 51 24 C51 30 46 35 41 38 C49 42 55 48 54 57 C53 67 44 73 32 73 ' +
      'C19 73 11 66 11 56 C11 48 16 42 23 39 C17 35 14 30 14 23 C15 15 22 9 33 9 Z ' +
      'M33 17 C27 17 24 20 24 25 C24 29 28 33 33 34 C38 32 41 29 41 24 C41 20 38 17 33 17 Z ' +
      'M32 43 C25 45 21 49 21 55 C21 61 26 65 32 65 C39 65 44 61 44 55 C44 49 39 45 32 43 Z',
  },
  '9': {
    advance: 54,
    d:
      'M33 9 C46 9 55 19 55 36 C55 55 42 69 24 73 C20 74 17 70 20 67 C29 62 37 54 41 44 ' +
      'C37 47 32 48 27 48 C17 47 10 39 11 28 C12 17 21 9 33 9 Z ' +
      'M32 17 C25 17 21 22 21 28 C21 35 25 39 32 39 C39 39 43 34 43 28 C43 21 39 17 32 17 Z',
  },
  'L': {
    advance: 48,
    d:
      'M16 12 C20 10 26 11 26 16 C25 31 24 47 25 60 C32 60 42 59 50 58 C54 58 56 62 54 66 ' +
      'C52 69 44 70 33 70 C22 70 15 71 13 68 C11 65 13 55 14 39 C14 27 14 18 14 14 C14 13 15 12 16 12 Z',
  },
  'v': {
    advance: 44,
    d:
      'M8 31 C11 29 17 31 19 37 C22 46 25 54 27 59 C30 52 34 43 37 33 C39 29 44 29 46 33 ' +
      'C47 37 43 46 37 57 C33 65 29 72 25 72 C21 72 17 65 13 54 C9 44 6 36 6 33 C6 32 7 31 8 31 Z',
  },
  'm': {
    advance: 64,
    d:
      'M8 33 C11 31 16 32 16 37 C17 38 17 40 17 41 C20 35 25 31 31 31 C36 31 40 34 41 39 ' +
      'C45 34 50 31 55 31 C62 31 66 37 66 47 C66 55 65 62 65 67 C65 71 60 73 57 71 ' +
      'C55 69 56 61 56 50 C56 43 54 40 50 40 C46 40 43 44 42 51 C42 58 42 63 42 67 ' +
      'C42 71 37 73 34 71 C32 69 33 61 33 50 C33 43 31 40 27 40 C23 40 19 45 18 52 ' +
      'C18 59 18 64 18 68 C18 71 13 73 10 71 C8 69 9 59 9 47 C9 40 7 35 8 33 Z',
  },
  's': {
    advance: 44,
    d:
      'M39 32 C43 34 43 39 39 40 C34 39 29 38 24 39 C20 40 18 42 19 44 C20 46 25 47 31 48 ' +
      'C40 50 45 54 45 60 C44 68 37 73 25 73 C18 73 12 70 10 66 C9 62 13 60 17 62 ' +
      'C20 64 24 65 28 65 C33 64 36 62 35 59 C35 56 30 55 24 54 C15 52 10 48 10 42 ' +
      'C11 35 18 30 28 30 C33 30 37 31 39 32 Z',
  },
  '.': {
    advance: 22,
    d: 'M12 58 C17 58 20 61 19 66 C19 71 15 73 11 72 C7 71 5 67 6 63 C7 60 9 58 12 58 Z',
  },
  '+': {
    advance: 46,
    d:
      'M24 22 C28 21 31 24 31 29 C30 34 30 38 30 41 C35 41 40 40 44 40 C48 40 49 45 46 48 ' +
      'C43 50 37 49 30 49 C30 55 30 60 31 64 C31 68 27 70 23 68 C20 67 21 61 21 50 ' +
      'C16 50 10 51 7 49 C4 47 5 42 9 41 C13 41 17 41 21 41 C21 35 21 29 21 26 C21 24 22 22 24 22 Z',
  },
};

/**
 * Renders numeric/short HUD values as crisp Japanese calligraphy brush-stroke SVG glyphs
 * with zero external font dependency. References the shared #shodo-ink filter in index.html.
 */
export function renderBrushText(
  container: HTMLElement,
  text: string,
  svgClass = 'brush-score-svg',
): void {
  if (container.dataset.brushStr === text) return;
  container.dataset.brushStr = text;
  container.setAttribute('aria-label', text);

  let xOff = 4;
  let paths = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const glyph = BRUSH_GLYPHS[ch];
    if (!glyph) continue;
    const tilt = ((i % 2 === 0 ? -1 : 1) * 1.3).toFixed(1);
    const cx = (glyph.advance * 0.55).toFixed(1);
    paths += `<g transform="translate(${xOff}, 0) rotate(${tilt} ${cx} 40)"><path d="${glyph.d}" fill="currentColor" fill-rule="evenodd"/></g>`;
    xOff += glyph.advance;
  }

  const totalW = Math.max(48, xOff + 8);
  container.innerHTML =
    `<svg class="${svgClass}" viewBox="0 0 ${totalW} 80" preserveAspectRatio="xMidYMid meet" aria-hidden="true">` +
    `<g>${paths}</g></svg>`;
}

/**
 * Renders an integer score as crisp Japanese calligraphy brush-stroke SVG glyphs.
 */
export function renderBrushScore(container: HTMLElement, value: number): void {
  renderBrushText(container, String(Math.max(0, Math.floor(value))), 'brush-score-svg');
}
