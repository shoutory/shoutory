-- The audit log lives in shared monthly leaves, so a leaf is dropped only when it is older than the longest retention
-- in force for any workspace; a workspace with a shorter window just stops seeing its older rows. A dropped leaf
-- takes the heads of its days with it, and the caller gets those days back so it can delete their head objects
-- outside the transaction.
CREATE POLICY purge_expired_select ON app.workspaces FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'purge_expired');
CREATE POLICY purge_expired_select ON app.organizations FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'purge_expired');

SET ROLE shoutory_definer;

DROP FUNCTION app.purge_expired(text);

CREATE FUNCTION app.purge_expired(class text)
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
  window_of := r.retain;
  IF r.table_name = 'app.audit_logs' THEN
    window_of := coalesce(
      make_interval(months => (SELECT max(app.audit_effective_retention(w.id)) FROM app.workspaces AS w)),
      r.retain);
  END IF;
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

REVOKE ALL ON FUNCTION app.purge_expired(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_expired(text) TO shoutory_worker;

RESET ROLE;
