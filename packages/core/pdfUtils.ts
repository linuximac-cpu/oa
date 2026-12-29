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
export async function countPdfPages(buffer: ArrayBuffer, options?: { strict?: boolean }): Promise<number> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({
      data: new Uint8Array(buffer.slice(0)),
      isEvalSupported: false,
      useSystemFonts: true,
    });
    const doc = await task.promise;
    try {
      const numPages = doc.numPages;
      if (numPages <= 0) throw new Error('没有有效页面');
      if (options?.strict) {
        for (let i = 1; i <= numPages; i++) await doc.getPage(i);
      }
      return numPages;
    } finally {
      await doc.destroy();
    }
  } catch (err) {
    if (options?.strict) throw new Error('PDF 解析失败，已拒绝归档：' + String(err));
    // 仅非归档的页数估算允许启发式回退。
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
 * Unicode NFKC 规范化并去空白（解决 PDF 字形映射中康熙部首「项⽬」与「项目」等视觉相同但编码不同的误判）
 */
export function normalizePdfMatchText(raw: string): string {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/⻅/g, '见')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * 提取 PDF 全部页面（默认最多 50 页，避免多页长文在 5 页后被截断漏检）纯文本
 */
export async function extractPdfText(
  buffer: ArrayBuffer | Uint8Array,
  maxPages = 50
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

export interface PdfValidationOptions {
  /** 宽匹配候选关键词（至少命中 1 个；保持兼容） */
  expectedKeywords?: string[];
  /** 强必含关键词（每一个都必须在 NFKC 规范化后的全量文本中出现） */
  requiredKeywords?: string[];
  /** 强必含分组（每个分组内至少命中 1 个词，例如 [标题组, 正文片段组, 意见区组]） */
  requiredKeywordGroups?: string[][];
  /** 禁止出现的页面特征（如列表页、未提交录入页、泄漏的打印设置工具栏） */
  forbiddenPatterns?: RegExp[];
  minTextLength?: number;
  minBytes?: number;
  docLabel?: string;
  maxPages?: number;
}

/**
 * 归档 PDF 质量硬核验门禁：
 * 1. 全页提取并做 Unicode NFKC 规范化，解决多页截断与康熙部首字形编码偏差；
 * 2. 拦截全灰 loading 遮罩/转圈图、空白页、乱码页、会话过期/404页、列表页/未提交录入页；
 * 3. 支持 requiredKeywords 与 requiredKeywordGroups 强制核验本单标题、正文片段与审批意见区。
 */
export async function validateExportedPdf(
  buffer: ArrayBuffer | Uint8Array,
  options?: PdfValidationOptions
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

  const extracted = await extractPdfText(bytes, options?.maxPages ?? 50);
  const normalizedRaw = extracted.text.normalize('NFKC');
  const compactText = normalizePdfMatchText(normalizedRaw);
  const textLength = compactText.length;
  const textPreview = normalizedRaw.replace(/\s+/g, ' ').slice(0, 140);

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

  if (extracted.pageCount > (options?.maxPages ?? 50)) {
    return {
      ok: false, pageCount: extracted.pageCount, byteLength, textLength, textPreview, matchedKeywords: [],
      reason: `${docLabel}超过页数上限，未完整检查全部页面`,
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

  // 检测严重乱码 / 替换字符（U+FFFD）占比过高
  const replacementCount = (normalizedRaw.match(/\uFFFD/g) || []).length;
  if (replacementCount >= 5 && replacementCount / Math.max(1, textLength) > 0.12) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength,
      matchedKeywords: [],
      textPreview,
      reason: `${docLabel}文本层存在大量乱码替换符（${replacementCount} 处），字形映射异常`,
    };
  }

  const errorPattern = /统一身份认证|会话已过期|登录已超时|请重新登录|404\s*Not\s*Found|502\s*Bad\s*Gateway|系统出错了|正在加载中\.\.\./i;
  if (errorPattern.test(normalizedRaw) && textLength < 220) {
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

  if (options?.forbiddenPatterns && options.forbiddenPatterns.length > 0) {
    for (const pat of options.forbiddenPatterns) {
      if (pat.test(normalizedRaw) || pat.test(compactText)) {
        return {
          ok: false,
          pageCount: extracted.pageCount,
          byteLength,
          textLength,
          matchedKeywords: [],
          textPreview,
          reason: `${docLabel}命中禁止归档的页面特征（疑似列表页、未提交录入页或未隐藏工具栏：${textPreview.slice(0, 60)}）`,
        };
      }
    }
  }

  const matchedSet = new Set<string>();

  const reqKeywords = (options?.requiredKeywords || [])
    .map((k) => normalizePdfMatchText(k))
    .filter((k) => k.length >= 2);
  for (const rk of reqKeywords) {
    if (!compactText.includes(rk)) {
      return {
        ok: false,
        pageCount: extracted.pageCount,
        byteLength,
        textLength,
        matchedKeywords: Array.from(matchedSet),
        textPreview,
        reason: `${docLabel}缺少本单必含正文关键词「${rk}」（疑似错单或缺漏内容；实际片段：${textPreview.slice(0, 60) || '空'}）`,
      };
    }
    matchedSet.add(rk);
  }

  const reqGroups = options?.requiredKeywordGroups || [];
  for (const group of reqGroups) {
    const cleanGroup = group.map((k) => normalizePdfMatchText(k)).filter((k) => k.length >= 2);
    if (cleanGroup.length === 0) continue;
    const hit = cleanGroup.find((k) => compactText.includes(k));
    if (!hit) {
      return {
        ok: false,
        pageCount: extracted.pageCount,
        byteLength,
        textLength,
        matchedKeywords: Array.from(matchedSet),
        textPreview,
        reason: `${docLabel}缺少必含内容组（期望至少命中其一：${cleanGroup.slice(0, 4).join(' / ')}；实际片段：${textPreview.slice(0, 60) || '空'}）`,
      };
    }
    matchedSet.add(hit);
  }

  const keywords = (options?.expectedKeywords || [])
    .map((k) => normalizePdfMatchText(k))
    .filter((k) => k.length >= 2);
  const matchedExpected = keywords.filter((k) => compactText.includes(k));
  matchedExpected.forEach((k) => matchedSet.add(k));

  if (keywords.length > 0 && matchedExpected.length === 0) {
    return {
      ok: false,
      pageCount: extracted.pageCount,
      byteLength,
      textLength,
      matchedKeywords: Array.from(matchedSet),
      textPreview,
      reason: `${docLabel}正文未包含预期业务关键词（期望命中：${keywords.slice(0, 4).join(' / ')}；实际内容片段：${textPreview.slice(0, 50) || '空'}）`,
    };
  }

  return {
    ok: true,
    pageCount: extracted.pageCount,
    byteLength,
    textLength,
    matchedKeywords: Array.from(matchedSet),
    textPreview,
  };
}

