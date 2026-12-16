PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` integer NOT NULL,
	`provider_id` integer,
	`role` text NOT NULL,
	`start` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`end` text,
	`exit_status` integer,
	`log_path` text,
	`usage_estimate` text,
	`check_exit_code` integer,
	`check_output` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`provider_id`) REFERENCES `providers`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "runs_role_check" CHECK("__new_runs"."role" in ('implement', 'review', 'chat'))
);
--> statement-breakpoint
INSERT INTO `__new_runs`("id", "task_id", "provider_id", "role", "start", "end", "exit_status", "log_path", "usage_estimate", "check_exit_code", "check_output", "created_at") SELECT "id", "task_id", "provider_id", "role", "start", "end", "exit_status", "log_path", "usage_estimate", "check_exit_code", "check_output", "created_at" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;