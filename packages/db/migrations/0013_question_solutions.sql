CREATE TABLE `question_solutions` (
	`question_id` text PRIMARY KEY NOT NULL,
	`content` text NOT NULL,
	`basis` text NOT NULL,
	`prompt_version` integer NOT NULL,
	`model` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
