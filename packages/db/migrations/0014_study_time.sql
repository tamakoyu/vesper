CREATE TABLE `study_time` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	`seconds` integer NOT NULL,
	`phase` text,
	`node_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `study_time_started` ON `study_time` (`started_at`);--> statement-breakpoint
CREATE INDEX `study_time_session` ON `study_time` (`session_id`);--> statement-breakpoint
ALTER TABLE `session_marks` ADD `point_ids` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `timer` text;