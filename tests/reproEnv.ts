import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowOrchestrator } from '../electron/engine/orchestrator';
import { PageAgent } from '../electron/engine/pageAgent';
import * as pb from '../electron/engine/playbooks';
import { SessionManager } from '../electron/engine/sessionManager';
import { QwenClient } from '../electron/llm/qwenClient';
import { ArchiveManager } from '../electron/store/archiveManager';
import { LocalDb } from '../electron/store/localDb';
import { SecretStore } from '../electron/store/secretStore';
import { CaseData, createEmptyCase } from '../packages/core';

interface ReproEnv {
  tmp: string;
  db: LocalDb;
  session: SessionManager;
  qwen: QwenClient;
  archive: ArchiveManager;
  agent: PageAgent;
  orch: WorkflowOrchestrator;
  make: (extra?: Partial<CaseData>) => CaseData;
  ctx: (c: CaseData) => pb.PlaybookContext;
  cleanup: () => Promise<void>;
}

export function createReproEnv(prefix: string): ReproEnv {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new LocalDb(tmp, path.join(tmp, 'archive'));
  db.updateSettings({ headlessMode: true, visualRescueEnabled: false });
  const session = new SessionManager(db, new SecretStore(tmp));
  const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
  const archive = new ArchiveManager(db, {
    templatesDir: path.resolve('packages/core/templates'),
    pdfJsDir: path.resolve('public/pdfjs'),
  });
  const agent = new PageAgent(db, qwen);
  const orch = new WorkflowOrchestrator(db, archive, qwen, session, agent);

  const make = (extra: Partial<CaseData> = {}) =>
    db.upsertCase(
      createEmptyCase({
        isOwnDeptFunding: true,
        projectName: '教学仪器采购甲项目',
        shortName: '教学仪器',
        fundingSource: '教学专项经费',
        applyReason: '教学实验需要',
        supplierName: '甲公司',
        items: [
          {
            id: 'i1',
            name: '交换机',
            itemKind: 'goods',
            goodsSubType: 'equipment',
            unitPrice: 800,
            quantity: 2,
            brand: '甲品牌',
            spec: 'S1',
            techParams: '千兆',
            unit: '台',
            acceptanceResult: '合格',
          },
        ],
        stageStatus: {
          oa: 'skipped',
          procurement: 'pending',
          asset: 'pending',
          acceptance: 'pending',
          finance: 'pending',
        },
        ...extra,
      })
    );

  const ctx = (c: CaseData): pb.PlaybookContext => ({
    caseData: c,
    db,
    archive,
    session,
    agent,
    plan: orch.getCasePlan(c),
    memory: db.getMemoryProfile(),
    learnedRules: [],
    submitPolicy: 'L2_conditional',
    attemptId: 'synthetic',
    log: () => {},
  });

  const cleanup = async () => {
    await session.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, db, session, qwen, archive, agent, orch, make, ctx, cleanup };
}
