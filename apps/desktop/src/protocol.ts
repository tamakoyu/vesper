/** 主进程和本地服务进程（utilityProcess）之间的消息。 */

import type { AppOptions } from "@vesper/server";

export type RenderFigure = NonNullable<AppOptions["renderFigure"]>;
export type FigureResult = Awaited<ReturnType<RenderFigure>>;

export interface InitMessage {
  type: "init";
  dataDir: string;
  token: string;
  webRoot: string;
  dev: boolean;
  setupPaths: NonNullable<AppOptions["setupPaths"]>;
  release?: NonNullable<AppOptions["release"]>;
  /** 有系统小组件时：和它交换数据的文件夹 */
  widgetDir?: string;
}

export type ToMain =
  | { type: "render-figure"; id: number; block: Parameters<RenderFigure>[0] }
  | { type: "ready"; port: number }
  | { type: "fatal"; message: string }
  | { type: "open-external"; url: string }
  | { type: "widget-reload" }
  | { type: "transfer-relaunch" }
  | {
      type: "secret";
      id: number;
      op: "keys" | "get" | "set" | "delete";
      key: string;
      value?: string;
    };

export type ToServer =
  | InitMessage
  | { type: "figure-result"; id: number; result: FigureResult }
  | { type: "figure-result"; id: number; error: string }
  | { type: "secret-result"; id: number; value?: string; error?: string };
