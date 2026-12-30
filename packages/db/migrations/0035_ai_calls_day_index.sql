-- shoutory:no-transaction
CREATE INDEX CONCURRENTLY ai_calls_workspace_day_idx ON app.ai_calls (workspace_id, day);
