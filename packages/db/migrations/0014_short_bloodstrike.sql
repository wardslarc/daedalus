CREATE TABLE `releases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`version` text NOT NULL,
	`milestone_code` text,
	`status` text NOT NULL,
	`accepted_at` text NOT NULL,
	`accepted_head_sha` text NOT NULL,
	`merge_sha` text,
	`tag_name` text,
	`push_target_url` text,
	`remote_output` text,
	`merge_request_url` text,
	`error` text,
	`shipped_at` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "releases_status_check" CHECK("releases"."status" in ('accepted', 'shipping', 'shipped', 'push-failed', 'handed-off'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `releases_shipping_project_unique` ON `releases` (`project_id`) WHERE "releases"."status" = 'shipping';--> statement-breakpoint
CREATE UNIQUE INDEX `releases_project_id_version_unique` ON `releases` (`project_id`,`version`);