SET ROLE shoutory_definer;

ALTER TABLE app.audit_heads VALIDATE CONSTRAINT audit_heads_signature_shape;

RESET ROLE;
