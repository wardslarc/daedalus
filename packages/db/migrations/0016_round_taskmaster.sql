CREATE TABLE `sectest_findings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`project_id` integer NOT NULL,
	`release_version` text NOT NULL,
	`area` text NOT NULL,
	`severity` text NOT NULL,
	`title` text NOT NULL,
	`detail` text NOT NULL,
	`found_by_provider` text NOT NULL,
	`status` text NOT NULL,
	`proof` text NOT NULL,
	`replayed_at` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `sectest_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sectest_findings_severity_check" CHECK("sectest_findings"."severity" in ('critical', 'high', 'medium', 'low')),
	CONSTRAINT "sectest_findings_status_check" CHECK("sectest_findings"."status" in ('reproduced', 'confirmed', 'plausible'))
);
--> statement-breakpoint
ALTER TABLE `sectest_runs` ADD `providers` text;--> statement-breakpoint
ALTER TABLE `sectest_runs` ADD `planner_checklist` text;