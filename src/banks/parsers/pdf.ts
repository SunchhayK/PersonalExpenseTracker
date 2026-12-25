import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

type PdfParseFn = (buffer: Buffer) => Promise<{ text: string; numpages: number }>;

/**
 * Loads `pdf-parse/lib/pdf-parse.js` directly to bypass the library's top-level
 * debug check in ESM runtimes.
 */
export async function extractPdfText(buffer: Buffer): Promise<string> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return '';
  }
  const pdfParse = require('pdf-parse/lib/pdf-parse.js') as PdfParseFn;
  const parsed = await pdfParse(buffer);
  return typeof parsed?.text === 'string' ? parsed.text : '';
}
