-- A replayed switch-off of a client contact that the restored copy does not hold changed nothing and was counted as
-- replayed. It now answers empty, which the report counts as nothing done.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.restore_access_contact(p_entry uuid, p_action text, p_ws uuid, p_target text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  org uuid;
  changed boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  IF p_action IS DISTINCT FROM 'portal.contact_disabled' AND p_action IS DISTINCT FROM 'portal.contact_enabled' THEN
    RAISE EXCEPTION 'restore_access: no handler for %', p_action USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_access', true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  IF NOT FOUND OR app.restore_access_done(p_entry, 'portal_contact', p_target) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  -- Null only where the copy holds no such contact.
  changed := app.portal_contact_set(p_ws, p_target::uuid, p_action = 'portal.contact_enabled');
  IF changed IS NULL THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  PERFORM app.restore_access_record(p_entry, p_action, org, p_ws, 'portal_contact', p_target);
  PERFORM set_config('app.job_purpose', 'restore', true);
  RETURN NULL;
END
$$;

RESET ROLE;
