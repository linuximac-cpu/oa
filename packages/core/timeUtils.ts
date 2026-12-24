/**
 * 统一北京时间（Asia/Shanghai，UTC+8）日期时间格式化工具，
 * 避免 Electron / Node 在不同系统时区或 UTC ISO 切片下出现时间偏差 8 小时。
 */
const BEIJING_TZ = 'Asia/Shanghai';

function toDate(input?: string | number | Date): Date {
  if (!input) return new Date();
  if (input instanceof Date) return input;
  const d = new Date(input);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function getBeijingParts(input?: string | number | Date): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
} {
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: BEIJING_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(toDate(input));
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  // 部分 Node 版本在午夜可能返回 hour="24"，规范为 "00"
  const rawHour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: rawHour === '24' ? '00' : rawHour,
    minute: get('minute'),
    second: get('second'),
  };
}

/** YYYY-MM-DD（北京时间） */
export function formatBeijingDate(input?: string | number | Date): string {
  const p = getBeijingParts(input);
  return `${p.year}-${p.month}-${p.day}`;
}

/** YYYY-MM（北京时间） */
export function formatBeijingYearMonth(input?: string | number | Date): string {
  const p = getBeijingParts(input);
  return `${p.year}-${p.month}`;
}

/** HH:mm:ss（北京时间） */
export function formatBeijingTime(input?: string | number | Date): string {
  const p = getBeijingParts(input);
  return `${p.hour}:${p.minute}:${p.second}`;
}

/** YYYY-MM-DD HH:mm:ss（北京时间） */
export function formatBeijingDateTime(input?: string | number | Date): string {
  const p = getBeijingParts(input);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** YYYY-MM-DD_HH-mm-ss（适用于本地截图/日志文件名，北京时间） */
export function formatBeijingFileStamp(input?: string | number | Date): string {
  const p = getBeijingParts(input);
  return `${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}`;
}
