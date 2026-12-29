import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AttachmentKind,
  AttachmentMeta,
  buildArchiveFolderName,
  CaseData,
  countPdfPages,
  detectSensitiveCredentialFile,
  formatBeijingFileStamp,
  formatBeijingYearMonth,
  generateFastAcceptanceDocx,
  generateProcurementExcelBuffer,
  getStandardAttachmentName,
  InvoiceRecord,
  parseCsvText,
  parseInvoicePdf,
  parseXlsxBuffer,
  ProcurementItem,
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
  if (ext === '.csv') return 'text/csv';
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
 * - 按北京时间 `{YYYY-MM}_{项目简称}` 建档（同月同简称自动按事项 ID 后缀隔离防覆盖），彻底摆脱 Chrome 下载沙箱；
 * - 全部归档写入采用「写临时文件 → 校验长度与页数 → 原子 rename 替换」，写入中断或校验失败时历史旧件 100% 保持原样；
 * - 支持同类多条资产按入库单号/明细键独立存储，绝不互相覆盖。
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

    const latest = this.db.getCase(caseData.id);
    const savedDir = latest?.archiveDirPath || caseData.archiveDirPath;
    if (savedDir && fs.existsSync(savedDir)) {
      return savedDir;
    }

    const ym = formatBeijingYearMonth(caseData.createdAt || new Date());
    const baseFolderName = buildArchiveFolderName(caseData.shortName || caseData.projectName || caseData.id, ym);
    let fullDir = path.join(rootDir, baseFolderName);

    // 若同月同简称目录已被其他事项占用（或已存在非空目录且不属于本事项），按事项 ID 后缀隔离，严防不同事项互相覆盖！
    const otherCases = this.db.listCases().filter((c) => c.id !== caseData.id);
    const claimedByOther = otherCases.some((c) => c.archiveDirPath === fullDir);
    if (claimedByOther || (fs.existsSync(fullDir) && !savedDir && fs.readdirSync(fullDir).length > 0)) {
      const idSuffix = caseData.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || Date.now().toString(36).slice(-6);
      fullDir = path.join(rootDir, `${baseFolderName}_${idSuffix}`);
    }

    fs.mkdirSync(fullDir, { recursive: true });
    if (latest && latest.archiveDirPath !== fullDir) {
      this.db.patchCase(caseData.id, { archiveDirPath: fullDir });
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
      assetEntryNo?: string;
      itemIndex?: number;
      itemKey?: string;
      status?: AttachmentMeta['status'];
      note?: string;
      replaceExistingOfKind?: boolean;
      guardCaseVersion?: boolean;
    }
  ): Promise<AttachmentMeta> {
    const nodeBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (nodeBuf.byteLength === 0) {
      throw new Error('归档拦截：禁止写入 0 字节空文件');
    }
    const secCheck = detectSensitiveCredentialFile(extra?.originalName || '', nodeBuf);
    if (secCheck.blocked) {
      throw new Error(secCheck.reason || '安全拦截：禁止归档包含敏感密钥或 API Key 的文件');
    }

    if (extra?.guardCaseVersion) this.db.requireCurrentCase(caseData);
    const dir = this.ensureCaseArchiveDir(caseData);
    const { fileName } = getStandardAttachmentName(kind, caseData.shortName || caseData.projectName, extra);
    let targetPath = path.join(dir, fileName);

    const mimeType = guessMimeType(fileName);
    const isPdf = mimeType === 'application/pdf';
    const sha256 = crypto.createHash('sha256').update(nodeBuf).digest('hex');

    // 先校验同目录临时文件，归档只接受可解析的 PDF，禁止以估算页数判定有效。
    const tmpPath = path.join(dir, `.${fileName}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    let pageCount = 0;
    try {
      fs.writeFileSync(tmpPath, nodeBuf);
      const stat = fs.statSync(tmpPath);
      if (stat.size !== nodeBuf.byteLength) {
        throw new Error(`临时文件写入不完整（预期 ${nodeBuf.byteLength} 字节，实际 ${stat.size} 字节）`);
      }
      const staged = fs.readFileSync(tmpPath);
      if (crypto.createHash('sha256').update(staged).digest('hex') !== sha256) {
        throw new Error('临时文件校验失败');
      }
      if (isPdf) {
        if (!staged.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('PDF 文件头无效，已拒绝归档');
        pageCount = await countPdfPages(Uint8Array.from(staged).buffer, { strict: true });
      }
      if (extra?.guardCaseVersion) this.db.requireCurrentCase(caseData);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }

    const existingList = this.db.listAttachments(caseData.id);
    const existing = extra?.itemKey
      ? existingList.find((a) => a.kind === kind && a.itemKey === extra.itemKey)
      : extra?.replaceExistingOfKind
        ? existingList.find((a) => a.kind === kind && !a.itemKey)
        : existingList.find((a) => a.fileName === fileName && a.kind === kind);

    const flags = defaultAttachmentFlags(kind);
    const now = new Date().toISOString();
    const nextArchiveVersion = (existing?.archiveVersion || 0) + 1;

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
      archiveVersion: nextArchiveVersion,
      sha256,
      itemKey: extra?.itemKey ?? existing?.itemKey,
    };

    // 旧路径保持不可变。先发布独立文件，再用 LocalDb 的原子持久化切换有效版本。
    // 中途退出时原记录仍指向旧件，不会把新内容误作原件。
    let versionDir: string | undefined;
    let published = false;
    try {
      if (fs.existsSync(targetPath)) {
        versionDir = fs.mkdtempSync(path.join(dir, 'v' + nextArchiveVersion + '-'));
        targetPath = path.join(versionDir, fileName);
        meta.localPath = targetPath;
      }
      fs.renameSync(tmpPath, targetPath);
      published = true;
      return this.db.upsertAttachment(meta);
    } catch (err) {
      fs.rmSync(published ? targetPath : tmpPath, { force: true });
      if (versionDir) fs.rmdirSync(versionDir);
      throw err;
    }
  }

  /**
   * 删除单条事项附件（同步移除数据库记录；若文件位于本事项归档文件夹内也一并清理）
   */
  removeAttachment(caseId: string, attachmentId: string): boolean {
    const att = this.db.listAttachments(caseId).find((a) => a.id === attachmentId);
    if (!att) return false;
    this.db.deleteAttachment(attachmentId);
    const c = this.db.getCase(caseId);
    if (c?.archiveDirPath && att.localPath && att.localPath.startsWith(c.archiveDirPath)) {
      try {
        if (fs.existsSync(att.localPath)) fs.unlinkSync(att.localPath);
      } catch {
        // non-fatal unlink error
      }
    }
    return true;
  }

  /**
   * 经办人拖入或选择本地文件（工作簿 Excel/CSV、电子发票 PDF、签章验收单、报价图、实物照等）：
   * 0. 敏感密钥防火墙：严禁导入含 apiKey / sk- / AccessKey / 私钥的文件；
   * 1. 自动识别工作簿是否为「采购明细表」（若是则拆解全部物品并命名为 `{项目简称}采购明细.xlsx`）；
   * 2. 自动识别电子发票 PDF 并离线解析；
   * 3. 全部附件均按事项名称规范改名后保存至事项归档夹。
   */
  async importExternalFile(
    caseData: CaseData,
    sourceFilePath: string,
    explicitKind?: AttachmentKind
  ): Promise<{
    attachment: AttachmentMeta;
    parsedInvoice?: InvoiceRecord;
    parsedItems?: ProcurementItem[];
    detectedCategoryLabel: string;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const buf = fs.readFileSync(sourceFilePath);
    const origName = path.basename(sourceFilePath);
    const ext = path.extname(origName).toLowerCase();

    // 0. 强制执行敏感密钥防泄漏拦截，杜绝误导入阿里云 API Key CSV 等敏感凭据
    const secCheck = detectSensitiveCredentialFile(origName, buf);
    if (secCheck.blocked) {
      throw new Error(secCheck.reason || `安全拦截：禁止导入敏感密钥文件「${origName}」`);
    }

    let kind: AttachmentKind = explicitKind || 'other';
    let customLabel: string | undefined;
    let detectedCategoryLabel = '其他佐证附件';
    let parsedInvoice: InvoiceRecord | undefined;
    let parsedItems: ProcurementItem[] | undefined;
    let invoiceLast6: string | undefined;

    // 1. 工作簿（.xlsx / .csv）内容识别：判定是「采购明细」还是「预算/其他表格」
    if (ext === '.xlsx' || ext === '.csv') {
      try {
        const sheetRes =
          ext === '.xlsx'
            ? await parseXlsxBuffer(Uint8Array.from(buf).buffer)
            : parseCsvText(buf.toString('utf8'));
        if (sheetRes.isProcurementList && sheetRes.items.length > 0) {
          parsedItems = sheetRes.items;
          if (!explicitKind) {
            kind = 'procurement_excel';
            customLabel = '采购明细表';
          }
          detectedCategoryLabel = `采购明细表（识别出 ${sheetRes.items.length} 项物品）`;
        } else {
          if (!explicitKind) {
            kind = 'budget_or_minutes';
            customLabel = origName.includes('报价') ? '报价表' : '预算明细';
          }
          detectedCategoryLabel = '预算/其他数据工作簿';
        }
      } catch (err) {
        warnings.push(`工作簿内容解析提示：${String(err)}`);
        if (!explicitKind) {
          kind = 'budget_or_minutes';
          customLabel = '表格附件';
        }
      }
    } else if (!explicitKind) {
      if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
        if (/报价|明细|清单|微信|截屏|截图|pasted/i.test(origName)) {
          kind = 'quote_file';
          customLabel = '报价单截图';
          detectedCategoryLabel = '报价单/明细截图';
        } else {
          kind = 'physical_photo';
          detectedCategoryLabel = '实物照片';
        }
      } else if (ext === '.pdf') {
        if (origName.includes('验收')) {
          kind = 'fast_acceptance_signed_pdf';
          detectedCategoryLabel = '签章版快速验收单';
        } else if (origName.includes('请示') || origName.includes('传阅')) {
          kind = 'oa_approval_pdf';
          detectedCategoryLabel = 'OA请示审批单';
        } else if (origName.includes('合同')) {
          kind = 'contract_pdf';
          detectedCategoryLabel = '采购合同';
        } else if (origName.includes('审批表')) {
          kind = 'procurement_approval_form_pdf';
          detectedCategoryLabel = '采购文件审批表';
        } else if (origName.includes('报价') || origName.includes('比价')) {
          kind = 'quote_file';
          detectedCategoryLabel = '供应商报价单';
        } else if (origName.includes('预算') || origName.includes('纪要') || origName.includes('文件')) {
          kind = 'budget_or_minutes';
          detectedCategoryLabel = '预算明细/上级纪要';
        } else if (origName.includes('发票') || /^\d{20}/.test(origName)) {
          kind = 'invoice_original';
          detectedCategoryLabel = '电子发票原件';
        }
      } else if (ext === '.docx' || ext === '.doc') {
        if (origName.includes('验收')) {
          kind = 'fast_acceptance_draft';
          detectedCategoryLabel = '快速验收单草稿';
        } else {
          kind = 'budget_or_minutes';
          customLabel = origName.includes('请示') ? '请示材料' : '说明文档';
          detectedCategoryLabel = 'Word 说明附件';
        }
      }
    }

    // 2. 如果是 PDF 且可能是电子发票，先做本地离线解析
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
        detectedCategoryLabel = '电子发票原件（已自动解析）';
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
      customLabel,
      invoiceLast6,
      photoIndex: kind === 'physical_photo' ? existingPhotos + 1 : undefined,
      status: kind === 'fast_acceptance_signed_pdf' ? 'signed' : 'ready',
      note: `自动识别类型：${detectedCategoryLabel}（原文件：${origName}）`,
      replaceExistingOfKind: kind === 'fast_acceptance_signed_pdf' || kind === 'oa_approval_pdf',
    });

    // 若从外部工作簿解析出了多条明细且当前事项尚未有这些明细，允许同步更新
    if (parsedItems && parsedItems.length > 0) {
      const latestCase = this.db.getCase(caseData.id) || caseData;
      if (latestCase.items.length === 0) {
        this.db.upsertCase({ ...latestCase, items: parsedItems });
      }
    }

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

    return { attachment, parsedInvoice, parsedItems, detectedCategoryLabel, warnings };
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
      customLabel: '采购明细导入',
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
    const ts = formatBeijingFileStamp(new Date());
    const safeLabel = stepLabel.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
    const filePath = path.join(dir, `${ts}_${stage}_${safeLabel}.png`);
    fs.writeFileSync(filePath, pngBuffer);
    return filePath;
  }
}
