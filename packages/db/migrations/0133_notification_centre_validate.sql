-- The checks of file 0125, validated in a file of their own so the scan holds only a share lock.

ALTER TABLE app.notifications VALIDATE CONSTRAINT notifications_kind_check;
ALTER TABLE app.post_versions VALIDATE CONSTRAINT post_versions_kind_check;
