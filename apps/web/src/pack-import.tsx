import { type ReactNode, useRef, useState } from "react";
import { importPack, previewPack, removePack } from "./data.ts";
import { toast } from "./motion.tsx";

type Preview = Awaited<ReturnType<typeof previewPack>> & { file: string };
type Imported = Awaited<ReturnType<typeof importPack>>;

export function PackImport({
  wizard = false,
  renderRow,
  onDone,
  onBusy,
}: {
  wizard?: boolean;
  renderRow?: (actions: ReactNode, details: ReactNode) => ReactNode;
  onDone?: (preview: Preview) => void;
  onBusy?: (busy: boolean) => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [result, setResult] = useState<{ preview: Preview; imported: Imported }>();
  const [busy, setBusy] = useState<"reading" | "importing">();
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  async function pick(file: File | undefined) {
    if (!file || busy) return;
    setBusy("reading");
    onBusy?.(true);
    setPreview(undefined);
    setError("");
    try {
      setPreview({ ...(await previewPack(file)), file: file.name });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
      onBusy?.(false);
      if (input.current) input.current.value = "";
    }
  }

  async function confirmImport() {
    if (!preview || busy) return;
    setBusy("importing");
    onBusy?.(true);
    setError("");
    try {
      const imported = await importPack(preview.previewId);
      setResult({ preview, imported });
      setPreview(undefined);
      if (wizard) onDone?.(preview);
      else
        toast(`已导入：新增 ${imported.added} 题，更新标注 ${imported.labels} 条（导入前已备份）`, {
          undo: async () => {
            const r = await removePack(imported.packId);
            setResult((previous) =>
              previous?.imported.packId === imported.packId ? undefined : previous,
            );
            toast(`已删掉新增的 ${r.removed} 题`);
          },
        });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
      onBusy?.(false);
    }
  }

  const small = wizard || !!renderRow;
  const picker = (
    <>
      {!(wizard && result && !preview) && (
        <button
          className={renderRow ? "btn sec sm" : small ? "btn sec" : "drop"}
          type="button"
          disabled={!!busy}
          onClick={() => input.current?.click()}
          onDragOver={small ? undefined : (e) => e.preventDefault()}
          onDrop={
            small
              ? undefined
              : (e) => {
                  e.preventDefault();
                  void pick(e.dataTransfer.files[0]);
                }
          }
        >
          {renderRow
            ? "导入题库包…"
            : small
              ? "选择题库包…"
              : (preview?.file ?? "选择或拖入 .vpack 文件")}
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept=".vpack,.zip,application/zip"
        hidden
        onChange={(e) => void pick(e.target.files?.[0])}
      />
    </>
  );
  const details = (
    <>
      {preview && (
        <>
          <dl className="kv">
            <dt>包</dt>
            <dd className="t">{preview.name}</dd>
            <dt>题目</dt>
            <dd>{preview.questions.toLocaleString()}</dd>
            <dt>新增</dt>
            <dd>{preview.added.toLocaleString()}</dd>
            <dt>本机已有（按卷和题号对上）</dt>
            <dd>{preview.existing.toLocaleString()}</dd>
            <dt>按小问的标注</dt>
            <dd>{preview.labels.toLocaleString()}</dd>
            <dt>你复核过的，保留你的</dt>
            <dd>{preview.keepReviewed.toLocaleString()}</dd>
            <dt>改编题，保留出处</dt>
            <dd>{preview.adapted.toLocaleString()}</dd>
          </dl>
          <button
            className={small ? "btn sec sm" : "btn pri"}
            type="button"
            disabled={!!busy}
            onClick={confirmImport}
          >
            导入 {preview.questions.toLocaleString()} 题
          </button>
        </>
      )}
      {busy && (
        <p className="test" role="status">
          {busy === "reading" ? "正在读取题库包…" : `正在导入 ${preview?.file ?? "题库包"}…`}
        </p>
      )}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
      {result && (
        <>
          <p className="test ok" role="status">
            ✓ 导入完成 · 新增 {result.imported.added.toLocaleString()} 题
          </p>
          {wizard && (
            <ul className="packs">
              {Object.entries(result.preview.subjectCounts).map(([subject, count]) => (
                <li key={subject}>
                  {subject}
                  <span>{count.toLocaleString()} 题</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );

  return renderRow ? (
    renderRow(
      picker,
      (preview || busy || error || result) && <div className="pack-import">{details}</div>,
    )
  ) : (
    <div className="pack-import" aria-busy={!!busy}>
      {picker}
      {details}
    </div>
  );
}
