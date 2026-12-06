-- The checks of the file that added them, validated in a file of their own so the scan holds only a share update
-- exclusive lock.
ALTER TABLE app.notifications VALIDATE CONSTRAINT notifications_kind_check;
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
