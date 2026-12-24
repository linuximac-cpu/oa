import JSZip from 'jszip';
import { ALLOWED_UNITS, ProcurementItem } from './schema';

export const PROCUREMENT_EXCEL_HEADERS = [
  '*物资名称',
  '*单价',
  '*数量',
  '*品牌',
  '*规格型号',
  '*主要技术参数',
  '*单位',
] as const;

export const PROCUREMENT_EXCEL_SHEET_NAME = 'Excel导入模板';

export interface ExcelValidationIssue {
  rowIndex: number; // 1-based
  itemName: string;
  field: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface ExcelExportOptions {
  emptyPlaceholder?: '/' | '*';
  requireIntegerPrice?: boolean;
  templateBuffer?: ArrayBuffer;
}

export interface NormalizedExcelRow {
  '*物资名称': string;
  '*单价': number;
  '*数量': number;
  '*品牌': string;
  '*规格型号': string;
  '*主要技术参数': string;
  '*单位': string;
}

export function validateAndNormalizeItemsForExcel(
  items: ProcurementItem[],
  options: ExcelExportOptions = {}
): {
  rows: NormalizedExcelRow[];
  issues: ExcelValidationIssue[];
  hasErrors: boolean;
} {
  const placeholder = options.emptyPlaceholder ?? '/';
  const rows: NormalizedExcelRow[] = [];
  const issues: ExcelValidationIssue[] = [];

  if (items.length === 0) {
    issues.push({
      rowIndex: 0,
      itemName: '',
      field: '明细表',
      severity: 'error',
      message: '采购明细为空，请至少添加一条物资或服务明细。',
    });
  }

  items.forEach((item, idx) => {
    const rowIndex = idx + 1;
    const name = (item.name || '').trim();
    const unitPrice = Number(item.unitPrice);
    const quantity = Number(item.quantity);
    const unit = (item.unit || '').trim();

    if (!name) {
      issues.push({
        rowIndex,
        itemName: `第${rowIndex}行`,
        field: '*物资名称',
        severity: 'error',
        message: '物资/服务名称不能为空。',
      });
    }

    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      issues.push({
        rowIndex,
        itemName: name || `第${rowIndex}行`,
        field: '*单价',
        severity: 'error',
        message: '单价必须为大于 0 的数字。',
      });
    } else if (!Number.isInteger(unitPrice)) {
      issues.push({
        rowIndex,
        itemName: name || `第${rowIndex}行`,
        field: '*单价',
        severity: options.requireIntegerPrice ? 'error' : 'warning',
        message: `单价 ${unitPrice} 包含小数，部分采购平台不支持小数点，请确认是否调整为整数。`,
      });
    }

    if (!Number.isFinite(quantity) || quantity <= 0) {
      issues.push({
        rowIndex,
        itemName: name || `第${rowIndex}行`,
        field: '*数量',
        severity: 'error',
        message: '数量必须为大于 0 的数字。',
      });
    }

    if (!ALLOWED_UNITS.includes(unit)) {
      issues.push({
        rowIndex,
        itemName: name || `第${rowIndex}行`,
        field: '*单位',
        severity: 'error',
        message: `单位「${unit || '空'}」不在系统允许的 61 个标准单位白名单内，请修改（例如：项、台、个、套、平方米等）。`,
      });
    }

    const brand = (item.brand || '').trim() || placeholder;
    const spec = (item.spec || '').trim() || placeholder;
    const techParams = (item.techParams || '').trim() || placeholder;

    rows.push({
      '*物资名称': name,
      '*单价': Number.isFinite(unitPrice) ? unitPrice : 0,
      '*数量': Number.isFinite(quantity) ? quantity : 1,
      '*品牌': brand,
      '*规格型号': spec,
      '*主要技术参数': techParams,
      '*单位': unit,
    });
  });

  return {
    rows,
    issues,
    hasErrors: issues.some((i) => i.severity === 'error'),
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildSharedStringsAndSheetXml(
  rows: NormalizedExcelRow[],
  headerStyleAttr: string
): { sharedStringsXml: string; sheetXml: string } {
  const strings: string[] = [];
  const stringMap = new Map<string, number>();
  let totalStringRefs = 0;

  const internString = (val: string): number => {
    totalStringRefs++;
    const existing = stringMap.get(val);
    if (existing !== undefined) return existing;
    const idx = strings.length;
    strings.push(val);
    stringMap.set(val, idx);
    return idx;
  };

  const cols = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const xmlRows: string[] = [];

  const headerCells = PROCUREMENT_EXCEL_HEADERS.map((h, i) => {
    const idx = internString(h);
    return `<c r="${cols[i]}1"${headerStyleAttr} t="s"><v>${idx}</v></c>`;
  }).join('');
  xmlRows.push(`<row r="1" spans="1:7">${headerCells}</row>`);

  rows.forEach((r, idx) => {
    const rowNum = idx + 2;
    const values: (string | number)[] = [
      r['*物资名称'],
      r['*单价'],
      r['*数量'],
      r['*品牌'],
      r['*规格型号'],
      r['*主要技术参数'],
      r['*单位'],
    ];
    const cellsXml = values
      .map((val, colIdx) => {
        const ref = `${cols[colIdx]}${rowNum}`;
        if (typeof val === 'number') {
          return `<c r="${ref}"><v>${val}</v></c>`;
        }
        const sIdx = internString(val);
        return `<c r="${ref}" t="s"><v>${sIdx}</v></c>`;
      })
      .join('');
    xmlRows.push(`<row r="${rowNum}" spans="1:7">${cellsXml}</row>`);
  });

  const sharedItemsXml = strings
    .map((s) => {
      const spaceAttr = /^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : '';
      return `<si><t${spaceAttr}>${escapeXml(s)}</t></si>`;
    })
    .join('');

  const sharedStringsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${totalStringRefs}" uniqueCount="${strings.length}">${sharedItemsXml}</sst>`;

  const lastRow = rows.length + 1;
  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<dimension ref="A1:G${lastRow}"/>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>` +
    `<sheetFormatPr defaultColWidth="14" defaultRowHeight="18"/>` +
    `<cols>` +
    `<col min="1" max="1" width="24" customWidth="1"/>` +
    `<col min="2" max="2" width="12" customWidth="1"/>` +
    `<col min="3" max="3" width="10" customWidth="1"/>` +
    `<col min="4" max="4" width="14" customWidth="1"/>` +
    `<col min="5" max="5" width="20" customWidth="1"/>` +
    `<col min="6" max="6" width="30" customWidth="1"/>` +
    `<col min="7" max="7" width="12" customWidth="1"/>` +
    `</cols>` +
    `<sheetData>${xmlRows.join('')}</sheetData>` +
    `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `</worksheet>`;

  return { sharedStringsXml, sheetXml };
}

export async function generateProcurementExcelBuffer(
  items: ProcurementItem[],
  options: ExcelExportOptions = {}
): Promise<{
  buffer: ArrayBuffer;
  issues: ExcelValidationIssue[];
  hasErrors: boolean;
}> {
  const { rows, issues, hasErrors } = validateAndNormalizeItemsForExcel(items, options);

  let zip: JSZip;
  if (options.templateBuffer) {
    zip = await JSZip.loadAsync(options.templateBuffer);
    const { sharedStringsXml, sheetXml } = buildSharedStringsAndSheetXml(rows, ' s="1"');
    zip.file('xl/sharedStrings.xml', sharedStringsXml);
    zip.file('xl/worksheets/sheet1.xml', sheetXml);
  } else {
    zip = new JSZip();
    const { sharedStringsXml, sheetXml } = buildSharedStringsAndSheetXml(rows, '');

    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
        `</Types>`
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`
    );
    zip.file(
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${PROCUREMENT_EXCEL_SHEET_NAME}" sheetId="1" r:id="rId1"/></sheets>` +
        `</workbook>`
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
        `</Relationships>`
    );
    zip.file(
      'xl/styles.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="1"><font><sz val="11"/><name val="宋体"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
        `</styleSheet>`
    );
    zip.file('xl/sharedStrings.xml', sharedStringsXml);
    zip.file('xl/worksheets/sheet1.xml', sheetXml);
  }

  const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  return { buffer, issues, hasErrors };
}
