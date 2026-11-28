import assert from "node:assert/strict";
import {
  type AssistantMessage,
  type FauxResponseStep,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { FAUX_PROVIDER, MemorySecretStore, ModelService } from "@vesper/models";
import { countInput, inputParts, outputParts, systemPrefixTokens, total } from "./count.ts";

type StreamArgs = Parameters<ModelService["stream"]>;
export const faux = { provider: FAUX_PROVIDER, model: "faux-echo" };

export interface CapturedCall {
  flow: string;
  turn: string;
  purpose: string;
  request: {
    ref: StreamArgs[0];
    context: StreamArgs[1];
    maxTokens?: number;
  };
  response: AssistantMessage;
}

export class CaptureModel extends ModelService {
  readonly calls: CapturedCall[] = [];
  private turn?: { flow: string; label: string; replies: [string, FauxResponseStep][] };

  constructor() {
    super({ secrets: new MemorySecretStore(), withFaux: { tokensPerSecond: 0 } });
  }

  async measure<T>(
    flow: string,
    label: string,
    replies: [string, FauxResponseStep][],
    run: () => Promise<T>,
  ) {
    assert(!this.turn, "测量流程逐轮执行");
    this.turn = { flow, label, replies: [...replies] };
    try {
      const result = await run();
      assert.equal(this.turn.replies.length, 0, `${flow} / ${label}：少了模型调用`);
      return result;
    } finally {
      delete this.turn;
    }
  }

  override async *stream(ref: StreamArgs[0], context: StreamArgs[1], opts: StreamArgs[2] = {}) {
    assert(ref.provider === faux.provider && ref.model === faux.model, "只能调用本地假模型");
    const turn = this.turn;
    assert(turn, "模型调用必须归入测量轮次");
    const compacting = !context.tools?.length && opts.maxTokens !== undefined;
    const step = compacting
      ? ([
          "A3 摘要",
          fauxAssistantMessage(
            "学习目标：用极坐标算圆环面积。已经检索过合成样题 math-choice。学生起初漏乘半径，计划先学面积元素、再检查上下限。最近正在练习内半径不为零时的面积，下一步是自行验算。",
          ),
        ] as const)
      : turn.replies.shift();
    assert(step, `${turn.flow} / ${turn.label}：多了模型调用`);
    const [purpose, reply] = step;
    this.scriptFaux([reply]);
    const request = structuredClone({
      ref,
      context,
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    });
    let response: AssistantMessage | undefined;
    yield* super.stream(ref, context, {
      ...opts,
      onMessage(message) {
        response = message;
        opts.onMessage?.(message);
      },
    });
    assert(response, `${turn.flow} / ${turn.label}：假模型未完成`);
    this.calls.push({ flow: turn.flow, turn: turn.label, purpose, request, response });
  }
}

export function measureCalls(calls: CapturedCall[]) {
  const flows = new Map<
    string,
    { seen: Map<string, number>; input: number; output: number; lastSystem: Map<boolean, string> }
  >();
  return calls.map(({ flow, turn, purpose, request, response }) => {
    let state = flows.get(flow);
    if (!state) {
      state = { seen: new Map(), input: 0, output: 0, lastSystem: new Map() };
      flows.set(flow, state);
    }
    const compacting = purpose === "A3 摘要";
    const parts = inputParts(request.context, compacting);
    const input = countInput(parts, state.seen);
    const output = outputParts(response);
    const system = request.context.systemPrompt ?? "";
    const systemPrefix = systemPrefixTokens(state.lastSystem.get(compacting) ?? "", system);
    state.lastSystem.set(compacting, system);
    state.input += total(input.input);
    state.output += total(output);
    return {
      flow,
      turn,
      purpose,
      ...input,
      output,
      systemPrefix,
      cumulative: { input: state.input, output: state.output },
    };
  });
}
