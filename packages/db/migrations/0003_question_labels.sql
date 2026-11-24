CREATE TABLE `question_labels` (
	`question_id` text NOT NULL,
	`part` text NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	`tested` text NOT NULL,
	`methods` text NOT NULL,
	`pattern` text,
	`pattern_id` text,
	`evidence` text,
	`status` text NOT NULL,
	`reason` text,
	`version` integer NOT NULL,
	`model` text,
	`at` integer NOT NULL,
	PRIMARY KEY(`question_id`, `part`),
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `question_labels_pattern` ON `question_labels` (`pattern_id`);