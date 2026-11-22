CREATE TABLE `ability` (
	`point_id` text PRIMARY KEY NOT NULL,
	`theta` real NOT NULL,
	`v` real NOT NULL,
	`events` integer NOT NULL,
	`last_event_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `activity` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`subject` text NOT NULL,
	`minutes` integer NOT NULL,
	`kind` text NOT NULL,
	`origin` text,
	`origin_id` text
);
--> statement-breakpoint
CREATE INDEX `activity_at` ON `activity` (`at`);--> statement-breakpoint
CREATE TABLE `answer_events` (
	`id` text PRIMARY KEY NOT NULL,
	`question_id` text NOT NULL,
	`at` integer NOT NULL,
	`result` text NOT NULL,
	`score` real,
	`max_score` real,
	`answer_text` text,
	`answer_choice` text,
	`ink_id` text,
	`photo_path` text,
	`feedback` text,
	`context` text NOT NULL,
	`set_id` text,
	`session_id` text,
	`message_id` text,
	`mistake_id` text,
	`duration_ms` integer,
	`difficulty` integer,
	`note` text,
	`origin` text,
	`origin_id` text,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ink_id`) REFERENCES `ink`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `answer_events_q` ON `answer_events` (`question_id`,`at`);--> statement-breakpoint
CREATE INDEX `answer_events_at` ON `answer_events` (`at`);--> statement-breakpoint
CREATE INDEX `answer_events_session` ON `answer_events` (`session_id`);--> statement-breakpoint
CREATE INDEX `answer_events_set` ON `answer_events` (`set_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `answer_events_origin` ON `answer_events` (`origin`,`origin_id`);--> statement-breakpoint
CREATE TABLE `coverage` (
	`id` text PRIMARY KEY NOT NULL,
	`point_id` text NOT NULL,
	`status` text NOT NULL,
	`question` text,
	`session_id` text,
	`at` integer NOT NULL,
	`origin` text,
	`origin_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `coverage_point` ON `coverage` (`point_id`,`at`);--> statement-breakpoint
CREATE TABLE `daily_done` (
	`date` text NOT NULL,
	`task_key` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`date`, `task_key`)
);
--> statement-breakpoint
CREATE TABLE `import_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`path` text NOT NULL,
	`counts` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `ink` (
	`id` text PRIMARY KEY NOT NULL,
	`strokes` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`image_path` text,
	`device` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`done` integer DEFAULT 0 NOT NULL,
	`total` integer,
	`payload` text,
	`cursor` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `jobs_status` ON `jobs` (`status`);--> statement-breakpoint
CREATE TABLE `materials` (
	`id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`key` text NOT NULL,
	`paper` text,
	`year` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`directions` text,
	`translation` text,
	`vocab` text,
	`origin` text,
	`origin_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `materials_key` ON `materials` (`subject`,`key`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`parts` text NOT NULL,
	`phase` text,
	`model` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_seq` ON `messages` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `mistake_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`mistake_id` text NOT NULL,
	`event_id` text,
	`rating` integer NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`mistake_id`) REFERENCES `mistakes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `mistake_reviews_m` ON `mistake_reviews` (`mistake_id`,`at`);--> statement-breakpoint
CREATE TABLE `mistakes` (
	`id` text PRIMARY KEY NOT NULL,
	`question_id` text NOT NULL,
	`first_event_id` text,
	`learner_answer` text,
	`error_type` text,
	`diagnosis` text,
	`state` text NOT NULL,
	`due` integer NOT NULL,
	`stability` real NOT NULL,
	`fsrs_difficulty` real NOT NULL,
	`reps` integer DEFAULT 0 NOT NULL,
	`lapses` integer DEFAULT 0 NOT NULL,
	`last_review` integer,
	`last_rating` integer,
	`archived` integer DEFAULT false NOT NULL,
	`stem_checked` integer DEFAULT false NOT NULL,
	`options_checked` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`origin` text,
	`origin_id` text,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`first_event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mistakes_question` ON `mistakes` (`question_id`);--> statement-breakpoint
CREATE INDEX `mistakes_due` ON `mistakes` (`archived`,`due`);--> statement-breakpoint
CREATE UNIQUE INDEX `mistakes_origin` ON `mistakes` (`origin`,`origin_id`);--> statement-breakpoint
CREATE TABLE `model_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`slot` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`cached_tokens` integer,
	`session_id` text,
	`job_id` text
);
--> statement-breakpoint
CREATE INDEX `model_usage_at` ON `model_usage` (`at`);--> statement-breakpoint
CREATE TABLE `momo_words` (
	`spelling` text PRIMARY KEY NOT NULL,
	`first_study` integer,
	`last_study` integer,
	`next_study` integer,
	`last_response` text,
	`study_count` integer NOT NULL,
	`sticky` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `note_exports` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text,
	`target_path` text NOT NULL,
	`content` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`written_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `notes` (
	`path` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`mtime` integer NOT NULL,
	`size` integer NOT NULL,
	`hash` text NOT NULL,
	`links` text,
	`indexed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `plan_edges` (
	`plan_id` text NOT NULL,
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	PRIMARY KEY(`plan_id`, `from_id`, `to_id`),
	FOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `plan_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`plan_id` text NOT NULL,
	`label` text NOT NULL,
	`detail` text,
	`point_ids` text,
	`status` text NOT NULL,
	`ord` integer NOT NULL,
	`message_id` text,
	`done_at` integer,
	FOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `plan_nodes_plan` ON `plan_nodes` (`plan_id`,`ord`);--> statement-breakpoint
CREATE TABLE `plans` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`title` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `practice_set_items` (
	`set_id` text NOT NULL,
	`ord` integer NOT NULL,
	`question_id` text NOT NULL,
	PRIMARY KEY(`set_id`, `ord`),
	FOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `practice_sets` (
	`id` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`subject` text NOT NULL,
	`paper` text,
	`title` text NOT NULL,
	`rule` text,
	`minutes` integer,
	`ink_id` text,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`submitted_at` integer,
	`origin` text,
	`origin_id` text
);
--> statement-breakpoint
CREATE TABLE `question_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`question_id` text NOT NULL,
	`kind` text NOT NULL,
	`path` text NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	`width` integer,
	`height` integer,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `question_assets_q` ON `question_assets` (`question_id`);--> statement-breakpoint
CREATE TABLE `question_difficulty` (
	`question_id` text PRIMARY KEY NOT NULL,
	`level` integer NOT NULL,
	`standard` integer NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `question_points` (
	`question_id` text NOT NULL,
	`point_id` text NOT NULL,
	`relation` text NOT NULL,
	`at` integer NOT NULL,
	`by` text NOT NULL,
	PRIMARY KEY(`question_id`, `point_id`, `relation`),
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `question_points_point` ON `question_points` (`point_id`);--> statement-breakpoint
CREATE TABLE `question_tags` (
	`question_id` text NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`question_id`, `kind`, `value`),
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `question_tags_value` ON `question_tags` (`kind`,`value`);--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`source` text NOT NULL,
	`paper` text,
	`year` integer,
	`number` text,
	`part` text,
	`book` text,
	`type` text NOT NULL,
	`stem` text NOT NULL,
	`options` text,
	`answer` text,
	`analysis` text,
	`answer_source` text,
	`analysis_source` text,
	`score` real,
	`material_id` text,
	`material_ord` integer,
	`has_figure` integer DEFAULT false NOT NULL,
	`figure_missing` integer DEFAULT false NOT NULL,
	`topics` text,
	`session_id` text,
	`pack_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer,
	`origin` text,
	`origin_id` text,
	FOREIGN KEY (`material_id`) REFERENCES `materials`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `questions_subject_source` ON `questions` (`subject`,`source`);--> statement-breakpoint
CREATE INDEX `questions_paper` ON `questions` (`paper`,`number`);--> statement-breakpoint
CREATE INDEX `questions_material` ON `questions` (`material_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `questions_origin` ON `questions` (`origin`,`origin_id`);--> statement-breakpoint
CREATE TABLE `score_snapshots` (
	`date` text NOT NULL,
	`scope` text NOT NULL,
	`value` real NOT NULL,
	`low` real,
	`high` real,
	PRIMARY KEY(`date`, `scope`)
);
--> statement-breakpoint
CREATE TABLE `session_phases` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`phase` text NOT NULL,
	`message_id` text,
	`reason` text,
	`at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_phases_s` ON `session_phases` (`session_id`,`at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`subject` text,
	`phase` text,
	`parent_id` text,
	`branch_from_message_id` text,
	`branch_quote` text,
	`merged_at` integer,
	`summary` text,
	`summary_up_to` integer,
	`archived_from` text,
	`pinned` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	`last_settled_at` integer,
	`origin` text,
	`origin_id` text
);
--> statement-breakpoint
CREATE INDEX `sessions_updated` ON `sessions` (`updated_at`);--> statement-breakpoint
CREATE INDEX `sessions_parent` ON `sessions` (`parent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_origin` ON `sessions` (`origin`,`origin_id`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `settlements` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`title` text,
	`subject` text,
	`by` text NOT NULL,
	`items` text NOT NULL,
	`summary` text,
	`covers_up_to` integer NOT NULL,
	`settled_at` integer NOT NULL,
	`origin` text,
	`origin_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `settlements_session` ON `settlements` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `settlements_origin` ON `settlements` (`origin`,`origin_id`);--> statement-breakpoint
CREATE TABLE `subjects` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_version` text NOT NULL,
	`target_score` real,
	`ord` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vocab` (
	`id` text PRIMARY KEY NOT NULL,
	`word` text NOT NULL,
	`phonetic` text,
	`pos` text,
	`meaning` text,
	`other_meanings` text,
	`collocations` text,
	`contexts` text,
	`state` text NOT NULL,
	`due` integer,
	`stability` real,
	`fsrs_difficulty` real,
	`reps` integer DEFAULT 0 NOT NULL,
	`lapses` integer DEFAULT 0 NOT NULL,
	`last_review` integer,
	`last_rating` integer,
	`pushed_to_momo_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`origin` text,
	`origin_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vocab_word` ON `vocab` (`word`);--> statement-breakpoint
CREATE TABLE `widgets` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`kind` text NOT NULL,
	`question_id` text,
	`payload` text NOT NULL,
	`state` text,
	`status` text NOT NULL,
	`event_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`answered_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`event_id`) REFERENCES `answer_events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `widgets_session` ON `widgets` (`session_id`,`status`);