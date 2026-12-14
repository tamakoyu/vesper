// 由 scripts/gen-migrations.mjs 生成，不要手改。改表结构：改 schema.ts → pnpm --filter @vesper/db generate
export const MIGRATIONS: readonly { tag: string; statements: readonly string[] }[] = [
  {
    "tag": "0000_init",
    "statements": [
      "CREATE TABLE `ability` (\n\t`point_id` text PRIMARY KEY NOT NULL,\n\t`theta` real NOT NULL,\n\t`v` real NOT NULL,\n\t`events` integer NOT NULL,\n\t`last_event_at` integer,\n\t`updated_at` integer NOT NULL\n);",
      "CREATE TABLE `activity` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`at` integer NOT NULL,\n\t`subject` text NOT NULL,\n\t`minutes` integer NOT NULL,\n\t`kind` text NOT NULL,\n\t`origin` text,\n\t`origin_id` text\n);",
      "CREATE INDEX `activity_at` ON `activity` (`at`);",
      "CREATE TABLE `answer_events` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`question_id` text NOT NULL,\n\t`at` integer NOT NULL,\n\t`result` text NOT NULL,\n\t`score` real,\n\t`max_score` real,\n\t`answer_text` text,\n\t`answer_choice` text,\n\t`ink_id` text,\n\t`photo_path` text,\n\t`feedback` text,\n\t`context` text NOT NULL,\n\t`set_id` text,\n\t`session_id` text,\n\t`message_id` text,\n\t`mistake_id` text,\n\t`duration_ms` integer,\n\t`difficulty` integer,\n\t`note` text,\n\t`origin` text,\n\t`origin_id` text,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,\n\tFOREIGN KEY (`ink_id`) REFERENCES `ink`(`id`) ON UPDATE no action ON DELETE no action,\n\tFOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `answer_events_q` ON `answer_events` (`question_id`,`at`);",
      "CREATE INDEX `answer_events_at` ON `answer_events` (`at`);",
      "CREATE INDEX `answer_events_session` ON `answer_events` (`session_id`);",
      "CREATE INDEX `answer_events_set` ON `answer_events` (`set_id`);",
      "CREATE UNIQUE INDEX `answer_events_origin` ON `answer_events` (`origin`,`origin_id`);",
      "CREATE TABLE `coverage` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`point_id` text NOT NULL,\n\t`status` text NOT NULL,\n\t`question` text,\n\t`session_id` text,\n\t`at` integer NOT NULL,\n\t`origin` text,\n\t`origin_id` text,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `coverage_point` ON `coverage` (`point_id`,`at`);",
      "CREATE TABLE `daily_done` (\n\t`date` text NOT NULL,\n\t`task_key` text NOT NULL,\n\t`at` integer NOT NULL,\n\tPRIMARY KEY(`date`, `task_key`)\n);",
      "CREATE TABLE `import_runs` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`source` text NOT NULL,\n\t`path` text NOT NULL,\n\t`counts` text NOT NULL,\n\t`started_at` integer NOT NULL,\n\t`finished_at` integer,\n\t`error` text\n);",
      "CREATE TABLE `ink` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`strokes` text NOT NULL,\n\t`width` integer NOT NULL,\n\t`height` integer NOT NULL,\n\t`image_path` text,\n\t`device` text,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`updated_at` integer\n);",
      "CREATE TABLE `jobs` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`kind` text NOT NULL,\n\t`status` text NOT NULL,\n\t`done` integer DEFAULT 0 NOT NULL,\n\t`total` integer,\n\t`payload` text,\n\t`cursor` text,\n\t`error` text,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`updated_at` integer NOT NULL\n);",
      "CREATE INDEX `jobs_status` ON `jobs` (`status`);",
      "CREATE TABLE `materials` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`subject` text NOT NULL,\n\t`key` text NOT NULL,\n\t`paper` text,\n\t`year` integer,\n\t`kind` text NOT NULL,\n\t`body` text NOT NULL,\n\t`directions` text,\n\t`translation` text,\n\t`vocab` text,\n\t`origin` text,\n\t`origin_id` text\n);",
      "CREATE UNIQUE INDEX `materials_key` ON `materials` (`subject`,`key`);",
      "CREATE TABLE `messages` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`seq` integer NOT NULL,\n\t`role` text NOT NULL,\n\t`parts` text NOT NULL,\n\t`phase` text,\n\t`model` text,\n\t`input_tokens` integer,\n\t`output_tokens` integer,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE UNIQUE INDEX `messages_seq` ON `messages` (`session_id`,`seq`);",
      "CREATE TABLE `mistake_reviews` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`mistake_id` text NOT NULL,\n\t`event_id` text,\n\t`rating` integer NOT NULL,\n\t`at` integer NOT NULL,\n\tFOREIGN KEY (`mistake_id`) REFERENCES `mistakes`(`id`) ON UPDATE no action ON DELETE cascade,\n\tFOREIGN KEY (`event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `mistake_reviews_m` ON `mistake_reviews` (`mistake_id`,`at`);",
      "CREATE TABLE `mistakes` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`question_id` text NOT NULL,\n\t`first_event_id` text,\n\t`learner_answer` text,\n\t`error_type` text,\n\t`diagnosis` text,\n\t`state` text NOT NULL,\n\t`due` integer NOT NULL,\n\t`stability` real NOT NULL,\n\t`fsrs_difficulty` real NOT NULL,\n\t`reps` integer DEFAULT 0 NOT NULL,\n\t`lapses` integer DEFAULT 0 NOT NULL,\n\t`last_review` integer,\n\t`last_rating` integer,\n\t`archived` integer DEFAULT false NOT NULL,\n\t`stem_checked` integer DEFAULT false NOT NULL,\n\t`options_checked` integer DEFAULT false NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`origin` text,\n\t`origin_id` text,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,\n\tFOREIGN KEY (`first_event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE UNIQUE INDEX `mistakes_question` ON `mistakes` (`question_id`);",
      "CREATE INDEX `mistakes_due` ON `mistakes` (`archived`,`due`);",
      "CREATE UNIQUE INDEX `mistakes_origin` ON `mistakes` (`origin`,`origin_id`);",
      "CREATE TABLE `model_usage` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`at` integer NOT NULL,\n\t`slot` text NOT NULL,\n\t`provider` text NOT NULL,\n\t`model` text NOT NULL,\n\t`input_tokens` integer NOT NULL,\n\t`output_tokens` integer NOT NULL,\n\t`cached_tokens` integer,\n\t`session_id` text,\n\t`job_id` text\n);",
      "CREATE INDEX `model_usage_at` ON `model_usage` (`at`);",
      "CREATE TABLE `momo_words` (\n\t`spelling` text PRIMARY KEY NOT NULL,\n\t`first_study` integer,\n\t`last_study` integer,\n\t`next_study` integer,\n\t`last_response` text,\n\t`study_count` integer NOT NULL,\n\t`sticky` integer DEFAULT false NOT NULL\n);",
      "CREATE TABLE `note_exports` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text,\n\t`target_path` text NOT NULL,\n\t`content` text NOT NULL,\n\t`status` text NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`written_at` integer,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE TABLE `notes` (\n\t`path` text PRIMARY KEY NOT NULL,\n\t`title` text NOT NULL,\n\t`mtime` integer NOT NULL,\n\t`size` integer NOT NULL,\n\t`hash` text NOT NULL,\n\t`links` text,\n\t`indexed_at` integer NOT NULL\n);",
      "CREATE TABLE `plan_edges` (\n\t`plan_id` text NOT NULL,\n\t`from_id` text NOT NULL,\n\t`to_id` text NOT NULL,\n\tPRIMARY KEY(`plan_id`, `from_id`, `to_id`),\n\tFOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE TABLE `plan_nodes` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`plan_id` text NOT NULL,\n\t`label` text NOT NULL,\n\t`detail` text,\n\t`point_ids` text,\n\t`status` text NOT NULL,\n\t`ord` integer NOT NULL,\n\t`message_id` text,\n\t`done_at` integer,\n\tFOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `plan_nodes_plan` ON `plan_nodes` (`plan_id`,`ord`);",
      "CREATE TABLE `plans` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`title` text NOT NULL,\n\t`active` integer DEFAULT true NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`updated_at` integer NOT NULL,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE TABLE `practice_set_items` (\n\t`set_id` text NOT NULL,\n\t`ord` integer NOT NULL,\n\t`question_id` text NOT NULL,\n\tPRIMARY KEY(`set_id`, `ord`),\n\tFOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE cascade,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE TABLE `practice_sets` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`mode` text NOT NULL,\n\t`subject` text NOT NULL,\n\t`paper` text,\n\t`title` text NOT NULL,\n\t`rule` text,\n\t`minutes` integer,\n\t`ink_id` text,\n\t`status` text NOT NULL,\n\t`started_at` integer NOT NULL,\n\t`submitted_at` integer,\n\t`origin` text,\n\t`origin_id` text\n);",
      "CREATE TABLE `question_assets` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`question_id` text NOT NULL,\n\t`kind` text NOT NULL,\n\t`path` text NOT NULL,\n\t`ord` integer DEFAULT 0 NOT NULL,\n\t`width` integer,\n\t`height` integer,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `question_assets_q` ON `question_assets` (`question_id`);",
      "CREATE TABLE `question_difficulty` (\n\t`question_id` text PRIMARY KEY NOT NULL,\n\t`level` integer NOT NULL,\n\t`standard` integer NOT NULL,\n\t`by` text NOT NULL,\n\t`at` integer NOT NULL,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE TABLE `question_points` (\n\t`question_id` text NOT NULL,\n\t`point_id` text NOT NULL,\n\t`relation` text NOT NULL,\n\t`at` integer NOT NULL,\n\t`by` text NOT NULL,\n\tPRIMARY KEY(`question_id`, `point_id`, `relation`),\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `question_points_point` ON `question_points` (`point_id`);",
      "CREATE TABLE `question_tags` (\n\t`question_id` text NOT NULL,\n\t`kind` text NOT NULL,\n\t`value` text NOT NULL,\n\tPRIMARY KEY(`question_id`, `kind`, `value`),\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `question_tags_value` ON `question_tags` (`kind`,`value`);",
      "CREATE TABLE `questions` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`subject` text NOT NULL,\n\t`source` text NOT NULL,\n\t`paper` text,\n\t`year` integer,\n\t`number` text,\n\t`part` text,\n\t`book` text,\n\t`type` text NOT NULL,\n\t`stem` text NOT NULL,\n\t`options` text,\n\t`answer` text,\n\t`analysis` text,\n\t`answer_source` text,\n\t`analysis_source` text,\n\t`score` real,\n\t`material_id` text,\n\t`material_ord` integer,\n\t`has_figure` integer DEFAULT false NOT NULL,\n\t`figure_missing` integer DEFAULT false NOT NULL,\n\t`topics` text,\n\t`session_id` text,\n\t`pack_id` text,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`updated_at` integer,\n\t`origin` text,\n\t`origin_id` text,\n\tFOREIGN KEY (`material_id`) REFERENCES `materials`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `questions_subject_source` ON `questions` (`subject`,`source`);",
      "CREATE INDEX `questions_paper` ON `questions` (`paper`,`number`);",
      "CREATE INDEX `questions_material` ON `questions` (`material_id`);",
      "CREATE UNIQUE INDEX `questions_origin` ON `questions` (`origin`,`origin_id`);",
      "CREATE TABLE `score_snapshots` (\n\t`date` text NOT NULL,\n\t`scope` text NOT NULL,\n\t`value` real NOT NULL,\n\t`low` real,\n\t`high` real,\n\tPRIMARY KEY(`date`, `scope`)\n);",
      "CREATE TABLE `session_phases` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`phase` text NOT NULL,\n\t`message_id` text,\n\t`reason` text,\n\t`at` integer NOT NULL,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `session_phases_s` ON `session_phases` (`session_id`,`at`);",
      "CREATE TABLE `sessions` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`title` text NOT NULL,\n\t`subject` text,\n\t`phase` text,\n\t`parent_id` text,\n\t`branch_from_message_id` text,\n\t`branch_quote` text,\n\t`merged_at` integer,\n\t`summary` text,\n\t`summary_up_to` integer,\n\t`archived_from` text,\n\t`pinned` integer DEFAULT false NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`updated_at` integer NOT NULL,\n\t`last_settled_at` integer,\n\t`origin` text,\n\t`origin_id` text\n);",
      "CREATE INDEX `sessions_updated` ON `sessions` (`updated_at`);",
      "CREATE INDEX `sessions_parent` ON `sessions` (`parent_id`);",
      "CREATE UNIQUE INDEX `sessions_origin` ON `sessions` (`origin`,`origin_id`);",
      "CREATE TABLE `settings` (\n\t`key` text PRIMARY KEY NOT NULL,\n\t`value` text NOT NULL,\n\t`updated_at` integer NOT NULL\n);",
      "CREATE TABLE `settlements` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`title` text,\n\t`subject` text,\n\t`by` text NOT NULL,\n\t`items` text NOT NULL,\n\t`summary` text,\n\t`covers_up_to` integer NOT NULL,\n\t`settled_at` integer NOT NULL,\n\t`origin` text,\n\t`origin_id` text,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `settlements_session` ON `settlements` (`session_id`);",
      "CREATE UNIQUE INDEX `settlements_origin` ON `settlements` (`origin`,`origin_id`);",
      "CREATE TABLE `subjects` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`pack_version` text NOT NULL,\n\t`target_score` real,\n\t`ord` integer DEFAULT 0 NOT NULL\n);",
      "CREATE TABLE `vocab` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`word` text NOT NULL,\n\t`phonetic` text,\n\t`pos` text,\n\t`meaning` text,\n\t`other_meanings` text,\n\t`collocations` text,\n\t`contexts` text,\n\t`state` text NOT NULL,\n\t`due` integer,\n\t`stability` real,\n\t`fsrs_difficulty` real,\n\t`reps` integer DEFAULT 0 NOT NULL,\n\t`lapses` integer DEFAULT 0 NOT NULL,\n\t`last_review` integer,\n\t`last_rating` integer,\n\t`pushed_to_momo_at` integer,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`origin` text,\n\t`origin_id` text\n);",
      "CREATE UNIQUE INDEX `vocab_word` ON `vocab` (`word`);",
      "CREATE TABLE `widgets` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`message_id` text NOT NULL,\n\t`kind` text NOT NULL,\n\t`question_id` text,\n\t`payload` text NOT NULL,\n\t`state` text,\n\t`status` text NOT NULL,\n\t`event_id` text,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`answered_at` integer,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,\n\tFOREIGN KEY (`event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE INDEX `widgets_session` ON `widgets` (`session_id`,`status`);"
    ]
  },
  {
    "tag": "0001_notes_fts",
    "statements": [
      "-- 笔记全文检索。Drizzle 不支持虚拟表，这里手写。\n-- trigram 分词器能直接搜中文子串（不需要分词），代价是索引大一些、查询至少 3 个字符。\nCREATE VIRTUAL TABLE `notes_fts` USING fts5(\n  `path` UNINDEXED,\n  `title`,\n  `body`,\n  tokenize = 'trigram'\n);"
    ]
  },
  {
    "tag": "0002_m2_import_fields",
    "statements": [
      "ALTER TABLE `answer_events` ADD `source_label` text;",
      "ALTER TABLE `answer_events` ADD `point_ids` text;",
      "ALTER TABLE `mistakes` ADD `topic` text;",
      "ALTER TABLE `mistakes` ADD `source` text;",
      "ALTER TABLE `practice_sets` ADD `result` text;",
      "ALTER TABLE `questions` ADD `points_empty` integer DEFAULT false NOT NULL;",
      "ALTER TABLE `settlements` ADD `version` integer DEFAULT 2 NOT NULL;"
    ]
  },
  {
    "tag": "0003_question_labels",
    "statements": [
      "CREATE TABLE `question_labels` (\n\t`question_id` text NOT NULL,\n\t`part` text NOT NULL,\n\t`ord` integer DEFAULT 0 NOT NULL,\n\t`tested` text NOT NULL,\n\t`methods` text NOT NULL,\n\t`pattern` text,\n\t`pattern_id` text,\n\t`evidence` text,\n\t`status` text NOT NULL,\n\t`reason` text,\n\t`version` integer NOT NULL,\n\t`model` text,\n\t`at` integer NOT NULL,\n\tPRIMARY KEY(`question_id`, `part`),\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `question_labels_pattern` ON `question_labels` (`pattern_id`);"
    ]
  },
  {
    "tag": "0004_adapted_from",
    "statements": [
      "ALTER TABLE `questions` ADD `adapted_from` text;"
    ]
  },
  {
    "tag": "0005_imported_grading_reports",
    "statements": [
      "CREATE TABLE `imported_grading_reports` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text,\n\t`title` text NOT NULL,\n\t`subject` text NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\t`items` text NOT NULL,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null\n);"
    ]
  },
  {
    "tag": "0006_mistake_redo_variant",
    "statements": [
      "ALTER TABLE `mistakes` ADD `redo_variant` text;"
    ]
  },
  {
    "tag": "0007_model_usage_details",
    "statements": [
      "ALTER TABLE `model_usage` ADD `purpose` text DEFAULT 'unknown' NOT NULL;",
      "ALTER TABLE `model_usage` ADD `cache_write_tokens` integer;",
      "ALTER TABLE `model_usage` ADD `context_tokens` integer;",
      "ALTER TABLE `model_usage` ADD `context_window` integer;",
      "ALTER TABLE `model_usage` ADD `breakdown` text;",
      "ALTER TABLE `model_usage` ADD `ms` integer;",
      "ALTER TABLE `model_usage` ADD `stop_reason` text;",
      "ALTER TABLE `model_usage` ADD `ok` integer;",
      "CREATE INDEX `model_usage_session_at` ON `model_usage` (`session_id`,`at`);"
    ]
  },
  {
    "tag": "0008_model_reasoning_tokens",
    "statements": [
      "ALTER TABLE `model_usage` ADD `reasoning_tokens` integer;"
    ]
  },
  {
    "tag": "0009_ipad_devices",
    "statements": [
      "CREATE TABLE `ipad_devices` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`name` text NOT NULL,\n\t`token_hash` text NOT NULL,\n\t`paired_at` integer NOT NULL,\n\t`last_seen_at` integer NOT NULL\n);",
      "CREATE UNIQUE INDEX `ipad_devices_token_hash_idx` ON `ipad_devices` (`token_hash`);"
    ]
  },
  {
    "tag": "0010_notes_vault",
    "statements": [
      "ALTER TABLE `notes` ADD `ctime` real;",
      "ALTER TABLE `notes` ADD `vault` text;",
      "-- 旧索引可以重建，为新索引建立 notes.rowid 与 notes_fts.rowid 的对应。\nDELETE FROM notes_fts;",
      "DELETE FROM notes;"
    ]
  },
  {
    "tag": "0011_study_setup",
    "statements": [
      "ALTER TABLE `sessions` ADD `setup` text;"
    ]
  },
  {
    "tag": "0012_session_marks",
    "statements": [
      "CREATE TABLE `session_marks` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`message_id` text NOT NULL,\n\t`kind` text NOT NULL,\n\t`quote` text NOT NULL,\n\t`occurrence` integer NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,\n\tFOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `session_marks_session` ON `session_marks` (`session_id`);"
    ]
  },
  {
    "tag": "0013_question_solutions",
    "statements": [
      "CREATE TABLE `question_solutions` (\n\t`question_id` text PRIMARY KEY NOT NULL,\n\t`content` text NOT NULL,\n\t`basis` text NOT NULL,\n\t`prompt_version` integer NOT NULL,\n\t`model` text NOT NULL,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\tFOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade\n);"
    ]
  },
  {
    "tag": "0014_study_time",
    "statements": [
      "CREATE TABLE `study_time` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`session_id` text NOT NULL,\n\t`started_at` integer NOT NULL,\n\t`ended_at` integer NOT NULL,\n\t`seconds` integer NOT NULL,\n\t`phase` text,\n\t`node_id` text,\n\tFOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade\n);",
      "CREATE INDEX `study_time_started` ON `study_time` (`started_at`);",
      "CREATE INDEX `study_time_session` ON `study_time` (`session_id`);",
      "ALTER TABLE `session_marks` ADD `point_ids` text;",
      "ALTER TABLE `sessions` ADD `timer` text;"
    ]
  },
  {
    "tag": "0015_weekly",
    "statements": [
      "CREATE TABLE `momo_days` (\n\t`date` text PRIMARY KEY NOT NULL,\n\t`finished` integer NOT NULL,\n\t`total` integer NOT NULL,\n\t`seconds` integer NOT NULL\n);",
      "CREATE TABLE `study_logs` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`subject` text NOT NULL,\n\t`label` text NOT NULL,\n\t`point` text,\n\t`started_at` integer NOT NULL,\n\t`ended_at` integer,\n\t`seconds` integer DEFAULT 0 NOT NULL,\n\t`status` text NOT NULL,\n\t`set_id` text,\n\tFOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE UNIQUE INDEX `study_logs_running` ON `study_logs` (`status`) WHERE \"study_logs\".\"status\" = 'running';",
      "CREATE UNIQUE INDEX `study_logs_set` ON `study_logs` (`set_id`);",
      "CREATE TABLE `weekly_reviews` (\n\t`week_start` text PRIMARY KEY NOT NULL,\n\t`set_id` text NOT NULL,\n\t`words` text,\n\t`applied` text,\n\t`applied_at` integer,\n\t`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,\n\tFOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action\n);",
      "CREATE UNIQUE INDEX `weekly_reviews_set_id_unique` ON `weekly_reviews` (`set_id`);"
    ]
  }
];
