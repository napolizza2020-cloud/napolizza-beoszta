-- Műszak indítása / befejezése helyellenőrzéssel (a worker magától is létrehozza).
CREATE TABLE IF NOT EXISTS shift_clock (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	day TEXT NOT NULL,
	job TEXT,
	plan_from TEXT,
	plan_to TEXT,
	start_at INTEGER NOT NULL,
	start_dist INTEGER,
	end_at INTEGER,
	end_dist INTEGER,
	end_remote INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	UNIQUE (user_id, day)
);
CREATE INDEX IF NOT EXISTS shift_clock_day ON shift_clock (day);
-- A pizzéria helye és a megengedett távolság (méter); egyetlen sor.
CREATE TABLE IF NOT EXISTS clock_place (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	lat REAL NOT NULL,
	lng REAL NOT NULL,
	radius INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
