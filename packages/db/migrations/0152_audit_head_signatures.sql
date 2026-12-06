-- A closed day's head is signed (Ed25519) by the close job and the signature kept beside the head. The key lives in
-- the instance configuration, never in the database. Nothing is signed until the job runs, so the columns start empty.
SET ROLE shoutory_definer;

ALTER TABLE app.audit_heads ADD COLUMN signature bytea, ADD COLUMN alg text, ADD COLUMN key_id text;

ALTER TABLE app.audit_heads ADD CONSTRAINT audit_heads_signature_shape CHECK (
  signature IS NULL OR (octet_length(signature) = 64 AND alg = 'ed25519' AND key_id ~ '^[a-z0-9-]{1,32}$')
) NOT VALID;

RESET ROLE;
