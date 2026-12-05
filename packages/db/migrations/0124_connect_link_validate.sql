ALTER TABLE app.share_links VALIDATE CONSTRAINT share_links_kind_check;
ALTER TABLE app.channels VALIDATE CONSTRAINT channels_connection_state_check;
ALTER TABLE app.oauth_flows VALIDATE CONSTRAINT oauth_flows_owner_check;
ALTER TABLE app.oauth_flows VALIDATE CONSTRAINT oauth_flows_share_device_check;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
