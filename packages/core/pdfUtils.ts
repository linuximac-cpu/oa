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

export interface PdfTextExtractResult {
  ok: boolean;
  pageCount: number;
  text: string;
  error?: string;
}

/**
 * 提取 PDF 前若干页纯文本（复用 pdfjs-dist legacy，供归档 PDF 内容质量硬核验）
 */
export async function extractPdfText(
  buffer: ArrayBuffer | Uint8Array,
  maxPages = 5
): Promise<PdfTextExtractResult> {
  const bytes = Uint8Array.from(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({
      data: bytes,
      isEvalSupported: false,
      useSystemFonts: true,
    });
    const doc = await task.promise;
    const pageCount = doc.numPages;
    const chunks: string[] = [];
    const limit = Math.min(pageCount, Math.max(1, maxPages));
    for (let p = 1; p <= limit; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const line = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .trim();
      if (line) chunks.push(line);
    }
    await doc.destroy();
    return {
      ok: true,
      pageCount,
      text: chunks.join('\n').trim(),
    };
  } catch (err) {
    return {
      ok: false,
      pageCount: countPdfPagesHeuristic(bytes.buffer),
      text: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PdfQualityValidationResult {
  ok: boolean;
  pageCount: number;
  byteLength: number;
  textLength: number;
  matchedKeywords: string[];
  textPreview: string;
  reason?: string;
}

/**
 * 归档 PDF 质量硬核验门禁：
 * 拦截全灰 loading 遮罩/转圈图、空白页、会话过期/404错误页，确保导出的 PDF 包含真实业务正文。
 */
export async function validateExportedPdf(
  buffer: ArrayBuffer | Uint8Array,
  options?: {
    expectedKeywords?: string[];
    minTextLength?: number;
    minBytes?: number;
    docLabel?: string;
  }
): Promise<PdfQualityValidationResult> {
  const bytes = Uint8Array.from(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  const byteLength = bytes.byteLength;
  const minBytes = options?.minBytes ?? 1200;
  const minTextLength = options?.minTextLength ?? 12;
  const docLabel = options?.docLabel || '归档 PDF';

  if (byteLength < minBytes) {
    return {
      ok: false,
      pageCount: 0,
      byteLength,
      textLength: 0,
      matchedKeywords: [],
      textPreview: '',
      reason: `${docLabel}体积过小（仅 ${byteLength} 字节），疑似空白或未生成完成`,
    };
  }

  const extracted = await extractPdfText(bytes, 5);
  const compactText = extracted.text.replace(/\s+/g, '');
  const textLength = compactText.length;
  const textPreview = extracted.text.replace(/\s+/g, ' ').slice(0, 120);

  if (!extracted.ok) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength: 0,
      matchedKeywords: [],
      textPreview: '',
      reason: `${docLabel}无法解析文本层（${extracted.error || 'PDF结构异常'}）`,
    };
  }

  if (extracted.pageCount <= 0) {
    return {
      ok: false,
      pageCount: 0,
      byteLength,
      textLength,
      matchedKeywords: [],
      textPreview,
      reason: `${docLabel}页数为 0`,
    };
  }

  if (textLength < minTextLength) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength,
      matchedKeywords: [],
      textPreview,
      reason: `${docLabel}文本内容过少（仅 ${textLength} 字），疑似页面仍在加载遮罩/转圈动画或空白页`,
    };
  }

  const errorPattern = /统一身份认证|会话已过期|登录已超时|请重新登录|404\s*Not\s*Found|502\s*Bad\s*Gateway|系统出错了|正在加载中\.\.\./i;
  if (errorPattern.test(extracted.text) && textLength < 180) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength,
      matchedKeywords: [],
      textPreview,
      reason: `${docLabel}命中异常页面特征（${textPreview.slice(0, 50)}），非有效业务审批单`,
    };
  }

  const keywords = (options?.expectedKeywords || [])
    .map((k) => k.replace(/\s+/g, '').trim())
    .filter((k) => k.length >= 2);
  const matchedKeywords = keywords.filter((k) => compactText.includes(k));

  if (keywords.length > 0 && matchedKeywords.length === 0) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength,
      matchedKeywords: [],
      textPreview,
      reason: `${docLabel}正文未包含预期业务关键词（期望命中：${keywords.slice(0, 4).join(' / ')}；实际内容片段：${textPreview.slice(0, 50) || '空'}）`,
    };
  }

  return {
    ok: true,
    pageCount: extracted.pageCount,
    byteLength,
    textLength,
    matchedKeywords,
    textPreview,
  };
}

