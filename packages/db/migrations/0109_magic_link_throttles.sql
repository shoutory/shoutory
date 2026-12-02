-- Sign-in by a mailed link has its own buckets: sends per address and per client, and guesses per client.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;

-- Constraints that earlier migrations added unvalidated. VALIDATE takes SHARE UPDATE EXCLUSIVE (it takes SHARE ROW
-- EXCLUSIVE on the referenced table of a foreign key), so reads and writes of the posts table continue during the scan.
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.post_variants VALIDATE CONSTRAINT post_variants_due_disambiguation_check;
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.posts VALIDATE CONSTRAINT posts_queue_fkey;
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.posts VALIDATE CONSTRAINT posts_queue_slot_check;
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.posts VALIDATE CONSTRAINT posts_recurrence_rule_fkey;
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.posts VALIDATE CONSTRAINT posts_campaign_fkey;
-- shoutory:accepted-lock VALIDATE does not block reads or writes of the table it scans
ALTER TABLE app.posts VALIDATE CONSTRAINT posts_evergreen_item_fkey;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.bucket_limits(scope text)
RETURNS TABLE (capacity integer, refill_seconds integer)
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
    ('shortener_test', 10, 300),
    ('magic_link_send_email', 5, 3600),
    ('magic_link_send_ip', 20, 3600),
    ('magic_link_guess_ip', 10, 900)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;
REVOKE ALL ON FUNCTION app.bucket_limits(text) FROM PUBLIC;

RESET ROLE;
