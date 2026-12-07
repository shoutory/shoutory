ALTER TABLE app.operations VALIDATE CONSTRAINT operations_approval_grant_fkey;
ALTER TABLE app.channels VALIDATE CONSTRAINT channels_connected_via_fkey;
ALTER TABLE app.oauth_flows VALIDATE CONSTRAINT oauth_flows_share_link_fkey;
