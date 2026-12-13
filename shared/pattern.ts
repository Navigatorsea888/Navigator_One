// Sentences the server builds with figures in them ("5 in transit", "Due 12 Dec 2026", "3 of 8 acknowledged")
// cannot be looked up in a language pack word for word. They are translated by their pattern instead: every number
// and date is replaced by a placeholder ("{0} in transit", "Due {0}", "{0} of {1} acknowledged"), the pattern is
// looked up, and the figures are put back. The server's tool that collects the patterns (server/src/tools/patterns.ts)
// and the browser (tv() in web/src/lib.tsx) both use this one function, so they always agree on the pattern.

export const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** One figure taken out of a sentence. A date carries its month name so that it can be shown in the user's language. */
export interface Piece { text: string; day?: string; month?: string; year?: string }

const FIGURE = new RegExp(
  `\\b(\\d{1,2}) (${MONTHS_SHORT.join('|')}) (\\d{4})\\b` // 12 Dec 2026
  + `|\\b(${MONTHS_LONG.join('|')}) (\\d{4})\\b` // December 2026
  + `|\\d{4}-\\d{2}-\\d{2}` // 2026-12-12
  + `|\\d+(?:[.,]\\d+)*`, // 5, 1,250.50
  'g');

export function toPattern(s: string): { pattern: string; pieces: Piece[] } {
  const pieces: Piece[] = [];
  const pattern = s.replace(FIGURE, (m, day, mon, year, month, year2) => {
    pieces.push(mon ? { text: m, day, month: mon, year } : month ? { text: m, month, year: year2 } : { text: m });
    return `{${pieces.length - 1}}`;
  });
  return { pattern, pieces };
}

/** Puts the figures back into a translated pattern. `word` translates a month name. */
export function fillPattern(translated: string, pieces: Piece[], word: (s: string) => string): string {
  const show = (p: Piece) => (p.day ? `${p.day} ${word(p.month!)} ${p.year}` : p.month ? `${word(p.month)} ${p.year}` : p.text);
  return translated.replace(/\{(\d+)\}/g, (m, i) => (pieces[Number(i)] ? show(pieces[Number(i)]) : m));
}
