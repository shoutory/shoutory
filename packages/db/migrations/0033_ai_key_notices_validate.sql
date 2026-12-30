-- the notice of a refused AI key checked against the rows that are already there

ALTER TABLE app.ai_key_notices VALIDATE CONSTRAINT ai_key_notices_workspace_fkey;
ALTER TABLE app.ai_key_notices VALIDATE CONSTRAINT ai_key_notices_credential_fkey;
ALTER TABLE app.notification_kind_groups VALIDATE CONSTRAINT notification_kind_groups_event_group_check;
ALTER TABLE app.notification_preferences VALIDATE CONSTRAINT notification_preferences_event_type_check;
ALTER TABLE app.notification_targets VALIDATE CONSTRAINT notification_targets_event_groups_check;
ALTER TABLE app.notifications VALIDATE CONSTRAINT notifications_kind_check;
