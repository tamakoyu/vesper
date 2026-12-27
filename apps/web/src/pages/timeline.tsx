/**
 * 会话的消息流（主线和支线共用）：AI 回复、学生气泡、阶段切换、工具调用、控件、并入的支线结论。
 */
import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isLanClient } from "../api.ts";
import type { Conversation } from "../conversation.ts";
import { reportError } from "../diagnostics.ts";
import { Figure } from "../figure.tsx";
import { FileIcon, PlusIcon, ReturnIcon, StopIcon } from "../icons.tsx";
import { ATTACH_ACCEPT, attachmentsFrom } from "../images.ts";
import { Thumbs } from "../lightbox.tsx";
import { toast } from "../motion.tsx";
import { InlineRich, RichText } from "../rich-text.tsx";
import {
  type BranchSummary,
  canRetry,
  type FileRef,
  type Item,
  type Live,
  type NoteRow,
  PHASE_NAMES,
  type Reply,
  type ThreadItem,
  threadItems,
  type WidgetView,
  workingLabel,
} from "../session-model.ts";
import { openSettings } from "../settings-dialog.tsx";
import { ArrangementProgressCard } from "./arrangement-progress.tsx";
import { NoteProgressCard } from "./note-progress.tsx";
import { Widget, type WidgetActions } from "./widgets.tsx";

export interface ThreadExtras {
  /** 主线：每条 AI 回复下面列出从它开出去的支线 */
  branchesFrom?: (messageId: string) => BranchSummary[];
  /** 翻题卡时暂停跟随会话末尾。 */
  onViewAnswer: () => void;
  /** 打开一条支线（侧栏） */
  openBranch?: (branchId: string) => void;
}

/** 在底部时跟着新内容走；往上翻了就不拽回来 */
export function useStickToBottom(conv: Conversation, enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef<{ id: string; top: number; released: boolean } | undefined>(undefined);
  const pause = useCallback(() => {
    stick.current = false;
    if (anchor.current) anchor.current.released = true;
  }, []);
  const lastWidget = conv.items.findLast((it) => it.k === "widget");
  const w = lastWidget && conv.widgets.get(lastWidget.widgetId);
  const arrangement = w?.state?.arrangement;
  const grade =
    w?.kind === "grading" && w.payload.paper?.arranged
      ? w.id
      : arrangement && !arrangement.confirmed
        ? arrangement.gradingId
        : undefined;
  const last = conv.live?.items.at(-1);
  const growth = `${conv.items.length}:${last?.k === "ai" ? last.text.length : 0}:${conv.live?.error ?? ""}:${conv.live?.thinking}:${!!conv.live?.working}:${conv.interrupted ?? ""}`;
  // log_paper 的临时 phase 行不会写入消息。归档时它消失，表格上方的高度会变。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 归档和控件到达时，在绘制前重新量一次
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el || !grade) {
      anchor.current = undefined;
      return;
    }
    const table = el.querySelector<HTMLElement>(`#widget-${grade}`);
    if (!table) return;
    if (anchor.current?.id !== grade)
      anchor.current = { id: grade, top: el.scrollTop, released: !stick.current };
    const pinned = anchor.current;
    if (pinned.released) return;
    const align = () => {
      if (pinned.released || !stick.current) return;
      const delta = table.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (Math.abs(delta) >= 0.5) el.scrollTop += delta;
      pinned.top = el.scrollTop;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(el);
    if (table.parentElement) observer.observe(table.parentElement);
    return () => observer.disconnect();
  }, [enabled, grade, conv.history, conv.widgets]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: growth / widgets 是滚动的触发条件
  useLayoutEffect(() => {
    const el = ref.current;
    if (enabled && el && stick.current && !anchor.current) el.scrollTop = el.scrollHeight;
  }, [enabled, growth, conv.widgets, grade]);
  return {
    ref,
    stick,
    pause,
    onScroll: (e: React.UIEvent<HTMLElement>) => {
      const el = e.currentTarget;
      const pinned = anchor.current;
      if (pinned && !pinned.released) {
        if (Math.abs(el.scrollTop - pinned.top) < 0.5) return;
        pause();
        return;
      }
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    },
  };
}

/** 读出来的内容 + 这一回合的流式内容 + 等待光标 + 错误 */
type ThreadConversation = Pick<
  Conversation,
  | "live"
  | "busy"
  | "phase"
  | "history"
  | "widgets"
  | "act"
  | "readOnly"
  | "command"
  | "retry"
  | "send"
  | "interrupted"
  | "dismissNoteError"
>;
export function Thread({ conv, extras }: { conv: ThreadConversation; extras: ThreadExtras }) {
  const { live, busy, phase } = conv;
  const arranging = busy && live?.arrangementProgress;
  const waiting =
    busy &&
    !arranging &&
    !live?.noteProgress &&
    (live?.items.at(-1)?.k !== "ai" || live.thinking || !!live.working);
  const caret = <Working working={live?.working} />;
  const drewFigure = live?.items.some((item) => item.k === "figure");
  const { act, widgets } = conv;
  const { branchesFrom, openBranch, onViewAnswer } = extras;
  const actions = useMemo(
    () => ({
      ...(branchesFrom && { branchesFrom }),
      ...(openBranch && { openBranch }),
      onViewAnswer,
    }),
    [branchesFrom, openBranch, onViewAnswer],
  );
  const body = useCallback(
    (it: ThreadItem, streaming = false, waiting: ReactNode = null) => {
      return (
        <ItemGuard key={it.key}>
          {it.k === "reply" ? (
            <ReplyBody
              openNote={act.openNote}
              notesInApp={act.notesInApp}
              reply={it}
              streaming={streaming}
              waiting={waiting}
              extras={actions}
            />
          ) : (
            <ItemBody
              it={it}
              widget={it.k === "widget" ? widgets.get(it.widgetId) : undefined}
              act={act}
              extras={actions}
            />
          )}
        </ItemGuard>
      );
    },
    [act, widgets, actions],
  );
  const saved = useMemo(() => threadItems(conv.history), [conv.history]);
  const history = useMemo(() => saved.map((it) => body(it)), [saved, body]);
  const streamed = threadItems(live?.items ?? []);
  // 控件归档时必须留在同一层兄弟节点中，分开两个 map 即使 key 相同也会重建。
  const rows = [...history];
  if (live?.user || live?.images?.length || live?.files?.length)
    rows.push(
      <div className="m me" key={`live:user:${live.requestId}`}>
        <div className="bub">
          <Thumbs images={live.images ?? []} />
          <FileChips files={live.files ?? []} />
          {live.user}
        </div>
      </div>,
    );
  streamed.forEach((it, i) => {
    const active = busy && i === streamed.length - 1;
    rows.push(body(it, active && !waiting, active && waiting ? caret : null));
  });
  return (
    <>
      {rows}
      {arranging && live && (
        <ArrangementProgressCard
          progress={arranging}
          readNotes={live.items.some(
            (it) =>
              it.k === "tool" &&
              /^(?:kaoyan_)?notes_read$/.test(it.name) &&
              it.status === "done" &&
              (it.note?.status === "hit" || it.note?.status === "partial"),
          )}
        />
      )}
      {live?.noteProgress &&
        busy &&
        !Object.values(live.widgets).some((w) => w.kind === "note") && (
          <NoteProgressCard progress={live.noteProgress} />
        )}
      {waiting && streamed.at(-1)?.k !== "reply" && (
        <div className="m ai">
          {!drewFigure && <div className="who">夕星{phase ? ` · ${PHASE_NAMES[phase]}` : ""}</div>}
          {live?.baseSeq === -1 && !live.items.length ? (
            <span className="tool" role="status">
              正在安排学习…
            </span>
          ) : (
            caret
          )}
        </div>
      )}
      {live?.error && (
        <p className="err" role="alert">
          {live.error}
          {/主模型|Key|登录|auth|401|unauthor/i.test(live.error) && (
            <>
              {" "}
              <button type="button" className="link" onClick={() => openSettings("models")}>
                打开设置
              </button>
            </>
          )}
          {live.noteProgress ? (
            <>
              {" "}
              <button
                type="button"
                className="btn txt sm"
                onClick={() => conv.command("note", live.noteSettleId)}
              >
                重试
              </button>
              <button type="button" className="btn txt sm" onClick={conv.dismissNoteError}>
                关闭
              </button>
            </>
          ) : (
            canRetry(live.error) &&
            !conv.readOnly && (
              <>
                {" "}
                <button type="button" className="link" onClick={() => conv.retry()}>
                  重试
                </button>
              </>
            )
          )}
        </p>
      )}
      {conv.interrupted && (
        <div className="resume-line">
          <span role="status">上次讲到一半断了</span>
          <button
            type="button"
            className="btn sec sm"
            onClick={() => (conv.interrupted === "resume" ? conv.retry() : conv.send("继续"))}
          >
            接着讲
          </button>
        </div>
      )}
    </>
  );
}

/** 等这么久还不写秒数，免得一闪而过；超过 SLOW 秒说明比平时久（单步出题、画图平时不超过 25 秒） */
const COUNT_FROM = 5;
const SLOW = 30;

/** 在等模型：光标后面写正在做什么、等了多久，看得出是在忙还是断了 */
function Working({ working }: { working: Live["working"] }) {
  const since = working?.since;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  const s = since === undefined ? 0 : Math.floor((now - since) / 1000);
  return (
    <span className="working">
      <span className="caret" aria-hidden="true" />
      <span role="status">
        {workingLabel(working?.tool)}
        {s >= SLOW && "，比平时久，还在等模型"}
      </span>
      {s >= COUNT_FROM && <span aria-hidden="true"> · 已等 {s} 秒</span>}
    </span>
  );
}

/**
 * 一条消息显示出错（多半是旧数据格式不对）时只坏这一条：显示一行说明，整个会话页照常能用。
 */
class ItemGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    reportError(error);
    console.error("会话里有一条显示不了：", error);
  }
  render() {
    if (this.state.error)
      return (
        <p className="item-broken" role="note">
          这一条显示不了（{this.state.error.message}）
        </p>
      );
    return this.props.children;
  }
}

function ReplyBody({
  openNote,
  notesInApp,
  reply,
  streaming,
  waiting,
  extras,
}: {
  openNote: WidgetActions["openNote"];
  notesInApp: boolean | undefined;
  reply: Reply;
  streaming: boolean;
  /** 等模型时跟在内容后面的状态行 */
  waiting: ReactNode;
  extras: ThreadExtras;
}) {
  const phase = reply.phase;
  const mids = new Set(
    reply.parts.flatMap((part) =>
      part.k !== "tool" && part.k !== "notes" && part.mid ? [part.mid] : [],
    ),
  );
  const branches =
    extras.openBranch && extras.branchesFrom ? [...mids].flatMap(extras.branchesFrom) : [];
  return (
    <div className="m ai figure-reply">
      <div className="who">夕星{phase ? ` · ${PHASE_NAMES[phase]}` : ""}</div>
      {reply.parts.map((part, i) => (
        <div
          className={part.k === "notes" && !part.summary ? undefined : "assistant-part"}
          key={part.key}
          data-mid={part.k === "notes" ? undefined : part.mid || undefined}
        >
          {part.k === "ai" ? (
            <RichText
              className="lesson"
              text={part.text}
              streaming={streaming && i === reply.parts.length - 1}
            />
          ) : part.k === "figure" ? (
            <ItemGuard>
              <Figure figure={part.figure} caption={part.caption} />
            </ItemGuard>
          ) : part.k === "notes" ? (
            <NoteLine it={part} openNote={openNote} notesInApp={notesInApp} />
          ) : (
            <ToolLine it={part} />
          )}
        </div>
      ))}
      {waiting}
      {branches.length > 0 && (
        <div className="branch-links">
          {branches.map((b) => (
            <button
              key={b.id}
              type="button"
              className="branch-link"
              onClick={() => extras.openBranch?.(b.id)}
            >
              <span className="lb">支线</span>
              {b.title}
              {b.mergedAt && <span className="lb"> · 已并入</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ItemBody({
  it,
  widget,
  act,
  extras,
}: {
  it: Exclude<ThreadItem, Reply>;
  widget: WidgetView | undefined;
  act: WidgetActions;
  extras: ThreadExtras;
}) {
  switch (it.k) {
    case "user":
      return (
        <div className="m me" data-mid={it.mid}>
          <div className="bub">
            <Thumbs images={it.images} />
            <FileChips files={it.files} />
            {it.text}
          </div>
        </div>
      );
    case "phase":
      return (
        <div className="phase-sw" data-mid={it.mid || undefined}>
          <span>
            进入 <b>{PHASE_NAMES[it.phase] ?? it.phase}</b>
            {it.reason && ` · ${it.reason}`}
          </span>
        </div>
      );
    case "quote":
      return (
        <section className="merged" data-mid={it.mid} aria-label="并入主线的支线结论">
          <div className="who">
            <span>支线结论 · 已并入主线</span>
            {extras.openBranch && (
              <button
                type="button"
                className="btn txt sm"
                onClick={() => extras.openBranch?.(it.branchId)}
              >
                打开支线
              </button>
            )}
          </div>
          {it.quote && <Quote text={it.quote} max={160} />}
          <Folded text={it.text} />
        </section>
      );
    case "notes":
      return <NoteLine it={it} openNote={act.openNote} notesInApp={act.notesInApp} />;
    case "tool":
      return <ToolLine it={it} />;
    case "widget":
      return widget ? (
        <div id={`widget-${widget.id}`} tabIndex={-1} data-mid={it.mid || undefined}>
          <Widget w={widget} act={act} onViewAnswer={extras.onViewAnswer} />
        </div>
      ) : null;
  }
}

/** 气泡里的文本附件：只显示名字（内容已经交给夕星了） */
function FileChips({ files }: { files: FileRef[] }) {
  if (!files.length) return null;
  return (
    <div className="bub-files">
      {files.map((f) => (
        <span className="fchip" key={f.path} title={f.name}>
          <FileIcon />
          <span className="nm">{f.name}</span>
        </span>
      ))}
    </div>
  );
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 截短一段带公式的文字：不留半截 $…$ */
export function clipTex(s: string, n: number) {
  if (s.length <= n) return s;
  let cut = s.slice(0, n);
  if ((cut.match(/(?<!\\)\$/g) ?? []).length % 2 === 1) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.trimEnd()}…`;
}

/** 选中的那段（支线的引用）：公式照样渲染 */
export function Quote({ text, max }: { text: string; max: number }) {
  return (
    <blockquote className="quote">
      <InlineRich text={clipTex(text, max)} />
    </blockquote>
  );
}

function NoteLine({
  it,
  openNote,
  notesInApp,
}: {
  it: NoteRow;
  openNote: WidgetActions["openNote"];
  notesInApp: boolean | undefined;
}) {
  // 锚点留在收起后仍可定位的位置，重复调用本身不占一行。
  const anchors = it.mids.map((mid) => <span className="note-anchor" data-mid={mid} key={mid} />);
  if (!it.summary) return <>{anchors}</>;
  const label = <span role={it.running ? "status" : undefined}>{it.summary}</span>;
  if (!it.groups.length)
    return (
      <div className="tool note-read">
        {anchors}
        {label}
      </div>
    );
  return (
    <details className="tool note-read">
      <summary>
        {anchors}
        {label}
      </summary>
      <ul className="note-sources">
        {it.groups.map(({ id, query, sources }) => (
          <li key={id}>
            {query && <span>找「{query}」</span>}
            {sources.map(({ path, section }) => (
              <a
                key={`${path}#${section}`}
                href={`${notesInApp ? "/notes?path=" : "obsidian://open?file="}${encodeURIComponent(path)}`}
                title={notesInApp ? "打开笔记" : "在 Obsidian 里打开"}
                onClick={(e) => {
                  e.preventDefault();
                  openNote(path);
                }}
              >
                {path.replace(/\.md$/i, "")}
                {section && ` › ${section}`}
              </a>
            ))}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** 工具调用：默认收起成一行，点开看参数和结果（流式时还没有参数，只显示一行） */
function ToolLine({ it }: { it: Extract<Item, { k: "tool" }> }) {
  const state =
    it.status === "running" ? " …" : it.status === "error" ? " · 没成功，夕星会调整" : "";
  if (it.input === undefined && it.output === undefined)
    return (
      <div
        className="tool"
        data-mid={it.mid || undefined}
        role={it.status === "running" ? "status" : undefined}
      >
        {it.summary}
        {state}
      </div>
    );
  const args = it.input && typeof it.input === "object" ? JSON.stringify(it.input, null, 1) : "";
  return (
    <details className="tool" data-mid={it.mid || undefined}>
      <summary>
        {it.summary}
        {state}
      </summary>
      <pre>
        {`${it.name}(${clip(args.replace(/\n\s*/g, " "), 400)})`}
        {it.output !== undefined && `\n→ ${clip(it.output, 800)}`}
      </pre>
    </details>
  );
}

/** 输入框：回车发送，Shift + 回车换行；输入法选词时的回车不算 */
/** 待发的附件：图片带预览地址，文本文件只有名字 */
export interface Attachment {
  id: string;
  file: File;
  kind: "image" | "text";
  /** 图片的预览地址（object URL）；文本文件是空字符串 */
  url: string;
}

export interface Attachments {
  items: Attachment[];
  add: (files: File[]) => void;
  remove: (id: string) => void;
  /** 正在上传 */
  uploading: boolean;
}

export function Composer({
  conv,
  draft,
  setDraft,
  onSend,
  placeholder,
  label,
  autoFocus,
  note,
  attach,
  onEscape,
  onBlur,
}: {
  conv: Conversation;
  draft: string;
  setDraft: (s: string) => void;
  onSend: () => void;
  placeholder?: string;
  label: string;
  autoFocus?: boolean;
  note?: React.ReactNode;
  /** 输入框里按 Esc（会话里的「补充一句」用来收起） */
  onEscape?: () => void;
  /** 输入框失焦（同上：没写东西就收起） */
  onBlur?: (e: React.FocusEvent) => void;
  /** 可以带附件（主线：卷子照片进入讲题，或者 txt / md / csv） */
  attach?: Attachments;
}) {
  const pick = useRef<HTMLInputElement>(null);
  const canSend = !!draft.trim() || !!attach?.items.length;
  // 粘贴 / 拖进来 / 选文件框：图片和 txt / md / csv 收下，别的说一声
  const take = (list: DataTransfer | FileList | null) => {
    if (!attach) return false;
    const { ok, skipped } = attachmentsFrom(list);
    const accepted = isLanClient ? ok.filter((file) => file.type.startsWith("image/")) : ok;
    if (isLanClient)
      skipped.push(...ok.filter((file) => !accepted.includes(file)).map((file) => file.name));
    if (skipped.length) {
      const names = skipped.length === 1 ? `「${skipped[0]}」` : `${skipped.length} 个文件`;
      toast(`${names}没加上：附件只支持${isLanClient ? "图片" : "图片和 txt / md / csv"}`);
    }
    if (accepted.length) attach.add(accepted);
    return accepted.length > 0 || skipped.length > 0;
  };
  return (
    <>
      {attach && attach.items.length > 0 && (
        <div className="tray">
          {attach.items.map((it) =>
            it.kind === "image" ? (
              <span className="tray-img" key={it.id}>
                <img src={it.url} alt="" />
                <button
                  type="button"
                  className="x"
                  aria-label={`去掉图片 ${it.file.name}`}
                  onClick={() => attach.remove(it.id)}
                >
                  ×
                </button>
              </span>
            ) : (
              <span className="fchip" key={it.id}>
                <FileIcon />
                <span className="nm">{it.file.name}</span>
                <button
                  type="button"
                  className="x"
                  aria-label={`去掉附件 ${it.file.name}`}
                  onClick={() => attach.remove(it.id)}
                >
                  ×
                </button>
              </span>
            ),
          )}
        </div>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 拖附件进来；输入框和按钮各自可以用键盘 */}
      <div
        className="box"
        onDragOver={attach ? (e) => e.preventDefault() : undefined}
        onDrop={
          attach
            ? (e) => {
                if (take(e.dataTransfer)) e.preventDefault();
              }
            : undefined
        }
      >
        {attach && (
          <>
            <button
              className="icon-btn add-btn"
              type="button"
              aria-label="添加附件"
              title={isLanClient ? "添加图片" : "添加附件：图片（卷子照片、截图）或 txt / md / csv"}
              onClick={() => pick.current?.click()}
            >
              <PlusIcon />
            </button>
            <input
              ref={pick}
              type="file"
              accept={isLanClient ? "image/*" : ATTACH_ACCEPT}
              multiple
              hidden
              onChange={(e) => {
                take(e.currentTarget.files);
                e.currentTarget.value = "";
              }}
            />
          </>
        )}
        <textarea
          rows={1}
          placeholder={placeholder ?? ""}
          aria-label={label}
          value={draft}
          // biome-ignore lint/a11y/noAutofocus: 点了「追问」就是要打字
          autoFocus={autoFocus}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={
            attach
              ? (e) => {
                  // 粘贴的是文件才接管；粘贴文字照常
                  if (e.clipboardData.files.length && take(e.clipboardData)) e.preventDefault();
                }
              : undefined
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSend();
            }
            if (e.key === "Escape" && onEscape) {
              e.preventDefault();
              onEscape();
            }
          }}
          onBlur={onBlur}
        />
        {conv.busy ? (
          <button className="ret" type="button" onClick={conv.stop} aria-label="停止" title="停止">
            <StopIcon />
          </button>
        ) : (
          <button
            className={`ret${canSend ? " on" : ""}`}
            type="button"
            onClick={onSend}
            disabled={!canSend}
            aria-busy={attach?.uploading || undefined}
            aria-label={attach?.uploading ? "上传中" : "发送（回车）"}
            title={attach?.uploading ? "上传中" : "发送（回车）"}
          >
            <ReturnIcon />
          </button>
        )}
      </div>
      {note && <div className="note">{note}</div>}
    </>
  );
}

/**
 * 并入主线的支线结论：支线回复常常很长，主线里默认只露前几行，点「展开」看全文。
 * 本来就短的不折叠，也不出按钮。
 */
function Folded({ text }: { text: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  // 文字变了（流式回复写完、换了结论）重新量一次
  useLayoutEffect(() => {
    void text;
    const el = body.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 4);
  }, [text]);
  return (
    <>
      <div ref={body} className={`fold${open ? " open" : ""}${long ? " long" : ""}`}>
        <RichText text={text} />
      </div>
      {(long || open) && (
        <button
          type="button"
          className="btn txt sm fold-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "收起" : "展开全文"}
        </button>
      )}
    </>
  );
}
