import type { TypoField, TypoSelection } from "@vesper/agent";

export interface FieldProps {
  questionId?: string | null | undefined;
  field?: TypoField | undefined;
}
export const fieldSources = new WeakMap<HTMLElement, string>();

const parent = (node: Node) => (node.nodeType === 1 ? (node as Element) : node.parentElement);
export function selectedQuestion(range: Range) {
  if (range.collapsed) return null;
  const host = parent(range.commonAncestorContainer)?.closest<HTMLElement>("[data-typo-field]");
  if (!host || host.closest("[inert], [hidden]")) return null;
  const baseline = fieldSources.get(host);
  if (!baseline || !host.dataset.questionId) return null;
  const pieces = Array.from(host.querySelectorAll<HTMLElement>("[data-from]")).filter((el) =>
    range.intersectsNode(el),
  );
  const first = pieces[0],
    last = pieces.at(-1);
  if (!first || !last) return null;
  function edge(el: HTMLElement, node: Node, offset: number, end: boolean) {
    if (!el.hasAttribute("data-atomic") && el.firstChild === node)
      return Number(el.dataset.from) + offset;
    return Number(end ? el.dataset.to : el.dataset.from);
  }
  const start = edge(first, range.startContainer, range.startOffset, false);
  const end = edge(last, range.endContainer, range.endOffset, true);
  const selected = baseline.slice(start, end);
  if (!selected.trim()) return null;
  const input: TypoSelection = {
    field: host.dataset.typoField as TypoField,
    baseline,
    start,
    end,
    selected,
  };
  return { id: host.dataset.questionId, host, input };
}
