-- A search reads one page of matches in date order. A document's rowid starts
-- with the second its message was sent in, so FTS5 returns matches in that order
-- without a sort. The prefix index makes a term of up to three characters one
-- lookup, and the indexed ids keep a search inside its folders. It is the same
-- table as in reader's search migration set.
--
-- The old index is renamed, because dropping a full one reads all of it from
-- disk, and Cloudflare resets an object that migrates for 30 seconds. The alarm in
-- src/mail/search-fill.ts drops it and fills the new one from the stored mail.
ALTER TABLE thread_message_fts RENAME TO replaced_thread_message_fts;
--> statement-breakpoint
CREATE VIRTUAL TABLE thread_message_fts USING fts5(
	thread_message_id,
	account_config_id,
	mailbox_id,
	sent_date UNINDEXED,
	list_id UNINDEXED,
	subject,
	sender,
	body,
	tokenize='unicode61 remove_diacritics 2',
	prefix='1 2 3'
);
