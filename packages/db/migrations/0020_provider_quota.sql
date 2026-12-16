CREATE TABLE `provider_quota` (
	`provider_name` text PRIMARY KEY NOT NULL,
	`claude_five_hour_util` real,
	`claude_five_hour_resets_at` integer,
	`claude_five_hour_status` text,
	`claude_seven_day_util` real,
	`claude_seven_day_resets_at` integer,
	`claude_seven_day_status` text,
	`claude_overage_status` text,
	`claude_read_at` text,
	`claude_weekly_cap_pct` integer,
	`ag_manual_pct` integer,
	`ag_used_up` integer DEFAULT false NOT NULL,
	`ag_updated_at` text,
	`last_warned_key` text,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
