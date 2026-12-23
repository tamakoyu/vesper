/**
 * 学习会话页（plan.md 5、6.2）：单元进度、消息流、右栏（计划图 / 路线 / 支线追问）。
 * 样子照 docs/m3-sample.html，交互照 docs/motion.md。数据和动作在 conversation.ts，消息流在 timeline.tsx，
 * 划词追问在 branches.tsx。
 */
import { useNavigate } from "@tanstack/react-router";
import type { StudySetup } from "@vesper/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isLanClient } from "../api.ts";
import { useConversation } from "../conversation.ts";
import { NoteIcon, PanelIcon, SayIcon, StarIcon, StopIcon } from "../icons.tsx";
import { type FileRef, type ImageRef, uploadImage, uploadTextFile } from "../images.ts";
import { prefersReduced, Tabs, toast } from "../motion.tsx";
import { useStoredFlag } from "../prefs.ts";
import { useModels, useSessions } from "../queries.ts";
import { lastContentAt, waitingForAnswer } from "../session-model.ts";
import { sessionProgress, weakPointsByRoute } from "../session-progress.ts";
import { openSettings } from "../settings-dialog.tsx";
import { useStudyTimer } from "../study-timer.ts";
import { timerVisible } from "../study-timer-text.ts";
import { useReloadBlock } from "../use-reload-block.ts";
import { AskPopup, BranchPane, type BranchTarget } from "./branches.tsx";
import { CtxRing } from "./ctx-ring.tsx";
import { NewStudyEntry } from "./new-study-entry.tsx";
import { PlanGraph } from "./plan-graph.tsx";
import { RouteTree } from "./route-tree.tsx";
import { hasScopeContent, ScopeActionsContext, ScopeLegend, ScopeMap } from "./scope-map.tsx";
import { ProgressLine } from "./session-progress.tsx";
import "./session-diagnosis.css";
import { useArrangement } from "./session-arrangement.tsx";
import { SideDivider, SideExpandIcon } from "./session-side.tsx";
import { TimerButton, TimerDueCard } from "./session-timer.tsx";
import { StudySetupBar } from "./study-setup.tsx";
import {
  type Attachment,
  type Attachments,
  Composer,
  Thread,
  useStickToBottom,
} from "./timeline.tsx";

type SideTab = "plan" | "route" | "branch";

const narrowQuery = "(max-width: 1180px)";
const narrow = () => matchMedia(narrowQuery).matches;
function watchNarrow(change: () => void) {
  const query = matchMedia(narrowQuery);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

export function SessionPage({ id }: { id?: string | undefined }) {
  const navigate = useNavigate();
  const { data: sessions = [] } = useSessions();
  const { data: models } = useModels(!isLanClient);
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<Attachment[]>([]);
  const [sayOpen, setSayOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const [uploading, setUploading] = useState(false);
  useReloadBlock(!!draft || !!items.length || uploading);
  const [sideOpen, setSideOpen] = useState(false);
  const [sideFull, setSideFull] = useState(false);
  const isNarrow = useSyncExternalStore(watchNarrow, narrow, () => false);
  // 窄窗口默认收起，展开后也在网格中占一列。只记宽窗口是否收起，不记宽度。
  const [sideOff, setSideOff] = useStoredFlag("vesper-side-off");
  const sideVisible = sideFull || (isNarrow ? sideOpen : !sideOff);
  const [sideTab, setSideTab] = useState<SideTab>();
  const [branch, setBranch] = useState<BranchTarget>({ kind: "list" });
  const sideBtn = useRef<HTMLButtonElement>(null);
  const sideTrigger = useRef<HTMLElement | null>(null);
  const sideFirst = useRef<HTMLDivElement>(null);
  const stickRef = useRef<() => void>(() => {});

  const conv = useConversation(id, {
    onCreated: (sid) => navigate({ to: "/session/{-$id}", params: { id: sid }, replace: true }),
    onActivity: () => stickRef.current(),
  });
  const scroll = useStickToBottom(conv, !!id || !!conv.live);
  const timer = useStudyTimer(id && !conv.readOnly && !conv.view?.parentId ? id : undefined);
  const study = useArrangement(id, conv, scroll.stick, timer?.seconds);
  const arrangement = study.actions?.current;
  const scopeActions = useMemo(
    () =>
      conv.readOnly
        ? undefined
        : {
            retest: conv.retestScope,
            move: conv.pinRoute,
            weakByRoute: weakPointsByRoute(conv.widgets.values()),
          },
    [conv.readOnly, conv.retestScope, conv.pinRoute, conv.widgets],
  );
  stickRef.current = () => {
    scroll.stick.current = true;
  };
  const { view, live, readOnly, phase, plan } = conv;

  const lastScope = arrangement?.routeId
    ? conv.widgets.get(arrangement.routeId)
    : [...conv.widgets.values()].findLast((w) => w.kind === "scope");
  const scope = lastScope && hasScopeContent(lastScope) ? lastScope : undefined;
  const route = scope?.state?.scope?.route;
  const showDiagnosis = phase === "diagnose" && !!scope;
  const selectedTab =
    sideTab && (sideTab !== "route" || scope) ? sideTab : showDiagnosis ? "route" : "plan";
  // 有题在等作答：问题在题目卡片里问，不出「补充一句」
  const waiting = waitingForAnswer(conv.widgets.values(), arrangement);
  const branches = useMemo(() => view?.branches ?? [], [view?.branches]);
  const title = view?.title ?? sessions.find((s) => s.id === id)?.title ?? (id ? "" : "新会话");
  const main = models?.slots.main;
  const mainName = main
    ? (models?.providers
        .find((p) => p.id === main.provider)
        ?.models.find((m) => m.id === main.model)?.name ?? main.model)
    : undefined;

  // 换了会话：右栏恢复阶段默认标签，回到底部
  useEffect(() => {
    void id;
    setSideOpen(false);
    setSideFull(false);
    setSideTab(undefined);
    setBranch({ kind: "list" });
    setSayOpen(false);
    scroll.stick.current = true;
  }, [id, scroll.stick]);

  // 换了会话：清掉输入框和待发附件，不把上一个会话没发的话带过去。
  // 新会话刚建好（id 从空变成新 id）是同一个会话，不清，正在打的字留着。
  const prevId = useRef(id);
  useEffect(() => {
    const was = prevId.current;
    prevId.current = id;
    if (was === id || (was === undefined && id !== undefined)) return;
    setDraft("");
    setItems((cur) => {
      for (const x of cur) if (x.url) URL.revokeObjectURL(x.url);
      return [];
    });
  }, [id]);

  async function send(text: string, setup?: StudySetup | null, subject?: string) {
    if (uploading || conv.isBusy()) return;
    if (!text.trim() && !items.length) return;
    let images: ImageRef[] = [];
    let files: FileRef[] = [];
    if (items.length) {
      setUploading(true);
      try {
        [images, files] = await Promise.all([
          Promise.all(items.filter((x) => x.kind === "image").map((x) => uploadImage(x.file))),
          Promise.all(items.filter((x) => x.kind === "text").map((x) => uploadTextFile(x.file))),
        ]);
      } catch (e) {
        toast(`附件没传上去：${(e as Error).message}`);
        return;
      } finally {
        setUploading(false);
      }
    }
    if (conv.send(text, undefined, images, files, setup, subject)) {
      setDraft("");
      setSayOpen(false);
      for (const x of items) if (x.url) URL.revokeObjectURL(x.url);
      setItems([]);
    }
  }
  const attach: Attachments = {
    items,
    uploading,
    add: (picked) =>
      setItems((cur) => {
        const imgs = cur.filter((x) => x.kind === "image").length;
        const texts = cur.length - imgs;
        const next = [...cur];
        let i = imgs;
        let t = texts;
        for (const file of picked) {
          const image = file.type.startsWith("image/");
          // 一次最多 12 张图、6 个文本文件（服务端也这么限）
          if (image ? i >= 12 : isLanClient || t >= 6) continue;
          if (image) i++;
          else t++;
          next.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            file,
            kind: image ? "image" : "text",
            url: image ? URL.createObjectURL(file) : "",
          });
        }
        return next;
      }),
    remove: (rid) =>
      setItems((cur) => {
        const it = cur.find((x) => x.id === rid);
        if (it?.url) URL.revokeObjectURL(it.url);
        return cur.filter((x) => x.id !== rid);
      }),
  };

  // 点到正文空白后焦点可能落在 body，仍能退出全屏。先让弹窗和输入法处理 Escape。
  useEffect(() => {
    if (!sideFull) return;
    const restore = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector("dialog[open]")
      )
        return;
      setSideFull(false);
      if (narrow()) setSideOpen(true);
    };
    window.addEventListener("keydown", restore);
    return () => window.removeEventListener("keydown", restore);
  }, [sideFull]);

  // 展开右栏时让键盘焦点跟随，收起后回到来源。
  const openSide = useCallback(
    (tab?: SideTab) => {
      setSideTab(tab ?? (showDiagnosis ? "route" : undefined));
      sideTrigger.current =
        document.activeElement instanceof HTMLElement && !document.activeElement.closest("#rside")
          ? document.activeElement
          : null;
      setSideOff(false);
      setSideOpen(true);
      if (narrow())
        requestAnimationFrame(() =>
          sideFirst.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus(),
        );
    },
    [showDiagnosis, setSideOff],
  );
  function closeSide() {
    const inside = document.activeElement?.closest("#rside");
    setSideFull(false);
    setSideOpen(false);
    if (!narrow()) setSideOff(true);
    if (inside)
      requestAnimationFrame(() => {
        const trigger = sideTrigger.current;
        if (trigger?.isConnected && trigger.offsetWidth) trigger.focus();
        else sideBtn.current?.focus();
      });
  }

  const openBranch = useCallback(
    (target: BranchTarget) => {
      setBranch(target);
      openSide("branch");
    },
    [openSide],
  );
  const openExisting = useCallback((id: string) => openBranch({ kind: "open", id }), [openBranch]);
  const act = useMemo(
    () => (study.actions ? { ...conv.act, arrangement: study.actions } : conv.act),
    [conv.act, study.actions],
  );

  function jumpTo(messageId: string) {
    const el = scroll.ref.current?.querySelector<HTMLElement>(
      `[data-mid="${CSS.escape(messageId)}"]`,
    );
    if (!el) return;
    scroll.stick.current = false;
    const reveal = () =>
      el.scrollIntoView({ behavior: prefersReduced() ? "auto" : "smooth", block: "start" });
    if (sideFull) {
      setSideFull(false);
      requestAnimationFrame(reveal);
    } else reveal();
  }

  const branchesFrom = useMemo(() => {
    const by = new Map<string, typeof branches>();
    for (const b of branches)
      if (b.fromMessageId) by.set(b.fromMessageId, [...(by.get(b.fromMessageId) ?? []), b]);
    return (mid: string) => by.get(mid) ?? [];
  }, [branches]);

  // 结算：没结过 →「结算」；结过、之后又有新内容 →「再结算」；结过、没新内容 →「已结算」
  const settled = view?.settled ?? null;
  const fresh = !settled || lastContentAt(view) > settled.coversUpTo;
  const pendingSettle = !!view?.widgets.some((w) => w.kind === "settle" && w.status === "open");
  const canSettle = !!id && !!view && !readOnly && !view.parentId && view.messages.length > 0;

  const notFound = !!id && !!conv.loadError;
  const editableSetup = !!id && !!view && !view.parentId && !readOnly;
  const { progressCard, snapshot, waiting: waitingForArrangement } = study;
  const progress = useMemo(
    () =>
      sessionProgress({
        phase,
        plan,
        scope,
        readOnly,
        settled: !fresh,
        card: progressCard ?? undefined,
        snapshot,
        waiting: waitingForArrangement,
      }),
    [phase, plan, scope, readOnly, fresh, progressCard, snapshot, waitingForArrangement],
  );
  const compact = isLanClient && !readOnly;
  const messages = (
    <>
      {notFound && <p className="err">{conv.loadError?.message}</p>}
      {conv.isLoading && id && !live && <div className="faint">加载中…</div>}
      <ScopeActionsContext.Provider value={scopeActions}>
        <Thread
          conv={{ ...conv, act }}
          extras={{
            branchesFrom,
            openBranch: openExisting,
            onViewAnswer: scroll.pause,
          }}
        />
      </ScopeActionsContext.Provider>
      {study.controls}
      {timer?.state.due && (
        <TimerDueCard
          key={timer.state.sessionId}
          timer={timer.state}
          disabled={conv.busy || timer.state.busy || !!study.actions?.saving}
          onContinue={study.continueStudy}
          onSend={(text) => conv.send(text)}
          onSettle={() => conv.command("settle")}
        />
      )}
    </>
  );

  const meta = (!isLanClient || view?.subject || readOnly || editableSetup) && (
    <div className="meta study-setup-meta">
      {!study.bar && (view?.subject || readOnly) && (
        <span>
          {[view?.subject, readOnly ? "LearnHarness 存档 · 只读" : null]
            .filter(Boolean)
            .join(" · ")}
        </span>
      )}
      {study.bar}
      {editableSetup && !study.bar && (
        <StudySetupBar
          key={view.id}
          setup={view.setup}
          busy={conv.busy}
          onSave={conv.changeStudySetup}
        />
      )}
      {!isLanClient && (
        <span>
          {(view?.subject || readOnly) && !editableSetup && "· "}
          {mainName ? (
            <>主模型 {mainName}</>
          ) : (
            <>
              还没选主模型 ·{" "}
              <button type="button" className="link" onClick={() => openSettings("models")}>
                去设置
              </button>
            </>
          )}
        </span>
      )}
    </div>
  );

  return (
    <div
      className={`sess ${!id ? "no-side" : sideFull ? "side-full" : sideVisible ? "side-on" : "side-off"}`}
    >
      <div className="conv">
        <header className="chead" data-compact={compact || undefined}>
          <div className="r1">
            <h1 title={compact ? title : undefined}>{notFound ? "会话不存在" : title}</h1>
            <span className="sp" />
            {compact && meta}
            {/* 顶栏工具：同一种安静的按钮（图标 + 字）；切换右栏是看的东西，用竖线和动作隔开 */}
            <div className="head-acts">
              {!!id && !readOnly && <CtxRing sessionId={id} />}
              {!isLanClient && !!id && !!view && !view.parentId && view.messages.length > 0 && (
                <button
                  className="hbtn"
                  type="button"
                  title="按笔记库里的规范起草笔记，看过再写进去"
                  aria-disabled={conv.busy || undefined}
                  onClick={() => {
                    if (!conv.busy) conv.command("note");
                  }}
                >
                  <NoteIcon />
                  整理到笔记
                </button>
              )}
              {canSettle &&
                (fresh ? (
                  <button
                    className="hbtn"
                    type="button"
                    aria-disabled={conv.busy || pendingSettle || undefined}
                    title={
                      pendingSettle
                        ? "下面有一张结算表还没确认"
                        : settled
                          ? "结算之后又有新内容，再结算一次"
                          : "按考点总结这次学得怎样，确认后计入拾星"
                    }
                    onClick={() => {
                      if (!conv.busy && !pendingSettle) conv.command("settle");
                    }}
                  >
                    <StarIcon />
                    {settled ? "再结算" : "结算"}
                  </button>
                ) : (
                  <span className="hbtn done" title="这次会话已经结算过了">
                    <StarIcon filled />
                    已结算
                  </span>
                ))}
              {id && (
                <>
                  <span className="head-sep side-toggle" aria-hidden="true" />
                  <button
                    className="hbtn side-toggle"
                    type="button"
                    aria-expanded={sideVisible}
                    aria-controls="rside"
                    ref={sideBtn}
                    title="展开右栏"
                    onClick={() => openSide()}
                  >
                    <PanelIcon side="right" />
                    <span>
                      {showDiagnosis ? (
                        "路线"
                      ) : branches.length ? (
                        <>
                          计划图<span className="side-extra"> · 支线</span>
                        </>
                      ) : (
                        "计划图"
                      )}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>
          {!compact && meta}
          {!readOnly && (progress || timerVisible(timer?.state)) && (
            <div className="study-line">
              {progress && <ProgressLine progress={progress} openSide={openSide} />}
              {timer && timerVisible(timer.state) && (
                <TimerButton
                  key={timer.state.sessionId}
                  timer={timer.state}
                  seconds={timer.seconds}
                  deferCard={waiting || conv.busy || timer.state.busy || phase === "settle"}
                />
              )}
            </div>
          )}
        </header>

        {id ? (
          <div className="msgs" ref={scroll.ref} onScroll={scroll.onScroll}>
            <div className="msgs-in">{messages}</div>
          </div>
        ) : (
          <NewStudyEntry
            onContinue={(c) => {
              study.setDestination(c);
              setDraft("");
              void navigate({ to: "/session/{-$id}", params: { id: c.sessionId } });
            }}
            conv={conv}
            draft={draft}
            setDraft={setDraft}
            onSend={send}
            attach={attach}
            scroll={scroll}
          >
            {messages}
          </NewStudyEntry>
        )}

        {readOnly ? (
          !isLanClient && (
            <div className="composer ro">
              <div className="note">这是从 LearnHarness 导入的存档，只能看，不能接着聊。</div>
            </div>
          )
        ) : id ? (
          // 会话里没有常驻输入框：作答、提问都在题目卡片里。没有题在等作答时，底部正中浮一个「补充一句」，
          // 点开就地变成输入框；生成中换成「停止」
          <div className={`dock${sayOpen ? " open" : ""}`} ref={dockRef}>
            {sayOpen ? (
              <div className="composer">
                <Composer
                  conv={conv}
                  draft={draft}
                  setDraft={setDraft}
                  onSend={() => send(draft)}
                  label="补充一句"
                  attach={attach}
                  autoFocus
                  onEscape={() => setSayOpen(false)}
                  onBlur={(e) => {
                    const to = e.relatedTarget as Node | null;
                    if (to && dockRef.current?.contains(to)) return;
                    if (!draft.trim() && !items.length) setSayOpen(false);
                  }}
                />
              </div>
            ) : conv.busy ? (
              <button className="say" type="button" onClick={conv.stop}>
                <StopIcon />
                停止
              </button>
            ) : (
              !waiting && (
                <button className="say" type="button" onClick={() => setSayOpen(true)}>
                  <SayIcon />
                  补充一句
                </button>
              )
            )}
          </div>
        ) : null}
      </div>

      {id && (
        <aside id="rside" className="rside" aria-label="右栏">
          {sideVisible && <SideDivider key={id} full={sideFull} />}
          <div ref={sideFirst}>
            <Tabs<SideTab>
              label="右栏"
              value={selectedTab}
              onChange={setSideTab}
              tabs={[
                { id: "plan", label: "计划图", controls: "pane-plan" },
                ...(scope ? [{ id: "route" as const, label: "路线", controls: "pane-route" }] : []),
                {
                  id: "branch",
                  label: (
                    <>
                      支线追问
                      {branches.length > 0 && <span className="n count">{branches.length}</span>}
                    </>
                  ),
                  controls: "pane-branch",
                },
              ]}
              end={
                <>
                  <button
                    className="icon-btn"
                    type="button"
                    title={sideFull ? "还原右栏" : "全屏右栏"}
                    aria-label={sideFull ? "还原右栏" : "全屏右栏"}
                    onClick={(e) => {
                      e.currentTarget.focus({ preventScroll: true });
                      if (isNarrow) setSideOpen(true);
                      setSideFull(!sideFull);
                    }}
                  >
                    <SideExpandIcon full={sideFull} />
                  </button>
                  <button
                    className="icon-btn"
                    type="button"
                    aria-label="收起右栏"
                    title="收起右栏"
                    onClick={closeSide}
                  >
                    <PanelIcon side="right" />
                  </button>
                </>
              }
            />
          </div>
          {selectedTab === "plan" ? (
            <div className="body" id="pane-plan" role="tabpanel">
              {plan?.nodes.length ? (
                <PlanGraph plan={plan} onPick={jumpTo} />
              ) : (
                <p className="side-empty">还没有计划图</p>
              )}
            </div>
          ) : selectedTab === "route" && scope ? (
            <div className="body diagnosis-pane" id="pane-route" role="tabpanel" aria-label="路线">
              <ScopeActionsContext.Provider value={scopeActions}>
                {route?.details ? (
                  <RouteTree key={scope.id} w={scope} plan={plan} sidebar />
                ) : (
                  <>
                    <ScopeMap key={scope.id} w={scope} names />
                    <ScopeLegend />
                  </>
                )}
              </ScopeActionsContext.Provider>
            </div>
          ) : (
            <div className="body branch-body" id="pane-branch" role="tabpanel">
              <BranchPane parentId={id} branches={branches} target={branch} setTarget={setBranch} />
            </div>
          )}
        </aside>
      )}

      <AskPopup
        key={id}
        scope={scroll.ref}
        enabled={!!id && !readOnly && !view?.parentId}
        sessionId={view && !readOnly && !view.parentId ? view.id : undefined}
        marks={view?.marks}
        onAsk={(quote, fromMessageId) =>
          openBranch({ kind: "draft", key: `d${Date.now()}`, quote, fromMessageId })
        }
      />
    </div>
  );
}
