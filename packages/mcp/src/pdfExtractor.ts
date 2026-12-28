import { readFile } from 'node:fs/promises';
import { extractText } from 'unpdf';

export interface PdfExtractionOptions {
  startPage?: number;
  endPage?: number;
}

export interface PdfExtractionResult {
  totalPages: number;
  startPage: number;
  endPage: number;
  text: string;
}

/**
 * Extracts text from a local PDF file completely offline using `unpdf`.
 */
export async function extractPdfTextFromFile(
  filePath: string,
  options: PdfExtractionOptions = {},
): Promise<PdfExtractionResult> {
  const buffer = await readFile(filePath);
  const { totalPages, text: pages } = await extractText(new Uint8Array(buffer), {
    mergePages: false,
  });

  if (totalPages === 0 || pages.length === 0) {
    return { totalPages: 0, startPage: 0, endPage: 0, text: '' };
  }

  const start = Math.max(1, Math.min(options.startPage ?? 1, totalPages));
  const end = Math.max(start, Math.min(options.endPage ?? totalPages, totalPages));

  const selected = pages
    .slice(start - 1, end)
    .map((pageText, idx) => `--- Page ${start + idx} ---\n${pageText.trim()}`);

  return {
    totalPages,
    startPage: start,
    endPage: end,
    text: selected.join('\n\n'),
  };
}
