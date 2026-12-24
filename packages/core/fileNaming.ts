import { AttachmentKind } from './schema';

/**
 * 计算按神州浩天网报规则的字符长度：
 * 「文件名长度请控制在50个字(100字符)内」
 * 中文/全角字符按 2 字符计，ASCII 按 1 字符计。
 */
export function calcFinanceCharLength(text: string): number {
  let len = 0;
  for (const ch of text) {
    len += ch.charCodeAt(0) > 127 ? 2 : 1;
  }
  return len;
}

export function sanitizeFileSegment(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '')
    .replace(/\s+/g, '')
    .trim();
}

export function buildSafeFileName(
  projectBaseName: string,
  suffix: string,
  ext: string,
  maxChars = 100
): { fileName: string; truncated: boolean; charLength: number } {
  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  const cleanSuffix = sanitizeFileSegment(suffix);
  const cleanBase = sanitizeFileSegment(projectBaseName) || '未命名事项';
  const tail = `${cleanSuffix}${cleanExt}`;
  const tailLen = calcFinanceCharLength(tail);
  const budgetForBase = Math.max(4, maxChars - tailLen);

  let baseOut = '';
  let used = 0;
  let truncated = false;
  for (const ch of cleanBase) {
    const w = ch.charCodeAt(0) > 127 ? 2 : 1;
    if (used + w > budgetForBase) {
      truncated = true;
      break;
    }
    baseOut += ch;
    used += w;
  }

  const fileName = `${baseOut}${tail}`;
  return {
    fileName,
    truncated,
    charLength: calcFinanceCharLength(fileName),
  };
}

export function getStandardAttachmentName(
  kind: AttachmentKind,
  projectName: string,
  extra?: { invoiceLast6?: string; photoIndex?: number; originalName?: string; customLabel?: string }
): { fileName: string; truncated: boolean } {
  const base = projectName || '未命名事项';
  switch (kind) {
    case 'oa_approval_pdf':
      return buildSafeFileName(base, '请示审批单', '.pdf');
    case 'procurement_excel':
      return buildSafeFileName(base, '采购明细导入', '.xlsx');
    case 'procurement_application_pdf':
      return buildSafeFileName(base, '采购申请表', '.pdf');
    case 'procurement_approval_form_pdf':
      return buildSafeFileName(base, '采购文件审批表', '.pdf');
    case 'quote_file': {
      const origExt = extra?.originalName?.match(/\.[a-zA-Z0-9]+$/)?.[0] || '.pdf';
      return buildSafeFileName(base, extra?.customLabel || '报价单', origExt);
    }
    case 'contract_pdf':
      return buildSafeFileName(base, '采购合同', '.pdf');
    case 'fast_acceptance_draft':
      return buildSafeFileName(base, '快速验收单', '.docx');
    case 'fast_acceptance_signed_pdf':
      return buildSafeFileName(base, '快速验收单', '.pdf');
    case 'invoice_original': {
      const tail = extra?.invoiceLast6 ? `电子发票_${extra.invoiceLast6}` : '电子发票';
      return buildSafeFileName(base, tail, '.pdf');
    }
    case 'physical_photo': {
      const idx = extra?.photoIndex ?? 1;
      const origExt = extra?.originalName?.match(/\.[a-zA-Z0-9]+$/)?.[0] || '.jpg';
      return buildSafeFileName(base, `实物照_${idx}`, origExt);
    }
    case 'asset_fixed_pdf':
      return buildSafeFileName(base, '固定资产入库单', '.pdf');
    case 'asset_low_value_pdf':
      return buildSafeFileName(base, '低值品入库单', '.pdf');
    case 'asset_consumable_pdf':
      return buildSafeFileName(base, '易耗品入库单', '.pdf');
    case 'completion_notice_pdf':
      return buildSafeFileName(base, '办结通知书', '.pdf');
    default: {
      const raw = extra?.originalName || '附件.pdf';
      const dot = raw.lastIndexOf('.');
      const stem = dot > 0 ? raw.slice(0, dot) : raw;
      const ext = dot > 0 ? raw.slice(dot) : '.pdf';
      return buildSafeFileName(stem, extra?.customLabel || '', ext);
    }
  }
}

export function buildArchiveFolderName(projectFolder: string, datePrefix?: string): string {
  const rawFolder = sanitizeFileSegment(projectFolder) || '未命名事项';
  let folder = '';
  let used = 0;
  for (const ch of rawFolder) {
    const w = ch.charCodeAt(0) > 127 ? 2 : 1;
    if (used + w > 50) break;
    folder += ch;
    used += w;
  }
  const prefix = datePrefix ? `${datePrefix}_` : '';
  return `${prefix}${folder || '未命名事项'}`;
}
