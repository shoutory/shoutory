-- shoutory:no-transaction
-- The posts of a campaign, for the campaign filter and the count on the campaign list.
CREATE INDEX CONCURRENTLY posts_campaign_idx ON app.posts (workspace_id, campaign_id) WHERE campaign_id IS NOT NULL;
