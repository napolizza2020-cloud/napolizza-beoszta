-- Napolizza beosztás – az adatbázis (D1: napolizza-db) szerkezete,
-- ahogy 2026-12-19-én élesben van. Üres adatbázis felállításához:
--   npx wrangler d1 execute napolizza-db --remote --file schema.sql
-- (A meglévő éles adatbázison NEM kell lefuttatni.)

CREATE TABLE users (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	username TEXT NOT NULL UNIQUE COLLATE NOCASE,
	role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
	password_hash TEXT NOT NULL,
	must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0, 1)),
	is_pizzaiolo INTEGER NOT NULL DEFAULT 0 CHECK (is_pizzaiolo IN (0, 1)),
	is_pultos INTEGER NOT NULL DEFAULT 0 CHECK (is_pultos IN (0, 1)),
	pay_type TEXT CHECK (pay_type IN ('daily', 'hourly')),
	-- Minden összeg egész forint.
	long_day_rate INTEGER CHECK (long_day_rate >= 0),
	short_day_rate INTEGER CHECK (short_day_rate >= 0),
	hourly_rate INTEGER CHECK (hourly_rate >= 0),
	created_at INTEGER NOT NULL,
	-- Az archivált alkalmazott adatai megmaradnak, de nem tud belépni.
	archived_at INTEGER,
	CHECK (role = 'admin' OR (is_pizzaiolo + is_pultos > 0 AND pay_type IS NOT NULL)),
	CHECK (pay_type IS NOT 'daily' OR (long_day_rate IS NOT NULL AND short_day_rate IS NOT NULL)),
	CHECK (pay_type IS NOT 'hourly' OR hourly_rate IS NOT NULL)
);

CREATE TABLE sessions (
	token_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE attempts (
	key TEXT PRIMARY KEY,
	count INTEGER NOT NULL,
	window_start INTEGER NOT NULL
);

CREATE TABLE availability_deadlines (
	month TEXT PRIMARY KEY,
	last_day TEXT NOT NULL
);

CREATE TABLE staffing (
	kind TEXT PRIMARY KEY CHECK (kind IN ('long', 'short')),
	need_pizzaiolo INTEGER NOT NULL CHECK (need_pizzaiolo BETWEEN 0 AND 20),
	need_pultos INTEGER NOT NULL CHECK (need_pultos BETWEEN 0 AND 20),
	hours REAL NOT NULL DEFAULT 8 CHECK (hours BETWEEN 0 AND 24)
);

CREATE TABLE schedule_days (
	day TEXT PRIMARY KEY,
	kind TEXT CHECK (kind IN ('long', 'short')),
	need_pizzaiolo INTEGER CHECK (need_pizzaiolo BETWEEN 0 AND 20),
	need_pultos INTEGER CHECK (need_pultos BETWEEN 0 AND 20),
	need_delutanos INTEGER CHECK (need_delutanos BETWEEN 0 AND 20)
);

CREATE TABLE approved_months (
	month TEXT PRIMARY KEY,
	approved_at INTEGER NOT NULL
);

CREATE TABLE approved_days (
	day TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('long', 'short'))
);

CREATE TABLE schedule_seen (
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	month TEXT NOT NULL,
	approved_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, month)
);

CREATE TABLE month_rates (
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	month TEXT NOT NULL,
	pay_type TEXT NOT NULL CHECK (pay_type IN ('daily', 'hourly')),
	long_day_rate INTEGER,
	short_day_rate INTEGER,
	hourly_rate INTEGER,
	long_hours REAL NOT NULL,
	short_hours REAL NOT NULL,
	PRIMARY KEY (user_id, month)
);

CREATE TABLE work_changes (
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	absent INTEGER NOT NULL DEFAULT 0 CHECK (absent IN (0, 1)),
	-- NULL: a nap hosszából adódó óraszám érvényes.
	hours REAL CHECK (hours BETWEEN 0 AND 24),
	adjustment INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	PRIMARY KEY (user_id, day)
);
CREATE INDEX work_changes_day ON work_changes (day);

CREATE TABLE checklists (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	position INTEGER NOT NULL,
	archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

CREATE TABLE checklist_items (
	id TEXT PRIMARY KEY,
	list_id TEXT NOT NULL REFERENCES checklists (id) ON DELETE CASCADE,
	text TEXT NOT NULL,
	position INTEGER NOT NULL,
	from_day TEXT NOT NULL,
	until_day TEXT
);
CREATE INDEX checklist_items_list ON checklist_items (list_id);

CREATE TABLE checklist_ticks (
	item_id TEXT NOT NULL REFERENCES checklist_items (id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	ticked_at INTEGER NOT NULL,
	PRIMARY KEY (item_id, day)
);
CREATE INDEX checklist_ticks_day ON checklist_ticks (day);

CREATE TABLE opening_days (
	from_day TEXT PRIMARY KEY,
	days TEXT NOT NULL CHECK (length(days) = 7)
);

CREATE TABLE materials (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	category TEXT NOT NULL,
	url TEXT,
	file_name TEXT,
	content_type TEXT,
	size INTEGER,
	created_at INTEGER NOT NULL,
	CHECK ((url IS NULL) <> (file_name IS NULL))
);

CREATE TABLE material_uploads (
	id TEXT PRIMARY KEY,
	upload_id TEXT NOT NULL,
	file_name TEXT NOT NULL,
	content_type TEXT NOT NULL,
	size INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE TABLE stock_items (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	unit TEXT NOT NULL,
	-- Ennyinek kellene lennie; ebből számoljuk a rendelendő mennyiséget. NULL: nincs megadva.
	target REAL CHECK (target >= 0),
	-- Az első heti számolás (csütörtök), amelyikben szerepel.
	from_day TEXT NOT NULL,
	removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
);

CREATE TABLE stock_counts (
	item_id TEXT NOT NULL REFERENCES stock_items (id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	amount REAL NOT NULL CHECK (amount >= 0),
	user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
	counted_at INTEGER NOT NULL,
	PRIMARY KEY (item_id, day)
);

CREATE TABLE assignments (
	day TEXT NOT NULL,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	job TEXT NOT NULL CHECK (job IN ('pizzaiolo', 'pultos', 'délutános')),
	PRIMARY KEY (day, user_id)
);

CREATE TABLE approved_assignments (
	day TEXT NOT NULL,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	job TEXT NOT NULL CHECK (job IN ('pizzaiolo', 'pultos', 'délutános')),
	PRIMARY KEY (day, user_id)
);

CREATE TABLE availability (
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('yes', 'no', 'afternoon')),
	PRIMARY KEY (user_id, day)
);

-- Nyitvatartási idő naponként (JSON: 7 elem, hétfőtől, [nyitás, zárás] vagy null)
-- és a délutános műszak ideje (JSON: [kezdés, vége]), from_day naptól érvényes.
CREATE TABLE opening_hours (
	from_day TEXT PRIMARY KEY,
	hours TEXT NOT NULL,
	delutanos TEXT NOT NULL
);

-- Műszakcsere (2026-12-20): a program magától létrehozza, ha még nincs.
CREATE TABLE IF NOT EXISTS swap_requests (
	id TEXT PRIMARY KEY,
	day TEXT NOT NULL,
	from_user TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	to_user TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- Ha a kérő cserébe elvállalja a kolléga egyik napját.
	return_day TEXT,
	note TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL CHECK (status IN ('asked', 'waiting', 'approved', 'declined', 'rejected', 'cancelled')),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

-- Értesítések a telefonra (2026-12-20), lásd migrations/0002_push.sql
CREATE TABLE IF NOT EXISTS push_config (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_jwk TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (
	endpoint TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions (user_id);
CREATE TABLE IF NOT EXISTS push_sent (key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);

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

-- Kifizetések (a worker magától is létrehozza).
CREATE TABLE IF NOT EXISTS payouts (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id),
	month TEXT NOT NULL,
	day TEXT NOT NULL,
	amount INTEGER NOT NULL CHECK (amount > 0),
	note TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS payouts_month ON payouts (month, user_id);

-- 2026-12-20: e-mailes meghívók (a program magától hozza létre első használatkor)
CREATE TABLE IF NOT EXISTS invites (
	id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL,
	is_pizzaiolo INTEGER NOT NULL, is_pultos INTEGER NOT NULL, pay_type TEXT NOT NULL,
	long_day_rate INTEGER, short_day_rate INTEGER, hourly_rate INTEGER, pizza_level INTEGER,
	created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, user_id TEXT, mail_status TEXT
);
CREATE TABLE IF NOT EXISTS mail_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
