import { AsyncLocalStorage } from "node:async_hooks";
import { isNoteTool } from "@vesper/agent";
import { ModelService } from "@vesper/models";

export { isNoteTool };

/** 局域网回合不能借模型工具访问笔记库。 */
export class SessionModels extends ModelService {
  private readonly restricted = new AsyncLocalStorage<boolean>();

  get notesRestricted() {
    return this.restricted.getStore() === true;
  }

  withoutNotes<T>(run: () => T): T {
    return this.restricted.run(true, run);
  }

  override async *stream(...[ref, context, opts]: Parameters<ModelService["stream"]>) {
    if (!this.notesRestricted) {
      yield* super.stream(ref, context, opts);
      return;
    }
    yield* super.stream(
      ref,
      {
        ...context,
        tools: (context.tools ?? []).filter((tool) => !isNoteTool(tool.name)),
        messages: context.messages.map((message) => {
          if (message.role === "toolResult" && isNoteTool(message.toolName)) {
            return {
              ...message,
              content: [{ type: "text", text: "笔记库不可用" }],
              isError: true,
            };
          }
          if (message.role !== "assistant") return message;
          return {
            ...message,
            content: message.content.map((part) =>
              part.type === "toolCall" && isNoteTool(part.name) ? { ...part, arguments: {} } : part,
            ),
          };
        }),
      },
      {
        ...opts,
        onMessage: (message) => {
          opts?.onMessage?.({
            ...message,
            content: message.content.map((part) =>
              part.type === "toolCall" && isNoteTool(part.name)
                ? { ...part, name: "notes_unavailable", arguments: {} }
                : part,
            ),
          });
        },
      },
    );
  }
}
