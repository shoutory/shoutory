-- shoutory:no-transaction
-- One post per occurrence of a rule: the rule and the nominal local time are the key, so two workers expanding one rule, or
-- a restart, create each occurrence once. A moved occurrence keeps its nominal time, so it is never created again.
CREATE UNIQUE INDEX CONCURRENTLY posts_recurrence_occurrence_key
  ON app.posts (workspace_id, recurrence_rule_id, occurrence_local) WHERE recurrence_rule_id IS NOT NULL;
