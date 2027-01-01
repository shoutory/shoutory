-- A channel of an organization that is being deleted takes no new picture, so keeping one reads the organization.

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('organizations', 'select', 'channel_picture_set', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('organizations');
