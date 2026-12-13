// Document files: what may be stored, where it goes (core/files.ts), and the words inside it (for the full-text search).
// A file is kept with a random name and no extension, outside anything the web server serves;
// it only ever leaves through the Documents routes, which check access and write the access log.
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from '../../config.ts';
import { bad, notFound } from '../../core/errors.ts';
import { dropFile, getFile, putFile } from '../../core/files.ts';
import type { Db } from '../../db/adapter.ts';
import { pdfText } from '../ai.ts';

/** What a document may be. The list can be replaced with DOCUMENTS_ALLOWED_EXT (comma separated). */
const DEFAULT_EXT = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'rtf', 'txt', 'csv', 'xml', 'json', 'eml', 'msg', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'tif', 'tiff', 'bmp', 'heic'];
/** Never stored, whatever the list says: programs, scripts and pages a browser would run. */
const NEVER = new Set(['exe', 'dll', 'com', 'bat', 'cmd', 'msi', 'scr', 'pif', 'cpl', 'js', 'mjs', 'cjs', 'jse', 'vbs', 'vbe', 'wsf', 'wsh', 'ps1', 'psm1', 'sh', 'bash', 'zsh', 'jar', 'apk', 'app', 'dmg', 'deb', 'rpm', 'php', 'py', 'pl', 'rb', 'cgi', 'asp', 'aspx', 'jsp', 'html', 'htm', 'xhtml', 'shtml', 'svg', 'hta', 'lnk', 'reg', 'iso', 'so', 'dylib', 'bin']);
export const allowedExtensions = (): string[] => {
  const own = (process.env.DOCUMENTS_ALLOWED_EXT || '').split(',').map((x) => x.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  return (own.length ? own : DEFAULT_EXT).filter((x) => !NEVER.has(x));
};
const MIME: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', rtf: 'application/rtf', txt: 'text/plain', csv: 'text/csv', xml: 'application/xml', json: 'application/json',
  eml: 'message/rfc822', msg: 'application/vnd.ms-outlook', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', heic: 'image/heic',
};
/** Shown in the browser when opened; everything else is handed over as a download. */
export const INLINE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);

/** The name a file is known by: no folders, no control characters, letters of any alphabet kept. */
export function cleanName(raw: any): string {
  const s = String(raw ?? '').normalize('NFC');
  if (/[\u0000-\u001f\u007f]/.test(s)) throw bad('The file name contains characters that are not allowed');
  if (s.split(/[\\/]/).some((part) => part === '..')) throw bad('The file name is not allowed');
  const base = (s.split(/[\\/]/).pop() ?? '').trim().replace(/[^\p{L}\p{N}._\- ()№—–,'&+]/gu, '_').replace(/\s+/g, ' ').replace(/[. ]+$/, '');
  if (!base || base.startsWith('.')) throw bad('The file needs a name');
  if (base.length <= 150) return base;
  const ext = path.extname(base).slice(0, 12);
  return base.slice(0, 150 - ext.length) + ext;
}
const extOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');
const starts = (data: Buffer, ...bytes: number[]) => bytes.every((b, i) => data[i] === b);

/** Refuses what must not be stored: too large, empty, a type that is not on the list, or a program in disguise. */
export function checkUpload(rawName: any, data: Buffer): { name: string; ext: string; mime: string } {
  const name = cleanName(rawName);
  if (!data?.length) throw bad('The file is empty');
  if (data.length > config.maxUploadBytes) throw bad(`The file is larger than ${Math.round((config.maxUploadBytes / 1024 / 1024) * 10) / 10} MB`);
  const ext = extOf(name);
  const allowed = allowedExtensions();
  if (!ext || !allowed.includes(ext)) throw bad(`Files of type ${ext ? `.${ext}` : '(none)'} cannot be stored. Allowed: ${allowed.join(', ')}`);
  // Windows and Linux programs, macOS binaries and scripts, whatever they are called
  const program = starts(data, 0x4d, 0x5a) || starts(data, 0x7f, 0x45, 0x4c, 0x46) || starts(data, 0xcf, 0xfa, 0xed, 0xfe) || starts(data, 0xfe, 0xed, 0xfa, 0xcf) || starts(data, 0xca, 0xfe, 0xba, 0xbe) || starts(data, 0x23, 0x21);
  if (program) throw bad('This file is a program, not a document, and cannot be stored');
  const zip = starts(data, 0x50, 0x4b);
  const real = ext === 'pdf' ? data.subarray(0, 1024).includes('%PDF') : ext === 'png' ? starts(data, 0x89, 0x50, 0x4e, 0x47) : ext === 'jpg' || ext === 'jpeg' ? starts(data, 0xff, 0xd8) : ext === 'gif' ? starts(data, 0x47, 0x49, 0x46)
    : ['docx', 'xlsx', 'pptx', 'odt', 'ods'].includes(ext) ? zip : true;
  if (!real) throw bad(`This file is not a real .${ext} file`);
  return { name, ext, mime: MIME[ext] ?? 'application/octet-stream' };
}

export interface StoredFile { stored: string; name: string; ext: string; mime: string; size: number; sha256: string; text: string }
export const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');

/** Check an uploaded file, write it to the store and read its words. */
export async function storeUpload(rawName: any, data: Buffer, db?: Db): Promise<StoredFile> {
  const { name, ext, mime } = checkUpload(rawName, data);
  const text = await extractText(ext, data);
  return { stored: await putFile('documents', data, db), name, ext, mime, size: data.length, sha256: sha256(data), text };
}
/** A page this application produced itself from an approved template. */
export async function storeGenerated(name: string, html: string, text: string, db?: Db): Promise<StoredFile> {
  const data = Buffer.from(html, 'utf8');
  return { stored: await putFile('documents', data, db), name: cleanName(name), ext: 'html', mime: 'text/html', size: data.length, sha256: sha256(data), text: tidy(text) };
}
export async function readStored(stored: string, db?: Db): Promise<Buffer> {
  const data = await getFile('documents', stored, db);
  if (!data) throw notFound('File');
  return data;
}
export const dropStored = (stored: string, db?: Db): Promise<void> => dropFile('documents', stored, db).catch(() => {}); // nothing to remove
/** Content-Disposition for a name in any alphabet. */
export const disposition = (kind: 'attachment' | 'inline', name: string) =>
  `${kind}; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

// ---------- the words inside a file ----------
const MAX_TEXT = 400_000;
const tidy = (s: string) => s.replace(/\u0000/g, '').replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unxml = (xml: string) => xml
  .replace(/<\/(w:p|a:p|text:p|text:h|si|row|table:table-row)>/g, '\n').replace(/<(w:tab|w:br|text:tab|text:line-break)\b[^>]*\/>/g, ' ').replace(/<\/(c|table:table-cell)>/g, ' ')
  .replace(/<[^>]+>/g, '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(Number(e[1] === 'x' || e[1] === 'X' ? `0x${e.slice(2)}` : e.slice(1)) || 32) : ENT[e.toLowerCase()] ?? m));
export const htmlToText = (html: string) => tidy(unxml(html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li)\b[^>]*>/gi, '\n').replace(/<\/t[dh]>/gi, ' ')));

/** The files of a ZIP container (Word, Excel, PowerPoint and OpenDocument files are ZIPs of XML). Sizes are capped. */
export function unzip(data: Buffer, want: (name: string) => boolean, cap = 24 * 1024 * 1024): { name: string; data: Buffer }[] {
  const out: { name: string; data: Buffer }[] = [];
  let end = data.length - 22;
  while (end >= 0 && data.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) return out;
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16), total = 0;
  for (let i = 0; i < count && at + 46 <= data.length; i++) {
    if (data.readUInt32LE(at) !== 0x02014b50) break;
    const method = data.readUInt16LE(at + 10), packed = data.readUInt32LE(at + 20), size = data.readUInt32LE(at + 24);
    const nameLen = data.readUInt16LE(at + 28), extraLen = data.readUInt16LE(at + 30), noteLen = data.readUInt16LE(at + 32), local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + noteLen;
    if (!want(name) || size > cap || local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) continue;
    const from = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(from, from + packed);
    let body: Buffer | null = null;
    try { body = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: cap }) : null; } catch { body = null; }
    if (!body) continue;
    total += body.length;
    if (total > cap) break;
    out.push({ name, data: body });
  }
  return out;
}

/** The text of a document, as far as it can be read without a reading service: PDFs with a text layer, Office and text files. */
export async function extractText(ext: string, data: Buffer): Promise<string> {
  try {
    if (ext === 'pdf') return tidy(await pdfText(data));
    if (['txt', 'csv', 'json', 'eml'].includes(ext)) return tidy(data.toString('utf8'));
    if (ext === 'xml') return tidy(unxml(data.toString('utf8')));
    if (ext === 'rtf') return tidy(data.toString('latin1').replace(/\\'[0-9a-f]{2}/gi, ' ').replace(/\\par[d]?\b/g, '\n').replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, ''));
    const parts: Record<string, (n: string) => boolean> = {
      docx: (n) => /^word\/(document|header\d*|footer\d*|footnotes)\.xml$/.test(n), xlsx: (n) => n === 'xl/sharedStrings.xml',
      pptx: (n) => /^ppt\/(slides|notesSlides)\/[^/]+\.xml$/.test(n), odt: (n) => n === 'content.xml', ods: (n) => n === 'content.xml',
    };
    if (parts[ext]) return tidy(unzip(data, parts[ext]).map((f) => unxml(f.data.toString('utf8'))).join('\n'));
  } catch { /* a file that cannot be read is still stored; it is simply not searchable by its text */ }
  return '';
}
