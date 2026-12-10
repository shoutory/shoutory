-- shoutory:baseline
-- schemas, default privileges and schema privileges

SET LOCAL check_function_bodies = false;

CREATE SCHEMA IF NOT EXISTS app;

ALTER SCHEMA app OWNER TO shoutory_owner;

CREATE SCHEMA auth;

ALTER SCHEMA auth OWNER TO shoutory_owner;

GRANT USAGE ON SCHEMA app TO shoutory_app;
GRANT USAGE ON SCHEMA app TO shoutory_worker;
GRANT USAGE ON SCHEMA app TO shoutory_auth;
GRANT USAGE ON SCHEMA app TO shoutory_readonly;
GRANT ALL ON SCHEMA app TO shoutory_definer;

GRANT USAGE ON SCHEMA auth TO shoutory_auth;
GRANT USAGE ON SCHEMA auth TO shoutory_definer;

ALTER DEFAULT PRIVILEGES FOR ROLE shoutory_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;
