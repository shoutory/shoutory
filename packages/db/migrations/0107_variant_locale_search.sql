-- Arabic-aware search and the shape of a variant's language tag.
--
-- search_fold maps a text to the form two spellings of one word share: Latin letters in lower case, the alef forms
-- U+0622 U+0623 U+0625 U+0671 as U+0627, ta marbuta U+0629 as U+0647, alef maqsura U+0649 as U+064A, and the Arabic-Indic
-- and Persian digits as 0-9. The tatweel U+0640, the vowel marks U+064B-U+065F and the dagger alef U+0670 are removed:
-- translate deletes the characters of its second argument that have no counterpart in its third. Both sides of a search
-- go through it. It uses built-in functions only and reads no table, so it can define a stored generated column.
CREATE FUNCTION app.search_fold(text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT translate(lower($1),
    U&'\0622\0623\0625\0671\0629\0649\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9\0640\064B\064C\064D\064E\064F\0650\0651\0652\0653\0654\0655\0656\0657\0658\0659\065A\065B\065C\065D\065E\065F\0670',
    U&'\0627\0627\0627\0627\0647\064A0123456789' || '0123456789')
$$;

REVOKE ALL ON FUNCTION app.search_fold(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_fold(text) TO shoutory_app, shoutory_worker, shoutory_definer;

-- The text a post variant is searched by: its text and the texts of its thread parts and follow-ups, folded.
CREATE FUNCTION app.variant_search_text(body text, parts jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.search_fold(body || ' ' || coalesce((SELECT string_agg(e ->> 'text', ' ')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(parts) = 'array' THEN parts ELSE '[]'::jsonb END) AS e), ''))
$$;

REVOKE ALL ON FUNCTION app.variant_search_text(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.variant_search_text(text, jsonb) TO shoutory_app, shoutory_worker, shoutory_definer;

-- The folded text of the two lists that grow with use is stored, so a search reads it as it is and folds only the
-- needle. Adding a stored generated column rewrites each table once; that is acceptable here because no stable release
-- exists before the public launch, so no installation holds a large table yet.
-- shoutory:accepted-lock one-time rewrite of post_variants, no stable release exists before the public launch
ALTER TABLE app.post_variants
  ADD COLUMN search_text text GENERATED ALWAYS AS (app.variant_search_text("text", parts)) STORED;
-- shoutory:accepted-lock one-time rewrite of ideas, no stable release exists before the public launch
ALTER TABLE app.ideas
  ADD COLUMN search_text text GENERATED ALWAYS AS (app.search_fold(title || ' ' || body)) STORED;

-- The shape of RFC 5646: a language of 2 to 8 letters and any number of subtags of 1 to 8 letters or digits. The
-- strict check is the code that writes the tag; this keeps a row that was written another way from holding a tag no
-- zone of the product can read.
ALTER TABLE app.post_variants
  ADD CONSTRAINT post_variants_locale_shape CHECK (locale ~ '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$') NOT VALID;

-- The calendar answers the language of each target, as the posts list does. The view belongs to the definer role.
SET ROLE shoutory_definer;
CREATE OR REPLACE VIEW app.calendar_items_v WITH (security_invoker = true) AS
  SELECT s.workspace_id, s.id AS variant_id, s.post_id, s.channel_id, c.provider_id, s.due_at,
    to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, s.due_tz,
    app.calendar_state(s.workspace_id, s.id, s.schedule_state) AS state,
    s.schedule_state, s.presence, s.published_at,
    CASE WHEN s.schedule_state = 'scheduled' AND app.media_held(s.workspace_id, s.frozen_version_id) THEN 'held_media'
      WHEN s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.queues AS q
        WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id AND q.paused_at IS NOT NULL)
        THEN 'held_queue_paused' END AS hold_reason,
    p.author_kind, p.author_id, p.campaign_id,
    f.state AS operation_state, f.effect AS operation_effect,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) FROM app.post_versions AS v
      WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id) AS excerpt,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour)
        ORDER BY lower(l.name), l.id)
      FROM app.post_labels AS j JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
      WHERE j.workspace_id = s.workspace_id AND j.post_id = s.post_id), '[]'::jsonb) AS labels,
    s.locale
  FROM app.post_variants AS s
    JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
    JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
    LEFT JOIN LATERAL (SELECT o.state, o.effect FROM app.operations AS o
      WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
        AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
          OR (o.kind = 'publish' AND o.part_index = 0))
      ORDER BY (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) DESC,
        o.created_at DESC, o.id DESC LIMIT 1) AS f ON true
  WHERE s.due_at IS NOT NULL AND p.deleted_at IS NULL;
RESET ROLE;
