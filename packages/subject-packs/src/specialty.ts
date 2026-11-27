/** `teaching-cards.json` 中数学教学卡可选的专项字段，考法 ID 仍是教学卡的 id。 */
export interface MathMotherQuestion {
  chapterId: string;
  exampleQuestionId: string;
  variantQuestionIds: string[];
}

export interface MathFormula {
  id: string;
  chapterId: string;
  name: string;
  latex: string;
  conditions: string[];
  derivation: string[];
  pointIds: string[];
  questionIds: string[];
}

export interface SpecialtyQuestionText {
  stem: string;
  answer: string;
  analysis: string;
}

export interface MathCalculation {
  id: string;
  chapterId: string;
  name: string;
  source:
    | { kind: "bank"; patternIds: string[]; questionIds?: string[] }
    | {
        kind: "authored";
        questions: (SpecialtyQuestionText & { id: string; pointIds: string[] })[];
      };
}

export interface ConceptContrast408 {
  id: string;
  chapterId: string;
  name: string;
  concepts: { name: string; pointIds: string[] }[];
  dimensions: { name: string; cells: string[] }[];
  pitfalls: string[];
  selfTests: (
    | { kind: "bank"; questionId: string }
    | (SpecialtyQuestionText & {
        kind: "authored";
        id: string;
        pointIds: string[];
        options: { key: string; text: string }[];
      })
  )[];
}
