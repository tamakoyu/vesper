/** 计算专项的短答案。保留括号与运算顺序，分数和有限小数按有理数精确比较。 */
function unwrap(text: string) {
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    const end = [...text].findIndex((ch) => {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      return depth === 0;
    });
    if (end !== text.length - 1) break;
    text = text.slice(1, -1);
  }
  return text;
}

function normalize(text: string) {
  return unwrap(
    text
      .normalize("NFKC")
      .replace(/[−–]/g, "-")
      .replace(/[。.]$/, "")
      .replace(/\\(?:left|right|displaystyle|[,!;])/g, "")
      .replace(/\\(?:mathrm|text)\{([a-z])\}/gi, "$1")
      .replace(/[$\s]/g, "")
      .replace(/\\[dt]?frac(\{[^{}]+\}|[0-9])(\{[^{}]+\}|[0-9])/g, (_, a, b) => {
        a = a.replace(/[{}]/g, "");
        b = b.replace(/[{}]/g, "");
        return `${/^[+-]?\w+$/.test(a) ? a : `(${a})`}/${/^[+-]?\w+$/.test(b) ? b : `(${b})`}`;
      })
      .replace(/\^\{([^{}]+)\}/g, "^($1)")
      .replace(/\^\(([a-z\d]+)\)/gi, "^$1"),
  );
}

function rational(text: string) {
  const fraction = /^([+-]?\d{1,80})\/([+-]?\d{1,80})$/.exec(text);
  if (fraction) {
    const denominator = BigInt(fraction[2] as string);
    return denominator === 0n ? null : ([BigInt(fraction[1] as string), denominator] as const);
  }
  const decimal = /^([+-]?)(\d{0,80})(?:\.(\d{0,80}))?$/.exec(text);
  if (!decimal || (!decimal[2] && !decimal[3])) return null;
  return [
    BigInt(`${decimal[1]}${decimal[2]}${decimal[3] ?? ""}`),
    10n ** BigInt(decimal[3]?.length ?? 0),
  ] as const;
}

export function isNumericCalculationAnswer(text: string) {
  return rational(normalize(text)) !== null;
}

export function matchesCalculationAnswer(given: string, expected: string): boolean {
  const a = normalize(given);
  const b = normalize(expected);
  if (!a || !b) return false;
  if (a === b) return true;
  const x = rational(a);
  const y = rational(b);
  if (x && y) return x[0] * y[1] === y[0] * x[1];
  const exponent = (text: string) => {
    const match = /^e\^(\([^()]+\)|[+-]?(?:\d+(?:\.\d+)?|\.\d+))$/.exec(text);
    return match?.[1] ? rational(unwrap(match[1])) : null;
  };
  const powerA = exponent(a);
  const powerB = exponent(b);
  if (powerA && powerB) return powerA[0] * powerB[1] === powerB[0] * powerA[1];
  return false;
}
