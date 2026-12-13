// Digital signature of PDF files with the company's certificate (a PKCS#12 file: .p12 or .pfx).
import fs from 'node:fs';
import { config } from '../config.ts';
import { AppError, bad } from '../core/errors.ts';

export const signingOn = () => !!config.signCertPath;

/** Returns the PDF with a digital signature added. The signature covers the whole file: any later change breaks it. */
export async function signPdf(pdf: Buffer, who: { name: string; reason: string; location?: string; contact?: string }, cert?: { p12: Buffer; password: string }): Promise<Buffer> {
  if (!cert) {
    if (!config.signCertPath) throw bad('No signing certificate is set on this server. Ask your administrator to set SIGN_CERT_PATH and SIGN_CERT_PASSWORD.');
    let p12: Buffer;
    try { p12 = fs.readFileSync(config.signCertPath); } catch { throw new AppError(500, 'The signing certificate file named in SIGN_CERT_PATH could not be read.'); }
    cert = { p12, password: config.signCertPassword };
  }
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw bad('Only PDF files can be signed');
  const { PDFDocument } = await import('pdf-lib');
  const { pdflibAddPlaceholder } = await import('@signpdf/placeholder-pdf-lib');
  const { P12Signer } = await import('@signpdf/signer-p12');
  const { SignPdf } = await import('@signpdf/signpdf');
  let doc;
  try { doc = await PDFDocument.load(pdf); } catch { throw bad('This PDF could not be opened. It may be damaged or protected by a password.'); }
  pdflibAddPlaceholder({ pdfDoc: doc, reason: who.reason, contactInfo: who.contact ?? '', name: who.name, location: who.location ?? '', signatureLength: 16384 });
  const prepared = Buffer.from(await doc.save({ useObjectStreams: false }));
  try {
    return Buffer.from(await new SignPdf().sign(prepared, new P12Signer(cert.p12, { passphrase: cert.password })));
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (/password|mac could not be verified|invalid passphrase|PKCS#12 MAC/i.test(msg)) throw new AppError(500, 'The signing certificate could not be opened: the password in SIGN_CERT_PASSWORD does not match.');
    throw new AppError(500, `The file could not be signed${msg ? `: ${msg}` : ''}`.slice(0, 300));
  }
}
