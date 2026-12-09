-- App-owned task priority with user override flag (independent of Jira priority in facts_json).
ALTER TABLE tasks ADD COLUMN user_priority INTEGER NOT NULL DEFAULT 0;
UPDATE tasks SET priority = '' WHERE user_priority = 0 AND priority = 'medium';
