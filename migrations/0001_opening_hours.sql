-- Nyitvatartási idő és délutános idő beállítása (2026-12-20). Csak új tábla, a meglévő adat nem változik.
CREATE TABLE IF NOT EXISTS opening_hours (
	from_day TEXT PRIMARY KEY,
	hours TEXT NOT NULL,
	delutanos TEXT NOT NULL
);
