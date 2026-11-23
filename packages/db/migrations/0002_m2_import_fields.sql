ALTER TABLE `answer_events` ADD `source_label` text;--> statement-breakpoint
ALTER TABLE `answer_events` ADD `point_ids` text;--> statement-breakpoint
ALTER TABLE `mistakes` ADD `topic` text;--> statement-breakpoint
ALTER TABLE `mistakes` ADD `source` text;--> statement-breakpoint
ALTER TABLE `practice_sets` ADD `result` text;--> statement-breakpoint
ALTER TABLE `questions` ADD `points_empty` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `settlements` ADD `version` integer DEFAULT 2 NOT NULL;