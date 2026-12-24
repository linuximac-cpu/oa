export interface OaExtractedInfo {
  projectName: string;
  budgetAmount: number | null;
  fundingSource: string;
  applyReason: string;
  applicantName?: string;
  applicantDept?: string;
  oaDate?: string;
}

export function extractFromOaDocument(input: {
  title: string;
  body: string;
  applicantName?: string;
  applicantDept?: string;
  oaDate?: string;
}): OaExtractedInfo {
  const title = (input.title || '').trim();
  const body = (input.body || '').trim();

  let projectName = title
    .replace(/^请示报告文件传阅单[-—_：\s]*/u, '')
    .replace(/^.*?关于/u, '')
    .replace(/(?:的请示报告|的请示|的报告|报告|请示)$/u, '')
    .trim();

  if (/^采购(.{2,})$/u.test(projectName) && !projectName.endsWith('采购') && !projectName.endsWith('项目')) {
    projectName = `${projectName.replace(/^采购/u, '')}采购`;
  }
  if (!projectName) projectName = title;

  let budgetAmount: number | null = null;
  const budgetMatch =
    body.match(/(?:本次采购预算|预算金额|采购预算|预算总额|预算)[为约共计：:\s]*([0-9]+(?:\.[0-9]{1,2})?)\s*(万元|万|元)/u) ||
    body.match(/金额[为约共计：:\s]*([0-9]+(?:\.[0-9]{1,2})?)\s*(万元|万|元)/u);
  if (budgetMatch) {
    const val = parseFloat(budgetMatch[1]);
    const unit = budgetMatch[2];
    budgetAmount = unit.includes('万') ? Math.round(val * 10000 * 100) / 100 : val;
  }

  let fundingSource = '';
  const fundMatch =
    body.match(/(?:拟从|由|从|在)([^，,。；;\n]{2,40}?经费[^，,。；;\n]{0,12}?)(?:中列支|列支|中支出|支出|中开支|开支)/u) ||
    body.match(/经费来源[为：:\s]*([^，,。；;\n]{2,50})/u) ||
    body.match(/(?:拟从|由|从)([^，,。；;\n]{3,40}?)(?:中列支|列支|中支出)/u);
  if (fundMatch) {
    fundingSource = fundMatch[1].trim();
  }

  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^尊敬的|^各位领导|^领导[：:]?$/u.test(l))
    .filter((l) => !/^妥否[，,]?请批示|^特此请示|^以上报告/u.test(l))
    .filter((l) => !/^附件[：:]/u.test(l));

  const reasonParagraphs = lines.filter(
    (l) => !/^(?:本次采购预算|预算金额|经费拟从).*?(?:列支|支出)[。.]?$/u.test(l)
  );
  const applyReason = (reasonParagraphs.length > 0 ? reasonParagraphs : lines).join('\n').trim();

  let oaDate = input.oaDate || '';
  const dm = oaDate.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (dm) {
    oaDate = `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}`;
  }

  return {
    projectName,
    budgetAmount,
    fundingSource,
    applyReason,
    applicantName: input.applicantName?.trim(),
    applicantDept: input.applicantDept?.trim(),
    oaDate,
  };
}
