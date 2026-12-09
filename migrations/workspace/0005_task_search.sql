-- Full-text search over every task (D-57). Trigram matching finds substrings and survives most typos.
-- The index reads its text from tasks; triggers keep it current for the website, the bot and the runner's write-back.
-- Each trigger stays on one line: migrations split on a semicolon at the end of a line.
CREATE VIRTUAL TABLE IF NOT EXISTS task_search USING fts5(title, project, notes, source_id, content='tasks', content_rowid='rowid', tokenize='trigram remove_diacritics 1');
CREATE TRIGGER IF NOT EXISTS task_search_insert AFTER INSERT ON tasks BEGIN INSERT INTO task_search(rowid, title, project, notes, source_id) VALUES (new.rowid, new.title, new.project, new.notes, new.source_id); END;
CREATE TRIGGER IF NOT EXISTS task_search_delete AFTER DELETE ON tasks BEGIN INSERT INTO task_search(task_search, rowid, title, project, notes, source_id) VALUES ('delete', old.rowid, old.title, old.project, old.notes, old.source_id); END;
CREATE TRIGGER IF NOT EXISTS task_search_update AFTER UPDATE OF title, project, notes, source_id ON tasks BEGIN INSERT INTO task_search(task_search, rowid, title, project, notes, source_id) VALUES ('delete', old.rowid, old.title, old.project, old.notes, old.source_id); INSERT INTO task_search(rowid, title, project, notes, source_id) VALUES (new.rowid, new.title, new.project, new.notes, new.source_id); END;
INSERT INTO task_search(task_search) VALUES ('rebuild');
-- Job version 4 leaves these triggers out of its local copy; older jobs would copy them and fail.
UPDATE meta SET value = '4' WHERE key = 'min_job_version' AND CAST(value AS INTEGER) < 4;
