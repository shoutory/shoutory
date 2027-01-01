-- A send left without an answer that would now be ended, or cancelled, goes to a person instead. The move is its own
-- row of the transition table.

ALTER TABLE app.ledger_transitions DROP CONSTRAINT ledger_transitions_row_no_check;
ALTER TABLE app.ledger_transitions
  ADD CONSTRAINT ledger_transitions_row_no_check CHECK (row_no >= 1 AND row_no <= 56) NOT VALID;

-- The table's own row security admits no writer, so the seed is written with it not forced on its owner.
ALTER TABLE ONLY app.ledger_transitions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence)
  SELECT 56, f.state, 'needs_human', a.actor, 'send_unproven', true
    FROM unnest(ARRAY['pending', 'claimed', 'processing', 'retry_wait', 'paused', 'blocked_reconnect']) AS f (state),
      unnest(ARRAY['S', 'W', 'U']) AS a (actor);

ALTER TABLE ONLY app.ledger_transitions FORCE ROW LEVEL SECURITY;
