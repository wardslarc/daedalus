CREATE TABLE `approved_mocks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`release_version` text NOT NULL,
	`html` text NOT NULL,
	`sha256` text NOT NULL,
	`source` text NOT NULL,
	`confirmed_by` text,
	`confirmed_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "approved_mocks_source_check" CHECK("approved_mocks"."source" in ('start-milestone', 'owner-confirmed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approved_mocks_project_id_release_version_unique` ON `approved_mocks` (`project_id`,`release_version`);--> statement-breakpoint
CREATE TABLE `visual_references` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`screen_name` text NOT NULL,
	`png_sha256` text NOT NULL,
	`path` text NOT NULL,
	`source` text NOT NULL,
	`release_version` text NOT NULL,
	`mock_sha256` text NOT NULL,
	`decided_by` text,
	`decided_at` text,
	`note` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "visual_references_source_check" CHECK("visual_references"."source" in ('mock', 'accepted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `visual_references_project_id_screen_name_unique` ON `visual_references` (`project_id`,`screen_name`);--> statement-breakpoint
CREATE TABLE `visual_results` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`project_id` integer NOT NULL,
	`screen_name` text NOT NULL,
	`app_path` text NOT NULL,
	`status` text NOT NULL,
	`diff_ratio` real,
	`reference_path` text,
	`current_path` text,
	`diff_path` text,
	`current_sha256` text,
	`error` text,
	`decision` text,
	`decision_note` text,
	`decided_by` text,
	`decided_at` text,
	`fix_task_id` integer,
	`finding_id` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `visual_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`fix_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`finding_id`) REFERENCES `gate_findings`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "visual_results_status_check" CHECK("visual_results"."status" in ('same', 'different', 'error')),
	CONSTRAINT "visual_results_decision_check" CHECK("visual_results"."decision" is null or "visual_results"."decision" in ('accepted', 'rejected'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `visual_results_run_id_screen_name_unique` ON `visual_results` (`run_id`,`screen_name`);--> statement-breakpoint
CREATE TABLE `visual_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`session_id` text,
	`release_version` text NOT NULL,
	`head_sha` text NOT NULL,
	`mock_sha256` text NOT NULL,
	`screen_source` text DEFAULT 'none' NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`started_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `uat_sessions`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "visual_runs_status_check" CHECK("visual_runs"."status" in ('running', 'done', 'error')),
	CONSTRAINT "visual_runs_screen_source_check" CHECK("visual_runs"."screen_source" in ('markers', 'list', 'none'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `visual_runs_running_project_unique` ON `visual_runs` (`project_id`) WHERE "visual_runs"."status" = 'running';--> statement-breakpoint
CREATE TABLE `visual_screen_lists` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`release_version` text NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	`app_path` text NOT NULL,
	`mock_anchor` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `visual_screen_lists_project_release_name_unique` ON `visual_screen_lists` (`project_id`,`release_version`,`name`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_gate_findings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`release_version` text NOT NULL,
	`check` text NOT NULL,
	`fingerprint` text NOT NULL,
	`severity` text NOT NULL,
	`title` text NOT NULL,
	`detail` text,
	`location` text,
	`blocking` integer NOT NULL,
	`state` text DEFAULT 'open' NOT NULL,
	`outcome` text,
	`reason` text,
	`fix_task_id` integer,
	`decided_at` text,
	`first_seen_run_id` integer,
	`last_seen_run_id` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`fix_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`first_seen_run_id`) REFERENCES `gate_runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`last_seen_run_id`) REFERENCES `gate_runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "gate_findings_check_check" CHECK("__new_gate_findings"."check" in ('secrets', 'dependencies', 'security-tests', 'uat', 'visual')),
	CONSTRAINT "gate_findings_severity_check" CHECK("__new_gate_findings"."severity" in ('critical', 'high', 'moderate', 'low')),
	CONSTRAINT "gate_findings_state_check" CHECK("__new_gate_findings"."state" in ('open', 'resolved')),
	CONSTRAINT "gate_findings_outcome_check" CHECK("__new_gate_findings"."outcome" is null or "__new_gate_findings"."outcome" in ('fix-task', 'accept', 'defer', 'change-request'))
);
--> statement-breakpoint
INSERT INTO `__new_gate_findings`("id", "project_id", "release_version", "check", "fingerprint", "severity", "title", "detail", "location", "blocking", "state", "outcome", "reason", "fix_task_id", "decided_at", "first_seen_run_id", "last_seen_run_id", "created_at") SELECT "id", "project_id", "release_version", "check", "fingerprint", "severity", "title", "detail", "location", "blocking", "state", "outcome", "reason", "fix_task_id", "decided_at", "first_seen_run_id", "last_seen_run_id", "created_at" FROM `gate_findings`;--> statement-breakpoint
DROP TABLE `gate_findings`;--> statement-breakpoint
ALTER TABLE `__new_gate_findings` RENAME TO `gate_findings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `gate_findings_project_id_release_version_fingerprint_unique` ON `gate_findings` (`project_id`,`release_version`,`fingerprint`);--> statement-breakpoint
ALTER TABLE `shaping_state` ADD `mock_approved_sha256` text;