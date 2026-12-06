-- The members and the pending invitations of an organization, for its Owners and Admins only: the names come from the
-- user table, which the runtime role cannot read, and the invitation rows carry no token digest. Both page by key.
GRANT SELECT (name, image) ON auth."user" TO shoutory_definer;
CALL app.grant_purposes('organization_members', 'SELECT',
  ARRAY['organization_member_list', 'organization_invitation_list']);
CALL app.grant_purposes('organization_invitations', 'SELECT', ARRAY['organization_invitation_list']);

SET ROLE shoutory_definer;

CREATE FUNCTION app.organization_member_list(p_org uuid, p_limit integer, p_after uuid)
RETURNS TABLE (user_id uuid, name text, image text, org_role text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_member_list', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'organization_member_list: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'organization_member_list: the limit is from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT m.user_id, u.name, u.image, m.org_role
      FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
      WHERE m.organization_id = p_org AND (p_after IS NULL OR m.user_id > p_after)
      ORDER BY m.user_id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.organization_invitation_list(p_org uuid, p_limit integer, p_after uuid)
RETURNS TABLE (id uuid, email text, org_role text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_list', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'organization_invitation_list: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'organization_invitation_list: the limit is from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT i.id, i.email, i.org_role, i.expires_at FROM app.organization_invitations AS i
      WHERE i.organization_id = p_org AND i.accepted_at IS NULL AND i.revoked_at IS NULL
        AND i.expires_at > clock_timestamp() AND (p_after IS NULL OR i.id > p_after)
      ORDER BY i.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.organization_member_list(uuid, integer, uuid),
  app.organization_invitation_list(uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_member_list(uuid, integer, uuid),
  app.organization_invitation_list(uuid, integer, uuid) TO shoutory_app;

RESET ROLE;
