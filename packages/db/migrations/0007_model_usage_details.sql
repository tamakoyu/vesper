ALTER TABLE `model_usage` ADD `purpose` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `cache_write_tokens` integer;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `context_tokens` integer;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `context_window` integer;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `breakdown` text;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `ms` integer;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `stop_reason` text;--> statement-breakpoint
ALTER TABLE `model_usage` ADD `ok` integer;--> statement-breakpoint
CREATE INDEX `model_usage_session_at` ON `model_usage` (`session_id`,`at`);