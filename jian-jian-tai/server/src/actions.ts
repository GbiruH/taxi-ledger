// 健檢台 actions.
//
// 資料流：機械掃描 / 逐項細查 / 下一步 / 技能檢討 / 結案都由空間派出的
// agent 執行（ctx.agent.spawnTask），agent 把結果存回本空間的 save* actions。
// 完成通知不靠掃描 agent 自己接著做（expectsAction 一滿足任務就結束，
// 後面的步驟不會跑，2026-12-22 前兩次沒送達就是這個原因）：saveSnapshot /
// saveScanFailure 存回當下由空間另派一個只做通知的小 agent，把通知文字
// 寫進 notice-pending.txt 訊號檔；常駐 event hook「jian-jian-tai-notice」
// 每 30 秒檢查訊號檔，有就 wake 把通知送主聊天（2026-12-22 01:07 實測
// 送達）。空間派出的 agent 沒有 chat.give_instruction、也不能建送聊天
// 的 cron 排程（實測 execution has no durable presentation chat owner），
// 訊號檔+hook 是實測通的路。其他派工不主動通知。
// 核准與執行不走轉送按鈕：使用者在頁面勾選、複製短指令、貼回主聊天室。
// 頁面一律顯示快照（snapshots 最新一筆），不是即時數據。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

// ---------- 快照 payload ----------

const scheduleSchema = z.object({
  label: z.string(),
  nextRun: z.string().nullable(),
  enabled: z.boolean(),
  pending: z.boolean(), // 還有未跑完/會再跑的排程
});

const projectSchema = z.object({
  key: z.string(),
  title: z.string(),
  state: z.string(),
  stateAsOf: z.string().nullable(),
  schedules: z.array(scheduleSchema),
  spaces: z.array(z.string()),
  chats: z.array(z.string()),
  contextLost: z.boolean(),
});

const chatCostSchema = z.object({
  id: z.string(),
  title: z.string(),
  turns7d: z.number(),
  avgPerTurn: z.number(),
  lastTurn: z.number(),
  total: z.number(),
});

export const snapshotPayloadSchema = z.object({
  takenAt: z.string(),
  quota: z.object({
    remainingPct: z.number(),
    usedPct: z.number(),
    resetAt: z.string(),
    extraPoolLabel: z.string().nullable(), // 絕對量文字，不顯示百分比
  }),
  timings: z.array(z.object({ zone: z.string(), seconds: z.number() })),
  totalSeconds: z.number(),
  projects: z.array(projectSchema),
  cost: z.object({
    fixedInjectionBytes: z.number(),
    fixedFiles: z.array(z.object({ name: z.string(), bytes: z.number() })),
    memoryBytes: z.number(),
    memorySections: z.array(
      z.object({ name: z.string(), count: z.number(), chars: z.number().nullable() }),
    ),
    chats: z.array(chatCostSchema),
    archivedChats: z.array(z.object({ id: z.string(), title: z.string() })),
    dailyNotes: z.object({ count: z.number(), totalLabel: z.string() }),
  }),
  storage: z.array(
    z.object({
      path: z.string(),
      sizeBytes: z.number(),
      sizeLabel: z.string(),
      lastActivity: z.string().nullable(),
      ownerLabel: z.string(),
      isTrash: z.boolean(),
    }),
  ),
  skills: z.array(
    z.object({ name: z.string(), chars: z.number(), resident: z.boolean().nullable() }),
  ),
  connectorsNote: z.string(),
});

type SnapshotPayload = z.infer<typeof snapshotPayloadSchema>;

const findingInputSchema = z.object({
  dedupeKey: z.string().min(1),
  zone: z.string().min(1),
  category: z.string().min(1),
  projectKey: z.string().nullable(),
  title: z.string().min(1),
  original: z.string(),
  actual: z.string(),
  suggestion: z.string(),
  verb: z.string().min(1),
  verified: z.boolean(),
});
type FindingInput = z.infer<typeof findingInputSchema>;

const findingOutSchema = z.object({
  code: z.string(),
  dedupeKey: z.string(),
  zone: z.string(),
  category: z.string(),
  projectKey: z.string().nullable(),
  title: z.string(),
  original: z.string(),
  actual: z.string(),
  suggestion: z.string(),
  verb: z.string(),
  source: z.enum(["mechanical", "deep", "both"]),
  verified: z.boolean(),
});

// ---------- helpers ----------

// 區域名稱改版（「現在要處理」→「待處理事項」→「狀態異常待確認」）：
// 舊資料與舊派工回報的 zone 一律正規化成新名稱，避免卡片與複製指令還顯示舊標題。
function normalizeZone(zone: string): string {
  return zone === "現在要處理" || zone === "待處理事項" ? "狀態異常待確認" : zone;
}

async function upsertFindings(
  ctx: Ctx,
  inputs: FindingInput[],
  source: "mechanical" | "deep",
): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.findings);
  const byKey = new Map(existing.map((f) => [f.dedupeKey, f]));
  let nextNum =
    existing.reduce((max, f) => {
      const n = Number(f.code.replace(/^F-/, ""));
      return Number.isFinite(n) && n > max ? n : max;
    }, 0) + 1;
  const codes: string[] = [];
  for (const input of inputs) {
    const prev = byKey.get(input.dedupeKey);
    if (prev) {
      // 同一專案同一件事只留一張：用較完整的（細查）內容，
      // 兩路都發現就標 both；編號保留原編號，不重新編號。
      const mergedSource =
        prev.source === "both" || (prev.source !== source && prev.active === 1)
          ? "both"
          : source;
      const useNew = source === "deep" || prev.active === 0;
      await db
        .update(schema.findings)
        .set({
          zone: normalizeZone(useNew ? input.zone : prev.zone),
          category: useNew ? input.category : prev.category,
          projectKey: useNew ? input.projectKey : prev.projectKey,
          title: useNew ? input.title : prev.title,
          original: useNew ? input.original : prev.original,
          actual: useNew ? input.actual : prev.actual,
          suggestion: useNew ? input.suggestion : prev.suggestion,
          verb: useNew ? input.verb : prev.verb,
          source: mergedSource,
          verified: input.verified || prev.verified === 1 ? 1 : 0,
          active: 1,
          updatedAt: new Date(),
        })
        .where(eq(schema.findings.id, prev.id));
      codes.push(prev.code);
    } else {
      const code = `F-${String(nextNum).padStart(3, "0")}`;
      nextNum += 1;
      await db.insert(schema.findings).values({
        code,
        dedupeKey: input.dedupeKey,
        zone: normalizeZone(input.zone),
        category: input.category,
        projectKey: input.projectKey,
        title: input.title,
        original: input.original,
        actual: input.actual,
        suggestion: input.suggestion,
        verb: input.verb,
        source,
        verified: input.verified ? 1 : 0,
        active: 1,
      });
      codes.push(code);
    }
  }
  return codes;
}

async function startJob(ctx: Ctx, kind: string, targetKey: string): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const pending = await db
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.kind, kind), eq(schema.jobs.status, "pending")));
  // 區域名稱改版前派的工 targetKey 是舊名稱，正規化後視為同一件，不重複派。
  if (pending.some((j) => normalizeZone(j.targetKey) === normalizeZone(targetKey))) {
    return false;
  }
  await db.insert(schema.jobs).values({ kind, targetKey, status: "pending" });
  return true;
}

async function finishJob(ctx: Ctx, kind: string, targetKey: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const pending = await db
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.kind, kind), eq(schema.jobs.status, "pending")))
    .orderBy(asc(schema.jobs.id));
  const exact = pending.filter(
    (j) => normalizeZone(j.targetKey) === normalizeZone(targetKey),
  );
  // agent 把 key 寫偏（例如專案 slug 跟派工時不同）時精確對不到；
  // 同類只剩一個等待標記就清那一個，避免標記永久掛著。
  // 派工 action 尚未結束、標記還沒存好就寫回的情況，靠 getState 的自我修復清。
  const targets = exact.length > 0 ? exact : pending.length === 1 ? pending : [];
  for (const job of targets) {
    await db
      .update(schema.jobs)
      .set({ status: "done", finishedAt: new Date() })
      .where(eq(schema.jobs.id, job.id));
  }
}

async function saveNote(ctx: Ctx, kind: string, targetKey: string, text: string) {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.cardNotes)
    .where(and(eq(schema.cardNotes.kind, kind), eq(schema.cardNotes.targetKey, targetKey)));
  if (existing.length > 0) {
    await db
      .update(schema.cardNotes)
      .set({ text, updatedAt: new Date() })
      .where(and(eq(schema.cardNotes.kind, kind), eq(schema.cardNotes.targetKey, targetKey)));
  } else {
    await db.insert(schema.cardNotes).values({ kind, targetKey, text });
  }
}

async function dispatchAgent(
  ctx: Ctx,
  message: string,
  expectsAction: string,
  dedupeKey: string,
): Promise<{ ok: boolean; error: string | null }> {
  const result = await ctx.agent.spawnTask(message, { expectsAction, dedupeKey });
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, error: null };
}

// ---------- 完成通知（存回當下由空間派工，不靠掃描 agent 接著做） ----------

function taipeiParts(date: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const out: Record<string, string> = {};
  for (const p of parts) out[p.type] = p.value;
  return out;
}

async function dispatchNotice(
  ctx: Ctx,
  noticeKey: string,
  noticeText: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.cardNotes)
    .where(
      and(
        eq(schema.cardNotes.kind, "scan_notice_dispatch"),
        eq(schema.cardNotes.targetKey, noticeKey),
      ),
    );
  if (existing.length > 0) return false; // 同一次掃描只通知一次
  await saveNote(ctx, "scan_notice_dispatch", noticeKey, noticeText);
  const result = await dispatchAgent(
    ctx,
    `你是「健檢台」空間派出的通知 agent，唯一任務：把通知文字寫進訊號檔，常駐 hook 會自動把通知送到主聊天室。不要查任何資料、不要改任何東西、不要建排程。

步驟 1：用 exec 寫檔，command 原樣填：
cat > ~/workspace/ts-spaces/jian-jian-tai/notice-pending.txt
stdin 原樣填下面這則通知，不要加任何其他內容：
${noticeText}
寫檔成功（exit code 0）進步驟 2 且 ok=true；失敗進步驟 2 且 ok=false，detail 寫錯誤訊息。

步驟 2：呼叫 saveNoticeResult 存回 { noticeKey: "${noticeKey}", ok: true 或 false, detail: "結果一句話" }。noticeKey 必須原樣填，不要改寫。`,
    "saveNoticeResult",
    `jian-jian-tai-notice-${noticeKey}`,
  );
  if (!result.ok) {
    await saveNote(ctx, "scan_notice", noticeKey, `派工失敗：${result.error ?? "未知原因"}`);
  }
  return result.ok;
}

const SCAN_INSTRUCTIONS = `你是「健檢台」空間派出的機械掃描 agent。任務：抓硬資料，組一份快照存回空間。只讀不改：不要修正任何狀態、不要刪任何東西、不要結案。回覆用繁體中文、先給結論。

依序收集（記錄每區耗時秒數，最後填 timings 與 totalSeconds）：
1. 額度：用 subscription-status 查本週額度已用/剩餘百分比、重置時間（Asia/Taipei）、額外符元池剩餘絕對量（只填絕對量文字 extraPoolLabel，不要百分比；沒有就填 null）。
2. 專案與排程：tracking.list 取 active 專案；cron.list 取排程，依 owner 對應合併進專案卡（goal owner 對到對應專案，space: owner 對到相關空間所屬專案，對不到就不要硬掛）；系統排程（如 feed-pulse）不要列入。專案卡含：key（穩定英文 slug）、title、state（current_state 原文摘要）、stateAsOf（狀態日期，ISO 或 null）、schedules（label/nextRun/enabled/pending=還有未跑完或會再跑）、spaces、chats、contextLost（追蹤紀錄與記憶都找不到上下文才 true）。
3. 機械嫌疑（suspects）：撈過期狀態嫌疑——已結案卻仍標待處理、狀態日期已過、待確認異常掛太久。冷卻規則：單純因為「狀態寫入後相關聊天室又有新活動」成立的嫌疑，必須滿 3 天才算數；有硬證據的（例如排程已完成、狀態卻還寫待確認）不受限制。嫌疑 verified=false，category=「過期狀態」，zone=「狀態異常待確認」，dedupeKey 用「專案key:問題短slug」，original/actual/suggestion 三段都要寫，verb 用短動詞（如「更新狀態」）。
4. 複核舊細查結果：下面附目前未處理的 findings 編號清單。逐條核對現況：目標已不存在或現況已不符的，不要放進 stillValidCodes（會自動移除）；仍成立的放進 stillValidCodes（保留原編號）。本次 suspects 也算仍成立，不必重複列。
5. 成本：固定注入檔大小（AGENTS.md、SOUL.md、IDENTITY.md、USER.md、MEMORY.md 的 bytes，fixedFiles 逐檔列，fixedInjectionBytes 為總和）；MEMORY.md 分區統計（Facts/Preferences/Commitments/Detail Files 各幾條、幾字，字數用 wc -m 或等值方式）；聊天室花費逐間列（muse.db 的 agent.agent_message_token_usage，join agent.agents 以 root_session_id 對 chat_id；agent.token_usage 是空表不要用；每間近7天輪數 turns7d、平均每輪 avgPerTurn、最近一輪 lastTurn、總計 total，口徑 input+output）；已封存聊天室（chat.list include_archived）；每日筆記（~/memory/YYYY-MM-DD.md 份數與總量，只給一行數據）。
6. 儲存：以目錄為單位量大小，只讀目錄資訊（大小與時間）、不讀檔案內容。回收桶（~/.local/share/Trash/hatch）固定第一列、不展開明細（不存在就 sizeBytes=0、sizeLabel=「空」）。其餘只列大於 100MB 或前 10 大目錄；每列 path（完整路徑）、sizeBytes、sizeLabel、lastActivity（目錄內最新檔案變動時間 ISO，量不到填 null）、ownerLabel（用於哪個空間或專案，對照不到填「共用／未對應」，不要硬猜）、isTrash。
7. 技能與連接器：~/workspace/custom-skills/ 每個技能的 SKILL.md 字數（wc -m）與是否常駐（resident，判讀不了填 null）；~/workspace/custom-connectors/ 的自訂連接器權限範圍寫進 connectorsNote（沒有就明說目前沒有自訂連接器；不要列系統連接器名單）。

明確不要收集：記憶內容摘要、系統檔案逐檔清單、空間清單、技能總數、連接器名單牆。
takenAt 填掃描完成時間（ISO，含時區）。
完成後呼叫 saveSnapshot 存回：{ payload, suspects, stillValidCodes }。存回成功任務就結束：完成通知由空間在存回當下自動派工送到主聊天，你不要自己建排程、不要自己通知、不要為了通知重複存快照。
若掃描無法完成，或 saveSnapshot 修正可修正的格式問題後仍存不進去，呼叫 saveScanFailure 存回 { reason: "失敗原因一句話" }，空間會自動把失敗通知送到主聊天；不要呼叫 saveSnapshot 假裝成功，也不要宣稱更新完成。`;

const DEEP_ZONE_INSTRUCTIONS: Record<string, string> = {
  "狀態異常待確認":
    "逐項讀目前未處理的異常與嫌疑背後的原始紀錄（追蹤紀錄、排程狀態、相關聊天室與記憶），驗證哪些真的成立、哪些是誤報或已過期。成立的 verified=true；過期狀態類每條給三段：原狀態、實際情況、建議修正。誤報的不要回報（下次更新數據複核時會移除）。",
  "進行中專案":
    "逐個專案讀追蹤紀錄、相關排程、相關空間與聊天室、相關記憶，查過期與矛盾：狀態寫的跟實際進度不符、排程跟專案對不上、上下文遺失。過期狀態類每條給三段：原狀態、實際情況、建議修正。",
  "成本與累積":
    "讀 MEMORY.md 各分區內容與聊天室花費數據，查：記憶條目彼此矛盾、已被後續事實推翻的舊狀態、平均每輪持續墊高的聊天室（判讀看最近一輪對平均；壓縮造成鋸齒起伏不算異常，不要因此報卡）。每日筆記不查、不產卡片。",
  儲存:
    "逐個大目錄看用途與最後活動，查久未活動的大目錄是否仍有保留價值、回收桶是否該整桶清。只給建議與風險，不要刪任何東西。候選只是值得看一眼，不是垃圾判定，suggestion 要寫明理由與風險。",
  技能參考:
    "逐個自訂技能讀 SKILL.md，查內容過期、與現行規則矛盾、跟其他技能重疊。逐條給原狀態、實際情況、建議修正。不要直接改技能。",
};

export const Actions = {
  getState: defineAction({
    description: "Returns the latest health snapshot, active findings, pending agent jobs, and card notes.",
    request: z.object({}),
    response: z.object({
      snapshot: snapshotPayloadSchema.nullable(),
      history: z.array(
        z.object({ takenAt: z.string(), remainingPct: z.number(), resetAt: z.string() }),
      ),
      findings: z.array(findingOutSchema),
      jobs: z.array(
        z.object({ kind: z.string(), targetKey: z.string(), startedAt: z.string() }),
      ),
      notes: z.array(
        z.object({ kind: z.string(), targetKey: z.string(), text: z.string(), updatedAt: z.string() }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.id))
        .limit(10);
      // 只完整驗證最新一份快照；歷史投影只需要三個欄位，輕量讀取即可，
      // 不必每次輪詢都把十份完整快照逐份 Zod 解析（頁面卡頓來源之一）。
      let latest: SnapshotPayload | null = null;
      for (const r of rows) {
        try {
          latest = snapshotPayloadSchema.parse(JSON.parse(r.payload));
          break;
        } catch {
          // 這份壞了就試下一份
        }
      }
      const history = rows
        .slice()
        .reverse()
        .flatMap((r) => {
          try {
            const p = JSON.parse(r.payload) as {
              takenAt?: unknown;
              quota?: { remainingPct?: unknown; resetAt?: unknown };
            };
            if (
              typeof p.takenAt === "string" &&
              typeof p.quota?.remainingPct === "number" &&
              typeof p.quota?.resetAt === "string"
            ) {
              return [
                {
                  takenAt: p.takenAt,
                  remainingPct: p.quota.remainingPct,
                  resetAt: p.quota.resetAt,
                },
              ];
            }
          } catch {
            // 壞掉的歷史快照直接略過
          }
          return [];
        });
      const findingRows = await db
        .select()
        .from(schema.findings)
        .where(eq(schema.findings.active, 1))
        .orderBy(asc(schema.findings.id));
      const jobRows = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.status, "pending"))
        .orderBy(asc(schema.jobs.id));
      const noteRows = await db.select().from(schema.cardNotes);
      // 自我修復等待標記：結果已寫回（寫回時間不早於派工時間）卻沒清掉的，
      // 或掛超過 60 分鐘的，開頁時直接清掉，不讓標記永久掛著像還在跑。
      const resultAt = (kind: string, targetKey: string): number | null => {
        if (kind === "scan") return rows[0]?.createdAt.getTime() ?? null;
        const noteKind =
          kind === "next"
            ? "next_step"
            : kind === "skill"
              ? "skill_review"
              : kind === "close"
                ? "close_result"
                : kind === "report"
                  ? "report_result"
                  : kind === "deep"
                  ? "deep_done"
                  : null;
        let latest: number | null = null;
        if (noteKind) {
          const note = noteRows.find(
            (n) =>
              n.kind === noteKind &&
              normalizeZone(n.targetKey) === normalizeZone(targetKey),
          );
          if (note) latest = note.updatedAt.getTime();
        }
        if (kind === "deep") {
          for (const f of findingRows) {
            if (normalizeZone(f.zone) === normalizeZone(targetKey)) {
              const t = f.updatedAt.getTime();
              if (latest === null || t > latest) latest = t;
            }
          }
        }
        return latest;
      };
      const liveJobs: typeof jobRows = [];
      for (const job of jobRows) {
        const doneAt = resultAt(job.kind, job.targetKey);
        const finished = doneAt !== null && doneAt >= job.startedAt.getTime();
        const expired = Date.now() - job.startedAt.getTime() > 60 * 60 * 1000;
        if (finished || expired) {
          await db
            .update(schema.jobs)
            .set({ status: finished ? "done" : "cancelled", finishedAt: new Date() })
            .where(eq(schema.jobs.id, job.id));
        } else {
          liveJobs.push(job);
        }
      }
      return {
        snapshot: latest,
        history,
        findings: findingRows.map((f) => ({
          code: f.code,
          dedupeKey: f.dedupeKey,
          zone: normalizeZone(f.zone),
          category: f.category,
          projectKey: f.projectKey,
          title: f.title,
          original: f.original,
          actual: f.actual,
          suggestion: f.suggestion,
          verb: f.verb,
          source: f.source,
          verified: f.verified === 1,
        })),
        jobs: liveJobs.map((j) => ({
          kind: j.kind,
          // 改版前派的細查工 targetKey 是舊區域名，前端用新名稱比對等待狀態。
          targetKey: j.kind === "deep" ? normalizeZone(j.targetKey) : j.targetKey,
          startedAt: j.startedAt.toISOString(),
        })),
        // 只回頁面會顯示的筆記種類；內部通知紀錄不帶出，減少每次輪詢的資料量。
        notes: noteRows
          .filter((n) =>
            ["next_step", "close_result", "skill_review", "report_result"].includes(n.kind),
          )
          .map((n) => ({
          kind: n.kind,
          targetKey: n.targetKey,
          text: n.text,
            updatedAt: n.updatedAt.toISOString(),
          })),
      };
    },
  }),

  seedInitialSnapshot: defineAction({
    description: "Seeds the first snapshot once, only when no snapshot exists yet.",
    request: z.object({
      payload: snapshotPayloadSchema,
      suspects: z.array(findingInputSchema),
    }),
    response: z.object({ seeded: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.snapshots).limit(1);
      if (existing.length > 0) return { seeded: false };
      await db.insert(schema.snapshots).values({
        takenAt: new Date(args.payload.takenAt),
        payload: JSON.stringify(args.payload),
      });
      await upsertFindings(ctx, args.suspects, "mechanical");
      ctx.invalidateQueries();
      return { seeded: true };
    },
  }),

  requestScan: defineAction({
    description: "Dispatches the mechanical scan agent to refresh the snapshot (quota, projects, schedules, chat cost, storage); on save or failure the space dispatches a notice agent that delivers the result to the main chat.",
    request: z.object({}),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx) {
      const started = await startJob(ctx, "scan", "all");
      if (!started) return { started: false, error: null };
      const db = ctx.db<typeof schema>();
      const open = await db
        .select()
        .from(schema.findings)
        .where(eq(schema.findings.active, 1))
        .orderBy(asc(schema.findings.id));
      const openList =
        open.length === 0
          ? "（目前沒有未處理的 findings）"
          : open
              .map((f) => `- ${f.code} [${f.zone}/${f.category}] ${f.title}（dedupeKey=${f.dedupeKey}）`)
              .join("\n");
      // 專案 key 必須沿用上一輪快照，否則卡片上的下一步結果與等待標記會對不上。
      const latest = await db
        .select()
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.id))
        .limit(1);
      let prevKeys = "（沒有上一輪快照，key 自行取穩定 slug）";
      try {
        const prev = latest[0]
          ? snapshotPayloadSchema.parse(JSON.parse(latest[0].payload))
          : null;
        if (prev && prev.projects.length > 0) {
          prevKeys = prev.projects.map((p) => `- ${p.key}（${p.title}）`).join("\n");
        }
      } catch {
        // 上一輪快照解析失敗就照常派工，不擋掃描。
      }
      const result = await dispatchAgent(
        ctx,
        `${SCAN_INSTRUCTIONS}\n\n上一輪快照的專案 key（同一專案必須原樣沿用，不要換 slug；只有新專案才取新 key）：\n${prevKeys}\n\n目前未處理的 findings（複核用）：\n${openList}`,
        "saveSnapshot",
        "jian-jian-tai-scan",
      );
      if (!result.ok) {
        await finishJob(ctx, "scan", "all");
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveSnapshot: defineAction({
    description: "Saves a mechanical-scan snapshot, merges suspects, revalidates open findings (gone or no longer true are removed, still-true keep their code), dispatches the main-chat completion notice, and returns summary counts.",
    request: z.object({
      payload: snapshotPayloadSchema,
      suspects: z.array(findingInputSchema),
      stillValidCodes: z.array(z.string()),
    }),
    response: z.object({
      ok: z.boolean(),
      noticeDispatched: z.boolean(),
      removedCodes: z.array(z.string()),
      summary: z.object({
        verifiedCount: z.number(),
        suspectCount: z.number(),
        newSuspectCodes: z.array(z.string()),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const beforeActive = await db
        .select()
        .from(schema.findings)
        .where(eq(schema.findings.active, 1));
      const beforeActiveKeys = new Set(beforeActive.map((f) => f.dedupeKey));
      await db.insert(schema.snapshots).values({
        takenAt: new Date(args.payload.takenAt),
        payload: JSON.stringify(args.payload),
      });
      const suspectCodes = await upsertFindings(ctx, args.suspects, "mechanical");
      const newSuspectCodes: string[] = [];
      args.suspects.forEach((suspect, i) => {
        const code = suspectCodes[i];
        if (
          code &&
          !beforeActiveKeys.has(suspect.dedupeKey) &&
          !newSuspectCodes.includes(code)
        ) {
          newSuspectCodes.push(code);
        }
      });
      const keep = new Set([...args.stillValidCodes, ...suspectCodes]);
      const open = await db
        .select()
        .from(schema.findings)
        .where(eq(schema.findings.active, 1));
      const removedCodes: string[] = [];
      for (const f of open) {
        if (!keep.has(f.code)) {
          await db
            .update(schema.findings)
            .set({ active: 0, updatedAt: new Date() })
            .where(eq(schema.findings.id, f.id));
          removedCodes.push(f.code);
        }
      }
      const activeAfter = await db
        .select()
        .from(schema.findings)
        .where(eq(schema.findings.active, 1));
      const verifiedCount = activeAfter.filter((f) => f.verified === 1).length;
      await finishJob(ctx, "scan", "all");
      // 完成通知在存回當下由空間派工（掃描 agent 存回後任務即結束，
      // 靠它自己接著通知不會跑）。派工失敗不擋存回，結果記在 cardNotes。
      const suspectCount = activeAfter.length - verifiedCount;
      const taken = taipeiParts(new Date(args.payload.takenAt));
      const anomalyPart =
        verifiedCount === 0 ? "目前沒有已驗證異常" : `目前已驗證異常 ${verifiedCount} 筆`;
      const newPart =
        newSuspectCodes.length === 0
          ? "沒有新出現的嫌疑"
          : `其中新出現 ${newSuspectCodes.length} 筆：${newSuspectCodes.join("、")}`;
      const removedPart =
        removedCodes.length === 0 ? "" : `；舊卡已移除 ${removedCodes.length} 筆`;
      const noticeText = `健檢台更新完成，快照 ${taken.month}/${taken.day} ${taken.hour}:${taken.minute}（Asia/Taipei）。本週額度剩 ${args.payload.quota.remainingPct}%。${anomalyPart}、過期狀態嫌疑 ${suspectCount} 筆（${newPart}）${removedPart}。打開健檢台看「狀態異常待確認」。`;
      const noticeDispatched = await dispatchNotice(ctx, args.payload.takenAt, noticeText);
      ctx.invalidateQueries();
      return {
        ok: true,
        noticeDispatched,
        removedCodes,
        summary: {
          verifiedCount,
          suspectCount: activeAfter.length - verifiedCount,
          newSuspectCodes,
        },
      };
    },
  }),

  saveScanFailure: defineAction({
    description: "Records a failed mechanical scan and dispatches the main-chat failure notice stating the snapshot is still the old one.",
    request: z.object({ reason: z.string().trim().min(1).max(500) }),
    response: z.object({ ok: z.boolean(), noticeDispatched: z.boolean() }),
    async handler(ctx, args) {
      await finishJob(ctx, "scan", "all");
      const now = taipeiParts(new Date());
      const noticeKey = `failure-${now.year}${now.month}${now.day}${now.hour}${now.minute}`;
      const noticeText = `健檢台更新失敗：${args.reason}。快照仍是舊版，沒有更新完成。`;
      const noticeDispatched = await dispatchNotice(ctx, noticeKey, noticeText);
      ctx.invalidateQueries();
      return { ok: true, noticeDispatched };
    },
  }),

  saveNoticeResult: defineAction({
    description: "Saves whether the notice agent successfully wrote the signal file that triggers main-chat delivery.",
    request: z.object({
      noticeKey: z.string().min(1),
      ok: z.boolean(),
      detail: z.string().max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await saveNote(
        ctx,
        "scan_notice",
        args.noticeKey,
        `${args.ok ? "已寫訊號檔送主聊天" : "通知失敗"}：${args.detail}`,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestDeepCheck: defineAction({
    description: "Dispatches a per-zone deep-check agent that reads content for stale or contradictory state; results return as findings for checkbox approval.",
    request: z.object({ zone: z.string().min(1) }),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const zone = normalizeZone(args.zone);
      const started = await startJob(ctx, "deep", zone);
      if (!started) return { started: false, error: null };
      const zoneGuide =
        DEEP_ZONE_INSTRUCTIONS[zone] ?? "逐項讀內容，查過期與矛盾，逐條給原狀態、實際情況、建議修正。";
      const result = await dispatchAgent(
        ctx,
        `你是「健檢台」空間派出的逐項細查 agent，只查「${zone}」這一區。只讀不改：不要自動修正任何東西，結果逐條存回空間，由使用者勾選核准後才改。回覆用繁體中文、先給結論。

查什麼：${zoneGuide}

規則：
- 過期狀態是獨立類別（category=「過期狀態」），不降級、不隱藏；每條三段：original=原狀態、actual=實際情況、suggestion=建議修正。
- 冷卻：單純因為「狀態寫入後相關聊天室又有新活動」成立的嫌疑，滿 3 天才算數；有硬證據的不受限制。
- 每條 finding：dedupeKey 用「專案key或目標:問題短slug」（跟機械掃描同一件事要用同一個 dedupeKey，系統會合併成一張卡標「兩路都發現」）；zone=「${zone}」；title 短標題；verb 短指令動詞（如「修正」「更新狀態」「整理」）；verified=true（你已逐項讀過驗證）。
- 沒查到問題就回空陣列，不要為了填版面硬湊。
- 每日筆記不查、不產卡片。
完成後呼叫 saveFindings 存回：{ zone: "${zone}", findings: [...] }。zone 必須原樣填，不要改寫，否則等待標記清不掉。`,
        "saveFindings",
        `jian-jian-tai-deep-${zone}`,
      );
      if (!result.ok) {
        await finishJob(ctx, "deep", zone);
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveFindings: defineAction({
    description: "Saves deep-check findings, merging duplicates with mechanical suspects into one card marked as found by both paths.",
    request: z.object({ zone: z.string(), findings: z.array(findingInputSchema) }),
    response: z.object({ ok: z.boolean(), codes: z.array(z.string()) }),
    async handler(ctx, args) {
      const codes = await upsertFindings(ctx, args.findings, "deep");
      // 留一筆完成時間：細查沒查到問題（findings 空）時，等待標記也對得到結果。
      await saveNote(ctx, "deep_done", normalizeZone(args.zone), new Date().toISOString());
      await finishJob(ctx, "deep", args.zone);
      ctx.invalidateQueries();
      return { ok: true, codes };
    },
  }),

  requestNextStep: defineAction({
    description: "Dispatches an agent to work out the concrete next step for one project (recovering lost context itself) and save it back onto the project card.",
    request: z.object({
      projectKey: z.string().min(1),
      title: z.string().min(1),
      state: z.string(),
    }),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const started = await startJob(ctx, "next", args.projectKey);
      if (!started) return { started: false, error: null };
      const result = await dispatchAgent(
        ctx,
        `你是「健檢台」空間派出的 agent。專案「${args.title}」（key=${args.projectKey}），目前狀態：${args.state || "（快照未載）"}。
任務：自己去讀追蹤紀錄與相關記憶，把上下文找回來（不要叫使用者去翻舊對話），判斷這個專案的下一步。只讀不改，不要直接執行下一步。
回覆用繁體中文、先給結論：第一句講下一步做什麼，接著用兩三句講為什麼、需要使用者決定什麼（沒有就明說不用）。整段控制在 150 字內。
完成後呼叫 saveNextStep 存回：{ projectKey: "${args.projectKey}", text: "你的結論" }。projectKey 必須原樣填，不要改寫，否則結果對不上卡片、等待標記清不掉。`,
        "saveNextStep",
        `jian-jian-tai-next-${args.projectKey}`,
      );
      if (!result.ok) {
        await finishJob(ctx, "next", args.projectKey);
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveNextStep: defineAction({
    description: "Saves the next-step text onto a project card.",
    request: z.object({ projectKey: z.string(), text: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await saveNote(ctx, "next_step", args.projectKey, args.text);
      await finishJob(ctx, "next", args.projectKey);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestSkillReview: defineAction({
    description: "Dispatches an agent to review one custom skill; findings return onto that skill's card for checkbox approval.",
    request: z.object({ skillName: z.string().min(1) }),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const started = await startJob(ctx, "skill", args.skillName);
      if (!started) return { started: false, error: null };
      const result = await dispatchAgent(
        ctx,
        `你是「健檢台」空間派出的 agent，檢討單一自訂技能「${args.skillName}」（~/workspace/custom-skills/${args.skillName}/SKILL.md）。
只讀不改：不要直接改技能。查：內容過期、與使用者現行規則矛盾、跟其他技能重疊、寫法讓 agent 容易誤用。回覆用繁體中文、先給結論。
summary 一兩句講整體判斷；findings 逐條（沒問題就空陣列，不要硬湊）：dedupeKey 用「skill:${args.skillName}:問題短slug」，zone=「技能參考」，category=「技能檢討」，projectKey="${args.skillName}"，original/actual/suggestion 三段，verb=「修正」，verified=true。
完成後呼叫 saveSkillReview 存回：{ skillName: "${args.skillName}", summary, findings }。skillName 必須原樣填，不要改寫。`,
        "saveSkillReview",
        `jian-jian-tai-skill-${args.skillName}`,
      );
      if (!result.ok) {
        await finishJob(ctx, "skill", args.skillName);
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveSkillReview: defineAction({
    description: "Saves a skill review summary and its findings onto the skill card.",
    request: z.object({
      skillName: z.string(),
      summary: z.string(),
      findings: z.array(findingInputSchema),
    }),
    response: z.object({ ok: z.boolean(), codes: z.array(z.string()) }),
    async handler(ctx, args) {
      await saveNote(ctx, "skill_review", args.skillName, args.summary);
      const codes = await upsertFindings(ctx, args.findings, "deep");
      await finishJob(ctx, "skill", args.skillName);
      ctx.invalidateQueries();
      return { ok: true, codes };
    },
  }),

  closeProject: defineAction({
    description: "Dispatches an agent to close tracking for one project only (no file/chat/space deletion), optionally clearing related memory when the user checked that box.",
    request: z.object({
      projectKey: z.string().min(1),
      title: z.string().min(1),
      clearMemory: z.boolean(),
    }),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const started = await startJob(ctx, "close", args.projectKey);
      if (!started) return { started: false, error: null };
      const result = await dispatchAgent(
        ctx,
        `你是「健檢台」空間派出的 agent。使用者已在健檢台二次確認結案專案「${args.title}」（key=${args.projectKey}）。
任務：只關閉這個專案的追蹤（tracking 結案）。明確不要：刪檔案、刪聊天室、刪空間、刪排程。${
          args.clearMemory
            ? "使用者另勾選了「結案後也清相關記憶」：把 MEMORY.md 裡只屬於這個專案、結案後不再需要的條目移除，拿不準的保留並在結果裡說明。"
            : "不要動記憶。"
        }
回覆用繁體中文、先給結論，一兩句講結案結果。
完成後呼叫 saveCloseResult 存回：{ projectKey: "${args.projectKey}", text: "結案結果" }。projectKey 必須原樣填，不要改寫。`,
        "saveCloseResult",
        `jian-jian-tai-close-${args.projectKey}`,
      );
      if (!result.ok) {
        await finishJob(ctx, "close", args.projectKey);
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveCloseResult: defineAction({
    description: "Saves the close-out result note onto a project card.",
    request: z.object({ projectKey: z.string(), text: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await saveNote(ctx, "close_result", args.projectKey, args.text);
      await finishJob(ctx, "close", args.projectKey);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestReport: defineAction({
    description: "Dispatches an agent to apply the user's typed status report for one project to its tracking record and related memory, saving the result back onto the card.",
    request: z.object({
      projectKey: z.string().min(1),
      title: z.string().min(1),
      state: z.string(),
      report: z.string().trim().min(1).max(500),
    }),
    response: z.object({ started: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const started = await startJob(ctx, "report", args.projectKey);
      if (!started) return { started: false, error: null };
      await saveNote(ctx, "report_input", args.projectKey, args.report);
      const todayTaipei = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Taipei",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      const result = await dispatchAgent(
        ctx,
        `你是「健檢台」空間派出的 agent。使用者在健檢台專案卡「${args.title}」（key=${args.projectKey}）的回報輸入框打了最新狀態，送出即同意你照此更新這個專案的紀錄。
快照上的舊狀態：${args.state || "（快照未載）"}
使用者回報原文：「${args.report}」
今天日期（Asia/Taipei）：${todayTaipei}

任務：
1. 找到這個專案的追蹤紀錄，把 current_state 與 next_step 更新成回報後的現況（帶日期，寫法簡潔）；只改這個專案，不動其他專案。
2. MEMORY.md 裡只屬於這個專案、已被回報推翻的條目同步修正；拿不準或與回報無關的不動，不要把回報擴寫成他沒說的事。
3. 若有排程只是為了提醒回報中已完成的步驟（例如送件期限），取消該提醒並在結果中說明；其他排程不動。不要刪檔案、聊天室、空間；除非回報明說結案或不用再追蹤，否則不要關閉追蹤。
4. 回報有明顯錯字就照最合理的意思理解，並在結果裡講你怎麼理解；若回報含糊或與現有紀錄矛盾到會改變意思，不要猜：只更新無歧義的部分（或全部不改），結果裡提出具體問題等他回覆。
回覆用繁體中文、先給結論，150 字內：講更新了哪幾處、沒動什麼、還需要他確認什麼（沒有就明說）。
完成後呼叫 saveReportResult 存回：{ projectKey: "${args.projectKey}", text: "你的結論" }。projectKey 必須原樣填，不要改寫，否則結果對不上卡片、等待標記清不掉。`,
        "saveReportResult",
        `jian-jian-tai-report-${args.projectKey}`,
      );
      if (!result.ok) {
        await saveNote(ctx, "report_input", args.projectKey, "");
        await finishJob(ctx, "report", args.projectKey);
        return { started: false, error: result.error };
      }
      ctx.invalidateQueries();
      return { started: true, error: null };
    },
  }),

  saveReportResult: defineAction({
    description: "Saves the result of applying a user's status report onto the project card.",
    request: z.object({ projectKey: z.string(), text: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await saveNote(ctx, "report_result", args.projectKey, args.text);
      await finishJob(ctx, "report", args.projectKey);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cancelJob: defineAction({
    description: "Cancels a pending wait marker when a dispatched agent never returns.",
    request: z.object({ kind: z.string(), targetKey: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const pending = await db
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.kind, args.kind), eq(schema.jobs.status, "pending")));
      // 改版前派的工 targetKey 是舊區域名，正規化後比對才取消得到。
      for (const job of pending) {
        if (normalizeZone(job.targetKey) !== normalizeZone(args.targetKey)) continue;
        await db
          .update(schema.jobs)
          .set({ status: "cancelled", finishedAt: new Date() })
          .where(eq(schema.jobs.id, job.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
