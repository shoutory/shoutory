-- The checks of file 0125, validated in a file of their own so the scan holds only a share lock.

-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the table (kept 90 days), in the same transaction
ALTER TABLE app.notifications VALIDATE CONSTRAINT notifications_kind_check;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the table, in the same transaction
ALTER TABLE app.post_versions VALIDATE CONSTRAINT post_versions_kind_check;
