/** 主进程和本地服务进程（utilityProcess）之间的消息。 */

import type { AppOptions } from "@vesper/server";

export interface InitMessage {
  type: "init";
  dataDir: string;
  token: string;
  webRoot: string;
  dev: boolean;
  setupPaths: NonNullable<AppOptions["setupPaths"]>;
  release?: NonNullable<AppOptions["release"]>;
}

export type ToMain =
  | { type: "ready"; port: number }
  | { type: "fatal"; message: string }
  | { type: "open-external"; url: string }
  | { type: "secret"; id: number; op: "get" | "set" | "delete"; key: string; value?: string };

export type ToServer =
  | InitMessage
  | { type: "secret-result"; id: number; value?: string; error?: string };
