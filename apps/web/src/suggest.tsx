import { useId, useMemo, useState } from "react";

export interface SuggestItem {
  value: string;
  label: string;
  /** 右边的小字：题数、所属考点 */
  hint?: string;
  /** 参与搜索的别名 */
  keys?: string[];
}

/** 带候选的输入框：打字过滤，上下键选，回车或点一下选中。选中后清空。 */
export function Suggest({
  items,
  onPick,
  placeholder,
  label,
  className = "input",
  width,
  autoFocus,
}: {
  items: SuggestItem[];
  onPick: (value: string) => void;
  placeholder: string;
  label: string;
  className?: string;
  width?: number | string;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState(0);
  const listId = useId();
  const hits = useMemo(() => {
    const t = q.trim().toLowerCase();
    const out = t
      ? items.filter((i) => [i.label, ...(i.keys ?? [])].some((k) => k.toLowerCase().includes(t)))
      : items;
    return out.slice(0, 40);
  }, [items, q]);
  const pick = (v: string) => {
    onPick(v);
    setQ("");
    setOpen(false);
    setCur(0);
  };
  return (
    <div className="sugg" style={width ? { width } : undefined}>
      <input
        className={className}
        value={q}
        placeholder={placeholder}
        aria-label={label}
        role="combobox"
        aria-expanded={open && hits.length > 0}
        aria-controls={listId}
        aria-activedescendant={open && hits[cur] ? `${listId}-${cur}` : undefined}
        autoComplete="off"
        // biome-ignore lint/a11y/noAutofocus: 点了「改成其他细点」之后直接打字
        autoFocus={autoFocus}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => {
          setQ(e.target.value);
          setCur(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setCur((c) => Math.min(hits.length - 1, c + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setCur((c) => Math.max(0, c - 1));
          } else if (e.key === "Enter") {
            const h = hits[cur];
            if (h) {
              e.preventDefault();
              pick(h.value);
            }
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && hits.length > 0 && (
        <div id={listId} className="sugg-list" role="listbox" aria-label={label}>
          {hits.map((h, i) => (
            <div
              key={h.value}
              id={`${listId}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === cur}
              className={i === cur ? "on" : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(h.value);
              }}
              onMouseEnter={() => setCur(i)}
            >
              <span>{h.label}</span>
              {h.hint && <small>{h.hint}</small>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
