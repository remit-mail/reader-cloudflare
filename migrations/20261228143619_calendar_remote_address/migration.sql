ALTER TABLE `calendar` ADD `remote_address` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `calendar` SET `remote_address` = lower(`remote_calendar_id`) WHERE `source` = 'Connected';--> statement-breakpoint
CREATE TRIGGER `calendar_remote_address` AFTER INSERT ON `calendar` WHEN NEW.`source` = 'Connected' AND NEW.`remote_address` = ''
BEGIN
  UPDATE `calendar` SET `remote_address` = lower(NEW.`remote_calendar_id`) WHERE `calendar_id` = NEW.`calendar_id`;
END;
