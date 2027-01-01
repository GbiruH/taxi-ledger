// 健檢台：只回答有什麼壞了、什麼需要處理、什麼會越來越貴。
// 頁面一律顯示快照；掃描/細查/下一步/技能檢討由空間派 agent 存回；
// 核准走勾選複製短指令、貼回主聊天室，不做轉送按鈕、不做告警系統。

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

type State = ApiResponse<typeof api, "getState">;
type Snapshot = NonNullable<State["snapshot"]>;
type Finding = State["findings"][number];
type Project = Snapshot["projects"][number];

interface SelItem {
  id: string;
  zone: string;
  category: string;
  code: string | null;
  title: string;
  verb: string;
}

const TZ = "Asia/Taipei";

const timeFmt = new Intl.DateTimeFormat("zh-TW", {
  timeZone: TZ,
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const numFmt = new Intl.NumberFormat("zh-TW");

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return timeFmt.format(d);
}

function fmtNum(n: number): string {
  return numFmt.format(Math.round(n));
}

function fmtTokens(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 億`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 萬`;
  return fmtNum(n);
}

function countdownText(resetAt: string, now: number): string {
  const diff = new Date(resetAt).getTime() - now;
  if (Number.isNaN(diff)) return "";
  if (diff <= 0) return "已到重置時間，待更新數據";
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(hours / 24);
  const restH = hours % 24;
  const mins = Math.floor((diff % 3600000) / 60000);
  if (days > 0) return `重置倒數 ${days} 天 ${restH} 小時`;
  if (hours > 0) return `重置倒數 ${hours} 小時 ${mins} 分`;
  return `重置倒數 ${mins} 分`;
}

function projectionText(state: State, now: number): string | null {
  const snap = state.snapshot;
  if (!snap) return null;
  const sameCycle = state.history.filter((h) => h.resetAt === snap.quota.resetAt);
  if (sameCycle.length < 2) return "累積兩次快照後啟用消耗投影";
  const prev = sameCycle[sameCycle.length - 2];
  const curr = sameCycle[sameCycle.length - 1];
  if (!prev || !curr) return null;
  const dtHours = (new Date(curr.takenAt).getTime() - new Date(prev.takenAt).getTime()) / 3600000;
  if (dtHours < 0.1) return "兩次快照太接近，投影待下次更新";
  const ratePerHour = (prev.remainingPct - curr.remainingPct) / dtHours;
  if (ratePerHour <= 0) return "兩次快照間無消耗，投影：撐得到重置";
  const hoursToReset = (new Date(snap.quota.resetAt).getTime() - now) / 3600000;
  const projected = curr.remainingPct - ratePerHour * Math.max(0, hoursToReset);
  return projected >= 0
    ? `依目前消耗速度推估：重置時約剩 ${projected.toFixed(0)}%，撐得到`
    : `依目前消耗速度推估：重置前約 ${Math.abs(projected).toFixed(0)}% 的量不夠，撐不到`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }
}

function findScrollContainer(el: HTMLElement): HTMLElement {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    const style = window.getComputedStyle(node);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

// 倒數自己每分鐘更新，不拖整頁重繪。
function ResetCountdown({ resetAt }: { resetAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(t);
  }, []);
  return <div>{countdownText(resetAt, now)}</div>;
}

export function App() {
  const queryClient = useQueryClient();
  const stateQuery = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    staleTime: 10000,
    // 有派工在跑才輪詢；8 秒一次就夠（掃描約 90 秒），太密只會整頁反覆重繪變卡。
    refetchInterval: (q) => ((q.state.data?.jobs.length ?? 0) > 0 ? 8000 : false),
  });
  const state = stateQuery.data;
  const snapshot = state?.snapshot ?? null;
  const jobs = state?.jobs ?? [];
  const jobPending = (kind: string, targetKey: string) =>
    jobs.some((j) => j.kind === kind && j.targetKey === targetKey);
  const noteFor = (kind: string, targetKey: string) =>
    state?.notes.find((n) => n.kind === kind && n.targetKey === targetKey) ?? null;

  const [selected, setSelected] = useState<Record<string, SelItem>>({});
  const [copied, setCopied] = useState<string>("");
  const [showTextbox, setShowTextbox] = useState(false);
  const [closeTarget, setCloseTarget] = useState<Project | null>(null);
  const [clearMemory, setClearMemory] = useState(false);
  const [notice, setNotice] = useState("");

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["state"] });
  const onErr = (label: string) => (e: Error) => setNotice(`${label}失敗：${e.message}`);

  const scan = useMutation({
    mutationFn: () => api.requestScan({}),
    onSuccess: (r) => {
      if (r.error) setNotice(`更新數據派工失敗：${r.error}`);
      else if (!r.started) setNotice("更新數據已在跑，等它回來");
      else setNotice("");
    },
    onError: onErr("更新數據"),
    onSettled: invalidate,
  });
  const deep = useMutation({
    mutationFn: (zone: string) => api.requestDeepCheck({ zone }),
    onSuccess: (r) => {
      if (r.error) setNotice(`逐項細查派工失敗：${r.error}`);
      else if (!r.started) setNotice("這一區的細查已在跑");
      else setNotice("");
    },
    onError: onErr("逐項細查"),
    onSettled: invalidate,
  });
  const nextStep = useMutation({
    mutationFn: (p: Project) =>
      api.requestNextStep({ projectKey: p.key, title: p.title, state: p.state }),
    onSuccess: (r) => {
      if (r.error) setNotice(`下一步派工失敗：${r.error}`);
    },
    onError: onErr("下一步"),
    onSettled: invalidate,
  });
  const skillReview = useMutation({
    mutationFn: (name: string) => api.requestSkillReview({ skillName: name }),
    onSuccess: (r) => {
      if (r.error) setNotice(`技能檢討派工失敗：${r.error}`);
    },
    onError: onErr("立刻檢討"),
    onSettled: invalidate,
  });
  const closeProject = useMutation({
    mutationFn: (args: { projectKey: string; title: string; clearMemory: boolean }) =>
      api.closeProject(args),
    onSuccess: (r) => {
      if (r.error) setNotice(`結案派工失敗：${r.error}`);
      setCloseTarget(null);
    },
    onError: onErr("結案"),
    onSettled: invalidate,
  });
  const cancelJob = useMutation({
    mutationFn: (args: { kind: string; targetKey: string }) => api.cancelJob(args),
    onError: onErr("取消等待"),
    onSettled: invalidate,
  });

  // 打開頁面且快照超過 20 小時，自動跑一次機械掃描（不設定時排程）。
  const autoScanTried = useRef(false);
  useEffect(() => {
    if (!snapshot || autoScanTried.current) return;
    const ageHours = (Date.now() - new Date(snapshot.takenAt).getTime()) / 3600000;
    if (ageHours > 20 && !jobPending("scan", "all")) {
      autoScanTried.current = true;
      scan.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot?.takenAt]);

  // 「下一步？」原位更新：錨定卡片在實際捲動容器中的位置，結果回來不跳頂。
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const anchorRef = useRef<{ key: string; top: number; container: HTMLElement } | null>(null);
  const captureAnchor = (key: string) => {
    const el = cardRefs.current.get(key);
    if (!el) return;
    anchorRef.current = {
      key,
      top: el.getBoundingClientRect().top,
      container: findScrollContainer(el),
    };
  };
  const nextNotesKey = (state?.notes ?? [])
    .filter((n) => n.kind === "next_step")
    .map((n) => `${n.targetKey}@${n.updatedAt}`)
    .join("|");
  useEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const el = cardRefs.current.get(anchor.key);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - anchor.top;
    if (delta !== 0) anchor.container.scrollTop += delta;
    anchorRef.current = null;
  }, [nextNotesKey]);

  const snapshotLine = snapshot
    ? `健檢台快照 ${fmtTime(snapshot.takenAt)}：先核對快照版本，若已有更新的數據先告訴我。`
    : "健檢台：先核對快照版本，若已有更新的數據先告訴我。";

  const instructionText = useMemo(() => {
    const items = Object.values(selected);
    if (items.length === 0) return "";
    const groups = new Map<string, SelItem[]>();
    for (const item of items) {
      const key = `${item.zone}｜${item.category}`;
      const arr = groups.get(key) ?? [];
      arr.push(item);
      groups.set(key, arr);
    }
    const lines = [snapshotLine];
    for (const [key, arr] of groups) {
      const parts = arr.map(
        (i) => `${i.verb} ${i.code ? `${i.code} ` : ""}${i.title}`,
      );
      lines.push(`${key}：${parts.join("、")}`);
    }
    return lines.join("\n");
  }, [selected, snapshotLine]);

  const doCopy = useCallback(async (label: string, text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? label : "");
    setNotice(ok ? "" : "複製失敗，請展開全選文字框手動複製");
    if (ok) setTimeout(() => setCopied(""), 2500);
  }, []);

  const toggleSelect = useCallback((item: SelItem) => {
    setSelected((prev) => {
      const next = { ...prev };
      if (next[item.id]) delete next[item.id];
      else next[item.id] = item;
      return next;
    });
  }, []);

  // 穩定 handler，讓 memo 的卡片在輪詢/勾選時不用整批重繪。
  const onToggleFinding = useCallback(
    (f: Finding) =>
      toggleSelect({
        id: `finding:${f.code}`,
        zone: f.zone,
        category: f.category,
        code: f.code,
        title: f.title,
        verb: f.verb,
      }),
    [toggleSelect],
  );
  const onOrganizeFinding = useCallback(
    (f: Finding) => {
      void doCopy(
        `organize:${f.code}`,
        `${snapshotLine}\n${f.zone}｜${f.category}：整理 ${f.code} ${f.title}，先給建議與風險，我核准才改。`,
      );
    },
    [doCopy, snapshotLine],
  );
  const onDeepZone = useCallback((zone: string) => deep.mutate(zone), [deep.mutate]);
  const onCancelDeepZone = useCallback(
    (zone: string) => cancelJob.mutate({ kind: "deep", targetKey: zone }),
    [cancelJob.mutate],
  );
  const onSkillReview = useCallback(
    (name: string) => skillReview.mutate(name),
    [skillReview.mutate],
  );
  const onCancelSkill = useCallback(
    (name: string) => cancelJob.mutate({ kind: "skill", targetKey: name }),
    [cancelJob.mutate],
  );
  const onCancelNext = useCallback(
    (key: string) => cancelJob.mutate({ kind: "next", targetKey: key }),
    [cancelJob.mutate],
  );
  const onToggleContext = useCallback(
    (proj: Project) =>
      toggleSelect({
        id: `context:${proj.key}`,
        zone: "進行中專案",
        category: "上下文遺失",
        code: null,
        title: `${proj.title}（自己讀追蹤紀錄與記憶找回上下文）`,
        verb: "找回上下文",
      }),
    [toggleSelect],
  );
  const onNextStep = useCallback(
    (proj: Project) => {
      captureAnchor(proj.key);
      nextStep.mutate(proj);
    },
    // captureAnchor 只讀 ref，身份不需追蹤
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nextStep.mutate],
  );
  const registerCardRef = useCallback((key: string, el: HTMLElement | null) => {
    if (el) cardRefs.current.set(key, el);
    else cardRefs.current.delete(key);
  }, []);
  const onCloseProject = useCallback((proj: Project) => {
    setClearMemory(false);
    setCloseTarget(proj);
  }, []);

  if (stateQuery.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-10 text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="text-sm text-[var(--dim)]">讀取快照中……</p>
      </div>
    );
  }
  if (stateQuery.error || !state) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-10 text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="text-sm">快照讀取失敗：{stateQuery.error?.message ?? "未知錯誤"}</p>
        <button
          type="button"
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)]"
          onClick={() => stateQuery.refetch()}
        >
          重新讀取
        </button>
      </div>
    );
  }

  const verifiedFindings = state.findings.filter((f) => f.verified);
  const suspectFindings = state.findings.filter((f) => !f.verified);
  const scanPending = jobPending("scan", "all");
  const remaining = snapshot?.quota.remainingPct ?? null;
  const hpDanger = remaining !== null && remaining < 20;
  const projection = projectionText(state, Date.now());

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-40">
        {/* 頁首：週額度 HP 條 */}
        <section aria-label="週額度" className="pt-5">
          {snapshot && remaining !== null ? (
            <>
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                  <div className="text-xs text-[var(--dim)]">本週額度剩餘</div>
                  <div
                    className="mono text-5xl font-semibold leading-none"
                    style={{ color: hpDanger ? "var(--danger)" : undefined }}
                  >
                    {remaining.toFixed(0)}
                    <span className="text-2xl">%</span>
                  </div>
                </div>
                <div className="text-right text-sm text-[var(--dim)]">
                  <ResetCountdown resetAt={snapshot.quota.resetAt} />
                  <div className="mono text-xs">重置 {fmtTime(snapshot.quota.resetAt)}</div>
                  {snapshot.quota.extraPoolLabel && (
                    <div className="mt-1 text-xs">
                      額外符元池剩 <span className="mono">{snapshot.quota.extraPoolLabel}</span>
                    </div>
                  )}
                </div>
              </div>
              <div
                className="mt-3 h-4 w-full overflow-hidden rounded-full bg-[var(--surface-alt)]"
                role="progressbar"
                aria-label="本週額度剩餘百分比"
                aria-valuenow={Math.round(remaining)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full rounded-full transition-[width] duration-500"
                  style={{
                    width: `${Math.max(0, Math.min(100, remaining))}%`,
                    background: hpDanger ? "var(--danger)" : "var(--ok)",
                  }}
                />
              </div>
              {projection && <p className="mt-2 text-sm text-[var(--dim)]">{projection}</p>}
            </>
          ) : (
            <p className="text-sm text-[var(--dim)]">尚無快照。按「更新數據」跑第一次機械掃描。</p>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={scanPending || scan.isPending}
              onClick={() => scan.mutate()}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
            >
              {scanPending ? "更新數據中……" : "更新數據"}
            </button>
            {scanPending && (
              <button
                type="button"
                className="text-xs text-[var(--dim)] underline"
                onClick={() => cancelJob.mutate({ kind: "scan", targetKey: "all" })}
              >
                取消等待
              </button>
            )}
            <span className="w-full text-xs leading-relaxed text-[var(--dim)]">
              {snapshot
                ? `快照資料截至 ${fmtTime(snapshot.takenAt)}，不是即時數據`
                : "尚無快照"}
              {snapshot && snapshot.totalSeconds > 0 && (
                <>
                  {" · "}上次掃描總耗時{" "}
                  <span className="mono">{snapshot.totalSeconds.toFixed(0)} 秒</span>
                  {snapshot.timings.length > 0 &&
                    `（${snapshot.timings.map((t) => `${t.zone} ${t.seconds.toFixed(0)} 秒`).join("、")}）`}
                </>
              )}
              {" · 完成後通知主聊天"}
            </span>
          </div>
          {notice && (
            <p role="status" className="mt-2 text-sm" style={{ color: "var(--danger)" }}>
              {notice}
            </p>
          )}
        </section>

        {/* 狀態異常待確認 */}
        <ZoneHeader
          title="狀態異常待確認"
          asOf={snapshot ? fmtTime(snapshot.takenAt) : null}
          deepSubtitle="逐項讀原始紀錄，驗證哪些異常真的成立"
          deepPending={jobPending("deep", "狀態異常待確認")}
          onDeep={onDeepZone}
          onCancelDeep={onCancelDeepZone}
          zone="狀態異常待確認"
        />
        {verifiedFindings.length === 0 && (
          <p className="py-2 text-sm text-[var(--dim)]">目前沒有已驗證的異常。</p>
        )}
        <div className="space-y-3">
          {verifiedFindings.map((f) => (
            <FindingCard
              key={f.code}
              finding={f}
              checked={Boolean(selected[`finding:${f.code}`])}
              onToggle={onToggleFinding}
              onOrganize={onOrganizeFinding}
              organizeCopied={copied === `organize:${f.code}`}
            />
          ))}
        </div>
        {suspectFindings.length > 0 && (
          <>
            <h3 className="mt-6 text-base font-semibold">過期狀態嫌疑</h3>
            <p className="mt-1 text-xs text-[var(--dim)]">
              機械掃描撈到、尚未驗證，不進「狀態異常待確認」、不開放勾選核准；按上方「逐項細查」驗證成立後才會移入。
            </p>
            <div className="mt-2 space-y-3">
              {suspectFindings.map((f) => (
                <FindingCard
                  key={f.code}
                  finding={f}
                  selectable={false}
                  checked={false}
                  onToggle={onToggleFinding}
                  onOrganize={onOrganizeFinding}
                  organizeCopied={false}
                />
              ))}
            </div>
          </>
        )}

        {/* 進行中專案 */}
        <ZoneHeader
          title="進行中專案"
          asOf={snapshot ? fmtTime(snapshot.takenAt) : null}
          deepSubtitle="逐個專案查追蹤、排程與聊天室的過期與矛盾"
          deepPending={jobPending("deep", "進行中專案")}
          onDeep={onDeepZone}
          onCancelDeep={onCancelDeepZone}
          zone="進行中專案"
        />
        {!snapshot || snapshot.projects.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">快照裡沒有進行中專案。</p>
        ) : (
          <div className="space-y-3">
            {snapshot.projects.map((p) => (
              <ProjectCard
                key={p.key}
                project={p}
                nextNoteText={noteFor("next_step", p.key)?.text ?? null}
                closeNoteText={noteFor("close_result", p.key)?.text ?? null}
                nextPending={jobPending("next", p.key)}
                closePending={jobPending("close", p.key)}
                relatedText={state.findings
                  .filter((f) => f.projectKey === p.key)
                  .map((f) => `${f.code} ${f.title}`)
                  .join("、")}
                contextChecked={Boolean(selected[`context:${p.key}`])}
                onToggleContext={onToggleContext}
                onNext={onNextStep}
                onClose={onCloseProject}
                onCancelNext={onCancelNext}
                registerRef={registerCardRef}
              />
            ))}
          </div>
        )}

        {snapshot && (
          <CostAndStorage
            snapshot={snapshot}
            state={state}
            selected={selected}
            toggleSelect={toggleSelect}
            snapshotLine={snapshotLine}
            doCopy={doCopy}
            copied={copied}
            deepPending={jobPending("deep", "成本與累積")}
            storageDeepPending={jobPending("deep", "儲存")}
            onDeep={onDeepZone}
            onCancelDeep={onCancelDeepZone}
            jobs={jobs}
            onSkillReview={onSkillReview}
            onCancelSkill={onCancelSkill}
            notes={state.notes}
            skillsDeepPending={jobPending("deep", "技能參考")}
          />
        )}
      </main>

      {/* 底部複製列 */}
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-[var(--border)] bg-[var(--surface)] pb-safe">
        <div className="mx-auto w-full max-w-3xl px-4 py-3">
          {showTextbox && (
            <textarea
              aria-label="勾選組裝的指令（全選複製）"
              readOnly
              value={instructionText || "（尚未勾選任何項目）"}
              rows={4}
              className="mb-2 w-full rounded-lg bg-[var(--surface-alt)] p-2 text-sm"
              onFocus={(e) => e.target.select()}
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-[var(--dim)]">
              已勾選 <span className="mono">{Object.keys(selected).length}</span> 項
            </span>
            <button
              type="button"
              disabled={instructionText.length === 0}
              onClick={() => doCopy("instruction", instructionText)}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
            >
              {copied === "instruction" ? "已複製，貼回主聊天室" : "複製指令"}
            </button>
            <button
              type="button"
              aria-expanded={showTextbox}
              onClick={() => setShowTextbox((v) => !v)}
              className="rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-sm"
            >
              {showTextbox ? "收起文字框" : "全選文字框"}
            </button>
            {Object.keys(selected).length > 0 && (
              <button
                type="button"
                onClick={() => setSelected({})}
                className="text-xs text-[var(--dim)] underline"
              >
                清除勾選
              </button>
            )}
            <span className="mono text-xs text-[var(--dim)]">
              {instructionText ? `${instructionText.length} 字` : ""}
            </span>
          </div>
        </div>
      </div>

      {/* 結案二次確認 */}
      {closeTarget && (
        <div
          className="fixed inset-0 z-30 flex items-end justify-center bg-black/50 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={`結案確認：${closeTarget.title}`}
        >
          <div className="w-full max-w-md rounded-[var(--radius)] bg-[var(--surface)] p-5">
            <h3 className="text-base font-semibold">結案「{closeTarget.title}」？</h3>
            <p className="mt-2 text-sm text-[var(--dim)]">
              結案只關閉追蹤，不刪檔案、不刪聊天室、不刪空間。
            </p>
            {closeTarget.schedules.some((s) => s.pending) ? (
              <>
                <p className="mt-2 text-sm" style={{ color: "var(--warn)" }}>
                  這個專案還掛著未跑完的排程，不直接結案，改走複製指令貼回主聊天室處理。
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)]"
                    onClick={() =>
                      doCopy(
                        "close-copy",
                        `${snapshotLine}\n進行中專案｜結案：結案 ${closeTarget.title}（還掛著未跑完的排程，先確認排程怎麼處置；只關閉追蹤，不刪檔案、聊天室、空間）`,
                      )
                    }
                  >
                    {copied === "close-copy" ? "已複製" : "複製結案指令"}
                  </button>
                  <button
                    type="button"
                    className="rounded-lg bg-[var(--surface-alt)] px-4 py-2 text-sm"
                    onClick={() => setCloseTarget(null)}
                  >
                    取消
                  </button>
                </div>
              </>
            ) : (
              <>
                <label className="mt-3 flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4 shrink-0"
                    checked={clearMemory}
                    onChange={(e) => setClearMemory(e.target.checked)}
                  />
                  <span>結案後也清相關記憶</span>
                </label>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={closeProject.isPending}
                    className="rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                    style={{ background: "var(--danger)" }}
                    onClick={() =>
                      closeProject.mutate({
                        projectKey: closeTarget.key,
                        title: closeTarget.title,
                        clearMemory,
                      })
                    }
                  >
                    確認結案
                  </button>
                  <button
                    type="button"
                    className="rounded-lg bg-[var(--surface-alt)] px-4 py-2 text-sm"
                    onClick={() => setCloseTarget(null)}
                  >
                    取消
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const ProjectCard = memo(function ProjectCard(props: {
  project: Project;
  nextNoteText: string | null;
  closeNoteText: string | null;
  nextPending: boolean;
  closePending: boolean;
  relatedText: string;
  contextChecked: boolean;
  onToggleContext: (p: Project) => void;
  onNext: (p: Project) => void;
  onClose: (p: Project) => void;
  onCancelNext: (key: string) => void;
  registerRef: (key: string, el: HTMLElement | null) => void;
}) {
  const p = props.project;
  return (
    <article
      ref={(el) => props.registerRef(p.key, el)}
      className="rounded-[var(--radius)] bg-[var(--surface)] p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="min-w-0 text-base font-semibold leading-snug [text-wrap:balance]">
          {p.title}
        </h3>
        {p.stateAsOf && (
          <span className="mono shrink-0 text-xs text-[var(--dim)]">
            狀態截至 {fmtTime(p.stateAsOf)}
          </span>
        )}
      </div>
      <p className="mt-1 text-sm leading-relaxed">{p.state}</p>
      {(p.schedules.length > 0 || p.spaces.length > 0 || p.chats.length > 0) && (
        <ul className="mt-2 space-y-1 text-xs text-[var(--dim)]">
          {p.schedules.map((sch, i) => (
            <li key={`s-${i}`}>
              排程：{sch.label}
              {sch.nextRun ? ` · 下次 ${fmtTime(sch.nextRun)}` : ""}
              {sch.enabled ? "" : " · 已停用"}
            </li>
          ))}
          {p.spaces.map((sp) => (
            <li key={`sp-${sp}`}>空間：{sp}</li>
          ))}
          {p.chats.map((c) => (
            <li key={`ch-${c}`}>聊天室：{c}</li>
          ))}
        </ul>
      )}
      {props.relatedText && (
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--warn)" }}>
          相關項目：{props.relatedText}
        </p>
      )}
      {p.contextLost && (
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 shrink-0"
            checked={props.contextChecked}
            onChange={() => props.onToggleContext(p)}
          />
          <span>上下文遺失：勾選帶出指令，請 Muse 自己讀追蹤紀錄與記憶找回來</span>
        </label>
      )}
      {(props.nextPending || props.nextNoteText) && (
        <div className="mt-3 rounded-lg bg-[var(--surface-alt)] p-3 text-sm leading-relaxed">
          {props.nextPending ? (
            <span className="text-[var(--dim)]">
              Muse 想下一步中……
              <button
                type="button"
                className="ml-2 text-xs underline"
                onClick={() => props.onCancelNext(p.key)}
              >
                取消等待
              </button>
            </span>
          ) : (
            props.nextNoteText
          )}
        </div>
      )}
      {props.closePending && <p className="mt-3 text-sm text-[var(--dim)]">結案處理中……</p>}
      {props.closeNoteText && !props.closePending && (
        <p className="mt-3 text-sm" style={{ color: "var(--ok)" }}>
          {props.closeNoteText}（按「更新數據」刷新專案清單）
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={props.nextPending}
          onClick={() => props.onNext(p)}
          className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm disabled:opacity-50"
        >
          下一步？
        </button>
        <button
          type="button"
          disabled={props.closePending}
          onClick={() => props.onClose(p)}
          className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm disabled:opacity-50"
        >
          結案
        </button>
      </div>
    </article>
  );
});

function ZoneHeader(props: {
  title: string;
  zone?: string;
  asOf: string | null;
  deepSubtitle: string;
  deepPending: boolean;
  onDeep: (zone: string) => void;
  onCancelDeep: (zone: string) => void;
}) {
  const zone = props.zone ?? props.title;
  return (
    <div className="mt-8 border-b border-[var(--border)] pb-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold leading-snug">{props.title}</h2>
          {props.asOf && (
            <div className="mt-0.5 text-xs text-[var(--dim)]">資料截至 {props.asOf}（快照）</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {props.deepPending && (
            <button
              type="button"
              className="text-xs text-[var(--dim)] underline"
              onClick={() => props.onCancelDeep(zone)}
            >
              取消等待
            </button>
          )}
          <button
            type="button"
            disabled={props.deepPending}
            onClick={() => props.onDeep(zone)}
            className="rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm disabled:opacity-50"
          >
            {props.deepPending ? "逐項細查中……" : "逐項細查"}
          </button>
        </div>
      </div>
      {/* 副標整行靠左，不再塞右欄擠出孤字跳行 */}
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">{props.deepSubtitle}</p>
    </div>
  );
}

const FindingCard = memo(function FindingCard(props: {
  finding: Finding;
  selectable?: boolean;
  checked: boolean;
  onToggle: (f: Finding) => void;
  onOrganize: (f: Finding) => void;
  organizeCopied: boolean;
}) {
  const f = props.finding;
  const selectable = props.selectable !== false;
  return (
    <article className="rounded-[var(--radius)] bg-[var(--surface)] p-4">
      <label className="flex items-start gap-3">
        {selectable && (
          <input
            type="checkbox"
            className="mt-1 h-5 w-5 shrink-0"
            checked={props.checked}
            onChange={() => props.onToggle(f)}
            aria-label={`勾選 ${f.code} ${f.title}`}
          />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="mono text-xs text-[var(--dim)]">{f.code}</span>
            <span
              className="rounded-full px-2 py-0.5 text-xs"
              style={{
                background: "var(--surface-alt)",
                color: f.category === "過期狀態" ? "var(--warn)" : undefined,
              }}
            >
              {f.category}
            </span>
            {f.source === "both" && (
              <span className="rounded-full px-2 py-0.5 text-xs" style={{ background: "var(--surface-alt)" }}>
                兩路都發現
              </span>
            )}
            <span className="text-xs text-[var(--dim)]">
              {f.verified ? "細查已驗證" : "機械嫌疑，未驗證"}
            </span>
          </span>
          <span className="mt-1.5 block text-base font-medium leading-snug [text-wrap:balance]">{f.title}</span>
        </span>
      </label>
      <dl className="mt-3 space-y-1.5 text-sm leading-relaxed [overflow-wrap:anywhere]">
        <div>
          <dt className="inline text-[var(--dim)]">原狀態：</dt>
          <dd className="inline">{f.original || "—"}</dd>
        </div>
        <div>
          <dt className="inline text-[var(--dim)]">實際情況：</dt>
          <dd className="inline">{f.actual || "—"}</dd>
        </div>
        <div>
          <dt className="inline text-[var(--dim)]">建議修正：</dt>
          <dd className="inline">{f.suggestion || "—"}</dd>
        </div>
      </dl>
      {selectable && (
        <button
          type="button"
          onClick={() => props.onOrganize(f)}
          className="mt-3 rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
        >
          {props.organizeCopied ? "已複製，貼回主聊天室" : "整理這個"}
        </button>
      )}
    </article>
  );
});

const CostAndStorage = memo(function CostAndStorage(props: {
  snapshot: Snapshot;
  state: State;
  selected: Record<string, SelItem>;
  toggleSelect: (item: SelItem) => void;
  snapshotLine: string;
  doCopy: (label: string, text: string) => Promise<void>;
  copied: string;
  deepPending: boolean;
  storageDeepPending: boolean;
  skillsDeepPending: boolean;
  onDeep: (zone: string) => void;
  onCancelDeep: (zone: string) => void;
  jobs: State["jobs"];
  onSkillReview: (name: string) => void;
  onCancelSkill: (name: string) => void;
  notes: State["notes"];
}) {
  const { snapshot, state } = props;
  const cost = snapshot.cost;
  const memoryShare =
    cost.fixedInjectionBytes > 0
      ? ((cost.memoryBytes / cost.fixedInjectionBytes) * 100).toFixed(0)
      : "—";
  const now = Date.now();
  const storageAdviceText = [
    props.snapshotLine,
    "儲存｜整理建議：請逐項給能刪、能搬、保留的建議與理由和風險，先核准，不直接刪。清單：",
    ...snapshot.storage.map(
      (s) =>
        `- ${s.path} ${s.sizeLabel} 最後活動 ${s.lastActivity ? fmtTime(s.lastActivity) : "未知"} 用於 ${s.ownerLabel}`,
    ),
  ].join("\n");

  return (
    <>
      <ZoneHeader
        title="成本與累積"
        asOf={fmtTime(snapshot.takenAt)}
        deepSubtitle="讀 MEMORY.md 與聊天室花費，查矛盾與平均墊高"
        deepPending={props.deepPending}
        onDeep={props.onDeep}
        onCancelDeep={props.onCancelDeep}
      />

      <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-base font-semibold">固定注入成本</h3>
          <span className="mono text-sm">
            共 {fmtNum(cost.fixedInjectionBytes)} bytes · MEMORY.md 佔 {memoryShare}%
          </span>
        </div>
        <ul className="mono mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--dim)]">
          {cost.fixedFiles.map((f) => (
            <li key={f.name}>
              {f.name} {fmtNum(f.bytes)}
            </li>
          ))}
        </ul>
        <h4 className="mt-4 text-sm font-medium">MEMORY.md 分區</h4>
        <ul className="mt-2 divide-y divide-[var(--border)]">
          {cost.memorySections.map((s) => (
            <li key={s.name} className="flex items-center gap-3 py-2">
              <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="h-4 w-4 shrink-0"
                  checked={Boolean(props.selected[`memory:${s.name}`])}
                  onChange={() =>
                    props.toggleSelect({
                      id: `memory:${s.name}`,
                      zone: "成本與累積",
                      category: "MEMORY.md 整理",
                      code: null,
                      title: `${s.name} 區`,
                      verb: "整理",
                    })
                  }
                  aria-label={`勾選整理 MEMORY.md ${s.name} 區`}
                />
                <span className="font-medium">{s.name}</span>
              </label>
              <span className="mono text-sm text-[var(--dim)]">
                {s.count} 條{s.chars !== null ? ` · ${fmtNum(s.chars)} 字` : " · 字數待掃描"}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-[var(--dim)]">
          每日筆記 {cost.dailyNotes.count} 份 · {cost.dailyNotes.totalLabel}
          （歷史紀錄，現況以 MEMORY.md 為準）
        </p>
      </div>

      <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-4">
        <h3 className="text-base font-semibold">聊天室花費</h3>
        <p className="mt-1 text-xs text-[var(--dim)]">
          口徑：input+output 符元，含快取重複計，數字會很大，不等於額度扣減。
        </p>
        {cost.chats.length === 0 ? (
          <p className="mt-3 text-sm text-[var(--dim)]">
            快照尚無逐間數據，按「更新數據」掃描後顯示。
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)]">
            {cost.chats.map((c) => (
              <li key={c.id} className="py-2.5">
                <div className="text-sm font-medium">{c.title}</div>
                <div className="mono mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-[var(--dim)] sm:grid-cols-4">
                  <span>近 7 天 {c.turns7d} 輪</span>
                  <span>平均每輪 {fmtTokens(c.avgPerTurn)}</span>
                  <span>最近一輪 {fmtTokens(c.lastTurn)}</span>
                  <span>總計 {fmtTokens(c.total)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
          健康判讀：看「最近一輪」對「平均」，不要只看平均（平均會被早期便宜的輪次稀釋）；
          聊天室太長時上下文會自動壓縮，所以每輪成本是鋸齒狀起伏，不設門檻告警；
          只有平均持續墊高時，才建議把該聊天室整理成交接筆記、另開新間。
        </p>
        <h4 className="mt-4 text-sm font-medium">已封存聊天室</h4>
        {cost.archivedChats.length === 0 ? (
          <p className="mt-1 text-sm text-[var(--dim)]">目前沒有已封存聊天室。</p>
        ) : (
          <>
            <ul className="mt-2 space-y-2">
              {cost.archivedChats.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1">{c.title}</span>
                  <button
                    type="button"
                    className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
                    onClick={() =>
                      props.doCopy(
                        `del-chat:${c.id}`,
                        `${props.snapshotLine}\n成本與累積｜已封存聊天室：刪除「${c.title}」（${c.id}）`,
                      )
                    }
                  >
                    {props.copied === `del-chat:${c.id}` ? "已複製" : "複製刪除指令"}
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-[var(--dim)]">
              刪除走複製指令、貼回主聊天室執行；刪除聊天室不會刪除已衍生的記憶。
            </p>
          </>
        )}
      </div>

      <ZoneHeader
        title="儲存"
        asOf={fmtTime(snapshot.takenAt)}
        deepSubtitle="逐個大目錄看用途與最後活動，給整理建議、不直接刪"
        deepPending={props.storageDeepPending}
        onDeep={props.onDeep}
        onCancelDeep={props.onCancelDeep}
      />
      <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-4">
        <ul className="divide-y divide-[var(--border)]">
          {snapshot.storage.map((s) => {
            const idleDays =
              s.lastActivity !== null
                ? (now - new Date(s.lastActivity).getTime()) / 86400000
                : null;
            const candidate =
              !s.isTrash && s.sizeBytes > 100 * 1024 * 1024 && idleDays !== null && idleDays > 30;
            return (
              <li key={s.path} className="py-3">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  {!s.isTrash && (
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 self-center"
                      checked={Boolean(props.selected[`storage:${s.path}`])}
                      onChange={() =>
                        props.toggleSelect({
                          id: `storage:${s.path}`,
                          zone: "儲存",
                          category: "目錄整理",
                          code: null,
                          title: s.path,
                          verb: "整理",
                        })
                      }
                      aria-label={`勾選整理目錄 ${s.path}`}
                    />
                  )}
                  <span className="mono text-base font-semibold">{s.sizeLabel}</span>
                  <span className="mono min-w-0 break-all text-sm">{s.path}</span>
                  {candidate && (
                    <span
                      className="rounded-full px-2 py-0.5 text-xs"
                      style={{ background: "var(--surface-alt)", color: "var(--warn)" }}
                    >
                      久未活動 · 候選
                    </span>
                  )}
                </div>
                <div className="mt-1 text-xs text-[var(--dim)]">
                  {s.isTrash
                    ? "回收桶（不展開明細，處置只有整桶清掉）"
                    : `最後活動 ${s.lastActivity ? fmtTime(s.lastActivity) : "待掃描"} · 用於 ${s.ownerLabel}`}
                </div>
                {!s.isTrash && (
                  <button
                    type="button"
                    className="mt-2 rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
                    onClick={() =>
                      props.doCopy(
                        `organize-storage:${s.path}`,
                        `${props.snapshotLine}\n儲存｜目錄整理：整理 ${s.path}，先給能刪、能搬、保留的建議與理由和風險，我核准才動。`,
                      )
                    }
                  >
                    {props.copied === `organize-storage:${s.path}` ? "已複製，貼回主聊天室" : "整理這個"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <p className="mt-2 text-xs text-[var(--dim)]">
          「久未活動 · 候選」只是值得看一眼，不是垃圾判定；判讀看目錄整體最後一次活動。
        </p>
        <button
          type="button"
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)]"
          onClick={() => props.doCopy("storage-advice", storageAdviceText)}
        >
          {props.copied === "storage-advice" ? "已複製，貼回主聊天室" : "請 Muse 給細項整理建議"}
        </button>
      </div>

      {/* 摺疊參考區：自訂技能與連接器權限 */}
      <details className="mt-8 rounded-[var(--radius)] bg-[var(--surface)] p-4">
        <summary className="cursor-pointer text-base font-semibold">
          參考：自訂技能與連接器權限
          <span className="ml-2 text-xs font-normal text-[var(--dim)]">
            資料截至 {fmtTime(snapshot.takenAt)}（快照）
          </span>
        </summary>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={props.skillsDeepPending}
            onClick={() => props.onDeep("技能參考")}
            className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm disabled:opacity-50"
          >
            {props.skillsDeepPending ? "逐項細查中……" : "逐項細查"}
          </button>
          <span className="w-full text-xs leading-relaxed text-[var(--dim)]">
            逐個技能讀 SKILL.md，查過期、矛盾與重疊
          </span>
          {props.skillsDeepPending && (
            <button
              type="button"
              className="text-xs text-[var(--dim)] underline"
              onClick={() => props.onCancelDeep("技能參考")}
            >
              取消等待
            </button>
          )}
        </div>
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {snapshot.skills.map((skill) => {
            const reviewNote = props.notes.find((n) => n.kind === "skill_review" && n.targetKey === skill.name) ?? null;
            const pending = props.jobs.some((j) => j.kind === "skill" && j.targetKey === skill.name);
            const skillFindings = state.findings.filter(
              (f) => f.zone === "技能參考" && f.projectKey === skill.name,
            );
            return (
              <li key={skill.name} className="py-3">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="mono text-sm font-medium">{skill.name}</span>
                  <span className="mono text-xs text-[var(--dim)]">
                    SKILL.md {fmtNum(skill.chars)} 字 ·{" "}
                    {skill.resident === null ? "常駐狀態待掃描" : skill.resident ? "常駐" : "非常駐"}
                  </span>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => props.onSkillReview(skill.name)}
                    className="ml-auto rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm disabled:opacity-50"
                  >
                    {pending ? "檢討中……" : "立刻檢討"}
                  </button>
                </div>
                {pending && (
                  <p className="mt-2 text-sm text-[var(--dim)]">
                    Muse 檢討這個技能中……
                    <button
                      type="button"
                      className="ml-2 text-xs underline"
                      onClick={() => props.onCancelSkill(skill.name)}
                    >
                      取消等待
                    </button>
                  </p>
                )}
                {reviewNote && !pending && (
                  <p className="mt-2 text-sm">{reviewNote.text}</p>
                )}
                {skillFindings.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {skillFindings.map((f) => (
                      <div key={f.code} className="rounded-lg bg-[var(--surface-alt)] p-3">
                        <label className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            className="mt-0.5 h-4 w-4 shrink-0"
                            checked={Boolean(props.selected[`finding:${f.code}`])}
                            onChange={() =>
                              props.toggleSelect({
                                id: `finding:${f.code}`,
                                zone: f.zone,
                                category: f.category,
                                code: f.code,
                                title: f.title,
                                verb: f.verb,
                              })
                            }
                            aria-label={`勾選 ${f.code} ${f.title}`}
                          />
                          <span>
                            <span className="mono text-xs text-[var(--dim)]">{f.code}</span>{" "}
                            <span className="font-medium">{f.title}</span>
                            {f.source === "both" && (
                              <span className="ml-2 rounded-full bg-[var(--surface)] px-2 py-0.5 text-xs">
                                兩路都發現
                              </span>
                            )}
                          </span>
                        </label>
                        <dl className="mt-2 space-y-1 text-sm">
                          <div>
                            <dt className="inline text-[var(--dim)]">原狀態：</dt>
                            <dd className="inline">{f.original || "—"}</dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--dim)]">實際情況：</dt>
                            <dd className="inline">{f.actual || "—"}</dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--dim)]">建議修正：</dt>
                            <dd className="inline">{f.suggestion || "—"}</dd>
                          </div>
                        </dl>
                      </div>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <h4 className="mt-4 text-sm font-medium">自訂連接器權限</h4>
        <p className="mt-1 text-sm text-[var(--dim)]">{snapshot.connectorsNote}</p>
      </details>
    </>
  );
});
