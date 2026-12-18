/** 把出处从自由关键词里抽出。卷别和题号必须分开核对，不能用模糊子串匹配。 */
const digit = (s: string) => String(Number(s) || "零一二三四五六七八九十".indexOf(s));
const paperPattern =
  /数(?:学)?\s*[（(]?\s*([一二三123])\s*[)）]?|英(?:语)?\s*[（(]?\s*([一二12])\s*[)）]?|数学|英语|(?<!\d)408(?!\d)|计算机学科专业基础(?:综合)?|政治/;
const partPattern =
  /^(?:\(\s*([1-9一二三四五六七八九十])\s*\)(?:小?问)?|第?\s*([1-9一二三四五六七八九十])\s*小?问|[-.]([1-9])(?!\d))/;
function partNumber(text: string) {
  const m = partPattern.exec(text.trim());
  return m && digit(m[1] || m[2] || m[3] || "");
}
function paperOf(text: string) {
  const m = paperPattern.exec(text);
  if (!m) return;
  const subject = m[1] ? "数学" : m[2] ? "英语" : m[0].startsWith("计算机") ? "408" : m[0];
  const volume = m[1] || m[2];
  return { subject, volume: volume ? digit(volume) : undefined, raw: m[0] };
}

export function bankReference(query: string) {
  let rest = query.normalize("NFKC");
  const year = /(?<!\d)((?:19|20)\d{2})(?!\d)\s*年?/.exec(rest)?.[1];
  if (year) rest = rest.replace(/(?<!\d)(?:19|20)\d{2}(?!\d)\s*年?/, " ");
  const paper = paperOf(rest);
  const question = /(?:[tT]\s*0*(\d{1,3})(?!\d)|第\s*0*(\d{1,3})\s*题)/.exec(rest);
  if (!year && !question) return { rest, subject: paper?.subject };
  const no = question?.[1] || question?.[2];
  if (question) rest = rest.replace(question[0], " ");
  if (paper) rest = rest.replace(paper.raw, " ");
  const part =
    no &&
    /\(\s*[1-9一二三四五六七八九十]\s*\)(?:小?问)?|第?\s*[1-9一二三四五六七八九十]\s*小?问|[-.][1-9](?!\d)/.exec(
      rest,
    )?.[0];
  if (part) rest = rest.replace(part, " ");
  return {
    year,
    subject: paper?.subject,
    volume: paper?.volume,
    no,
    part: part ? partNumber(part) : undefined,
    rest: rest.replace(/考研|真题|试卷|[,，、:]/g, " "),
  };
}

export function matchReference(
  ref: ReturnType<typeof bankReference>,
  row: Record<string, unknown>,
) {
  const paper = String(row.paper ?? "").normalize("NFKC");
  if (ref.year && String(row.year ?? paper.match(/(?:19|20)\d{2}/)?.[0]) !== ref.year) return 0;
  if (ref.volume && paperOf(paper)?.volume !== ref.volume) return 0;
  if (!ref.no) return 1;
  const number = String(row.number ?? "")
    .normalize("NFKC")
    .trim();
  const m = /^(?:第|[Tt])?\s*0*(\d+)\s*题?(.*)$/.exec(number);
  if (m?.[1] !== ref.no) return 0;
  const suffix = m?.[2]?.trim();
  if (!suffix) return ref.part ? 1 : 2;
  const part = partNumber(suffix);
  if (!part) return 0;
  return !ref.part ? 1 : ref.part === part ? 2 : 0;
}
