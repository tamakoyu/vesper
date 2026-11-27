import type { MathMotherQuestion } from "@vesper/subject-packs";
import Ajv, { type JSONSchemaType } from "ajv";

const ajv = new Ajv({ allErrors: true });
const text = { type: "string", pattern: "\\S" } as const;
const id = { type: "string", pattern: "^\\S+$" } as const;
const syllabusId = { type: "string", pattern: "^\\S(?:.*\\S)?$" } as const;
const list = (items: object, minItems = 1, uniqueItems = false) => ({
  type: "array" as const,
  items,
  minItems,
  uniqueItems,
});
const ids = (minItems = 1) => list(id, minItems, true);
const record = <T extends Record<string, object>>(
  properties: T,
  optional: readonly (keyof T)[] = [],
) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});
const pointIds = list(syllabusId, 1, true);
const group = { id, chapterId: syllabusId, name: text };
const authored = { id, pointIds, stem: text, answer: text, analysis: text };
const literal = (value: string) => ({ type: "string", const: value });

const mother: JSONSchemaType<MathMotherQuestion> = {
  type: "object",
  properties: {
    chapterId: syllabusId,
    exampleQuestionId: id,
    variantQuestionIds: { type: "array", items: id, minItems: 1, uniqueItems: true },
  },
  required: ["chapterId", "exampleQuestionId", "variantQuestionIds"],
  additionalProperties: false,
};

export const specialtySchemas = {
  "teaching-cards.json": ajv.compile(
    list(
      {
        type: "object",
        properties: {
          id,
          name: text,
          papers: list(text, 1, true),
          status: text,
          parts: list(
            record({
              part: text,
              targets: list(text, 1, true),
              routes: list(
                record({
                  signal: text,
                  methods: list(text, 1, true),
                  requires: list(text, 0, true),
                  steps: list(text),
                }),
              ),
              probes: list(record({ observation: text, check: text }), 0),
            }),
          ),
          specialty: mother,
        },
        required: ["id", "name", "papers", "parts"],
        additionalProperties: false,
      },
      0,
    ),
  ),
  "math-formulas.json": ajv.compile(
    list(
      record({
        ...group,
        latex: text,
        conditions: list(text, 0),
        derivation: list(text),
        pointIds,
        questionIds: ids(0),
      }),
      0,
    ),
  ),
  "math-calculation.json": ajv.compile(
    list(
      record({
        ...group,
        source: {
          oneOf: [
            record({ kind: literal("bank"), patternIds: ids(), questionIds: ids() }, [
              "questionIds",
            ]),
            record({ kind: literal("authored"), questions: list(record(authored)) }),
          ],
        },
      }),
      0,
    ),
  ),
  "concept-contrast-408.json": ajv.compile(
    list(
      record({
        ...group,
        concepts: list(record({ name: text, pointIds }), 2),
        dimensions: list(record({ name: text, cells: list(text, 2) })),
        pitfalls: list(text),
        selfTests: list({
          oneOf: [
            record({ kind: literal("bank"), questionId: id }),
            record({
              kind: literal("authored"),
              ...authored,
              answer: { type: "string", pattern: "^[A-E]$" },
              options: {
                ...list(record({ key: { type: "string", pattern: "^[A-E]$" }, text }), 2),
                maxItems: 5,
              },
            }),
          ],
        }),
      }),
      0,
    ),
  ),
};

export type SpecialtyFile = keyof typeof specialtySchemas;
