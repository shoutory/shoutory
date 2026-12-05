-- The checks of the review pages, validated in a file of their own so the scan holds only a share lock.

-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the table, in the same transaction
ALTER TABLE app.workspaces VALIDATE CONSTRAINT workspaces_portal_default_locale_check;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
