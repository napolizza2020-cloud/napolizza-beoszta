-- Focis pizzák (a worker magától is létrehozza).
CREATE TABLE IF NOT EXISTS focis_pizzas (
	day TEXT PRIMARY KEY,
	count INTEGER NOT NULL CHECK (count BETWEEN 0 AND 500),
	user_id TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS focis_rates (
	from_month TEXT PRIMARY KEY,
	rate INTEGER NOT NULL CHECK (rate BETWEEN 0 AND 100000)
);
