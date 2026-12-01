-- The first day of the week (an ISO weekday, 1 is Monday) and the weekend days (a set of ISO weekdays) the calendar
-- shows for a workspace. NULL means the language's own week. An Owner or Admin sets them through the column grant.
ALTER TABLE app.workspaces ADD COLUMN week_start smallint, ADD COLUMN weekend_days smallint[];
ALTER TABLE app.workspaces
  ADD CONSTRAINT workspaces_week_start_range CHECK (week_start BETWEEN 1 AND 7) NOT VALID,
  ADD CONSTRAINT workspaces_weekend_days_range
    CHECK (weekend_days <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::smallint[] AND cardinality(weekend_days) <= 7) NOT VALID;
GRANT UPDATE (week_start, weekend_days) ON app.workspaces TO shoutory_app;
