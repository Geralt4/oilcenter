CREATE TABLE `withdrawal_mails` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`withdrawal_id` integer NOT NULL,
	`kind` text NOT NULL,
	`to_email` text,
	`created_at` integer NOT NULL,
	`claimed_at` integer,
	`sent_at` integer,
	`next_attempt_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`given_up_at` integer,
	FOREIGN KEY (`withdrawal_id`) REFERENCES `withdrawals`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `withdrawal_mails_pending_idx` ON `withdrawal_mails` (`sent_at`,`given_up_at`);--> statement-breakpoint
CREATE INDEX `withdrawal_mails_withdrawal_idx` ON `withdrawal_mails` (`withdrawal_id`);--> statement-breakpoint
CREATE TABLE `withdrawals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`reference` text NOT NULL,
	`submission_key` text NOT NULL,
	`order_id` integer,
	`verification` text NOT NULL,
	`full_name` text NOT NULL,
	`email` text NOT NULL,
	`order_number_given` text,
	`purchase_description` text,
	`note` text,
	`source` text NOT NULL,
	`submitted_at` integer NOT NULL,
	`outcome` text,
	`resolution_note` text,
	`resolved_by` text,
	`resolved_at` integer,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_reference_uq` ON `withdrawals` (`reference`);--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_submission_key_uq` ON `withdrawals` (`submission_key`);--> statement-breakpoint
CREATE INDEX `withdrawals_order_idx` ON `withdrawals` (`order_id`);--> statement-breakpoint
CREATE INDEX `withdrawals_open_idx` ON `withdrawals` (`resolved_at`);--> statement-breakpoint
ALTER TABLE `orders` ADD `received_at` integer;--> statement-breakpoint
ALTER TABLE `orders` ADD `withdrawal_hold` integer DEFAULT false NOT NULL;