-- the reason of a held connect word checked against the rows that are already there

ALTER TABLE app.connect_challenges VALIDATE CONSTRAINT connect_challenges_wait_reason_check;
