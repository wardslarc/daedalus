ALTER TABLE `gate_findings` ADD `sectest_finding_id` integer REFERENCES sectest_findings(id);--> statement-breakpoint
ALTER TABLE `sectest_findings` ADD `retested_by_provider` text;--> statement-breakpoint
ALTER TABLE `sectest_findings` ADD `retest_notes` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_security_tests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`sha256` text NOT NULL,
	`command` text NOT NULL,
	`kind` text DEFAULT 'command' NOT NULL,
	`proof` text,
	`sectest_finding_id` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sectest_finding_id`) REFERENCES `sectest_findings`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "security_tests_kind_check" CHECK("__new_security_tests"."kind" in ('command', 'proof'))
);
--> statement-breakpoint
INSERT INTO `__new_security_tests`("id", "project_id", "name", "path", "sha256", "command", "kind", "proof", "sectest_finding_id", "created_at") SELECT "id", "project_id", "name", "path", "sha256", "command", 'command', NULL, NULL, "created_at" FROM `security_tests`;--> statement-breakpoint
DROP TABLE `security_tests`;--> statement-breakpoint
ALTER TABLE `__new_security_tests` RENAME TO `security_tests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;