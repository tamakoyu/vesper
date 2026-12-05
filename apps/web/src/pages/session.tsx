/**
 * 学习会话页（plan.md 5、6.2）：阶段条、消息流、右栏（计划图 / 路线 / 支线追问）。
 * 样子照 docs/m3-sample.html，交互照 docs/motion.md。数据和动作在 conversation.ts，消息流在 timeline.tsx，
 * 划词追问在 branches.tsx。
 */
import { useNavigate } from "@tanstack/react-router";
import type { UnfinishedRoute } from "@vesper/agent";
import { routeMinutesText, type StudySetup } from "@vesper/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { isLanClient } from "../api.ts";
import { useConversation } from "../conversation.ts";
import { NoteIcon, PanelIcon, SayIcon, StarIcon, StopIcon } from "../icons.tsx";
import { type FileRef, type ImageRef, uploadImage, uploadTextFile } from "../images.ts";
import { prefersReduced, Tabs, toast } from "../motion.tsx";
import { useStoredFlag } from "../prefs.ts";
import { useModels, useRecentStudySetup, useSessions, useUnfinishedRoutes } from "../queries.ts";
import { lastContentAt, PHASE_NAMES, phaseTrack, visitedPhases } from "../session-model.ts";
import { openSettings } from "../settings-dialog.tsx";
import { takeStart } from "../start-session.ts";
import { useStudyTimer } from "../study-timer.ts";
import { AskPopup, BranchPane, type BranchTarget } from "./branches.tsx";
import { CtxRing } from "./ctx-ring.tsx";
import { PlanGraph } from "./plan-graph.tsx";
import { RouteTree } from "./route-tree.tsx";
import { ScopeActionsContext, ScopeLegend, ScopeMap } from "./scope-map.tsx";
import "./session-diagnosis.css";
import { TimerButton, TimerDueCard } from "./session-timer.tsx";
import { StudySetupBar, StudySetupOptions } from "./study-setup.tsx";
import {
  type Attachment,
  type Attachments,
  Composer,
  Thread,
  useStickToBottom,
} from "./timeline.tsx";

type SideTab = "plan" | "route" | "branch";

/** 等学生作答的控件 */
const ASK_KINDS = new Set(["choice", "multi", "blank", "essay", "confirm", "scope"]);

export function SessionPage({ id }: { id?: string | undefined }) {
  const navigate = useNavigate();
  const { data: sessions = [] } = useSessions();
  const { data: models } = useModels(!isLanClient);
  const recentSetup = useRecentStudySetup(!id);
  const { data: unfinished = [] } = useUnfinishedRoutes(!id);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const [selectedRoute, setSelectedRoute] = useState<UnfinishedRoute>();
  const [setupDraft, setSetupDraft] = useState<StudySetup | null>();
  // 没选过也没有最近一次设置时，三行都是「智能判断」（空设置，交给夕星定）
  // 上次的程度和时间带上；类型每次看他这回说的是学还是复习，不沿用
  const recent = recentSetup.data?.setup;
  const { kind: _lastKind, ...kept } = recent ?? {};
  const setup = setupDraft === undefined ? (Object.keys(kept).length ? kept : null) : setupDraft;
  const [opening, setOpening] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<Attachment[]>([]);
  const [sayOpen, setSayOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const [uploading, setUploading] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  // 宽窗口时右栏可以收起，记住上次的状态；窄窗口时右栏是抽屉，用 sideOpen
  const [sideOff, setSideOff] = useStoredFlag("vesper-side-off");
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
  const scroll = useStickToBottom(conv);
  const scopeActions = conv.readOnly
    ? undefined
    : { retest: conv.retestScope, move: conv.pinRoute };
  stickRef.current = () => {
    scroll.stick.current = true;
  };
  const { view, live, readOnly, phase, plan } = conv;
  const timer = useStudyTimer(id && !readOnly && !view?.parentId ? id : undefined);
  const scope = [...conv.widgets.values()].findLast((w) => w.kind === "scope");
  const progress = scope?.state?.scope?.progress;
  const route = scope?.state?.scope?.route;
  const completed = route?.details?.completed.length ?? 0;
  const routeTotal =
    route?.details?.budget === null ? (progress?.total ?? 0) : (route?.now.length ?? 0);
  const showDiagnosis = phase === "diagnose" && !!scope;
  const selectedTab =
    sideTab && (sideTab !== "route" || scope) ? sideTab : showDiagnosis ? "route" : "plan";
  // 有题在等作答：问题在题目卡片里问，不出「补充一句」
  const waiting = [...conv.widgets.values()].some(
    (w) => w.status === "open" && ASK_KINDS.has(w.kind),
  );
  const branches = view?.branches ?? [];
  const visited = useMemo(() => visitedPhases(conv.items), [conv.items]);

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

  // 从别的页面带着开场白来的新会话：等最近一次设置读出来再发。
  useEffect(() => {
    setSetupDraft(undefined);
    setSelectedRoute(undefined);
    setOpening(id ? null : takeStart());
  }, [id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 自动发送跟随开场白、设置读取和会话状态
  useEffect(() => {
    if (!id && opening && !recentSetup.isFetching && conv.send(opening, undefined, [], [], setup))
      setOpening(null);
  }, [id, opening, recentSetup.isFetching, setup, conv.busy]);

  async function send() {
    if (uploading || conv.isBusy()) return;
    if (!draft.trim() && !items.length) return;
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
    const firstSetup =
      !id && setupDraft === undefined && recentSetup.isFetching
        ? ((await recentSetup.refetch({ cancelRefetch: false })).data?.setup ?? null)
        : setup;
    const subject =
      !id && selectedRoute && draft.trim().startsWith(`接着学${selectedRoute.topic}`)
        ? selectedRoute.subject
        : undefined;
    if (conv.send(draft, undefined, images, files, id ? undefined : firstSetup, subject)) {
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

  const narrow = () => matchMedia("(max-width: 1180px)").matches;
  // 右栏：窄窗口是抽屉，宽窗口可以收起。打开时（抽屉）焦点移进去，关上时回到打开它的按钮
  function openSide(tab?: SideTab) {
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
  }
  function closeSide() {
    const inside = document.activeElement?.closest("#rside");
    if (narrow()) setSideOpen(false);
    else setSideOff(true);
    if (inside)
      requestAnimationFrame(() => {
        const trigger = sideTrigger.current;
        if (trigger?.isConnected && trigger.offsetWidth) trigger.focus();
        else sideBtn.current?.focus();
      });
  }

  function openBranch(target: BranchTarget) {
    setBranch(target);
    openSide("branch");
  }

  function jumpTo(messageId: string) {
    const el = scroll.ref.current?.querySelector<HTMLElement>(
      `[data-mid="${CSS.escape(messageId)}"]`,
    );
    if (!el) return;
    scroll.stick.current = false;
    el.scrollIntoView({ behavior: prefersReduced() ? "auto" : "smooth", block: "start" });
    if (sideOpen) closeSide();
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

  const empty = !id && (!live || !!live.error);
  const notFound = !!id && !!conv.loadError;
  const editableSetup = !!id && !!view && !view.parentId && !readOnly;
  const showPhases = !!id || !!live;
  const track = useMemo(() => phaseTrack(conv.items, phase), [conv.items, phase]);
  const curStep = phase && track ? track.steps.indexOf(phase) : -1;

  return (
    <div className={`sess${id ? "" : " no-side"}${sideOff ? " side-off" : ""}`}>
      <div className="conv">
        <header className="chead">
          <div className="r1">
            <h1>{notFound ? "会话不存在" : title}</h1>
            <span className="sp" />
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
                    aria-expanded={sideOpen}
                    aria-controls="rside"
                    ref={sideBtn}
                    title="展开右栏"
                    onClick={() => openSide()}
                  >
                    <PanelIcon side="right" />
                    {showDiagnosis ? "路线" : branches.length ? "计划图 · 支线" : "计划图"}
                  </button>
                </>
              )}
            </div>
          </div>
          {(!isLanClient || view?.subject || readOnly || editableSetup) && (
            <div className="meta study-setup-meta">
              {(view?.subject || readOnly) && (
                <span>
                  {[view?.subject, readOnly ? "LearnHarness 存档 · 只读" : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )}
              {editableSetup && (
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
          )}
          {showPhases && !readOnly && track && (
            <ol className="phases" aria-label="会话阶段">
              {track.steps.map((p, i) => {
                const cur = p === phase;
                const done = !cur && (visited.has(p) || (curStep >= 0 && i < curStep));
                return (
                  <li
                    key={p}
                    className={cur ? "cur" : done ? "done" : undefined}
                    aria-current={cur ? "step" : undefined}
                  >
                    {PHASE_NAMES[p]}
                  </li>
                );
              })}
              {track.alt && (
                <li
                  className={`alt${phase === "review" ? " cur" : " done"}`}
                  aria-current={phase === "review" ? "step" : undefined}
                >
                  讲题{phase === "review" ? " · 进行中" : ""}
                </li>
              )}
            </ol>
          )}
          {id && ((progress && (showDiagnosis || route)) || timer) && (
            <div className="study-line">
              {progress && (showDiagnosis || route) && (
                <button
                  className="diagnosis-progress"
                  type="button"
                  aria-controls="rside"
                  title="查看学习路线"
                  onClick={() => openSide("route")}
                >
                  <span className="diagnosis-progress-label">
                    {showDiagnosis ? (
                      <span>
                        {progress.asked > 0 && `第 ${progress.asked} 题 · `}约{" "}
                        {Math.max(
                          progress.asked,
                          Math.min(progress.cap, progress.asked + progress.left),
                        )}{" "}
                        题
                      </span>
                    ) : (
                      <span>
                        这次 {completed} / {routeTotal} 个点
                      </span>
                    )}
                  </span>
                  <span className="diagnosis-progress-track" aria-hidden="true">
                    <span
                      style={{
                        width: `${
                          showDiagnosis
                            ? progress.total
                              ? (100 * progress.decided) / progress.total
                              : 0
                            : routeTotal
                              ? (100 * completed) / routeTotal
                              : 0
                        }%`,
                      }}
                    />
                  </span>
                </button>
              )}
              {timer && !readOnly && (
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

        <div className="msgs" ref={scroll.ref} onScroll={scroll.onScroll}>
          <div className="msgs-in">
            {empty && (
              <div className="conv-empty">
                <h2>开始一个学习会话</h2>
                {unfinished.length > 0 && (
                  <ul className="unfinished-routes" aria-label="没学完的专题">
                    {unfinished.map((entry) => (
                      <li key={entry.sessionId}>
                        <button
                          className="route-item scope-retest"
                          type="button"
                          onClick={() => {
                            setOpening(null);
                            setSelectedRoute(entry);
                            setDraft(`接着学${entry.topic}`);
                            setSetupDraft({ kind: entry.kind, depth: entry.depth });
                            draftField.current?.focus();
                          }}
                        >
                          <span>{entry.title}</span>
                          <small>
                            已会 {entry.known} / {entry.total} · 还要约{" "}
                            {routeMinutesText(entry.remainingMinutes)}
                          </small>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <StudySetupOptions setup={setup} onChange={setSetupDraft} />
              </div>
            )}
            {notFound && <p className="err">{conv.loadError?.message}</p>}
            {conv.isLoading && id && !live && <div className="faint">加载中…</div>}
            <ScopeActionsContext.Provider value={scopeActions}>
              <Thread
                conv={conv}
                extras={{
                  branchesFrom,
                  openBranch: (bid) => openBranch({ kind: "open", id: bid }),
                  onViewAnswer: scroll.pause,
                }}
              />
            </ScopeActionsContext.Provider>
            {timer?.state.due && (
              <TimerDueCard
                key={timer.state.sessionId}
                timer={timer.state}
                disabled={conv.busy || timer.state.busy}
                onSend={(text) => conv.send(text)}
                onSettle={() => conv.command("settle")}
              />
            )}
          </div>
        </div>

        {readOnly ? (
          !isLanClient && (
            <div className="composer ro">
              <div className="note">这是从 LearnHarness 导入的存档，只能看，不能接着聊。</div>
            </div>
          )
        ) : !id ? (
          <div className="composer">
            <Composer
              conv={conv}
              draft={draft}
              setDraft={setDraft}
              onSend={send}
              label="消息"
              attach={attach}
              textareaRef={draftField}
            />
          </div>
        ) : (
          // 会话里没有常驻输入框：作答、提问都在题目卡片里。没有题在等作答时，底部正中浮一个「补充一句」，
          // 点开就地变成输入框；生成中换成「停止」
          <div className={`dock${sayOpen ? " open" : ""}`} ref={dockRef}>
            {sayOpen ? (
              <div className="composer">
                <Composer
                  conv={conv}
                  draft={draft}
                  setDraft={setDraft}
                  onSend={send}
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
        )}
      </div>

      {id && (
        <aside
          id="rside"
          className={`rside${sideOpen ? " open" : ""}`}
          aria-label="右栏"
          onKeyDown={(e) => {
            if (e.key === "Escape" && sideOpen) closeSide();
          }}
        >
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
                <button
                  className="icon-btn"
                  type="button"
                  aria-label="收起右栏"
                  title="收起右栏"
                  onClick={closeSide}
                >
                  <PanelIcon side="right" />
                </button>
              }
            />
          </div>
          {selectedTab === "plan" ? (
            <div className="body" id="pane-plan" role="tabpanel">
              {plan?.nodes.length ? (
                <PlanGraph plan={plan} onPick={jumpTo} />
              ) : (
                <p className="side-empty">
                  还没有计划图。摸完底之后，夕星会按你的情况排一张，学到哪里在这里看，点节点跳到讲它的地方。
                </p>
              )}
            </div>
          ) : selectedTab === "route" && scope ? (
            <div className="body diagnosis-pane" id="pane-route" role="tabpanel" aria-label="路线">
              <ScopeActionsContext.Provider value={scopeActions}>
                {route?.details ? (
                  <RouteTree key={scope.id} w={scope} plan={plan} />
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
