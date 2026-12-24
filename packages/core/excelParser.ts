import JSZip from 'jszip';
import { DOMParser as XmlDomParser } from '@xmldom/xmldom';
import { ALLOWED_UNITS, GoodsSubType, ItemKind, ProcurementItem } from './schema';

export interface SpreadsheetParseResult {
  isProcurementList: boolean;
  sheetName?: string;
  headers: string[];
  items: ProcurementItem[];
  rawRows: string[][];
  summaryText: string;
}

type XmlNode = {
  nodeType: number;
  localName?: string | null;
  childNodes: ArrayLike<XmlNode>;
  textContent?: string | null;
  getAttribute?(name: string): string | null;
  getElementsByTagName?(name: string): ArrayLike<XmlNode>;
};

function toArr<T>(list: ArrayLike<T> | null | undefined): T[] {
  if (!list) return [];
  const out: T[] = [];
  for (let i = 0; i < list.length; i++) out.push(list[i]);
  return out;
}

function colRefToIndex(ref: string): number {
  const m = ref.match(/^([A-Z]+)/i);
  if (!m) return -1;
  const letters = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function normalizeUnitFromSheet(rawUnit: string, itemKind: ItemKind): string {
  const clean = (rawUnit || '').replace(/\s+/g, '').trim();
  if (ALLOWED_UNITS.includes(clean)) return clean;
  const aliasMap: Record<string, string> = {
    部: '台',
    具: '件',
    名: '人',
    回: '次',
    份: '套',
    册: '本',
    平米: '平方米',
    '㎡': '平方米',
    m2: '平方米',
    kg: '千克',
    g: '克',
  };
  if (aliasMap[clean]) return aliasMap[clean];
  return itemKind === 'service' ? '项' : '个';
}

function inferItemKindAndSubType(name: string, unit: string): { itemKind: ItemKind; goodsSubType: GoodsSubType } {
  const clean = `${name} ${unit}`;
  const isPureService =
    /维修|维护|培训|咨询|检测|评审|租赁|外包|保洁|物业|安保|演出|会务|服务费|劳务|代理|运维/.test(name) &&
    !/表|袋|栏|牌|椅|桌|机|柜|纸|笔|盒|箱|器|灯|线|屏|卡|盘|书/.test(name);
  if (isPureService) {
    return { itemKind: 'service', goodsSubType: 'general' };
  }
  if (/桌|椅|柜|沙发|床|架|凳|茶几|书架/.test(clean)) {
    return { itemKind: 'goods', goodsSubType: 'furniture' };
  }
  if (/图书|教材|书籍|档案|画册|词典/.test(clean)) {
    return { itemKind: 'goods', goodsSubType: 'book' };
  }
  if (/软件|系统授权|正版授权|license/i.test(clean)) {
    return { itemKind: 'goods', goodsSubType: 'software' };
  }
  if (/电脑|计算机|服务器|交换机|路由器|投影|打印机|空调|显示器|终端|摄像头|示波器|仪器|设备/.test(clean)) {
    return { itemKind: 'goods', goodsSubType: 'equipment' };
  }
  return { itemKind: 'goods', goodsSubType: 'general' };
}

function parseNumberCell(raw: string): number {
  const cleaned = (raw || '').replace(/[¥￥,\s元]/g, '').trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 解析标准 .xlsx 工作簿（纯 JSZip + @xmldom/xmldom，零高危依赖），
 * 支持任意常见采购表头（品名/物资名称/型号/规格/数量/单位/单价/金额/品牌/主要技术参数），
 * 自动识别是否为采购明细表并逐行分项拆解，绝不遗漏或合并多物品。
 */
export async function parseXlsxBuffer(buffer: ArrayBuffer): Promise<SpreadsheetParseResult> {
  const zip = await JSZip.loadAsync(buffer);
  const parser = new XmlDomParser();

  // 1. 解析 sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    const ssDoc = parser.parseFromString(ssXml, 'application/xml') as unknown as XmlNode;
    const sis = toArr(ssDoc.getElementsByTagName?.('si'));
    for (const si of sis) {
      const ts = toArr(si.getElementsByTagName?.('t'));
      const joined = ts.map((t) => t.textContent || '').join('');
      sharedStrings.push(joined);
    }
  }

  // 2. 找到第一个工作表（兼容 sheet1.xml 或自定义路径）
  const sheetFile =
    zip.file('xl/worksheets/sheet1.xml') ||
    Object.values(zip.files).find((f) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(f.name));
  if (!sheetFile) {
    return { isProcurementList: false, headers: [], items: [], rawRows: [], summaryText: '' };
  }

  const sheetXml = await sheetFile.async('string');
  const sheetDoc = parser.parseFromString(sheetXml, 'application/xml') as unknown as XmlNode;
  const rowNodes = toArr(sheetDoc.getElementsByTagName?.('row'));

  const rawRows: string[][] = [];
  for (const rNode of rowNodes) {
    const cells = toArr(rNode.getElementsByTagName?.('c'));
    const rowArr: string[] = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const ref = c.getAttribute?.('r') || '';
      const colIdx = ref ? colRefToIndex(ref) : i;
      const cellType = c.getAttribute?.('t') || '';
      let val = '';

      if (cellType === 'inlineStr') {
        const ts = toArr(c.getElementsByTagName?.('t'));
        val = ts.map((t) => t.textContent || '').join('');
      } else {
        const vNode = toArr(c.getElementsByTagName?.('v'))[0];
        const rawV = vNode?.textContent ?? '';
        if (cellType === 's') {
          const idx = parseInt(rawV, 10);
          val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else {
          val = rawV;
        }
      }

      const cleanVal = val.replace(/\r?\n/g, '').replace(/\s+/g, ' ').trim();
      if (colIdx >= 0) {
        while (rowArr.length <= colIdx) rowArr.push('');
        rowArr[colIdx] = cleanVal;
      } else {
        rowArr.push(cleanVal);
      }
    }
    if (rowArr.some((cell) => cell.length > 0)) {
      rawRows.push(rowArr);
    }
  }

  return parseRowsToProcurementItems(rawRows);
}

/**
 * 解析 CSV / TSV 文本为采购明细
 */
export function parseCsvText(csvText: string): SpreadsheetParseResult {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rawRows = lines.map((line) => {
    const delim = line.includes('\t') ? '\t' : ',';
    return line.split(delim).map((cell) => cell.replace(/^"|"$/g, '').trim());
  });
  return parseRowsToProcurementItems(rawRows);
}

/**
 * 通用二维表格行 → 采购明细智能表头识别器
 */
export function parseRowsToProcurementItems(rawRows: string[][]): SpreadsheetParseResult {
  if (rawRows.length < 2) {
    return { isProcurementList: false, headers: rawRows[0] || [], items: [], rawRows, summaryText: '' };
  }

  // 在前 5 行中查找表头行（兼容顶部有大标题如“xxx采购清单”的表格）
  let headerRowIdx = -1;
  let colMap = {
    name: -1,
    brand: -1,
    model: -1,
    spec: -1,
    techParams: -1,
    quantity: -1,
    unit: -1,
    unitPrice: -1,
    amount: -1,
  };

  for (let r = 0; r < Math.min(5, rawRows.length); r++) {
    const row = rawRows[r];
    const candidate = {
      name: -1,
      brand: -1,
      model: -1,
      spec: -1,
      techParams: -1,
      quantity: -1,
      unit: -1,
      unitPrice: -1,
      amount: -1,
    };
    row.forEach((rawCell, idx) => {
      const h = rawCell.replace(/[*＊\s()（）:：]/g, '');
      if (!h) return;
      if (candidate.name < 0 && /^(品名|物资名称|商品名称|物品名称|货物名称|设备名称|服务名称|采购内容|名称|项目名称)$/.test(h)) {
        candidate.name = idx;
      } else if (candidate.name < 0 && /(品名|物资名称|商品名称|物品名称|货物名称|设备名称|服务名称)/.test(h)) {
        candidate.name = idx;
      } else if (candidate.brand < 0 && /^(品牌|厂家|材质)$/.test(h)) {
        candidate.brand = idx;
      } else if (candidate.spec < 0 && /^(规格型号|型号规格)$/.test(h)) {
        candidate.spec = idx;
      } else if (candidate.model < 0 && /^(型号|款式|材质)$/.test(h)) {
        candidate.model = idx;
      } else if (candidate.spec < 0 && /^(规格|尺寸)$/.test(h)) {
        candidate.spec = idx;
      } else if (candidate.techParams < 0 && /(技术参数|参数|配置|要求|说明|备注)/.test(h)) {
        candidate.techParams = idx;
      } else if (candidate.quantity < 0 && /^(数量|采购数量|台件|批量)$/.test(h)) {
        candidate.quantity = idx;
      } else if (candidate.unit < 0 && /^(单位|计量单位)$/.test(h)) {
        candidate.unit = idx;
      } else if (candidate.unitPrice < 0 && /(单价|预算单价|报价单价)/.test(h)) {
        candidate.unitPrice = idx;
      } else if (candidate.amount < 0 && /(金额|总价|合价|小计|预算金额)/.test(h)) {
        candidate.amount = idx;
      }
    });

    const hitScore =
      (candidate.name >= 0 ? 2 : 0) +
      (candidate.quantity >= 0 ? 1 : 0) +
      (candidate.unitPrice >= 0 || candidate.amount >= 0 ? 2 : 0) +
      (candidate.unit >= 0 ? 1 : 0);

    if (hitScore >= 4) {
      headerRowIdx = r;
      colMap = candidate;
      break;
    }
  }

  if (headerRowIdx < 0 || colMap.name < 0) {
    return {
      isProcurementList: false,
      headers: rawRows[0] || [],
      items: [],
      rawRows,
      summaryText: rawRows.slice(0, 10).map((r) => r.join(' | ')).join('\n'),
    };
  }

  const headers = rawRows[headerRowIdx];
  const items: ProcurementItem[] = [];

  for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    const rawName = (row[colMap.name] || '').trim();
    if (!rawName) continue;
    // 跳过“合计 / 总计 / 小计”汇总行
    if (/^(合计|总计|小计|总金额|共计|备注)/.test(rawName)) continue;

    let quantity = colMap.quantity >= 0 ? parseNumberCell(row[colMap.quantity]) : 1;
    let unitPrice = colMap.unitPrice >= 0 ? parseNumberCell(row[colMap.unitPrice]) : 0;
    const amount = colMap.amount >= 0 ? parseNumberCell(row[colMap.amount]) : 0;

    if (quantity <= 0) quantity = 1;
    if (unitPrice <= 0 && amount > 0 && quantity > 0) {
      unitPrice = Math.round((amount / quantity) * 100) / 100;
    }
    if (unitPrice <= 0 && amount <= 0) continue;

    const rawUnit = colMap.unit >= 0 ? row[colMap.unit] || '' : '';
    const { itemKind, goodsSubType } = inferItemKindAndSubType(rawName, rawUnit);
    const unit = normalizeUnitFromSheet(rawUnit, itemKind);

    const brand = colMap.brand >= 0 && row[colMap.brand] ? row[colMap.brand] : '/';
    const modelStr = colMap.model >= 0 ? row[colMap.model] || '' : '';
    const specStr = colMap.spec >= 0 ? row[colMap.spec] || '' : '';
    const combinedSpec = [modelStr, specStr].filter(Boolean).join(' ').trim() || '/';
    const techParams =
      colMap.techParams >= 0 && row[colMap.techParams]
        ? row[colMap.techParams]
        : combinedSpec !== '/'
          ? combinedSpec
          : '/';

    items.push({
      id: `item_sheet_${Date.now()}_${items.length}`,
      name: rawName,
      itemKind,
      goodsSubType,
      unitPrice,
      quantity,
      brand,
      spec: combinedSpec,
      techParams,
      unit,
      acceptanceResult: '合格',
    });
  }

  const summaryLines = items.map(
    (it, i) =>
      `${i + 1}. ${it.name} | 规格型号:${it.spec} | 数量:${it.quantity}${it.unit} | 单价:¥${it.unitPrice} | 小计:¥${(it.unitPrice * it.quantity).toFixed(2)}`
  );

  return {
    isProcurementList: items.length > 0,
    headers,
    items,
    rawRows,
    summaryText: summaryLines.join('\n'),
  };
}
