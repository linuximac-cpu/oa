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

/**
 * 判断原始文件名是否属于无意义的默认/临时文件名（如 工作簿.xlsx / 新建表 / 微信图片 / image / Screenshot）
 */
export function isGenericOriginalStem(stem: string): boolean {
  const clean = stem.replace(/\s+/g, '').toLowerCase();
  if (!clean) return true;
  return /^(工作簿\d*|工作表\d*|sheet\d*|book\d*|新建.*|未命名.*|image\d*|img[_-]?\d*|screenshot.*|截屏.*|截图.*|微信图片.*|wx_camera.*|pasted.*|[0-9a-f]{8,})$/i.test(
    clean
  );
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

/**
 * 统一按「事项名称 + 附件类型标识」生成规范归档文件名（严格遵守 ≤50汉字 / 100字符 护栏）：
 * 无论工作簿、报价单、预算明细还是其他资料，均自动冠以事项名称并替换掉「工作簿」等无意义原名。
 */
export function getStandardAttachmentName(
  kind: AttachmentKind,
  projectName: string,
  extra?: {
    invoiceLast6?: string;
    photoIndex?: number;
    originalName?: string;
    customLabel?: string;
    assetEntryNo?: string;
    itemIndex?: number;
  }
): { fileName: string; truncated: boolean } {
  const base = sanitizeFileSegment(projectName) || '未命名事项';
  const origExt = extra?.originalName?.match(/\.[a-zA-Z0-9]+$/)?.[0]?.toLowerCase() || '';
  const origStem = extra?.originalName ? extra.originalName.replace(/\.[a-zA-Z0-9]+$/, '') : '';
  const assetDistinguisher = extra?.assetEntryNo
    ? `_${sanitizeFileSegment(extra.assetEntryNo).slice(-12)}`
    : extra?.itemIndex && extra.itemIndex > 1
      ? `_${extra.itemIndex}`
      : '';

  switch (kind) {
    case 'oa_approval_pdf':
      return buildSafeFileName(base, '请示审批单', '.pdf');
    case 'procurement_excel': {
      const ext = origExt === '.csv' ? '.csv' : '.xlsx';
      return buildSafeFileName(base, extra?.customLabel || '采购明细导入', ext);
    }
    case 'procurement_application_pdf':
      return buildSafeFileName(base, '采购申请表', '.pdf');
    case 'procurement_approval_form_pdf':
      return buildSafeFileName(base, '采购文件审批表', '.pdf');
    case 'quote_file': {
      const ext = origExt || '.pdf';
      return buildSafeFileName(base, extra?.customLabel || '报价单', ext);
    }
    case 'contract_pdf':
      return buildSafeFileName(base, '采购合同', origExt || '.pdf');
    case 'fast_acceptance_draft':
      return buildSafeFileName(base, '快速验收单', '.docx');
    case 'fast_acceptance_signed_pdf':
      return buildSafeFileName(base, '快速验收单', '.pdf');
    case 'invoice_original': {
      const tail = extra?.invoiceLast6 ? `电子发票_${extra.invoiceLast6}` : '电子发票';
      return buildSafeFileName(base, tail, origExt || '.pdf');
    }
    case 'physical_photo': {
      const idx = extra?.photoIndex ?? 1;
      return buildSafeFileName(base, `实物照_${idx}`, origExt || '.jpg');
    }
    case 'asset_fixed_pdf':
      return buildSafeFileName(base, `固定资产入库单${assetDistinguisher}`, '.pdf');
    case 'asset_low_value_pdf':
      return buildSafeFileName(base, `低值品入库单${assetDistinguisher}`, '.pdf');
    case 'asset_consumable_pdf':
      return buildSafeFileName(base, `易耗品入库单${assetDistinguisher}`, '.pdf');
    case 'completion_notice_pdf':
      return buildSafeFileName(base, '办结通知书', '.pdf');
    case 'budget_or_minutes': {
      const ext = origExt || '.pdf';
      const label =
        extra?.customLabel ||
        (!isGenericOriginalStem(origStem) && !origStem.includes(base)
          ? origStem
          : origExt === '.xlsx' || origExt === '.xls' || origExt === '.csv'
            ? '预算明细'
            : '佐证材料');
      return buildSafeFileName(base, label, ext);
    }
    default: {
      const ext = origExt || '.pdf';
      const meaningfulSuffix =
        extra?.customLabel ||
        (!isGenericOriginalStem(origStem) && !origStem.includes(base) ? origStem : '相关附件');
      return buildSafeFileName(base, meaningfulSuffix, ext);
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
