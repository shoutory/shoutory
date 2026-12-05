-- shoutory:no-transaction
-- One notification per person for each outbox row, so a replayed row writes nothing twice. Built without blocking writes.
CREATE UNIQUE INDEX CONCURRENTLY notifications_outbox_key ON app.notifications (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL;
