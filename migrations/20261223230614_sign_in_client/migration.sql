CREATE TABLE `sign_in_client` (
	`provider` text PRIMARY KEY,
	`client_id` text NOT NULL,
	`client_secret_sealed` blob NOT NULL,
	`iv` blob NOT NULL,
	`key_version` integer NOT NULL,
	`services` text NOT NULL,
	`version` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text NOT NULL
);
