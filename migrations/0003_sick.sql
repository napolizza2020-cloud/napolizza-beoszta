-- Betegség miatti helyettesítés (a worker magától is létrehozza).
CREATE TABLE IF NOT EXISTS sick_requests (
	id TEXT PRIMARY KEY,
	day TEXT NOT NULL,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	job TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL CHECK (status IN ('open', 'filled', 'cancelled')),
	filled_by TEXT REFERENCES users (id) ON DELETE SET NULL,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sick_requests_day ON sick_requests (day);
