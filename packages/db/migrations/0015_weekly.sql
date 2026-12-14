CREATE TABLE `momo_days` (
	`date` text PRIMARY KEY NOT NULL,
	`finished` integer NOT NULL,
	`total` integer NOT NULL,
	`seconds` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `study_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`label` text NOT NULL,
	`point` text,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`seconds` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`set_id` text,
	FOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `study_logs_running` ON `study_logs` (`status`) WHERE "study_logs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX `study_logs_set` ON `study_logs` (`set_id`);--> statement-breakpoint
CREATE TABLE `weekly_reviews` (
	`week_start` text PRIMARY KEY NOT NULL,
	`set_id` text NOT NULL,
	`words` text,
	`applied` text,
	`applied_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`set_id`) REFERENCES `practice_sets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `weekly_reviews_set_id_unique` ON `weekly_reviews` (`set_id`);