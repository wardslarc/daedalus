ALTER TABLE `gate_findings` ADD `needs_manual_retest` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sectest_findings` ADD `proof_replayable` integer DEFAULT false NOT NULL;