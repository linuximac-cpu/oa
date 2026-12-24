import { InvoiceRecord } from './schema';

export interface ParsedInvoiceResult {
  success: boolean;
  invoice: Omit<InvoiceRecord, 'id' | 'attachmentId'>;
  rawText: string;
  warnings: string[];
}

export interface PdfParseOptions {
  buyerNameKeyword?: string;
  cMapUrl?: string;
  standardFontDataUrl?: string;
}

/**
 * 从电子发票 PDF 提取纯文本并解析核心字段（兼容 Electron Main / Node.js，零 Chrome 扩展依赖）
 */
export async function parseInvoicePdf(
  buffer: ArrayBuffer,
  options?: PdfParseOptions
): Promise<ParsedInvoiceResult> {
  let rawText = '';
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({
      data: new Uint8Array(buffer.slice(0)),
      cMapUrl: options?.cMapUrl,
      cMapPacked: Boolean(options?.cMapUrl),
      standardFontDataUrl: options?.standardFontDataUrl,
      isEvalSupported: false,
      useSystemFonts: true,
    });
    const doc = await task.promise;
    const pageTexts: string[] = [];
    for (let p = 1; p <= Math.min(doc.numPages, 3); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const lines = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ');
      pageTexts.push(lines);
    }
    await doc.destroy();
    rawText = pageTexts.join('\n');
  } catch (err) {
    return {
      success: false,
      invoice: {
        invoiceNumber: '',
        issueDate: '',
        sellerName: '',
        totalAmount: 0,
      },
      rawText: '',
      warnings: [`PDF 文本层解析失败（将自动尝试调用通义千问视觉模型识别）：${String(err)}`],
    };
  }

  return parseInvoiceText(rawText, options);
}

export function parseInvoiceText(
  rawText: string,
  options?: { buyerNameKeyword?: string }
): ParsedInvoiceResult {
  const normalized = rawText.replace(/\u3000/g, ' ').replace(/[ \t]+/g, ' ');
  const warnings: string[] = [];
  const buyerKeyword = (options?.buyerNameKeyword || '福州职业技术').trim();

  let invoiceNumber = '';
  const numLabeled =
    normalized.match(/发票号码[：:\s]*([0-9]{20}|[0-9]{8})/) ||
    normalized.match(/\b(2[0-9]{19})\b/);
  if (numLabeled) {
    invoiceNumber = numLabeled[1];
  } else {
    warnings.push('未能自动识别发票号码，请核对补充');
  }

  const codeMatch = normalized.match(/发票代码[：:\s]*([0-9]{10,12})/);
  const invoiceCode = codeMatch ? codeMatch[1] : '';

  let issueDate = '';
  const dateMatch =
    normalized.match(/开票日期[：:\s]*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/) ||
    normalized.match(/开票日期[：:\s]*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/) ||
    normalized.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (dateMatch) {
    issueDate = `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`;
  } else {
    warnings.push('未能自动识别开票日期，请核对补充');
  }

  let totalAmount = 0;
  const amountMatch =
    normalized.match(/[（(]小写[）)]\s*[¥￥]?\s*([0-9]+(?:\.[0-9]{1,2})?)/) ||
    normalized.match(/价税合计[\s\S]{0,60}?[¥￥]\s*([0-9]+(?:\.[0-9]{1,2})?)/);
  if (amountMatch) {
    totalAmount = parseFloat(amountMatch[1]);
  } else {
    warnings.push('未能自动识别价税合计金额，请核对补充');
  }

  let sellerName = '';
  let sellerTaxId = '';
  let sellerBankName = '';
  let sellerBankAccount = '';

  const sellerBlockMatch = normalized.match(/销[\s]*售[\s]*方[\s\S]{0,300}/);
  const searchArea = sellerBlockMatch ? sellerBlockMatch[0] : normalized;

  const sellerNameExplicit = searchArea.match(/名\s*称[：:\s]*([^\s，,；;：:]{2,50})/);
  if (sellerNameExplicit) {
    sellerName = sellerNameExplicit[1].trim();
  } else {
    const allNames = [...normalized.matchAll(/名\s*称[：:\s]*([^\s，,；;：:]{2,50})/g)].map((m) => m[1].trim());
    const nonBuyer = buyerKeyword ? allNames.find((n) => !n.includes(buyerKeyword)) : undefined;
    if (nonBuyer) sellerName = nonBuyer;
    else if (allNames.length >= 2) sellerName = allNames[1];
  }
  if (!sellerName) {
    warnings.push('未能自动识别销售方名称（厂家），请核对补充');
  }

  const taxMatch = searchArea.match(/(?:统一社会信用代码|纳税人识别号)[/／纳税人识别号]*[：:\s]*([0-9A-Z]{15,20})/);
  if (taxMatch) {
    sellerTaxId = taxMatch[1];
  }

  const bankMatch = searchArea.match(/开户行及账号[：:\s]*([^\d\n]{4,40}?)\s*([0-9]{10,25})/);
  if (bankMatch) {
    sellerBankName = bankMatch[1].trim();
    sellerBankAccount = bankMatch[2].trim();
  }

  const success = Boolean(invoiceNumber || totalAmount > 0 || sellerName);

  return {
    success,
    invoice: {
      invoiceNumber,
      invoiceCode,
      issueDate,
      sellerName,
      sellerTaxId,
      sellerBankName,
      sellerBankAccount,
      totalAmount,
    },
    rawText,
    warnings,
  };
}
