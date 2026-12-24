export {
  buildArchiveFolderName,
  buildSafeFileName,
  calcFinanceCharLength,
  getStandardAttachmentName,
  sanitizeFileSegment,
} from './fileNaming';

/**
 * 精准统计 PDF 页数（优先 pdfjs-dist legacy，失败时回退纯二进制启发式统计）
 */
export async function countPdfPages(buffer: ArrayBuffer): Promise<number> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({
      data: new Uint8Array(buffer.slice(0)),
      isEvalSupported: false,
      useSystemFonts: true,
    });
    const doc = await task.promise;
    const numPages = doc.numPages;
    await doc.destroy();
    if (numPages > 0) return numPages;
  } catch {
    // 回退到启发式解析
  }

  return countPdfPagesHeuristic(buffer);
}

export function countPdfPagesHeuristic(buffer: ArrayBuffer): number {
  const bytes = new Uint8Array(buffer);
  let text = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    text += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }

  const pagesDictMatches = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/g)];
  if (pagesDictMatches.length > 0) {
    const counts = pagesDictMatches.map((m) => parseInt(m[1], 10)).filter((n) => n > 0 && n < 5000);
    if (counts.length > 0) {
      return Math.max(...counts);
    }
  }

  const pageObjMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageObjMatches && pageObjMatches.length > 0) {
    return pageObjMatches.length;
  }

  return 1;
}
