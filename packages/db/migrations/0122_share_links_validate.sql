-- The checks of the share links, validated in a file of their own so the scan holds only a share lock.

-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the table, in the same transaction
ALTER TABLE app.content_comments VALIDATE CONSTRAINT content_comments_author_kind_check;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
