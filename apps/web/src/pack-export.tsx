import { useState } from "react";
import { packUrl, SUBJECTS } from "./data.ts";
import { toast } from "./motion.tsx";

export function PackExport({ subject = SUBJECTS[0].id }: { subject?: string }) {
  const [subs, setSubs] = useState<Set<string>>(new Set([subject]));
  const [labels, setLabels] = useState(true);
  const [adapted, setAdapted] = useState(true);
  return (
    <>
      {SUBJECTS.map((s) => (
        <label className="opt-row" key={s.id}>
          <input
            type="checkbox"
            className="chk"
            checked={subs.has(s.id)}
            onChange={(e) => {
              const n = new Set(subs);
              if (e.target.checked) n.add(s.id);
              else n.delete(s.id);
              setSubs(n);
            }}
          />
          {s.label}
        </label>
      ))}
      <div className="opt-sep" />
      <label className="opt-row">
        <input
          type="checkbox"
          className="chk"
          checked={labels}
          onChange={(e) => setLabels(e.target.checked)}
        />
        按小问的标注和复核状态
      </label>
      <label className="opt-row">
        <input
          type="checkbox"
          className="chk"
          checked={adapted}
          onChange={(e) => setAdapted(e.target.checked)}
        />
        会话里改编的题（带改编出处）
      </label>
      <div style={{ marginTop: 16 }}>
        <a
          className={`btn sec${subs.size ? "" : " off"}`}
          href={subs.size ? packUrl([...subs], labels, adapted) : undefined}
          aria-disabled={!subs.size}
          download
          onClick={() => subs.size && toast("正在打包，打好会弹出保存位置")}
        >
          导出题库包
        </a>
      </div>
    </>
  );
}
