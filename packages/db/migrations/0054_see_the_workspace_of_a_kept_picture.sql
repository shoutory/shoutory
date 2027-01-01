-- An archived workspace takes no new picture, so keeping one reads the workspace.

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('workspaces', 'select', 'channel_picture_set', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('workspaces');
