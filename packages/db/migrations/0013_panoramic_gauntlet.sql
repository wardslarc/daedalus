CREATE TABLE `change_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`what` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`asked_by` text NOT NULL,
	`source` text NOT NULL,
	`release_version` text,
	`gate_finding_id` integer,
	`status` text DEFAULT 'new' NOT NULL,
	`decision` text,
	`reason` text,
	`decided_at` text,
	`client_approved_by` text,
	`client_approved_at` text,
	`impact` text,
	`impact_status` text DEFAULT 'none' NOT NULL,
	`impact_error` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`gate_finding_id`) REFERENCES `gate_findings`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "change_requests_source_check" CHECK("change_requests"."source" in ('chat', 'changes', 'uat', 'gate-finding')),
	CONSTRAINT "change_requests_status_check" CHECK("change_requests"."status" in ('new', 'next', 'rejected', 'accepted-current', 'applied')),
	CONSTRAINT "change_requests_decision_check" CHECK("change_requests"."decision" is null or "change_requests"."decision" in ('next', 'reject', 'into-current')),
	CONSTRAINT "change_requests_impact_status_check" CHECK("change_requests"."impact_status" in ('none', 'running', 'done', 'error'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `change_requests_running_impact_project_unique` ON `change_requests` (`project_id`) WHERE "change_requests"."impact_status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX `change_requests_project_id_number_unique` ON `change_requests` (`project_id`,`number`);--> statement-breakpoint
ALTER TABLE `tasks` ADD `change_request_id` integer REFERENCES change_requests(id);