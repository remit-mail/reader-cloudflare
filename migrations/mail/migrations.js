import m0000 from "./20261024144301_mail_db/migration.sql";
import m0001 from "./20261024192105_outbox/migration.sql";
import m0002 from "./20261024211605_sync_skip/migration.sql";
import m0003 from "./20261025111257_reader_mail/migration.sql";
import m0004 from "./20261025111315_drop_sync_skip/migration.sql";
import m0005 from "./20261025111317_thread_message_fts/migration.sql";
import m0006 from "./20261025201957_message_search_text/migration.sql";
import m0007 from "./20261025201958_unicode61_tokenizer/migration.sql";
import m0008 from "./20261029073238_message_by_body_storage_key/migration.sql";
import m0009 from "./20261029090302_drop_body_part_storage/migration.sql";
import m0010 from "./20261029091723_thread_message_deleted_means_expunge/migration.sql";
import m0011 from "./20261103182519_outbox_scheduling_part/migration.sql";
import m0012 from "./20261110212813_thread_message_tenant_indexes/migration.sql";
import m0013 from "./20261111043214_message_by_mailbox_internal_date/migration.sql";
import m0014 from "./20261113121752_classifier_scores_organize_rule/migration.sql";
import m0015 from "./20261113132356_label_mailbox/migration.sql";
import m0016 from "./20261113182918_organize_job_source_mailbox/migration.sql";
import m0017 from "./20261113202322_organize_job_sent_range/migration.sql";
import m0018 from "./20261113204957_spam_verdict_domain_registration/migration.sql";
import m0019 from "./20261113233000_spam_verdict_model_outcome/migration.sql";
import m0020 from "./20261113233100_drop_authenticity_verdict/migration.sql";
import m0021 from "./20261113233200_spam_cleared/migration.sql";
import m0022 from "./20261114123911_spam_verdict_decided_by/migration.sql";
import m0023 from "./20261115150000_rebuild_cursor_of_underindexed_folders/migration.sql";
import m0024 from "./20261115153343_organize_job_continuation/migration.sql";
import m0025 from "./20261121021322_mailbox_status_refused/migration.sql";
import m0026 from "./20261222091145_junk_rescue/migration.sql";
import m0027 from "./20261222095259_message_by_pending_placement/migration.sql";
import m0028 from "./20261222095309_reseed_applied_uid_cursor/migration.sql";
import m0029 from "./20261222192045_date_ordered_search/migration.sql";
import m0030 from "./20261222201500_thread_message_unread_by_mailbox/migration.sql";
import m0031 from "./20261222212445_message_content_hash/migration.sql";
import m0032 from "./20261223215211_outbox_queued_without_job/migration.sql";
import m0033 from "./20261223220227_outbox_missing_original/migration.sql";
import m0034 from "./20261224134521_outbox_draft_key/migration.sql";
import m0035 from "./20261226164705_envelope_address_by_address_id/migration.sql";
import m0036 from "./20261226195735_outbox_claimed_at/migration.sql";
import m0037 from "./20261226203757_outbox_may_have_arrived_at/migration.sql";
import m0038 from "./20261227014533_outbox_by_account_status/migration.sql";
import m0039 from "./20261227090032_read_every_folder_once/migration.sql";
import m0040 from "./20261228021224_mail_stands_where_the_server_has_it/migration.sql";
import m0041 from "./20261228072513_drop_what_nobody_uses/migration.sql";
import m0042 from "./20261228104557_end_changes_that_wait/migration.sql";
import m0043 from "./20261231092212_search_fill/migration.sql";

export default {
  migrations: {
    "20261024144301_mail_db": m0000,
    "20261024192105_outbox": m0001,
    "20261024211605_sync_skip": m0002,
    "20261025111257_reader_mail": m0003,
    "20261025111315_drop_sync_skip": m0004,
    "20261025111317_thread_message_fts": m0005,
    "20261025201957_message_search_text": m0006,
    "20261025201958_unicode61_tokenizer": m0007,
    "20261029073238_message_by_body_storage_key": m0008,
    "20261029090302_drop_body_part_storage": m0009,
    "20261029091723_thread_message_deleted_means_expunge": m0010,
    "20261103182519_outbox_scheduling_part": m0011,
    "20261110212813_thread_message_tenant_indexes": m0012,
    "20261111043214_message_by_mailbox_internal_date": m0013,
    "20261113121752_classifier_scores_organize_rule": m0014,
    "20261113132356_label_mailbox": m0015,
    "20261113182918_organize_job_source_mailbox": m0016,
    "20261113202322_organize_job_sent_range": m0017,
    "20261113204957_spam_verdict_domain_registration": m0018,
    "20261113233000_spam_verdict_model_outcome": m0019,
    "20261113233100_drop_authenticity_verdict": m0020,
    "20261113233200_spam_cleared": m0021,
    "20261114123911_spam_verdict_decided_by": m0022,
    "20261115150000_rebuild_cursor_of_underindexed_folders": m0023,
    "20261115153343_organize_job_continuation": m0024,
    "20261121021322_mailbox_status_refused": m0025,
    "20261222091145_junk_rescue": m0026,
    "20261222095259_message_by_pending_placement": m0027,
    "20261222095309_reseed_applied_uid_cursor": m0028,
    "20261222192045_date_ordered_search": m0029,
    "20261222201500_thread_message_unread_by_mailbox": m0030,
    "20261222212445_message_content_hash": m0031,
    "20261223215211_outbox_queued_without_job": m0032,
    "20261223220227_outbox_missing_original": m0033,
    "20261224134521_outbox_draft_key": m0034,
    "20261226164705_envelope_address_by_address_id": m0035,
    "20261226195735_outbox_claimed_at": m0036,
    "20261226203757_outbox_may_have_arrived_at": m0037,
    "20261227014533_outbox_by_account_status": m0038,
    "20261227090032_read_every_folder_once": m0039,
    "20261228021224_mail_stands_where_the_server_has_it": m0040,
    "20261228072513_drop_what_nobody_uses": m0041,
    "20261228104557_end_changes_that_wait": m0042,
    "20261231092212_search_fill": m0043,
  },
};
