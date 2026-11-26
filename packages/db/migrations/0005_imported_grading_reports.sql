CREATE TABLE `imported_grading_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text,
	`title` text NOT NULL,
	`subject` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`items` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
