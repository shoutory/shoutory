-- Labels and campaigns group posts. A label is a coloured name a post carries (up to ten); a campaign is a coloured name a
-- post belongs to (at most one) and is archived, never deleted. Colour is one of a closed set of keys and is shown only
-- beside the name. Neither is part of a post's draft, so setting them never changes a version. All three tables are
-- written only through the label and campaign definers: no runtime role holds a write privilege on them, and the one
-- post column that points at a campaign is written by the definer alone.

CREATE TABLE app.labels (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  colour text NOT NULL CHECK (colour IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT labels_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX labels_name_key ON app.labels (workspace_id, lower(name));
SELECT app.apply_rls_template('app.labels'::regclass, 'W');

CREATE TABLE app.campaigns (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  colour text NOT NULL CHECK (colour IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey')),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT campaigns_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX campaigns_name_key ON app.campaigns (workspace_id, lower(name));
SELECT app.apply_rls_template('app.campaigns'::regclass, 'W');

CREATE TABLE app.post_labels (
  workspace_id uuid NOT NULL,
  post_id uuid NOT NULL,
  label_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, post_id, label_id),
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, label_id) REFERENCES app.labels (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX post_labels_label_idx ON app.post_labels (workspace_id, label_id);
SELECT app.apply_rls_template('app.post_labels'::regclass, 'W');

-- The campaign a post belongs to. The constraint is added unvalidated; the table is populated.
ALTER TABLE app.posts ADD COLUMN campaign_id uuid;
ALTER TABLE app.posts ADD CONSTRAINT posts_campaign_fkey
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES app.campaigns (workspace_id, id) NOT VALID;

GRANT SELECT ON app.labels, app.campaigns, app.post_labels TO shoutory_app, shoutory_worker;
GRANT SELECT, INSERT, DELETE ON app.labels TO shoutory_definer;
GRANT UPDATE (name, colour, version, updated_at) ON app.labels TO shoutory_definer;
GRANT SELECT, INSERT ON app.campaigns TO shoutory_definer;
GRANT UPDATE (name, colour, archived_at, version, updated_at) ON app.campaigns TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.post_labels TO shoutory_definer;
GRANT UPDATE (campaign_id) ON app.posts TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['label_save', 'label_delete', 'campaign_save', 'campaign_archive',
      'post_labels_set', 'post_campaign_set']);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the caps passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['label_save', 'campaign_save']);
CALL app.grant_purposes('labels', 'SELECT', ARRAY['label_save', 'label_delete', 'post_labels_set']);
CALL app.grant_purposes('labels', 'INSERT', ARRAY['label_save']);
-- The attach takes a key-share lock on the labels it names, which the policy reads as an update.
CALL app.grant_purposes('labels', 'UPDATE', ARRAY['label_save', 'post_labels_set']);
CALL app.grant_purposes('labels', 'DELETE', ARRAY['label_delete']);
CALL app.grant_purposes('campaigns', 'SELECT', ARRAY['campaign_save', 'campaign_archive', 'post_campaign_set']);
CALL app.grant_purposes('campaigns', 'INSERT', ARRAY['campaign_save']);
-- The attach takes a share lock on the campaign, so it waits for an archive in flight; the policy reads that as an update.
CALL app.grant_purposes('campaigns', 'UPDATE', ARRAY['campaign_save', 'campaign_archive', 'post_campaign_set']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['post_labels_set', 'post_campaign_set']);
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['post_labels_set', 'post_campaign_set']);
CALL app.grant_purposes('post_labels', 'SELECT', ARRAY['label_delete', 'post_labels_set']);
CALL app.grant_purposes('post_labels', 'INSERT', ARRAY['post_labels_set']);
CALL app.grant_purposes('post_labels', 'DELETE', ARRAY['post_labels_set']);

SET ROLE shoutory_definer;

-- Writes a label. A new label has no id and no expected version; a saved one names the version it was read at, and a
-- stale one is refused. Names are unique in a workspace whatever their case.
CREATE FUNCTION app.label_save(
  workspace_id uuid, target_label uuid, name text, colour text, expected_version integer)
RETURNS TABLE (label_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'label_save', true);
  PERFORM app.media_caller(label_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(label_save.name, ''))) NOT BETWEEN 1 AND 60
      OR label_save.colour IS NULL
      OR label_save.colour NOT IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey') THEN
    RAISE EXCEPTION 'label: the name or colour is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF label_save.target_label IS NULL THEN
      IF label_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'label: a new label has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = label_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.labels AS l WHERE l.workspace_id = label_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'label: label_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.labels (workspace_id, name, colour)
        VALUES (label_save.workspace_id, btrim(label_save.name), label_save.colour)
        RETURNING labels.id, labels.version INTO saved, newer;
    ELSE
      UPDATE app.labels AS l SET name = btrim(label_save.name), colour = label_save.colour, version = l.version + 1,
          updated_at = clock_timestamp()
        WHERE l.workspace_id = label_save.workspace_id AND l.id = label_save.target_label
          AND l.version = label_save.expected_version
        RETURNING l.id, l.version INTO saved, newer;
      IF saved IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM app.labels AS l
            WHERE l.workspace_id = label_save.workspace_id AND l.id = label_save.target_label) THEN
          RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
        END IF;
        RAISE EXCEPTION 'label: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'label: label_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

-- Deletes a label and, through the join table's key, takes it off every post. Answers how many posts carried it.
CREATE FUNCTION app.label_delete(workspace_id uuid, label_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  carried integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'label_delete', true);
  PERFORM app.media_caller(label_delete.workspace_id, 3, false);
  SELECT count(*) INTO carried FROM app.post_labels AS j
    WHERE j.workspace_id = label_delete.workspace_id AND j.label_id = label_delete.label_id;
  DELETE FROM app.labels AS l WHERE l.workspace_id = label_delete.workspace_id AND l.id = label_delete.label_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN carried;
END
$$;

-- Writes a campaign, as a label is written.
CREATE FUNCTION app.campaign_save(
  workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer)
RETURNS TABLE (campaign_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'campaign_save', true);
  PERFORM app.media_caller(campaign_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(campaign_save.name, ''))) NOT BETWEEN 1 AND 80
      OR campaign_save.colour IS NULL
      OR campaign_save.colour NOT IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey') THEN
    RAISE EXCEPTION 'campaign: the name or colour is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF campaign_save.target_campaign IS NULL THEN
      IF campaign_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'campaign: a new campaign has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = campaign_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.campaigns AS c WHERE c.workspace_id = campaign_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'campaign: campaign_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.campaigns (workspace_id, name, colour)
        VALUES (campaign_save.workspace_id, btrim(campaign_save.name), campaign_save.colour)
        RETURNING campaigns.id, campaigns.version INTO saved, newer;
    ELSE
      UPDATE app.campaigns AS c SET name = btrim(campaign_save.name), colour = campaign_save.colour,
          version = c.version + 1, updated_at = clock_timestamp()
        WHERE c.workspace_id = campaign_save.workspace_id AND c.id = campaign_save.target_campaign
          AND c.version = campaign_save.expected_version
        RETURNING c.id, c.version INTO saved, newer;
      IF saved IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM app.campaigns AS c
            WHERE c.workspace_id = campaign_save.workspace_id AND c.id = campaign_save.target_campaign) THEN
          RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
        END IF;
        RAISE EXCEPTION 'campaign: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'campaign: campaign_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

-- Archives a campaign. Its posts keep their schedule and their campaign. Archiving an archived campaign changes nothing.
CREATE FUNCTION app.campaign_archive(workspace_id uuid, campaign_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'campaign_archive', true);
  PERFORM app.media_caller(campaign_archive.workspace_id, 3, false);
  UPDATE app.campaigns AS c SET archived_at = clock_timestamp(), version = c.version + 1,
      updated_at = clock_timestamp()
    WHERE c.workspace_id = campaign_archive.workspace_id AND c.id = campaign_archive.campaign_id
      AND c.archived_at IS NULL
    RETURNING c.version INTO newer;
  IF newer IS NULL THEN
    SELECT c.version INTO newer FROM app.campaigns AS c
      WHERE c.workspace_id = campaign_archive.workspace_id AND c.id = campaign_archive.campaign_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN newer;
END
$$;

-- Makes the labels of a post exactly the listed ones, changing only the difference. The post row is held first, then the
-- labels are held, so a label delete in flight either finishes first (the label is then refused as not found) or waits for
-- this attach and takes the new join row with it.
CREATE FUNCTION app.post_labels_set(workspace_id uuid, post_id uuid, label_ids uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  wanted uuid[];
  held integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_labels_set', true);
  PERFORM app.media_caller(post_labels_set.workspace_id, 3, false);
  IF post_labels_set.label_ids IS NULL OR EXISTS (SELECT 1 FROM unnest(post_labels_set.label_ids) AS x WHERE x IS NULL) THEN
    RAISE EXCEPTION 'label: the label list is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}') INTO wanted FROM unnest(post_labels_set.label_ids) AS x;
  IF cardinality(wanted) > 10 THEN
    RAISE EXCEPTION 'label: post_label_cap' USING ERRCODE = '53400';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_labels_set.workspace_id AND p.id = post_labels_set.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  SELECT count(*) INTO held FROM (
    SELECT l.id FROM app.labels AS l
      WHERE l.workspace_id = post_labels_set.workspace_id AND l.id = ANY (wanted)
      ORDER BY l.id FOR KEY SHARE) AS locked;
  IF held <> cardinality(wanted) THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.post_labels AS j
    WHERE j.workspace_id = post_labels_set.workspace_id AND j.post_id = post_labels_set.post_id
      AND NOT (j.label_id = ANY (wanted));
  INSERT INTO app.post_labels (workspace_id, post_id, label_id)
    SELECT post_labels_set.workspace_id, post_labels_set.post_id, x FROM unnest(wanted) AS x
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Sets or clears the campaign of a post. Setting the campaign the post already has changes nothing, even when it has been
-- archived since; any other archived campaign is refused. Clearing is always allowed.
CREATE FUNCTION app.post_campaign_set(workspace_id uuid, post_id uuid, campaign_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_campaign uuid;
  archived timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_campaign_set', true);
  PERFORM app.media_caller(post_campaign_set.workspace_id, 3, false);
  SELECT p.campaign_id INTO current_campaign FROM app.posts AS p
    WHERE p.workspace_id = post_campaign_set.workspace_id AND p.id = post_campaign_set.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
  END IF;
  IF post_campaign_set.campaign_id IS NOT NULL
      AND post_campaign_set.campaign_id IS DISTINCT FROM current_campaign THEN
    SELECT c.archived_at INTO archived FROM app.campaigns AS c
      WHERE c.workspace_id = post_campaign_set.workspace_id AND c.id = post_campaign_set.campaign_id
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
    END IF;
    IF archived IS NOT NULL THEN
      RAISE EXCEPTION 'campaign: campaign_archived' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  UPDATE app.posts AS p SET campaign_id = post_campaign_set.campaign_id
    WHERE p.workspace_id = post_campaign_set.workspace_id AND p.id = post_campaign_set.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.label_save(uuid, uuid, text, text, integer), app.label_delete(uuid, uuid),
  app.campaign_save(uuid, uuid, text, text, integer), app.campaign_archive(uuid, uuid),
  app.post_labels_set(uuid, uuid, uuid[]), app.post_campaign_set(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.label_save(uuid, uuid, text, text, integer), app.label_delete(uuid, uuid),
  app.campaign_save(uuid, uuid, text, text, integer), app.campaign_archive(uuid, uuid),
  app.post_labels_set(uuid, uuid, uuid[]), app.post_campaign_set(uuid, uuid, uuid) TO shoutory_app;
RESET ROLE;
