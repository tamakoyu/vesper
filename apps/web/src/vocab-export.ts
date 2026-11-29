/**
 * 生词本导出成「单词复习助手」能导入的 txt：一行一个词，「单词 释义」。
 *
 * 那个助手按每行第一个汉字切开：汉字前是单词，从汉字起是释义；整行没有汉字时才认
 * `= , : ; | Tab` 这些分隔符。单词前面只认一个结尾的单一词性（如 `abandon v.`），
 * 会把它挪到释义前。所以这里保证：单词里没有汉字、以英文字母开头；释义一行写完、
 * 以汉字开头；组合词性（`phr. v.`、`n. phr.`）不写出去，免得被当成单词的一部分。
 */

const CJK = /[一-鿿]/;
const SIMPLE_POS = /^(n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|interj)\.?$/i;

export interface ExportWord {
  word: string;
  pos?: string;
  meaning?: string;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function line(w: ExportWord): string | null {
  const word = oneLine(w.word);
  if (!/^[A-Za-z]/.test(word) || CJK.test(word)) return null;
  let meaning = oneLine(w.meaning ?? "");
  if (!meaning) return word; // 助手会用自带词典补释义，补不到的标黄让人填
  if (!CJK.test(meaning)) return `${word} = ${meaning}`; // 纯英文释义要显式分隔符
  // 释义开头不是汉字时，开头那段会被切进单词里：先去掉开头的标点空白，还不是汉字就垫一个「释义：」
  meaning = meaning.replace(/^[^\p{L}\p{N}]+/u, "");
  if (!CJK.test(meaning[0] ?? "")) meaning = `释义：${meaning}`;
  const pos = oneLine(w.pos ?? "");
  const p = pos.match(SIMPLE_POS);
  return p ? `${word} ${p[1]?.toLowerCase()}. ${meaning}` : `${word} ${meaning}`;
}

/** 生成 txt 正文和实际写出的词数；同一个词（不分大小写）只写第一次出现的 */
export function vocabToReviewTxt(words: ExportWord[]) {
  const seen = new Set<string>();
  const lines: string[] = [];
  const skipped: string[] = [];
  for (const w of words) {
    const key = oneLine(w.word).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const l = line(w);
    if (l) lines.push(l);
    else skipped.push(w.word);
  }
  return { text: lines.length ? `${lines.join("\r\n")}\r\n` : "", count: lines.length, skipped };
}

/** 文件名带日期，例如 夕星生词-20261129.txt */
export function reviewTxtName(now = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `夕星生词-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}.txt`;
}

/** 在浏览器 / 桌面端里存成文件（桌面端会弹保存框） */
export function saveTextFile(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}
