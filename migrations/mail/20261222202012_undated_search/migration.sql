-- The older worker erases a queued delete without checking whose mail it is, so
-- every waiting delete goes back to its folder and shows there as not deleted.
UPDATE mailbox SET cursor_state = 'cursor_invalid' WHERE mailbox_id IN (
	SELECT mailbox_id FROM message
	WHERE status = 'deleting' AND message_id NOT IN (SELECT message_id FROM thread_message)
);
--> statement-breakpoint
UPDATE thread_message SET is_deleted = 0 WHERE message_id IN (
	SELECT message_id FROM message WHERE status = 'deleting'
);
--> statement-breakpoint
UPDATE message SET status = 'active', sync_status = 'abandoned', abandoned_mutation = 'delete'
WHERE status = 'deleting';
--> statement-breakpoint
DROP TABLE IF EXISTS replaced_thread_message_fts;
--> statement-breakpoint
ALTER TABLE thread_message_fts RENAME TO replaced_thread_message_fts;
--> statement-breakpoint
CREATE VIRTUAL TABLE thread_message_fts USING fts5(
	thread_message_id UNINDEXED,
	account_config_id UNINDEXED,
	mailbox_id UNINDEXED,
	sent_date UNINDEXED,
	list_id UNINDEXED,
	subject,
	sender,
	body,
	tokenize='unicode61 remove_diacritics 2'
);
