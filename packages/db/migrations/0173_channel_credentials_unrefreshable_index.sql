-- shoutory:no-transaction
-- The current tokens that hold no refresh token, soonest end first: the expiring-channel read of the all-clients
-- health list finds them by workspace and end time.
CREATE INDEX CONCURRENTLY channel_credentials_unrefreshable_idx
  ON app.channel_credentials (workspace_id, access_expires_at)
  WHERE kind = 'channel_token' AND state = 'active' AND refresh_token_digest IS NULL;
