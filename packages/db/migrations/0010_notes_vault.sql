ALTER TABLE `notes` ADD `ctime` real;--> statement-breakpoint
ALTER TABLE `notes` ADD `vault` text;--> statement-breakpoint
-- 旧索引可以重建，为新索引建立 notes.rowid 与 notes_fts.rowid 的对应。
DELETE FROM notes_fts;--> statement-breakpoint
DELETE FROM notes;
