CREATE TABLE `sectest_exchanges` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`request_headers` text,
	`request_body` text,
	`status` integer,
	`response_headers` text,
	`response_body` text,
	`refused_reason` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `sectest_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sectest_exchanges_run_id_seq_unique` ON `sectest_exchanges` (`run_id`,`seq`);--> statement-breakpoint
CREATE TABLE `sectest_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`release_version` text NOT NULL,
	`head_sha` text NOT NULL,
	`status` text NOT NULL,
	`instance_port` integer,
	`proxy_port` integer,
	`budgets` text NOT NULL,
	`requests_count` integer DEFAULT 0 NOT NULL,
	`bytes_count` integer DEFAULT 0 NOT NULL,
	`error` text,
	`started_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`ended_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sectest_runs_status_check" CHECK("sectest_runs"."status" in ('starting', 'running', 'done', 'stopped', 'error'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sectest_runs_active_project_unique` ON `sectest_runs` (`project_id`) WHERE "sectest_runs"."status" in ('starting', 'running');