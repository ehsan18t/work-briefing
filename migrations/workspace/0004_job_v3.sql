-- Job version 3 pins the Jira site and fences expired runs; older jobs must update first.
UPDATE meta SET value = '3' WHERE key = 'min_job_version' AND CAST(value AS INTEGER) < 3;
