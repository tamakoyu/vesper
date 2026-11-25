import type { Database, SettingsRepo } from "@vesper/db";
import type { ModelService, SecretStore } from "@vesper/models";
import type { FastifyInstance } from "fastify";
import type { DataTopic } from "../hub.ts";

/** 各页面接口共用的东西 */
export interface Ctx {
  app: FastifyInstance;
  database: Database;
  settings: SettingsRepo;
  models: ModelService;
  /** 系统钥匙串（墨墨 token） */
  secrets: SecretStore;
  /** 数据目录（relabel/ 下的工作库、勘误清单、备份都在这里） */
  dataDir: string | undefined;
  filesDir: string | undefined;
  /** 广播数据变化，页面按主题重新拉 */
  changed: (...what: DataTopic[]) => void;
  /** 整库备份到数据目录（同一类操作一次启动只备份一次） */
  backup: (tag: string) => void;
}
