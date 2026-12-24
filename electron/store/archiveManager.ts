import fs from 'node:fs';
import path from 'node:path';
import {
  AttachmentKind,
  AttachmentMeta,
  buildArchiveFolderName,
  CaseData,
  countPdfPages,
  generateFastAcceptanceDocx,
  generateProcurementExcelBuffer,
  getStandardAttachmentName,
  InvoiceRecord,
  parseInvoicePdf,
  WorkflowStageId,
} from '../../packages/core';
import { LocalDb } from './localDb';

export interface ArchiveManagerOptions {
  templatesDir: string;
  pdfJsDir?: string;
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

function defaultAttachmentFlags(kind: AttachmentKind): {
  uploadToFinanceStep4: boolean;
  includeInDocCount: boolean;
  stageOrigin: WorkflowStageId | 'pre';
} {
  switch (kind) {
    case 'oa_approval_pdf':
      return { uploadToFinanceStep4: true, includeInDocCount: true, stageOrigin: 'oa' };
    case 'procurement_excel':
      return { uploadToFinanceStep4: false, includeInDocCount: false, stageOrigin: 'procurement' };
    case 'procurement_application_pdf':
    case 'procurement_approval_form_pdf':
    case 'contract_pdf':
      return { uploadToFinanceStep4: true, includeInDocCount: true, stageOrigin: 'procurement' };
    case 'fast_acceptance_draft':
      return { uploadToFinanceStep4: false, includeInDocCount: false, stageOrigin: 'acceptance' };
    case 'fast_acceptance_signed_pdf':
    case 'completion_notice_pdf':
      return { uploadToFinanceStep4: true, includeInDocCount: true, stageOrigin: 'acceptance' };
    case 'invoice_original':
      return { uploadToFinanceStep4: false, includeInDocCount: true, stageOrigin: 'asset' };
    case 'physical_photo':
      return { uploadToFinanceStep4: false, includeInDocCount: false, stageOrigin: 'asset' };
    case 'asset_fixed_pdf':
    case 'asset_low_value_pdf':
    case 'asset_consumable_pdf':
      return { uploadToFinanceStep4: true, includeInDocCount: true, stageOrigin: 'asset' };
    case 'budget_or_minutes':
      return { uploadToFinanceStep4: false, includeInDocCount: false, stageOrigin: 'pre' };
    default:
      return { uploadToFinanceStep4: true, includeInDocCount: true, stageOrigin: 'pre' };
  }
}

/**
 * 本地文件系统直写归档管理器：
 * 彻底摆脱 Chrome 下载沙箱，直接按「{归档根目录}/{年月}_{项目简称}/{规范≤50字文件名}」落盘，
 * 并自动统计 PDF 页数、解析电子发票与生成 7 列 Excel / 快速验收单。
 */
export class ArchiveManager {
  constructor(
    private readonly db: LocalDb,
    private readonly options: ArchiveManagerOptions
  ) {}

  ensureCaseArchiveDir(caseData: CaseData): string {
    const settings = this.db.getSettings();
    const rootDir = settings.archiveRootDir;
    fs.mkdirSync(rootDir, { recursive: true });

    if (caseData.archiveDirPath && fs.existsSync(caseData.archiveDirPath)) {
      return caseData.archiveDirPath;
    }

    const ym = (caseData.createdAt || new Date().toISOString()).slice(0, 7);
    const folderName = buildArchiveFolderName(caseData.shortName || caseData.projectName || caseData.id, ym);
    const fullDir = path.join(rootDir, folderName);
    fs.mkdirSync(fullDir, { recursive: true });
    if (caseData.archiveDirPath !== fullDir) {
      this.db.upsertCase({ ...caseData, archiveDirPath: fullDir });
    }
    return fullDir;
  }

  async saveBufferToArchive(
    caseData: CaseData,
    kind: AttachmentKind,
    buffer: Buffer | ArrayBuffer,
    extra?: {
      invoiceLast6?: string;
      photoIndex?: number;
      originalName?: string;
      customLabel?: string;
      status?: AttachmentMeta['status'];
      note?: string;
      replaceExistingOfKind?: boolean;
    }
  ): Promise<AttachmentMeta> {
    const dir = this.ensureCaseArchiveDir(caseData);
    const nodeBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const { fileName } = getStandardAttachmentName(kind, caseData.shortName || caseData.projectName, extra);
    const targetPath = path.join(dir, fileName);
    fs.writeFileSync(targetPath, nodeBuf);

    const mimeType = guessMimeType(fileName);
    const isPdf = mimeType === 'application/pdf';
    const pageCount = isPdf
      ? await countPdfPages(Uint8Array.from(nodeBuf).buffer)
      : 0;

    const existingList = this.db.listAttachments(caseData.id);
    const existing = extra?.replaceExistingOfKind
      ? existingList.find((a) => a.kind === kind)
      : existingList.find((a) => a.localPath === targetPath);

    const flags = defaultAttachmentFlags(kind);
    const now = new Date().toISOString();

    const meta: AttachmentMeta = {
      id: existing?.id || `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      caseId: caseData.id,
      kind,
      fileName,
      localPath: targetPath,
      mimeType,
      size: nodeBuf.byteLength,
      pageCount,
      status: extra?.status || (kind === 'fast_acceptance_draft' ? 'awaiting_sign' : 'ready'),
      uploadToFinanceStep4: existing?.uploadToFinanceStep4 ?? flags.uploadToFinanceStep4,
      includeInDocCount: existing?.includeInDocCount ?? flags.includeInDocCount,
      stageOrigin: flags.stageOrigin,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      note: extra?.note,
    };

    return this.db.upsertAttachment(meta);
  }

  /**
   * 经办人拖入本地文件（电子发票 PDF、签章扫描件快速验收单、实物照片、报价单等）：
   * 自动智能识别文件类型、自动解析数电票、自动命名落盘到事项归档目录。
   */
  async importExternalFile(
    caseData: CaseData,
    sourceFilePath: string,
    explicitKind?: AttachmentKind
  ): Promise<{ attachment: AttachmentMeta; parsedInvoice?: InvoiceRecord; warnings: string[] }> {
    const warnings: string[] = [];
    const buf = fs.readFileSync(sourceFilePath);
    const origName = path.basename(sourceFilePath);
    const ext = path.extname(origName).toLowerCase();

    let kind: AttachmentKind = explicitKind || 'other';
    let parsedInvoice: InvoiceRecord | undefined;
    let invoiceLast6: string | undefined;

    if (!explicitKind) {
      if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
        kind = origName.includes('报价') ? 'quote_file' : 'physical_photo';
      } else if (ext === '.pdf') {
        if (origName.includes('验收')) kind = 'fast_acceptance_signed_pdf';
        else if (origName.includes('请示') || origName.includes('传阅')) kind = 'oa_approval_pdf';
        else if (origName.includes('合同')) kind = 'contract_pdf';
        else if (origName.includes('报价') || origName.includes('比价')) kind = 'quote_file';
        else if (origName.includes('发票') || /^\d{20}/.test(origName)) kind = 'invoice_original';
      }
    }

    // 如果是 PDF 且可能是电子发票，先做本地离线解析
    if (ext === '.pdf' && (kind === 'invoice_original' || kind === 'other')) {
      const ab = Uint8Array.from(buf).buffer;
      const mem = this.db.getMemoryProfile();
      const parsed = await parseInvoicePdf(ab, {
        buyerNameKeyword: mem.buyerNameKeyword || '福州职业技术',
        cMapUrl: this.options.pdfJsDir ? path.join(this.options.pdfJsDir, 'cmaps/') : undefined,
        standardFontDataUrl: this.options.pdfJsDir
          ? path.join(this.options.pdfJsDir, 'standard_fonts/')
          : undefined,
      });
      if (parsed.success && (parsed.invoice.invoiceNumber || parsed.invoice.totalAmount > 0)) {
        kind = 'invoice_original';
        invoiceLast6 = parsed.invoice.invoiceNumber ? parsed.invoice.invoiceNumber.slice(-6) : undefined;
        parsedInvoice = {
          id: `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          ...parsed.invoice,
        };
      } else if (kind === 'invoice_original') {
        warnings.push(...parsed.warnings);
      }
    }

    const existingPhotos = this.db
      .listAttachments(caseData.id)
      .filter((a) => a.kind === 'physical_photo').length;

    const attachment = await this.saveBufferToArchive(caseData, kind, buf, {
      originalName: origName,
      invoiceLast6,
      photoIndex: kind === 'physical_photo' ? existingPhotos + 1 : undefined,
      status: kind === 'fast_acceptance_signed_pdf' ? 'signed' : 'ready',
      replaceExistingOfKind: kind === 'fast_acceptance_signed_pdf' || kind === 'oa_approval_pdf',
    });

    if (parsedInvoice) {
      parsedInvoice.attachmentId = attachment.id;
      const latestCase = this.db.getCase(caseData.id) || caseData;
      const existsIdx = latestCase.invoices.findIndex(
        (inv) => inv.invoiceNumber && inv.invoiceNumber === parsedInvoice!.invoiceNumber
      );
      const nextInvoices = [...latestCase.invoices];
      if (existsIdx >= 0) nextInvoices[existsIdx] = parsedInvoice;
      else nextInvoices.push(parsedInvoice);

      this.db.upsertCase({
        ...latestCase,
        invoices: nextInvoices,
        supplierName: latestCase.supplierName || parsedInvoice.sellerName || '',
      });
    }

    return { attachment, parsedInvoice, warnings };
  }

  async generateAndArchiveProcurementExcel(caseData: CaseData): Promise<{
    attachment: AttachmentMeta;
    issues: { rowIndex: number; field: string; severity: 'error' | 'warning'; message: string }[];
    hasErrors: boolean;
  }> {
    const tplPath = path.join(this.options.templatesDir, 'procurement_items.xlsx');
    let templateBuffer: ArrayBuffer | undefined;
    if (fs.existsSync(tplPath)) {
      const raw = fs.readFileSync(tplPath);
      templateBuffer = Uint8Array.from(raw).buffer;
    }

    const result = await generateProcurementExcelBuffer(caseData.items, { templateBuffer });
    const attachment = await this.saveBufferToArchive(caseData, 'procurement_excel', result.buffer, {
      replaceExistingOfKind: true,
    });
    return {
      attachment,
      issues: result.issues,
      hasErrors: result.hasErrors,
    };
  }

  async generateAndArchiveFastAcceptance(caseData: CaseData): Promise<AttachmentMeta> {
    const tplPath = path.join(this.options.templatesDir, 'fast_acceptance.docx');
    if (!fs.existsSync(tplPath)) {
      throw new Error(`未找到单位原版《快速验收单.docx》模板：${tplPath}`);
    }
    const raw = fs.readFileSync(tplPath);
    const tplAb = Uint8Array.from(raw).buffer;
    const outAb = await generateFastAcceptanceDocx(tplAb, caseData);
    return this.saveBufferToArchive(caseData, 'fast_acceptance_draft', outAb, {
      status: 'awaiting_sign',
      replaceExistingOfKind: true,
      note: '请打印签字盖章后扫描拖回本事项，机器人将自动归档并继续推进验收/资产/报销',
    });
  }

  saveStepScreenshot(caseData: CaseData, stage: string, stepLabel: string, pngBuffer: Buffer): string {
    const dir = path.join(this.ensureCaseArchiveDir(caseData), '_过程留痕截图');
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safeLabel = stepLabel.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
    const filePath = path.join(dir, `${ts}_${stage}_${safeLabel}.png`);
    fs.writeFileSync(filePath, pngBuffer);
    return filePath;
  }
}
