-- The writing assistant and the words it avoids stand behind one flag, off until it is turned on. A save of those
-- words is an audit action of its own.

ALTER TABLE ONLY app.feature_flags NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.feature_flags (key, description, owner, remove_by, default_on)
  VALUES ('ai-writing', 'The AI writing assistant and the list of words to avoid', 'ai', date '2027-06-30', false);

ALTER TABLE ONLY app.feature_flags FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.audit_access_actions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.audit_access_actions (action, answer) VALUES ('workspace.brand_kit_saved', 'none');

ALTER TABLE ONLY app.audit_access_actions FORCE ROW LEVEL SECURITY;
