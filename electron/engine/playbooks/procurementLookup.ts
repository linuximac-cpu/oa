import type { Frame, Page, Request, Response, Route } from 'playwright-core';
import type { PageAgent } from '../pageAgent';

const searchBox = 'input[placeholder*="追踪号"][placeholder*="项目名称"][placeholder*="项目号"]';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 首页、顶部标签和列表可在不同 frame。只从同一个可见内容区收集页签、搜索框和表头。 */
async function inspect(frame: Frame, action?: 'menu' | 'all' | 'draft' | 'search') {
  return frame.evaluate(({ action, searchBox }) => {
    const visible = (e: HTMLElement) => e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible' &&
      !e.closest('[hidden], [aria-hidden="true"], .el-tab-pane.is-hidden');
    const elements = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible);
    const compact = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');
    const label = (el: HTMLElement) => compact(el.innerText || (el instanceof HTMLInputElement ? el.value : '') || el.title ||
      el.getAttribute('aria-label') || '');
    const text = compact(document.body?.innerText || '');
    const home = /我要采购|我要合同备案|您没有最新动态/.test(text);
    const controls = elements('button, a, li, span, [role="tab"], [role="menuitem"], [role="button"], [onclick], [title], input[type="button"], .search-icon');
    const active = (e: HTMLElement) => {
      const selected = e.closest<HTMLElement>('[aria-selected="true"], .active, .selected, .is-active, .current, .layui-this');
      return !!selected && label(selected) === label(e);
    };
    const menu = controls.filter(e => label(e) === '我的采购项目' && !e.closest('[role="tab"], .tabs, .breadcrumb, .nav-tabs, .tabs-title'));
    const tabs = (name: string) => controls.filter(e => label(e).replace(/\(\d+\)$/, '') === name);
    const all = tabs('全部');
    const drafts = tabs('草稿箱');
    const boxes = elements(searchBox) as HTMLInputElement[];
    const headerSelector = 'thead th, thead td, tr:first-child th';
    const tables = Array.from(document.querySelectorAll('table')).filter(visible).filter(table => {
      const labels = Array.from(table.querySelectorAll<HTMLElement>(headerSelector))
        .filter(visible).map(label);
      return ['追踪号', '项目名称', '提交时间', '预算', '进度', '操作'].every(key => labels.includes(key));
    });
    const tableIndex = Array.from(document.querySelectorAll('table')).indexOf(tables[0]);
    const list = boxes.length === 1 && tables.length === 1 && all.length > 0 && drafts.length > 0 &&
      ['准备中', '执行中', '已成交'].every(name => tabs(name).length > 0);
    const rows = list ? Array.from(tables[0].querySelectorAll<HTMLElement>('tr'))
      .filter(r => visible(r) && !r.closest('thead') && r.querySelector('td') && label(r)) : [];
    const emptyText = /暂无数据|暂无记录|没有找到相关的数据|未查询到|未查到|没有相关记录|共0[条项]/;
    const data = rows.filter(r => !emptyText.test(label(r)) || r.querySelectorAll('td').length > 1);
    const empty = !!list && !data.length && (rows.some(r => emptyText.test(label(r))) ||
      /共0[条项]/.test(text) || elements('.el-table__empty-text, .ant-empty, .no-data, .empty').some(e => emptyText.test(label(e))));
    const busy = /加载中|查询中|正在加载/.test(text) ||
      elements('[aria-busy="true"], .el-loading-mask, .layui-layer-loading, .loading-mask, .ant-spin-spinning, .loading').length > 0;
    const failed = /加载失败|加载出错|查询失败|查询出错|请求失败|网络错误|网络异常|系统异常|服务异常|请刷新|请登录|登录失效|请重新登录|会话已过期/.test(text) ||
      elements('input[type="password"], .el-message--error, .ant-alert-error').length > 0;
    const selected = drafts.some(active) ? 'draft' as const : all.some(active) ? 'all' as const : undefined;
    const filtered = ['准备中', '执行中', '已成交'].some(name => tabs(name).some(active));
    let clicked = false;
    if (action && !failed && !busy && (action === 'menu' || list)) {
      const candidates = action === 'menu' ? menu.sort((a,b) =>
        Number(!!b.closest('aside, nav, .menu, [role="navigation"]')) - Number(!!a.closest('aside, nav, .menu, [role="navigation"]')))
        : action === 'all' ? all : action === 'draft' ? drafts
        : controls.filter(e => /^(搜索|查询|检索)$/.test(label(e)) || (!label(e) && e.matches('.search-icon')));
      const target = candidates[0];
      if (target) {
        const btn = target.closest<HTMLElement>('button, a, input, [role="button"], [onclick]') || target;
        const unsafe = btn.matches(':disabled,[aria-disabled="true"]') ||
          ((btn instanceof HTMLButtonElement || btn instanceof HTMLInputElement) && btn.type === 'submit' && !!btn.form) ||
          /提交|保存|发送|删除|发起|新建|申请|我要采购|作废|审批/.test(compact([label(btn), btn.title, btn.getAttribute('aria-label')].join('')));
        if (unsafe) throw new Error('拒绝操作可能写入的控件');
        target.click();
        clicked = true;
      }
    }
    const headers = list ? Array.from(tables[0].querySelectorAll<HTMLElement>(headerSelector)).map(label) : [];
    const records = data.map(row => {
      const cells = Array.from(row.querySelectorAll<HTMLElement>('td'));
      const field = (key: string) => cells[headers.indexOf(key)]?.innerText.trim() || '';
      return { name: field('项目名称'), trackingNo: field('追踪号'), status: field('进度') };
    });
    return {
      home, hasMenu: menu.length > 0, filtered,
      hasTitle: (list && text.includes('我的采购项目')) ||
        elements('[role="tab"], .tabs, .breadcrumb, .tabs-title, .layui-tab-title, .nav-tabs').some(e => label(e).includes('我的采购项目')),
      hasSearch: boxes.length > 0, list: !!list, tableIndex, busy, failed, empty, selected, clicked,
      noDrafts: drafts.some(e => label(e) === '草稿箱(0)'),
      value: boxes[0]?.value, rows: records,
    };
  }, { action, searchBox });
}

export interface ProjectLookup {
  frame: Frame;
  empty: boolean;
  draft: boolean;
  rows: { name: string; trackingNo: string; status: string }[];
}

/** 旧版独立列表返回 undefined。识别到门户后，任何失败都不能回退扫描首页或后台标签。 */
export async function queryMyProjects(page: Page, agent: PageAgent, term: string): Promise<ProjectLookup | undefined> {
  const frames = async () => {
    const result = [];
    for (const frame of page.frames()) {
      if (await agent.isFrameVisuallyHidden(frame)) continue;
      const ui = await inspect(frame).catch(() => null);
      if (ui) result.push({ frame, ui });
    }
    return result;
  };
  const first = await frames();
  if (!/\/sfw2\/user\/index\.jsp/i.test(page.url()) &&
      !first.some(({ ui }) => ui.home || ui.hasSearch || ui.list)) return;
  if (!term) throw new Error('缺少采购查询条件');

  // 只允许读请求。不能用 POST 搜索、页面报错或请求未完成时的空表证明“未发起”。
  let failed = false;
  const pending = new Set<Request>();
  const relevant = (req: Request) => ['xhr', 'fetch', 'document'].includes(req.resourceType());
  const guard = async (route: Route) => {
    const req = route.request();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
      failed = true;
      return route.abort();
    }
    if (relevant(req)) pending.add(req);
    return route.fallback();
  };
  const done = (req: Request) => { pending.delete(req); };
  const error = (req: Request) => { if (pending.delete(req)) failed = true; };
  const response = (res: Response) => { if (pending.has(res.request()) && res.status() >= 400) failed = true; };
  await page.route('**/*', guard);
  page.on('requestfinished', done).on('requestfailed', error).on('response', response);
  try {
    let opened = false;
    const waitList = async (tab?: 'all' | 'draft') => {
      const end = Date.now() + 10000;
      do {
        const current = await frames();
        if (failed || current.some(f => f.ui.failed)) throw new Error('采购列表查询失败或出现非只读请求');
        const lists = current.filter(f => f.ui.list);
        if (lists.length > 1) throw new Error('未能唯一确定当前项目列表');
        const list = lists[0];
        const idle = !pending.size && !current.some(f => f.ui.busy);
        if (idle && list && current.some(f => f.ui.hasTitle) && (!tab || list.ui.selected === tab)) return list;
        if (idle && !list && !opened && current.some(f => f.ui.home || f.ui.hasMenu)) {
          const menu = current.find(f => f.ui.hasMenu);
          if (menu) opened = (await inspect(menu.frame, 'menu')).clicked;
        }
        await pause(180);
      } while (Date.now() < end);
      throw new Error('未确认我的采购项目列表及当前页签已加载');
    };

    const search = async (draft: boolean) => {
      let list = await waitList();
      const tab = draft ? 'draft' : 'all';
      if (list.ui.selected !== tab && (draft || list.ui.selected || list.ui.filtered)) {
        if (!(await inspect(list.frame, tab)).clicked) throw new Error('不能安全切换采购状态页签');
        list = await waitList(tab);
      }
      const { frame } = list;
      const input = frame.locator(searchBox + ':visible');
      // 只接受本轮输入之后的结果刷新，不能把原本显示的“暂无数据”当作新查询的回执。
      const changes = await frame.evaluateHandle(index => {
        const table = document.querySelectorAll('table')[index];
        let count = 0;
        const observer = new MutationObserver(records => {
          if (records.some(r => !(r.target instanceof Element ? r.target : r.target.parentElement)?.closest('thead'))) count++;
        });
        observer.observe(table, { childList: true, characterData: true, subtree: true });
        return { count: () => table.isConnected ? count : -1, stop: () => observer.disconnect() };
      }, list.ui.tableIndex);
      try {
        await input.fill(term, { timeout: 2500 });
        const trigger = await inspect(frame, 'search');
        if (!trigger.clicked && !trigger.busy && !trigger.failed) {
          if (await input.evaluate(el => !!el.closest('form'))) throw new Error('禁止回车提交表单');
          await input.press('Enter', { timeout: 2000 });
        }
        const end = Date.now() + 10000;
        let previous = '';
        do {
          await pause(300);
          const result = await waitList(list.ui.selected);
          if (result.frame !== frame || result.ui.filtered || result.ui.value !== term) throw new Error('查询页签或搜索条件已变化');
          const version = await changes.evaluate(v => v.count());
          const signature = JSON.stringify([version, result.ui.rows, result.ui.empty]);
          if (failed) throw new Error('采购列表存在请求异常');
          if (version && previous === signature && !pending.size && (result.ui.rows.length || result.ui.empty)) return result;
          previous = signature;
        } while (Date.now() < end);
        throw new Error('未确认本次采购查询已返回结果');
      } finally {
        await changes.evaluate(v => v.stop()).catch(() => {});
        await changes.dispose();
      }
    };

    const all = await search(false);
    if (!all.ui.empty || all.ui.noDrafts) return { frame: all.frame, empty: all.ui.empty, draft: false, rows: all.ui.rows };
    const drafts = await search(true);
    return { frame: drafts.frame, empty: drafts.ui.empty, draft: true, rows: drafts.ui.rows };
  } finally {
    await page.unroute('**/*', guard);
    page.off('requestfinished', done).off('requestfailed', error).off('response', response);
  }
}
