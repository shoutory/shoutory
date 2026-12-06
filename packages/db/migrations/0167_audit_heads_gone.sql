-- The longest retention in force for any workspace, in one place: the purge drops a leaf past it, and the sweep of head
-- objects deletes an object whose day is past it and has neither a head nor a row left. An object that outlives its
-- head inside the window is evidence of a deleted day and stays.
SET ROLE shoutory_definer;

CREATE FUNCTION app.audit_longest_window()
RETURNS interval
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  window_of interval;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' AND prior IS DISTINCT FROM 'purge_expired' THEN
    RAISE EXCEPTION 'audit_longest_window refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_expired', true);
  SELECT coalesce(make_interval(months => max(app.audit_effective_retention(w.id))),
    (SELECT k.retain FROM app.retention_classes AS k WHERE k.class = 'audit_logs')) INTO window_of
  FROM app.workspaces AS w;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN window_of;
END
$$;

CREATE OR REPLACE FUNCTION app.purge_expired(class text)
RETURNS TABLE (removed bigint, skipped text[], dropped jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.retention_classes;
  leaf record;
  open_events boolean;
  batch_key text;
  window_of interval;
  gone jsonb;
BEGIN
  removed := 0;
  skipped := ARRAY[]::text[];
  dropped := '[]'::jsonb;
  PERFORM set_config('app.job_purpose', 'purge_expired', true);
  SELECT k.* INTO r FROM app.retention_classes AS k WHERE k.class = purge_expired.class;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown retention class' USING ERRCODE = '22023';
  END IF;
  window_of := CASE WHEN r.table_name = 'app.audit_logs' THEN app.audit_longest_window() ELSE r.retain END;
  IF r.kind = 'window' THEN
    batch_key := CASE WHEN has_table_privilege(r.table_name::regclass, 'SELECT') THEN 'ctid' ELSE 'id' END;
    EXECUTE format(
      'DELETE FROM %1$s WHERE %2$s IN (SELECT %2$s FROM %1$s WHERE (%3$s) < clock_timestamp() - %4$L::interval LIMIT 5000)',
      r.table_name::regclass, batch_key, r.event_column, r.retain);
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSE
    SET LOCAL lock_timeout = '2s';
    FOR leaf IN
      SELECT format('%I.%I', ns.nspname, child.relname) AS name,
        substring(pg_get_expr(child.relpartbound, child.oid) FROM 'FROM \(''([^'']+)''')::timestamptz AS lower_bound,
        substring(pg_get_expr(child.relpartbound, child.oid) FROM 'TO \(''([^'']+)''')::timestamptz AS upper_bound
      FROM pg_inherits AS i JOIN pg_class AS child ON child.oid = i.inhrelid
        JOIN pg_namespace AS ns ON ns.oid = child.relnamespace
      WHERE i.inhparent = r.table_name::regclass ORDER BY 1
    LOOP
      CONTINUE WHEN leaf.upper_bound IS NULL OR leaf.upper_bound >= clock_timestamp() - window_of;
      IF r.table_name = 'app.outbox' THEN
        SELECT EXISTS (SELECT 1 FROM app.outbox AS o WHERE o.created_at >= leaf.lower_bound
          AND o.created_at < leaf.upper_bound AND o.dispatched_at IS NULL AND o.dead_at IS NULL) INTO open_events;
        IF open_events THEN
          skipped := skipped || leaf.name;
          CONTINUE;
        END IF;
      END IF;
      EXECUTE format('DROP TABLE %s', leaf.name);
      IF r.table_name = 'app.audit_logs' THEN
        WITH heads AS (
          DELETE FROM app.audit_heads AS h WHERE h.day >= (leaf.lower_bound AT TIME ZONE 'UTC')::date
            AND h.day < (leaf.upper_bound AT TIME ZONE 'UTC')::date
          RETURNING h.workspace_id, h.day)
        SELECT coalesce(jsonb_agg(jsonb_build_object('workspace_id', g.workspace_id, 'day', g.day)), '[]'::jsonb)
          INTO gone FROM heads AS g;
        dropped := dropped || gone;
      END IF;
      removed := removed + 1;
    END LOOP;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

CREATE POLICY audit_heads_gone_select ON app.audit_heads FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_heads_gone');
CREATE POLICY audit_heads_gone_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_heads_gone');

-- Of the chain-days named (a JSON list of {workspace_id, day}), those past the longest window with no head and no row.
CREATE FUNCTION app.audit_heads_gone(p_days jsonb, p_now timestamptz)
RETURNS TABLE (workspace_id uuid, day date)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cutoff date;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'audit_heads_gone refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF jsonb_array_length(p_days) > 1000 THEN
    RAISE EXCEPTION 'audit_heads_gone takes at most 1000 days' USING ERRCODE = '22023';
  END IF;
  cutoff := ((p_now AT TIME ZONE 'UTC') - app.audit_longest_window())::date;
  PERFORM set_config('app.job_purpose', 'audit_heads_gone', true);
  RETURN QUERY
    SELECT c.workspace_id, c.day FROM jsonb_to_recordset(p_days) AS c (workspace_id uuid, day date)
    WHERE c.day < cutoff
      AND NOT EXISTS (SELECT 1 FROM app.audit_heads AS h
                      WHERE h.workspace_id IS NOT DISTINCT FROM c.workspace_id AND h.day = c.day)
      AND NOT EXISTS (SELECT 1 FROM app.audit_logs AS l
                      WHERE l.workspace_id IS NOT DISTINCT FROM c.workspace_id
                        AND l.at >= (c.day::timestamp AT TIME ZONE 'UTC')
                        AND l.at < ((c.day + 1)::timestamp AT TIME ZONE 'UTC'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_longest_window(), app.audit_heads_gone(jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_longest_window(), app.audit_heads_gone(jsonb, timestamptz)
  TO shoutory_worker;

RESET ROLE;
