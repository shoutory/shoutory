-- The longest window sets the job purpose while it reads, so it is not a stable function.
SET ROLE shoutory_definer;

ALTER FUNCTION app.audit_longest_window() VOLATILE;

RESET ROLE;
