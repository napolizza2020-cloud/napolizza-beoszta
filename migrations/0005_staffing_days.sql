-- Napi létszám a hét napjaira, 0 = hétfő (a worker magától is létrehozza az első mentéskor).
CREATE TABLE IF NOT EXISTS staffing_days (
	weekday INTEGER PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6),
	need_pizzaiolo INTEGER NOT NULL CHECK (need_pizzaiolo BETWEEN 0 AND 20),
	need_pultos INTEGER NOT NULL CHECK (need_pultos BETWEEN 0 AND 20)
);
