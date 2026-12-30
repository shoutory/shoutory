-- the rate bucket list checked against the rows that are already there

ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
