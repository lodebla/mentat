-- B-TESTMODE: each web or worker process reports in its heartbeat whether test mode is active on it where it must be visible (an
-- instance that does not declare itself a test instance), with the names of the switches in effect, never their values. NULL: not
-- reported. Web and worker may run with different environments: the operational status reads this column for every fresh process.
ALTER TABLE runtime_heartbeats ADD COLUMN test_switches text[];
