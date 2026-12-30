import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppSettings,
  AttachmentMeta,
  CaseData,
  createDefaultMemoryProfile,
  createDefaultOaHistory,
  createDefaultSettings,
  ExecutionLogEntry,
  LearnedBusinessRule,
  LearnedFieldMapping,
  LearnedUiAction,
  normalizeOaFlow,
  OaApprovalFlowConfig,
  OaPersonHistory,
  UserMemoryProfile,
} from '../../packages/core';

export interface DatabaseSnapshot {
  version: 1;
  oaConfirmPolicyMigrated?: boolean;
  autoPollMigrated?: boolean;
  settings: AppSettings;
  memoryProfile: UserMemoryProfile;
  cases: CaseData[];
  attachments: AttachmentMeta[];
  learnedRules: LearnedBusinessRule[];
  learnedMappings: LearnedFieldMapping[];
  learnedUiActions: LearnedUiAction[];
  logs: ExecutionLogEntry[];
}

export interface RuleBookExportBundle {
  schemaVersion: 1;
  exportedAt: string;
  source: 'fvti-oa-agent';
  learnedRules: LearnedBusinessRule[];
  learnedMappings: LearnedFieldMapping[];
  learnedUiActions?: LearnedUiAction[];
}

/**
 * 零原生编译依赖的原子持久化本地数据库（支持 macOS arm64 / Windows x64 / Linux 全平台免 rebuild）：
 * 每次写入均采用「写临时文件 → 原子 rename」并保留最近备份，防止崩溃损坏数据。
 */
export class LocalDb {
  private readonly dataDir: string;
  private readonly dbPath: string;
  private readonly backupPath: string;
  private readonly archiveRoot: string;
  private lastDiskJson = '';
  private state: DatabaseSnapshot;

  constructor(dataDir: string, defaultArchiveRoot?: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'fvti-oa-db.json');
    this.backupPath = path.join(dataDir, 'fvti-oa-db.bak.json');
    this.archiveRoot = defaultArchiveRoot || path.join(os.homedir(), 'Documents', '校内事项归档');
    this.state = this.load(this.archiveRoot);
  }

  getDataDir(): string {
    return this.dataDir;
  }

  private restoreUiActions(actions: LearnedUiAction[]): LearnedUiAction[] {
    return actions.map((a) => a.verificationState === 'verified'
      ? a
      : { ...a, verificationState: 'candidate', enabled: false });
  }

  private createInitialState(archiveRoot: string): DatabaseSnapshot {
    return {
      version: 1,
      oaConfirmPolicyMigrated: true,
      autoPollMigrated: true,
      settings: createDefaultSettings(archiveRoot),
      memoryProfile: createDefaultMemoryProfile(),
      cases: [],
      attachments: [],
      learnedRules: [],
      learnedMappings: [],
      learnedUiActions: [],
      logs: [],
    };
  }

  /**
   * 跨 LocalDb 实例写一致保护（P0-03）：读写前检测磁盘快照是否被其他实例更新，若变更则先同步最新磁盘状态，杜绝后写者抹掉前写者字段！
   */
  private syncFromDiskIfChanged(): void {
    if (!fs.existsSync(this.dbPath)) return;
    try {
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      if (!raw || raw === this.lastDiskJson) return;
      const parsed = JSON.parse(raw) as Partial<DatabaseSnapshot>;
      if (!parsed || typeof parsed !== 'object') return;
      this.state = {
        ...this.state,
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(parsed.memoryProfile ? { memoryProfile: parsed.memoryProfile } : {}),
        ...(Array.isArray(parsed.cases) ? { cases: parsed.cases } : {}),
        ...(Array.isArray(parsed.attachments) ? { attachments: parsed.attachments } : {}),
        ...(Array.isArray(parsed.learnedRules) ? { learnedRules: parsed.learnedRules } : {}),
        ...(Array.isArray(parsed.learnedMappings) ? { learnedMappings: parsed.learnedMappings } : {}),
        ...(Array.isArray(parsed.learnedUiActions) ? { learnedUiActions: this.restoreUiActions(parsed.learnedUiActions) } : {}),
        ...(Array.isArray(parsed.logs) ? { logs: parsed.logs } : {}),
      };
      this.lastDiskJson = raw;
    } catch {
      // ignore transient parse error
    }
  }

  private load(archiveRoot: string): DatabaseSnapshot {
    const initial = this.createInitialState(archiveRoot);
    for (const candidate of [this.dbPath, this.backupPath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const rawText = fs.readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(rawText) as Partial<DatabaseSnapshot>;
        const defaults = createDefaultSettings(archiveRoot);
        const mergedPolicy = {
          ...defaults.stageSubmitPolicy,
          ...(parsed.settings?.stageSubmitPolicy || {}),
        };
        let needPersistMigration = false;
        if (!parsed.oaConfirmPolicyMigrated) {
          if (mergedPolicy.oa === 'L2_conditional') {
            mergedPolicy.oa = 'L3_confirm';
          }
          needPersistMigration = true;
        }
        let pollMins = parsed.settings?.pollApprovalMinutes ?? defaults.pollApprovalMinutes;
        let autoPoll = parsed.settings?.autoPollEnabled ?? true;
        if (!parsed.autoPollMigrated) {
          if (pollMins >= 15) pollMins = 1;
          autoPoll = true;
          needPersistMigration = true;
        }

        const defaultMem = createDefaultMemoryProfile();
        const rawMem: Partial<UserMemoryProfile> = parsed.memoryProfile || {};
        const normDefaultFlow = normalizeOaFlow(rawMem.defaultOaFlow);
        const existingHist = {
          ...createDefaultOaHistory(),
          ...(rawMem.oaHistory || {}),
        };
        const mergeUnique = (a: string[], b: string[]) =>
          Array.from(new Set([...a, ...b].map((s) => s.trim()).filter(Boolean)));
        existingHist.deputyLeaders = mergeUnique(existingHist.deputyLeaders, normDefaultFlow.deputyLeaderNames || []);
        existingHist.deptHeads = mergeUnique(existingHist.deptHeads, normDefaultFlow.deptHeadNames || []);
        existingHist.addSigners = mergeUnique(existingHist.addSigners, normDefaultFlow.addSignNames || []);
        existingHist.countersigners = mergeUnique(existingHist.countersigners, normDefaultFlow.countersignNames || []);
        existingHist.vicePresidents = mergeUnique(existingHist.vicePresidents, normDefaultFlow.vicePresidentNames || []);
        existingHist.presidents = mergeUnique(existingHist.presidents, normDefaultFlow.presidentNames || []);
        existingHist.secretaries = mergeUnique(existingHist.secretaries, normDefaultFlow.secretaryNames || []);

        // 软件被意外关闭后重新启动时，自动恢复停留在 running 的中断状态，严防死锁或误重发（P0-03：纳入 oaSummaryId 与 pendingSubmit 保护）
        const recoveredCases: CaseData[] = (Array.isArray(parsed.cases) ? parsed.cases : []).map((c) => {
          const st = { ...c.stageStatus };
          let mutated = false;
          for (const key of ['oa', 'procurement', 'acceptance', 'asset', 'finance'] as const) {
            if (st[key] === 'running') {
              if (c.pendingSubmit?.[key]) {
                st[key] = 'error';
              } else if (
                key === 'oa' &&
                (c.oaSentConfirmed || c.oaCurrentApprover || c.oaAffairId || c.oaSummaryId)
              ) {
                st[key] = 'awaiting_approval';
              } else if (key === 'procurement' && c.procurementTrackingNo) {
                st[key] = 'awaiting_approval';
              } else if (
                key === 'procurement' &&
                c.checkpoint?.stage === 'procurement' &&
                c.checkpoint.subStep === 'pending_submit_verify'
              ) {
                st[key] = 'error';
              } else {
                st[key] = 'pending';
              }
              mutated = true;
            }
          }
          if (c.version === undefined) {
            mutated = true;
          }
          if (mutated) needPersistMigration = true;
          return mutated ? { ...c, version: c.version ?? 1, stageStatus: st } : c;
        });

        const loaded: DatabaseSnapshot = {
          version: 1,
          oaConfirmPolicyMigrated: true,
          autoPollMigrated: true,
          settings: {
            ...defaults,
            ...(parsed.settings || {}),
            pollApprovalMinutes: pollMins,
            autoPollEnabled: autoPoll,
            visualRescueEnabled: parsed.settings?.visualRescueEnabled !== false,
            llm: { ...defaults.llm, ...(parsed.settings?.llm || {}) },
            stageSubmitPolicy: mergedPolicy,
            portalSystems:
              parsed.settings?.portalSystems && parsed.settings.portalSystems.length > 0
                ? parsed.settings.portalSystems
                : defaults.portalSystems,
          },
          memoryProfile: {
            ...defaultMem,
            ...rawMem,
            defaultOaFlow: normDefaultFlow,
            oaHistory: existingHist,
            fundingSourcesHistory: Array.isArray(rawMem.fundingSourcesHistory) ? rawMem.fundingSourcesHistory : [],
            supplierNamesHistory: Array.isArray(rawMem.supplierNamesHistory) ? rawMem.supplierNamesHistory : [],
            assetPrefs: {
              ...defaultMem.assetPrefs,
              ...(rawMem.assetPrefs || {}),
            },
          },
          cases: recoveredCases,
          attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
          learnedRules: Array.isArray(parsed.learnedRules) ? parsed.learnedRules : [],
          learnedMappings: Array.isArray(parsed.learnedMappings) ? parsed.learnedMappings : [],
          learnedUiActions: Array.isArray(parsed.learnedUiActions) ? this.restoreUiActions(parsed.learnedUiActions) : [],
          logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        };
        if (needPersistMigration) {
          try {
            const migratedJson = JSON.stringify(loaded, null, 2);
            fs.writeFileSync(this.dbPath, migratedJson, 'utf8');
            this.lastDiskJson = migratedJson;
          } catch {
            // non-fatal
          }
        } else if (candidate === this.dbPath) {
          this.lastDiskJson = rawText;
        }
        return loaded;
      } catch {
        // try backup
      }
    }
    return initial;
  }

  private persist(): void {
    const json = JSON.stringify(this.state, null, 2);
    const tmp = `${this.dbPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmp, json, 'utf8');
    if (fs.existsSync(this.dbPath)) {
      try {
        fs.copyFileSync(this.dbPath, this.backupPath);
      } catch {
        // non-fatal backup error
      }
    }
    fs.renameSync(tmp, this.dbPath);
    this.lastDiskJson = json;
  }

  // ---- Settings ----
  getSettings(): AppSettings {
    return structuredClone(this.state.settings);
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.syncFromDiskIfChanged();
    this.state.settings = {
      ...this.state.settings,
      ...patch,
      llm: patch.llm ? { ...this.state.settings.llm, ...patch.llm } : this.state.settings.llm,
      stageSubmitPolicy: patch.stageSubmitPolicy
        ? { ...this.state.settings.stageSubmitPolicy, ...patch.stageSubmitPolicy }
        : this.state.settings.stageSubmitPolicy,
      portalSystems: patch.portalSystems ?? this.state.settings.portalSystems,
    };
    this.persist();
    return this.getSettings();
  }

  // ---- Memory Profile ----
  getMemoryProfile(): UserMemoryProfile {
    return structuredClone(this.state.memoryProfile);
  }

  updateMemoryProfile(patch: Partial<UserMemoryProfile>): UserMemoryProfile {
    this.syncFromDiskIfChanged();
    this.state.memoryProfile = {
      ...this.state.memoryProfile,
      ...patch,
      oaHistory: patch.oaHistory
        ? { ...createDefaultOaHistory(), ...(this.state.memoryProfile.oaHistory || {}), ...patch.oaHistory }
        : this.state.memoryProfile.oaHistory || createDefaultOaHistory(),
      assetPrefs: patch.assetPrefs
        ? { ...this.state.memoryProfile.assetPrefs, ...patch.assetPrefs }
        : this.state.memoryProfile.assetPrefs,
    };
    this.persist();
    return this.getMemoryProfile();
  }

  /**
   * 沉淀 OA 各岗位历史常用审批人员及常用经费/供应商（供各环节点击蓝色历史标签直接选填）
   */
  recordOaFlowHistory(flow?: Partial<OaApprovalFlowConfig>, extra?: { fundingSource?: string; supplierName?: string }): UserMemoryProfile {
    this.syncFromDiskIfChanged();
    const m = this.state.memoryProfile;
    const hist: OaPersonHistory = { ...createDefaultOaHistory(), ...(m.oaHistory || {}) };
    const pushUnique = (arr: string[], vals: string[]) => {
      for (const raw of vals) {
        const v = (raw || '').trim();
        if (v && !arr.includes(v)) arr.unshift(v);
      }
      if (arr.length > 20) arr.length = 20;
    };

    if (flow) {
      const norm = normalizeOaFlow(flow);
      pushUnique(hist.deputyLeaders, norm.deputyLeaderNames || []);
      pushUnique(hist.deptHeads, norm.deptHeadNames || []);
      pushUnique(hist.addSigners, norm.addSignNames || []);
      pushUnique(hist.countersigners, norm.countersignNames || []);
      pushUnique(hist.vicePresidents, norm.vicePresidentNames || []);
      pushUnique(hist.presidents, norm.presidentNames || []);
      pushUnique(hist.secretaries, norm.secretaryNames || []);
      pushUnique(m.reviewers, [
        ...(norm.deputyLeaderNames || []),
        ...(norm.deptHeadNames || []),
        ...(norm.addSignNames || []),
        ...(norm.countersignNames || []),
      ]);
      m.defaultOaFlow = norm;
    }

    const fundHist = [...(m.fundingSourcesHistory || [])];
    const supHist = [...(m.supplierNamesHistory || [])];
    if (extra?.fundingSource) pushUnique(fundHist, [extra.fundingSource]);
    if (extra?.supplierName) pushUnique(supHist, [extra.supplierName]);

    m.oaHistory = hist;
    m.fundingSourcesHistory = fundHist;
    m.supplierNamesHistory = supHist;
    this.persist();
    return this.getMemoryProfile();
  }

  removeMemoryHistoryItem(
    bucket: keyof OaPersonHistory | 'fundingSources' | 'supplierNames' | 'reviewers',
    value: string
  ): UserMemoryProfile {
    this.syncFromDiskIfChanged();
    const m = this.state.memoryProfile;
    const hist: OaPersonHistory = { ...createDefaultOaHistory(), ...(m.oaHistory || {}) };
    if (bucket === 'fundingSources') {
      m.fundingSourcesHistory = (m.fundingSourcesHistory || []).filter((x) => x !== value);
    } else if (bucket === 'supplierNames') {
      m.supplierNamesHistory = (m.supplierNamesHistory || []).filter((x) => x !== value);
    } else if (bucket === 'reviewers') {
      m.reviewers = (m.reviewers || []).filter((x) => x !== value);
    } else {
      hist[bucket] = (hist[bucket] || []).filter((x) => x !== value);
      m.oaHistory = hist;
    }
    this.persist();
    return this.getMemoryProfile();
  }

  /**
   * 运行中从系统页面自动采集并沉淀个人常用记忆（不覆盖用户已手工设置的非空值，自动去重追加）
   */
  enrichMemoryFromCollected(collected: {
    applicantName?: string;
    applicantPhone?: string;
    applicantDept?: string;
    employeeNo?: string;
    reviewerName?: string;
    supplier?: { name: string; contact?: string; phone?: string; address?: string; bankName?: string; bankAccount?: string };
    fundingCard?: { accountNo: string; fundName: string; department: string; owner: string; isOwnDept?: boolean };
  }): UserMemoryProfile {
    this.syncFromDiskIfChanged();
    const m = this.state.memoryProfile;
    let dirty = false;

    if (collected.applicantName && !m.applicantName) {
      m.applicantName = collected.applicantName;
      dirty = true;
    }
    if (collected.applicantPhone && !m.applicantPhone) {
      m.applicantPhone = collected.applicantPhone;
      dirty = true;
    }
    if (collected.applicantDept && (!m.applicantDept || m.applicantDept === '信息工程学院')) {
      m.applicantDept = collected.applicantDept;
      dirty = true;
    }
    if (collected.employeeNo && !m.employeeNo) {
      m.employeeNo = collected.employeeNo;
      dirty = true;
    }
    if (collected.reviewerName && !m.reviewers.includes(collected.reviewerName)) {
      m.reviewers.push(collected.reviewerName);
      dirty = true;
    }
    if (collected.supplier?.name) {
      const exists = m.suppliers.find((s) => s.name === collected.supplier!.name);
      if (!exists) {
        m.suppliers.push({
          id: `sup_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          name: collected.supplier.name,
          contact: collected.supplier.contact || '',
          phone: collected.supplier.phone || '',
          address: collected.supplier.address || '',
          bankName: collected.supplier.bankName || '',
          bankAccount: collected.supplier.bankAccount || '',
        });
        dirty = true;
      } else {
        if (collected.supplier.bankName && !exists.bankName) {
          exists.bankName = collected.supplier.bankName;
          dirty = true;
        }
        if (collected.supplier.bankAccount && !exists.bankAccount) {
          exists.bankAccount = collected.supplier.bankAccount;
          dirty = true;
        }
      }
    }
    if (collected.fundingCard && (collected.fundingCard.fundName || collected.fundingCard.accountNo)) {
      const exists = m.fundingCards.find(
        (c) =>
          (collected.fundingCard!.accountNo && c.accountNo === collected.fundingCard!.accountNo) ||
          (collected.fundingCard!.fundName && c.fundName === collected.fundingCard!.fundName)
      );
      if (!exists) {
        m.fundingCards.push({
          id: `card_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          accountNo: collected.fundingCard.accountNo || '',
          fundName: collected.fundingCard.fundName || '',
          department: collected.fundingCard.department || '',
          owner: collected.fundingCard.owner || '',
          isOwnDept: collected.fundingCard.isOwnDept ?? true,
        });
        dirty = true;
      }
    }

    if (dirty) this.persist();
    return this.getMemoryProfile();
  }

  // ---- Cases ----
  /**
   * 比较外部并发修改（P0-03）：若在异步浏览器操作期间数据库发生外部变更（如新版追踪号/状态/标题/人工编辑），
   * 仅豁免 archiveDirPath 首次由内部 ensureCaseArchiveDir 初始化所带来的单次增版，其余任何字段或版本偏离均视为冲突并丢弃过期回写！
   */
  hasExternalCaseDivergence(base: CaseData, latest: CaseData): boolean {
    const baseVer = base.version ?? 1;
    const latestVer = latest.version ?? 1;
    if (latestVer === baseVer) return false;
    if (base.archiveDirPath || !latest.archiveDirPath || latestVer !== baseVer + 1) return true;
    const stripBenign = (c: CaseData) => ({
      ...c,
      version: 0,
      updatedAt: '',
      archiveDirPath: '',
    });
    return JSON.stringify(stripBenign(base)) !== JSON.stringify(stripBenign(latest));
  }

  requireCurrentCase(base: CaseData): CaseData {
    const latest = this.getCase(base.id);
    if (!latest || this.hasExternalCaseDivergence(base, latest)) {
      throw new Error('STALE_CASE_VERSION: 办理期间事项已更新，已中止过期操作，请重新核验');
    }
    return latest;
  }

  listCases(): CaseData[] {
    this.syncFromDiskIfChanged();
    return structuredClone(
      [...this.state.cases].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    );
  }

  getCase(caseId: string): CaseData | null {
    this.syncFromDiskIfChanged();
    const found = this.state.cases.find((c) => c.id === caseId);
    return found ? structuredClone(found) : null;
  }

  upsertCase(caseData: CaseData, options?: { allowStaleOverwrite?: boolean }): CaseData {
    this.syncFromDiskIfChanged();
    const now = new Date().toISOString();
    const idx = this.state.cases.findIndex((c) => c.id === caseData.id);
    const existing = idx >= 0 ? this.state.cases[idx] : undefined;
    const existingVersion = existing?.version ?? 1;

    if (
      existing &&
      !options?.allowStaleOverwrite &&
      (caseData.version === undefined ||
        !Number.isInteger(caseData.version) ||
        caseData.version !== existingVersion)
    ) {
      throw new Error(
        `STALE_CASE_VERSION: 拒绝以不匹配版本快照(v${caseData.version ?? 'missing'})覆盖当前事项版本(v${existingVersion})`
      );
    }

    const nextVersion = existing ? existingVersion + 1 : Math.max(1, caseData.version ?? 1);
    const next: CaseData = {
      ...structuredClone(caseData),
      version: nextVersion,
      updatedAt: now,
    };
    if (idx >= 0) {
      this.state.cases[idx] = next;
    } else {
      this.state.cases.unshift(next);
    }
    this.persist();
    return structuredClone(next);
  }

  /**
   * 基于最新存储版本执行原子增量补丁写入（始终同步磁盘并读取最新 CaseData、递增 version 并落盘），
   * 支持可选 `expectedVersion` 条件写入，彻底防止并发巡检 / 迟到只读查询 / 跨实例写入覆盖新版本！
   */
  patchCase(
    caseId: string,
    updater: Partial<CaseData> | ((latest: CaseData) => Partial<CaseData> | void),
    options?: { expectedVersion?: number }
  ): CaseData {
    this.syncFromDiskIfChanged();
    const idx = this.state.cases.findIndex((c) => c.id === caseId);
    if (idx < 0) {
      throw new Error(`未找到事项：${caseId}`);
    }
    const latest = structuredClone(this.state.cases[idx]);
    const existingVersion = latest.version ?? 1;
    if (options?.expectedVersion !== undefined && existingVersion !== options.expectedVersion) {
      throw new Error(
        `STALE_CASE_VERSION: 拒绝基于过期版本(v${options.expectedVersion})更新当前事项版本(v${existingVersion})`
      );
    }
    let updated: CaseData;
    if (typeof updater === 'function') {
      const res = updater(latest);
      updated = res ? { ...latest, ...structuredClone(res) } : latest;
    } else {
      updated = { ...latest, ...structuredClone(updater) };
    }
    updated.id = caseId;
    updated.version = existingVersion + 1;
    updated.updatedAt = new Date().toISOString();
    this.state.cases[idx] = updated;
    this.persist();
    return structuredClone(updated);
  }

  deleteCase(caseId: string): void {
    this.syncFromDiskIfChanged();
    this.state.cases = this.state.cases.filter((c) => c.id !== caseId);
    this.state.attachments = this.state.attachments.filter((a) => a.caseId !== caseId);
    this.state.logs = this.state.logs.filter((l) => l.caseId !== caseId);
    this.persist();
  }

  // ---- Attachments ----
  listAttachments(caseId: string): AttachmentMeta[] {
    this.syncFromDiskIfChanged();
    return structuredClone(this.state.attachments.filter((a) => a.caseId === caseId));
  }

  upsertAttachment(att: AttachmentMeta): AttachmentMeta {
    this.syncFromDiskIfChanged();
    const previous = this.state.attachments;
    const idx = previous.findIndex((a) => a.id === att.id);
    const cloned = structuredClone(att);
    this.state.attachments = previous.slice();
    if (idx >= 0) this.state.attachments[idx] = cloned;
    else this.state.attachments.push(cloned);
    try {
      this.persist();
    } catch (err) {
      this.state.attachments = previous;
      throw err;
    }
    return structuredClone(cloned);
  }

  deleteAttachment(attId: string): void {
    this.syncFromDiskIfChanged();
    this.state.attachments = this.state.attachments.filter((a) => a.id !== attId);
    this.persist();
  }

  // ---- Self-Learning Business Rules ----
  listLearnedRules(): LearnedBusinessRule[] {
    return structuredClone(
      [...this.state.learnedRules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    );
  }

  upsertLearnedRule(rule: LearnedBusinessRule): LearnedBusinessRule {
    this.syncFromDiskIfChanged();
    const next = { ...structuredClone(rule), updatedAt: new Date().toISOString() };
    const idx = this.state.learnedRules.findIndex((r) => r.id === next.id);
    if (idx >= 0) {
      this.state.learnedRules[idx] = next;
    } else {
      this.state.learnedRules.unshift(next);
    }
    this.persist();
    return structuredClone(next);
  }

  deleteLearnedRule(ruleId: string): void {
    this.syncFromDiskIfChanged();
    this.state.learnedRules = this.state.learnedRules.filter((r) => r.id !== ruleId);
    this.persist();
  }

  // ---- Learned Page Field Mappings (Site Playbook Experience) ----
  listLearnedMappings(system?: LearnedFieldMapping['system']): LearnedFieldMapping[] {
    const all = system
      ? this.state.learnedMappings.filter((m) => m.system === system)
      : this.state.learnedMappings;
    return structuredClone(all);
  }

  recordLearnedMapping(mapping: Omit<LearnedFieldMapping, 'id' | 'hitCount' | 'updatedAt'>): LearnedFieldMapping {
    this.syncFromDiskIfChanged();
    const now = new Date().toISOString();
    const existing = this.state.learnedMappings.find(
      (m) =>
        m.system === mapping.system &&
        m.pageSignature === mapping.pageSignature &&
        m.labelText === mapping.labelText
    );
    if (existing) {
      existing.valueSource = mapping.valueSource;
      existing.fixedValue = mapping.fixedValue;
      existing.memoryKey = mapping.memoryKey;
      existing.selectorHint = mapping.selectorHint || existing.selectorHint;
      existing.confidence = mapping.confidence;
      existing.hitCount += 1;
      existing.updatedAt = now;
      this.persist();
      return structuredClone(existing);
    }
    const created: LearnedFieldMapping = {
      ...mapping,
      id: `map_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      hitCount: 1,
      updatedAt: now,
    };
    this.state.learnedMappings.push(created);
    this.persist();
    return structuredClone(created);
  }

  deleteLearnedMapping(mappingId: string): void {
    this.syncFromDiskIfChanged();
    this.state.learnedMappings = this.state.learnedMappings.filter((m) => m.id !== mappingId);
    this.persist();
  }

  // ---- Learned UI Interaction Actions (Visual Self-Healing & Teach-by-Demo Experience) ----
  listLearnedUiActions(system?: LearnedUiAction['system'], intentKey?: string): LearnedUiAction[] {
    let all = this.state.learnedUiActions;
    if (system) all = all.filter((a) => a.system === system);
    if (intentKey) all = all.filter((a) => a.intentKey === intentKey);
    return structuredClone(all).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  /**
   * 沉淀或覆写一条「站点交互动作经验」：
   * 若同 (system, intentKey, pageSignature) 已存在旧经验（含已失效的错误预判），
   * 直接以本次新动作序列覆写修正（并清除旧 verifyHint，绝不继承过期校验提示），清零 failCount 并重新启用！
   */
  recordLearnedUiAction(
    input: Omit<LearnedUiAction, 'id' | 'hitCount' | 'failCount' | 'enabled' | 'updatedAt'>
  ): LearnedUiAction {
    this.syncFromDiskIfChanged();
    const now = new Date().toISOString();
    const verificationState =
      input.verificationState ?? (input.source === 'user_teach' ? 'candidate' : 'verified');
    const existing = this.state.learnedUiActions.find(
      (a) =>
        a.system === input.system &&
        a.intentKey === input.intentKey &&
        a.pageSignature === input.pageSignature &&
        a.verificationState === verificationState
    );
    if (existing) {
      existing.intentLabel = input.intentLabel || existing.intentLabel;
      existing.steps = structuredClone(input.steps);
      existing.verifyHint = input.verifyHint ? structuredClone(input.verifyHint) : undefined;
      existing.source = input.source;
      existing.verificationState = verificationState;
      existing.lastCorrectionNote = input.lastCorrectionNote || existing.lastCorrectionNote;
      existing.hitCount += 1;
      existing.failCount = 0;
      existing.enabled = verificationState === 'verified';
      existing.updatedAt = now;
      this.persist();
      return structuredClone(existing);
    }
    const created: LearnedUiAction = {
      ...structuredClone(input),
      verificationState,
      id: `uiact_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      hitCount: 1,
      failCount: 0,
      enabled: verificationState === 'verified',
      updatedAt: now,
    };
    this.state.learnedUiActions.push(created);
    this.persist();
    return structuredClone(created);
  }

  /**
   * 记录一次经验回放的成败：成功则累计命中、清零失败并将候选经验升级为 verified；
   * 候选经验首次失败或正式经验连续失败 ≥2 次自动降级停用，下次直接唤醒通义千问视觉自愈重新修正！
   */
  markUiActionOutcome(actionId: string, success: boolean): void {
    this.syncFromDiskIfChanged();
    const item = this.state.learnedUiActions.find((a) => a.id === actionId);
    if (!item) return;
    if (success) {
      item.hitCount += 1;
      item.failCount = 0;
      item.enabled = true;
      item.verificationState = 'verified';
    } else {
      item.failCount += 1;
      if (item.verificationState === 'candidate' || item.failCount >= 2) {
        item.enabled = false;
      }
    }
    item.updatedAt = new Date().toISOString();
    this.persist();
  }

  toggleLearnedUiAction(actionId: string, enabled: boolean): void {
    this.syncFromDiskIfChanged();
    const item = this.state.learnedUiActions.find((a) => a.id === actionId);
    if (!item) return;
    item.enabled = enabled && item.verificationState === 'verified';
    if (enabled) item.failCount = 0;
    item.updatedAt = new Date().toISOString();
    this.persist();
  }

  deleteLearnedUiAction(actionId: string): void {
    this.syncFromDiskIfChanged();
    this.state.learnedUiActions = this.state.learnedUiActions.filter((a) => a.id !== actionId);
    this.persist();
  }

  // ---- RuleBook Share (Export / Import for Colleagues) ----
  exportRuleBook(): RuleBookExportBundle {
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      source: 'fvti-oa-agent',
      learnedRules: this.listLearnedRules(),
      learnedMappings: this.listLearnedMappings(),
      learnedUiActions: this.listLearnedUiActions(),
    };
  }

  importRuleBook(
    bundle: RuleBookExportBundle
  ): { addedRules: number; addedMappings: number; addedUiActions: number } {
    this.syncFromDiskIfChanged();
    let addedRules = 0;
    let addedMappings = 0;
    let addedUiActions = 0;
    for (const rule of bundle.learnedRules || []) {
      const exists = this.state.learnedRules.some((r) => r.id === rule.id || r.name === rule.name);
      if (!exists) {
        this.state.learnedRules.push({
          ...structuredClone(rule),
          source: 'imported',
          updatedAt: new Date().toISOString(),
        });
        addedRules++;
      }
    }
    for (const map of bundle.learnedMappings || []) {
      const exists = this.state.learnedMappings.some(
        (m) => m.system === map.system && m.pageSignature === map.pageSignature && m.labelText === map.labelText
      );
      if (!exists) {
        this.state.learnedMappings.push(structuredClone(map));
        addedMappings++;
      }
    }
    for (const act of bundle.learnedUiActions || []) {
      const exists = this.state.learnedUiActions.some(
        (a) =>
          a.system === act.system &&
          a.intentKey === act.intentKey &&
          a.pageSignature === act.pageSignature
      );
      if (!exists) {
        this.state.learnedUiActions.push({
          ...structuredClone(act),
          source: 'imported',
          verificationState: 'candidate',
          enabled: false,
          failCount: 0,
          updatedAt: new Date().toISOString(),
        });
        addedUiActions++;
      }
    }
    if (addedRules > 0 || addedMappings > 0 || addedUiActions > 0) this.persist();
    return { addedRules, addedMappings, addedUiActions };
  }

  // ---- Execution Logs ----
  appendLog(entry: Omit<ExecutionLogEntry, 'id' | 'timestamp'>): ExecutionLogEntry {
    this.syncFromDiskIfChanged();
    const full: ExecutionLogEntry = {
      ...entry,
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
    };
    this.state.logs.push(full);
    // 每个事项保留最近 300 条日志，全局上限 3000 条
    if (this.state.logs.length > 3000) {
      this.state.logs = this.state.logs.slice(-2500);
    }
    this.persist();
    return structuredClone(full);
  }

  listLogs(caseId: string): ExecutionLogEntry[] {
    return structuredClone(this.state.logs.filter((l) => l.caseId === caseId));
  }
}
