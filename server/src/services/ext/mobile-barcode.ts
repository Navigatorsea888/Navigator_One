// Code 128 barcodes drawn as inline SVG (no library), and the label sheets printed for warehouse locations,
// items and pallets. The phone scan screen (web/src/ext/mobile.tsx) reads these codes back.
import { esc } from '../../print/documents.ts';

/**
 * Code 128 symbol patterns: the widths of bar, space, bar, space, bar, space in modules (the stop symbol has a
 * seventh, closing bar). Values 0-102 are data, 103-105 the start symbols (A, B, C) and 106 the stop symbol.
 */
export const CODE128: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];
const START_B = 104, START_C = 105, TO_C = 99, TO_B = 100, STOP = 106;

/** Can the text be printed as a Code 128 barcode? (printable ASCII, at most 48 characters) */
export const barcodeable = (text: string): boolean => /^[\x20-\x7e]{1,48}$/.test(text);

/**
 * The symbol values of a text, check symbol and stop included. Code set B carries letters, digits and punctuation;
 * runs of four or more digits (an even number of them) switch to code set C, which packs two digits per symbol.
 */
export function code128Values(text: string): number[] {
  if (!barcodeable(text)) throw new Error('Only letters, digits and common punctuation can be printed as a barcode');
  const out: number[] = [];
  let set: 'B' | 'C' | null = null, i = 0;
  const digitsAt = (at: number) => { let k = at; while (k < text.length && text[k] >= '0' && text[k] <= '9') k++; return k - at; };
  while (i < text.length) {
    const run = digitsAt(i);
    const pairs = run - (run % 2);
    // worth switching only for a long run, or when the whole text is digits
    const useC = pairs >= 4 || (pairs >= 2 && pairs === text.length);
    if (useC) {
      if (set !== 'C') { out.push(set === null ? START_C : TO_C); set = 'C'; }
      for (let k = 0; k < pairs; k += 2) out.push(Number(text.slice(i + k, i + k + 2)));
      i += pairs;
      continue;
    }
    if (set !== 'B') { out.push(set === null ? START_B : TO_B); set = 'B'; }
    out.push(text.charCodeAt(i) - 32);
    i++;
  }
  let sum = out[0];
  for (let k = 1; k < out.length; k++) sum += out[k] * k;
  out.push(sum % 103, STOP);
  return out;
}

/** The barcode as an inline SVG picture: black bars on white with a quiet zone on both sides. */
export function code128Svg(text: string, opts: { height?: number; module?: number } = {}): string {
  const unit = opts.module ?? 2, h = opts.height ?? 56, quiet = 10 * unit;
  let x = quiet, bars = '';
  for (const v of code128Values(text)) {
    const p = CODE128[v];
    for (let k = 0; k < p.length; k++) {
      const w = Number(p[k]) * unit;
      if (k % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${h}"/>`;
      x += w;
    }
  }
  const width = x + quiet;
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Barcode ${esc(text)}" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}" preserveAspectRatio="none" shape-rendering="crispEdges"><rect x="0" y="0" width="${width}" height="${h}" fill="#fff"/><g fill="#000">${bars}</g></svg>`;
}

export interface Label { /** what the barcode holds */ code: string; /** the big readable line */ title: string; /** smaller lines under it */ lines?: string[] }

const LABEL_CSS = `<style>
.labels{display:grid;gap:5mm}.labels.c1{grid-template-columns:1fr}.labels.c2{grid-template-columns:repeat(2,1fr)}.labels.c3{grid-template-columns:repeat(3,1fr)}
.label{border:1px dashed #9fb2c8;border-radius:2mm;padding:4mm 3mm 3mm;text-align:center;break-inside:avoid;page-break-inside:avoid;overflow:hidden}
.label svg{max-width:100%;height:16mm;display:block;margin:0 auto 1.5mm}.label.big svg{height:30mm}
.label .code{font:700 15px/1.2 "Courier New",monospace;letter-spacing:.06em;color:#000;overflow-wrap:anywhere}.label.big .code{font-size:30px}
.label .ttl{font-size:11px;font-weight:700;margin-top:1mm}.label.big .ttl{font-size:16px}.label .ln{font-size:9.5px;color:#33475f}.label.big .ln{font-size:12px}
.label .nobar{font-size:9.5px;color:#8d231b;margin-bottom:1.5mm}
</style>`;

/** A sheet of labels: the barcode, the code in readable characters, and what it is. */
export function labelSheet(labels: Label[], opts: { columns?: 1 | 2 | 3; big?: boolean } = {}): string {
  const cols = opts.columns ?? 3;
  const one = (l: Label) => `<div class="label${opts.big ? ' big' : ''}">${
    barcodeable(l.code) ? code128Svg(l.code, { height: opts.big ? 90 : 56 }) : '<div class="nobar">This code cannot be printed as a barcode. Type it on the scan screen.</div>'
  }<div class="code">${esc(l.code)}</div><div class="ttl">${esc(l.title)}</div>${(l.lines ?? []).filter(Boolean).map((x) => `<div class="ln">${esc(x)}</div>`).join('')}</div>`;
  return `${LABEL_CSS}<div class="labels c${cols}">${labels.map(one).join('')}</div>${labels.length ? '' : '<p class="muted">There is nothing to print a label for.</p>'}`;
}
