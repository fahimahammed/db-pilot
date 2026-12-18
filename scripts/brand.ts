/**
 * Draws every version of the dbpilot logo from one geometry, so they always match.
 *
 *   node scripts/brand.ts          SVG files for the console and docs/brand
 *   node scripts/brand.ts --png    also PNG files in docs/brand (needs: pnpm browser:install)
 *
 * The mark is a database of three disks, with the "p" of pilot cut into it and a compass needle
 * in the p. The wordmark is drawn from circles and stems, so it needs no font.
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LIME = '#9bf23b';
const GREEN = '#1fb85a';
/** "pilot" on a light background: the brand green, dark enough to read on white. */
const DEEP = '#348011';
const INK = '#141415';
const WHITE = '#ffffff';

interface Look {
  /** The p of the mark and "db" of the wordmark. */
  ink: string;
  /** "pilot". */
  accent: string;
}
const ON_DARK: Look = { ink: WHITE, accent: LIME };
const ON_LIGHT: Look = { ink: INK, accent: DEEP };

/** Each file gets its own ids, so two logos on one page never share a gradient. */
function defs(id: string): string {
  return `<defs>
  <linearGradient id="${id}-db" x1="0" y1="0" x2="1" y2="0.35">
    <stop offset="0" stop-color="${LIME}"/><stop offset="1" stop-color="${GREEN}"/>
  </linearGradient>
  <mask id="${id}-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="112" height="100">
    <rect width="112" height="100" fill="#fff"/>
    <circle cx="80" cy="52" r="30.5" fill="#000"/>
    <rect x="49.5" y="48" width="19" height="52" fill="#000"/>
  </mask>
</defs>`;
}

/** The mark, 112 by 100. */
function mark(id: string, { ink }: Look): string {
  const disk = (top: number, edge: 0 | 1) =>
    `M0 ${top}A38 11 0 0 ${edge} 76 ${top}V${top + 12}A38 11 0 0 1 0 ${top + 12}Z`;
  return `<g mask="url(#${id}-cut)" fill="url(#${id}-db)">
  <path d="M0 17A38 11 0 0 1 76 17V27A38 11 0 0 1 0 27Z"/>
  <path d="${disk(32, 0)}"/>
  <path d="${disk(49, 0)}"/>
</g>
<circle cx="80" cy="52" r="21" fill="none" stroke="${ink}" stroke-width="11"/>
<rect x="53.5" y="52" width="11" height="44" rx="2" fill="${ink}"/>
<path d="M89.2 42.8L76.8 48.8L70.8 61.2Z" fill="${LIME}"/>
<path d="M89.2 42.8L83.2 55.2L70.8 61.2Z" fill="${GREEN}"/>`;
}

/** "dbpilot", from x = 128. Baseline 75, x-height 48, stroke 14. */
function wordmark({ ink, accent }: Look): string {
  const stroke = (color: string, d: string) =>
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="14"/>`;
  const bowl = (color: string, x: number) =>
    `<circle cx="${x + 24}" cy="51" r="17" fill="none" stroke="${color}" stroke-width="14"/>`;
  const d = 128;
  const b = d + 58;
  const p = b + 58;
  const i = p + 58;
  const l = i + 24;
  const o = l + 24;
  const t = o + 58;
  return [
    bowl(ink, d), stroke(ink, `M${d + 41} 11V75`),
    bowl(ink, b), stroke(ink, `M${b + 7} 11V75`),
    bowl(accent, p), stroke(accent, `M${p + 7} 27V93`),
    stroke(accent, `M${i + 7} 27V75`), `<circle cx="${i + 7}" cy="15" r="7" fill="${accent}"/>`,
    stroke(accent, `M${l + 7} 11V75`),
    bowl(accent, o),
    stroke(accent, `M${t + 7} 15V60Q${t + 7} 68 ${t + 15} 68H${t + 30}M${t - 4} 34H${t + 28}`),
  ].join('\n');
}

const svg = (width: number, height: number, body: string, title: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}">
<title>${title}</title>
${body}
</svg>
`;

const files: Record<string, string> = {
  'mark-on-dark.svg': svg(112, 100, `${defs('m')}\n${mark('m', ON_DARK)}`, 'dbpilot'),
  'mark-on-light.svg': svg(112, 100, `${defs('m')}\n${mark('m', ON_LIGHT)}`, 'dbpilot'),
  'logo-on-dark.svg': svg(440, 100, `${defs('l')}\n${mark('l', ON_DARK)}\n${wordmark(ON_DARK)}`, 'dbpilot'),
  'logo-on-light.svg': svg(440, 100, `${defs('l')}\n${mark('l', ON_LIGHT)}\n${wordmark(ON_LIGHT)}`, 'dbpilot'),
  // A dark tile, so the icon reads on light and dark browser tabs alike.
  'favicon.svg': svg(64, 64,
    `${defs('f')}\n<rect width="64" height="64" rx="14" fill="${INK}"/>\n<g transform="translate(6.5 9) scale(0.46)">\n${mark('f', ON_DARK)}\n</g>`,
    'dbpilot'),
};

const root = join(import.meta.dirname, '..');
const targets = [join(root, 'apps/web/public/brand'), join(root, 'docs/brand')];
for (const dir of targets) {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}
console.log(`Wrote ${Object.keys(files).length} files to apps/web/public/brand and docs/brand`);

if (process.argv.includes('--png')) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const png = async (name: string, width: number, height: number, background = 'transparent', pad = 0) => {
    await page.setViewportSize({ width, height });
    const [file = ''] = name.split('@');
    await page.setContent(`<body style="margin:0;background:${background};display:grid;place-items:center;width:${width}px;height:${height}px">
      <img src="data:image/svg+xml;base64,${Buffer.from(files[`${file}.svg`] ?? '').toString('base64')}" style="width:${width - pad * 2}px;height:${height - pad * 2}px;object-fit:contain"></body>`);
    await page.screenshot({ path: join(root, 'docs/brand', `${name.replace('@', '-')}.png`), omitBackground: background === 'transparent' });
  };
  await png('logo-on-dark@1200', 1200, 400, INK, 120);
  await png('logo-on-light@1200', 1200, 400, WHITE, 120);
  await png('mark-on-dark@512', 512, 512);
  await png('mark-on-light@512', 512, 512);
  await png('favicon@180', 180, 180);
  await png('favicon@512', 512, 512);
  await browser.close();
  // Phones and Safari use a PNG for the home screen and some tabs.
  copyFileSync(join(root, 'docs/brand/favicon-180.png'), join(root, 'apps/web/public/brand/apple-touch-icon.png'));
  console.log('Wrote PNG files to docs/brand, and apps/web/public/brand/apple-touch-icon.png');
}
