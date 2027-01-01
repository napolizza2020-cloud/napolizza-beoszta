// Napolizza beosztás – a Cloudflare Worker (backend) teljes kódja.
// A 2026-12-19-én élesben futó változat (d8aafc30) kódja, a hono könyvtárat npm-ből húzza be.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";

/** Az R2 darabonként legalább 5 MiB-ot kér, az utolsó kivételével. */
var PART_SIZE = 5242880;
/** Amit minden böngésző és telefon meg tud jeleníteni. */
var FILE_TYPES = {
	pdf: "application/pdf",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
	gif: "image/gif",
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm"
};
// src/lib/validate.ts
var MAX_RATE = 1e6;
function fail(message, status = 400) {
	throw new HTTPException(status, { message });
}
function text(body, key) {
	const value = body[key];
	return typeof value === "string" ? value : "";
}
function parseNewPassword(value, username) {
	if (value.length < 8) fail(`A jelszó legalább 8 karakter legyen.`);
	if (value.length > 128) fail(`A jelszó legfeljebb 128 karakter lehet.`);
	if (value.toLowerCase().includes(username.toLowerCase())) fail("A jelszó ne tartalmazza a felhasználónevet.");
	return value;
}
function rate(body, key, label) {
	const value = body[key];
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RATE) fail(`${label}: adj meg egy egész forintösszeget 1 és 1 000 000 között.`);
	return value;
}
function parseEmployee(body) {
	const name = text(body, "name").trim().replaceAll(/\s+/g, " ");
	if (name.length < 2 || name.length > 80) fail("A név 2 és 80 karakter közötti legyen.");
	const username = text(body, "username").trim().toLowerCase();
	if (!/^[a-z0-9._-]{3,30}$/.test(username)) fail("A felhasználónév 3–30 karakter: ékezet nélküli betű, szám, pont, kötőjel vagy aláhúzás.");
	const isPizzaiolo = body["isPizzaiolo"] === true;
	const isPultos = body["isPultos"] === true;
	if (!isPizzaiolo && !isPultos) fail("Válassz legalább egy munkakört.");
	const base = {
		name,
		username,
		isPizzaiolo,
		isPultos
	};
	// A csak pultosoknál nem kell keresetet megadni; az adatbázis miatt 0 Ft-os óradíjként tároljuk.
	if (!isPizzaiolo) return {
		...base,
		payType: "hourly",
		longDayRate: null,
		shortDayRate: null,
		hourlyRate: 0
	};
	if (body["payType"] === "daily") return {
		...base,
		payType: "daily",
		longDayRate: rate(body, "longDayRate", "Hosszú nap díja"),
		shortDayRate: rate(body, "shortDayRate", "Rövid nap díja"),
		hourlyRate: null
	};
	if (body["payType"] === "hourly") return {
		...base,
		payType: "hourly",
		longDayRate: null,
		shortDayRate: null,
		hourlyRate: rate(body, "hourlyRate", "Óradíj")
	};
	return fail("Válaszd ki a bérezés típusát.");
}
// src/app-env.ts
async function readBody(c) {
	const body = await c.req.json().catch(() => null);
	if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("Hibás kérés.");
	return Object.fromEntries(Object.entries(body));
}
// shared/dates.ts
var DAY_MS$1 = 864e5;
var budapest = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Budapest" });
function today(now = /* @__PURE__ */ new Date()) {
	return budapest.format(now);
}
function isMonth(value) {
	return /^20\d\d-(0[1-9]|1[0-2])$/.test(value);
}
function isDay(value) {
	return /^20\d\d-\d\d-\d\d$/.test(value) && isMonth(value.slice(0, 7)) && Number(value.slice(8)) >= 1 && Number(value.slice(8)) <= daysIn(value.slice(0, 7)).length;
}
function daysIn(month) {
	const [year = 0, number = 1] = month.split("-").map(Number);
	const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
	return Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}
/** 0 = hétfő, 6 = vasárnap. */
function weekday(day) {
	return ((/* @__PURE__ */ new Date(`${day}T00:00:00Z`)).getUTCDay() + 6) % 7;
}
/** Határidő híján a hónap előtti utolsó nap. */
function defaultDeadline(month) {
	return (/* @__PURE__ */ new Date(Date.parse(`${month}-01T00:00:00Z`) - DAY_MS$1)).toISOString().slice(0, 10);
}
/** A teendőknél a nap hajnali 4-kor vált, hogy az éjfél utáni zárás még az előző naphoz számítson. */
function workDay(now = /* @__PURE__ */ new Date()) {
	return today(/* @__PURE__ */ new Date(now.getTime() - DAY_MS$1 / 6));
}
/** Annak a hétnek a csütörtökje, amelyikbe a nap esik (hétfőtől vasárnapig). */
function thursdayOf(day) {
	return addDays(day, 3 - weekday(day));
}
function addDays(day, count) {
	return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS$1).toISOString().slice(0, 10);
}
// src/lib/month-rates.ts
/** A következő hónap: akiből csak pultos lesz, annak a folyó hónapban már megkeresett bére ne vesszen el. */
function nextMonth() {
	return addDays(`${today().slice(0, 7)}-28`, 4).slice(0, 7);
}
/** Jóváhagyáskor rögzíti a hónap díjait azoknak, akiknél még nincs. A tulajdonosnak nincs díja. */
function saveMonthRates(db, month) {
	return db.prepare(`INSERT OR IGNORE INTO month_rates
			 SELECT id, ?1, pay_type, long_day_rate, short_day_rate, hourly_rate,
				(SELECT hours FROM staffing WHERE kind = 'long'),
				(SELECT hours FROM staffing WHERE kind = 'short')
			 FROM users WHERE role = 'employee' AND id IN (SELECT user_id FROM assignments WHERE day BETWEEN ?1 || '-01' AND ?1 || '-31')`).bind(month);
}
/** Az új díj a folyó hónaptól érvényes, a korábbi hónapok változatlanok maradnak. from: az első hónap, amelyre vonatkozik. */
function updateMonthRates(db, userId, from = today().slice(0, 7)) {
	return db.prepare(`UPDATE month_rates SET (pay_type, long_day_rate, short_day_rate, hourly_rate) =
				(SELECT pay_type, long_day_rate, short_day_rate, hourly_rate FROM users WHERE id = ?1)
			 WHERE user_id = ?1 AND month >= ?2`).bind(userId, from);
}
// src/lib/password.ts
var N = 2 ** 15;
var R = 8;
var P = 3;
var KEY_LENGTH = 32;
function derive(password, salt, n, r, p) {
	const { promise, resolve, reject } = Promise.withResolvers();
	scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, {
		N: n,
		r,
		p,
		maxmem: 67108864
	}, (error, key) => error ? reject(error) : resolve(key));
	return promise;
}
async function hashPassword(password) {
	const salt = randomBytes(16);
	const key = await derive(password, salt, N, R, P);
	return [
		"scrypt",
		N,
		R,
		P,
		salt.toString("base64"),
		key.toString("base64")
	].join("$");
}
async function verifyPassword(password, stored) {
	const [scheme, n, r, p, salt, hash] = stored.split("$");
	if (scheme !== "scrypt" || !salt || !hash) return false;
	const expected = Buffer.from(hash, "base64");
	const actual = await derive(password, Buffer.from(salt, "base64"), Number(n), Number(r), Number(p));
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}
/** Ismeretlen felhasználónévnél is ugyanannyi munkát végzünk, hogy az időzítés ne árulja el. */
async function burnPasswordCheck(password) {
	await derive(password, randomBytes(16), N, R, P);
}
// src/lib/users.ts
/** Akinél csak a pultos munkakör van bejelölve: szűkített nézetet kap, és nem számolunk neki keresetet. */
function onlyPultos(row) {
	return row.role === "employee" && row.is_pultos === 1 && row.is_pizzaiolo === 0;
}
var ONLY_PULTOS_SQL = "(role = 'employee' AND is_pultos = 1 AND is_pizzaiolo = 0)";
function toProfile(row) {
	return {
		id: row.id,
		name: row.name,
		username: row.username,
		role: row.role,
		mustChangePassword: row.must_change_password === 1,
		isPizzaiolo: row.is_pizzaiolo === 1,
		isPultos: row.is_pultos === 1,
		payType: row.pay_type,
		longDayRate: row.long_day_rate,
		shortDayRate: row.short_day_rate,
		hourlyRate: row.hourly_rate,
		archived: row.archived_at !== null
	};
}
// src/employees.ts
async function findEmployee(db, id) {
	return await db.prepare("SELECT * FROM users WHERE id = ? AND role = 'employee'").bind(id).first() ?? fail("Nincs ilyen alkalmazott.", 404);
}
async function usernameGuard(work) {
	try {
		return await work;
	} catch (error) {
		if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) fail("Ez a felhasználónév már foglalt.", 409);
		throw error;
	}
}
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
async function withLevel(db, profile) {
	return {
		...profile,
		pizzaLevel: profile.isPizzaiolo ? (await readLevels(db)).get(profile.id) ?? null : null
	};
}
var employees = new Hono().get("/", async (c) => {
	const { results } = await c.env.DB.prepare("SELECT * FROM users WHERE role = 'employee'").all();
	const collator = new Intl.Collator("hu");
	const levels = await readLevels(c.env.DB);
	return c.json(results.map(toProfile).map((profile) => ({
		...profile,
		pizzaLevel: profile.isPizzaiolo ? levels.get(profile.id) ?? null : null
	})).toSorted((a, b) => collator.compare(a.name, b.name)));
}).post("/", async (c) => {
	const body = await readBody(c);
	const input = parseEmployee(body);
	const level = parseLevel(body["pizzaLevel"]);
	const password = parseNewPassword(text(body, "password"), input.username);
	const id = crypto.randomUUID();
	await usernameGuard(c.env.DB.prepare(`INSERT INTO users (id, name, username, role, password_hash, must_change_password,
					is_pizzaiolo, is_pultos, pay_type, long_day_rate, short_day_rate, hourly_rate, created_at)
				 VALUES (?, ?, ?, 'employee', ?, 1, ?, ?, ?, ?, ?, ?, ?)`).bind(id, input.name, input.username, await hashPassword(password), Number(input.isPizzaiolo), Number(input.isPultos), input.payType, input.longDayRate, input.shortDayRate, input.hourlyRate, Date.now()).run());
	if (level !== null) await saveLevel(c.env.DB, id, level, input.isPizzaiolo);
	return c.json(await withLevel(c.env.DB, toProfile(await findEmployee(c.env.DB, id))), 201);
}).put("/:id", async (c) => {
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	const body = await readBody(c);
	const input = parseEmployee(body);
	const level = "pizzaLevel" in body ? parseLevel(body["pizzaLevel"]) : void 0;
	await usernameGuard(c.env.DB.batch([c.env.DB.prepare(`UPDATE users SET name = ?, username = ?, is_pizzaiolo = ?, is_pultos = ?, pay_type = ?,
					long_day_rate = ?, short_day_rate = ?, hourly_rate = ? WHERE id = ?`).bind(input.name, input.username, Number(input.isPizzaiolo), Number(input.isPultos), input.payType, input.longDayRate, input.shortDayRate, input.hourlyRate, id), updateMonthRates(c.env.DB, id, input.isPizzaiolo ? void 0 : nextMonth())]));
	if (level !== void 0) await saveLevel(c.env.DB, id, level, input.isPizzaiolo);
	return c.json(await withLevel(c.env.DB, toProfile(await findEmployee(c.env.DB, id))));
}).post("/:id/password", async (c) => {
	const user = await findEmployee(c.env.DB, c.req.param("id"));
	const hash = await hashPassword(parseNewPassword(text(await readBody(c), "password"), user.username));
	await c.env.DB.batch([
		c.env.DB.prepare("UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?").bind(hash, user.id),
		c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
		c.env.DB.prepare("DELETE FROM attempts WHERE key = ?").bind(`user:${user.username}`)
	]);
	return c.json({ ok: true });
}).post("/:id/archive", async (c) => {
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	await c.env.DB.batch([
		c.env.DB.prepare("UPDATE users SET archived_at = ? WHERE id = ? AND archived_at IS NULL").bind(Date.now(), id),
		c.env.DB.prepare("DELETE FROM assignments WHERE user_id = ? AND day >= ?").bind(id, today()),
		c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id)
	]);
	return c.json(await withLevel(c.env.DB, toProfile(await findEmployee(c.env.DB, id))));
}).post("/:id/restore", async (c) => {
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	await c.env.DB.prepare("UPDATE users SET archived_at = NULL WHERE id = ?").bind(id).run();
	return c.json(await withLevel(c.env.DB, toProfile(await findEmployee(c.env.DB, id))));
});
// src/lib/opening.ts
async function readOpening(db) {
	return (await db.prepare("SELECT * FROM opening_days ORDER BY from_day").all()).results;
}
function isOpen(rows, day) {
	return rows.findLast((candidate) => candidate.from_day <= day)?.days[weekday(day)] !== "0";
}
// Nyitvatartási idő (naponként nyitás–zárás) és a délutános műszak ideje, az admin állítja be.
/** Ha még nincs beállítva: sze-cs 13-21, p-szo 10-21, v 10-20; délutános 17-21. */
var DEFAULT_HOURS = {
	from: "2000-01-01",
	hours: [null, null, ["13:00", "21:00"], ["13:00", "21:00"], ["10:00", "21:00"], ["10:00", "21:00"], ["10:00", "20:00"]],
	delutanos: ["17:00", "21:00"]
};
async function readOpeningHours(db) {
	const { results } = await db.prepare("SELECT * FROM opening_hours ORDER BY from_day").all();
	return [DEFAULT_HOURS, ...results.map((row) => ({
		from: row.from_day,
		hours: JSON.parse(row.hours),
		delutanos: JSON.parse(row.delutanos)
	}))];
}
function hoursOn(rows, day) {
	return rows.findLast((row) => row.from <= day) ?? DEFAULT_HOURS;
}
function minutes(time) {
	const [h, m] = time.split(":").map(Number);
	return h * 60 + m;
}
/** Két időpont között eltelt órák, pl. 13:00–21:00 = 8. */
function spanHours([from, to]) {
	return Math.round((minutes(to) - minutes(from)) / 15) / 4;
}
/** 17:00–21:00 → "17–21", 17:30–21:00 → "17:30–21". */
function timeLabel([from, to]) {
	const short = (time) => time.endsWith(":00") ? String(Number(time.slice(0, 2))) : time.replace(/^0/, "");
	return `${short(from)}–${short(to)}`;
}
function parseSpan(value, label) {
	const ok = Array.isArray(value) && value.length === 2 && value.every((time) => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time));
	if (!ok) return fail(`${label}: adj meg nyitási és zárási időt.`);
	if (minutes(value[1]) <= minutes(value[0])) return fail(`${label}: a vége legyen később, mint a kezdete.`);
	return [value[0], value[1]];
}
// src/availability.ts
function parseMonth$2(value) {
	return isMonth(value) ? value : fail("Nincs ilyen hónap.", 404);
}
function parseChanges(value, month) {
	if (typeof value !== "object" || value === null) return fail("Hibás kérés.");
	const valid = new Set(daysIn(month));
	const changes = {};
	const entries = Object.entries(value);
	for (const [day, status] of entries) {
		if (!valid.has(day) || status !== "yes" && status !== "no" && status !== null && !(status === "afternoon" && weekday(day) === 4)) return fail("Hibás nap vagy jelölés.");
		changes[day] = status;
	}
	return changes;
}
async function closedDays(db, month) {
	const opening = await readOpening(db);
	return daysIn(month).filter((day) => !isOpen(opening, day));
}
async function customDeadline(db, month) {
	return db.prepare("SELECT last_day FROM availability_deadlines WHERE month = ?").bind(month).first("last_day");
}
async function save(db, userId, changes) {
	const statements = Object.entries(changes).map(([day, status]) => status ? db.prepare(`INSERT INTO availability (user_id, day, status) VALUES (?, ?, ?)
						 ON CONFLICT (user_id, day) DO UPDATE SET status = excluded.status`).bind(userId, day, status) : db.prepare("DELETE FROM availability WHERE user_id = ? AND day = ?").bind(userId, day));
	if (statements.length > 0) await db.batch(statements);
}
/** A bejelentkezett alkalmazott saját jelölései. Más azonosítóját el sem fogadja. */
var myAvailability = new Hono().use(async (c, next) => {
	if (c.get("user").role !== "employee") fail("Ez az oldal az alkalmazottaké.", 403);
	await next();
}).get("/:month", async (c) => {
	const month = parseMonth$2(c.req.param("month"));
	const { results } = await c.env.DB.prepare("SELECT day, status FROM availability WHERE user_id = ? AND day BETWEEN ? AND ?").bind(c.get("user").id, `${month}-01`, `${month}-31`).all();
	const lastDay = await customDeadline(c.env.DB, month) ?? defaultDeadline(month);
	return c.json({
		lastDay,
		editable: today() <= lastDay,
		closed: await closedDays(c.env.DB, month),
		days: Object.fromEntries(results.map((row) => [row.day, row.status]))
	});
}).put("/:month", async (c) => {
	const month = parseMonth$2(c.req.param("month"));
	const changes = parseChanges((await readBody(c))["days"], month);
	const lastDay = await customDeadline(c.env.DB, month) ?? defaultDeadline(month);
	if (today() > lastDay) fail("A határidő lejárt. Változás esetén szólj a tulajdonosnak.", 403);
	if ((await closedDays(c.env.DB, month)).some((day) => changes[day])) fail("Zárva tartó napot nem lehet megjelölni. Frissítettem a naptárt.");
	await save(c.env.DB, c.get("user").id, changes);
	return c.json({ ok: true });
});
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var teamAvailability = new Hono().get("/:month", async (c) => {
	const month = parseMonth$2(c.req.param("month"));
	const { results: users } = await c.env.DB.prepare("SELECT * FROM users WHERE role = 'employee' AND archived_at IS NULL").all();
	const { results: rows } = await c.env.DB.prepare("SELECT user_id, day, status FROM availability WHERE day BETWEEN ? AND ?").bind(`${month}-01`, `${month}-31`).all();
	const byUser = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const days = byUser.get(row.user_id) ?? {};
		days[row.day] = row.status;
		byUser.set(row.user_id, days);
	}
	const custom = await customDeadline(c.env.DB, month);
	const collator = new Intl.Collator("hu");
	return c.json({
		lastDay: custom ?? defaultDeadline(month),
		customDeadline: custom !== null,
		closed: await closedDays(c.env.DB, month),
		people: users.map((user) => ({
			id: user.id,
			name: user.name,
			isPizzaiolo: user.is_pizzaiolo === 1,
			isPultos: user.is_pultos === 1,
			days: byUser.get(user.id) ?? {}
		})).toSorted((a, b) => collator.compare(a.name, b.name))
	});
}).put("/:month/deadline", async (c) => {
	const month = parseMonth$2(c.req.param("month"));
	const { lastDay } = await readBody(c);
	if (lastDay === null) {
		await c.env.DB.prepare("DELETE FROM availability_deadlines WHERE month = ?").bind(month).run();
		return c.json({ ok: true });
	}
	if (typeof lastDay !== "string" || !isDay(lastDay) || lastDay > `${month}-31`) return fail("A határidő legkésőbb a hónap utolsó napja lehet.");
	await c.env.DB.prepare(`INSERT INTO availability_deadlines (month, last_day) VALUES (?, ?)
			 ON CONFLICT (month) DO UPDATE SET last_day = excluded.last_day`).bind(month, lastDay).run();
	return c.json({ ok: true });
}).put("/:month/:id", async (c) => {
	const month = parseMonth$2(c.req.param("month"));
	const user = await findEmployee(c.env.DB, c.req.param("id"));
	if (user.archived_at !== null) fail("Archivált alkalmazott jelölései nem módosíthatók.");
	await save(c.env.DB, user.id, parseChanges((await readBody(c))["days"], month));
	return c.json({ ok: true });
});
// src/checklists.ts
// Teendőlisták időablaka: mikortól meddig kell megcsinálni (a zárós dolgokat ne jelezze nyitáskor).
// Naponként (hétfő = 0) eltérhet, mert nem minden nap ugyanakkor nyitunk és zárunk.
var TODO_TIME_SCHEMA = ["CREATE TABLE IF NOT EXISTS checklist_times (list_id TEXT PRIMARY KEY, from_time TEXT, to_time TEXT)", "CREATE TABLE IF NOT EXISTS checklist_day_times (list_id TEXT NOT NULL, weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6), from_time TEXT, to_time TEXT, PRIMARY KEY (list_id, weekday))"];
var todoTimesReady = false;
async function ensureTodoTimes(db) {
	if (todoTimesReady) return;
	await db.batch(TODO_TIME_SCHEMA.map((sql) => db.prepare(sql)));
	todoTimesReady = true;
}
/** Listánként 7 elem (hétfőtől vasárnapig): { from, to } vagy null, ha egész nap esedékes. */
async function readTodoTimes(db) {
	await ensureTodoTimes(db);
	const [{ results: old }, { results: rows }] = await Promise.all([db.prepare("SELECT list_id, from_time, to_time FROM checklist_times").all(), db.prepare("SELECT list_id, weekday, from_time, to_time FROM checklist_day_times").all()]);
	const map = /* @__PURE__ */ new Map();
	for (const row of old) map.set(row.list_id, Array.from({ length: 7 }, () => ({ from: row.from_time, to: row.to_time })));
	const seen = /* @__PURE__ */ new Set();
	for (const row of rows) {
		if (!seen.has(row.list_id)) {
			seen.add(row.list_id);
			map.set(row.list_id, Array.from({ length: 7 }, () => null));
		}
		map.get(row.list_id)[row.weekday] = row.from_time === "off" ? { off: true } : { from: row.from_time, to: row.to_time };
	}
	return { get: (listId) => map.get(listId) ?? Array.from({ length: 7 }, () => null) };
}
function timeOn(times, listId, day) {
	return times.get(listId)[weekday(day)];
}
/** A munkanap hajnali 4-kor vált, ezért az éjfél utáni időpontok a nap végére kerülnek. */
function todoMinutes(hhmm) {
	const [h, m] = hhmm.split(":").map(Number);
	const value = h * 60 + m;
	return value < 240 ? value + 1440 : value;
}
var budapestClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function todoTimeLabel(hhmm) {
	return hhmm.endsWith(":00") ? String(Number(hhmm.slice(0, 2))) : hhmm.replace(/^0/, "");
}
/** "kesobb": még nem kell; "most": most kell; "lejart": már meg kellett volna csinálni. */
function todoPhase(time, day, now = /* @__PURE__ */ new Date()) {
	const current = workDay(now);
	if (day < current) return "lejart";
	if (day > current) return "kesobb";
	if (!time || !time.from && !time.to) return "most";
	const minutes = todoMinutes(budapestClock.format(now));
	if (time.from && minutes < todoMinutes(time.from)) return "kesobb";
	if (time.to && minutes >= todoMinutes(time.to)) return "lejart";
	return "most";
}
function parseTodoTimes(body) {
	const raw = body.times;
	if (raw === void 0 || raw === null) return Array.from({ length: 7 }, () => null);
	if (!Array.isArray(raw) || raw.length !== 7) return fail("Hibás kérés.");
	const names = ["hétfőn", "kedden", "szerdán", "csütörtökön", "pénteken", "szombaton", "vasárnap"];
	return raw.map((entry, index) => {
		if (entry === null || typeof entry !== "object") return null;
		if (entry.off === true) return { off: true };
		const from = parseTodoTime(entry, "from");
		const to = parseTodoTime(entry, "to");
		if (from && to && todoMinutes(to) <= todoMinutes(from)) fail(`A „meddig” időpont legyen később, mint a „mettől” (${names[index]}).`);
		return from || to ? { from, to } : null;
	});
}
function parseTodoTime(body, key) {
	const value = typeof body[key] === "string" ? body[key].trim() : "";
	if (!value) return null;
	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) fail("Az időpontot így add meg: 18:30.");
	return value;
}
/** Hány teendő vár még most (ami az időablaka szerint már esedékes). A dolgozónál csak ha ma dolgozik. */
async function todoCount(db, user) {
	const day = workDay();
	if (user.role !== "admin" && !await db.prepare("SELECT 1 FROM approved_assignments WHERE day = ? AND user_id = ?").bind(day, user.id).first()) return 0;
	const [{ listsOn }, times] = await Promise.all([readDays(db, day, day), readTodoTimes(db)]);
	let count = 0;
	for (const list of listsOn(day)) {
		if (todoPhase(timeOn(times, list.id, day), day) === "kesobb") continue;
		count += list.items.filter((item) => item.tick === void 0).length;
	}
	return count;
}
var MAX_LISTS = 20;
var MAX_ITEMS$1 = 40;
var MAX_TEXT = 120;
/** A két nap között (mindkettőt beleértve) valamikor érvényes tételek és a pipáik. */
async function readDays(db, first, last) {
	const [opening, worked, items, ticks, times] = await Promise.all([
		readOpening(db),
		db.prepare("SELECT DISTINCT day FROM approved_assignments WHERE day BETWEEN ? AND ?").bind(first, last).all(),
		db.prepare(`SELECT i.*, l.name AS list_name FROM checklist_items i
				 JOIN checklists l ON l.id = i.list_id
				 WHERE i.from_day <= ?2 AND (i.until_day IS NULL OR i.until_day > ?1)
				 ORDER BY l.position, l.id, i.position, i.id`).bind(first, last).all(),
		db.prepare(`SELECT t.*, u.name AS user_name FROM checklist_ticks t
				 JOIN users u ON u.id = t.user_id WHERE t.day BETWEEN ? AND ?`).bind(first, last).all(),
		readTodoTimes(db)
	]);
	const tickOf = new Map(ticks.results.map((tick) => [`${tick.day} ${tick.item_id}`, tick]));
	const extra = new Set([...worked.results, ...ticks.results].map((row) => row.day));
	const isClosed = (day) => !isOpen(opening, day) && !extra.has(day);
	const listsOn = (day) => {
		if (isClosed(day)) return [];
		const lists = /* @__PURE__ */ new Map();
		for (const row of items.results) if (row.from_day <= day && (row.until_day === null || row.until_day > day) && !timeOn(times, row.list_id, day)?.off) {
			const list = lists.get(row.list_id) ?? {
				id: row.list_id,
				name: row.list_name,
				items: []
			};
			const tick = tickOf.get(`${day} ${row.id}`);
			list.items.push(tick ? {
				row,
				tick
			} : { row });
			lists.set(row.list_id, list);
		}
		return [...lists.values()];
	};
	return {
		isClosed,
		listsOn
	};
}
var todayLists = new Hono().use(async (c, next) => {
	if (c.get("user").role !== "employee") fail("Ez az oldal az alkalmazottaké.", 403);
	await next();
}).get("/", async (c) => {
	const day = workDay();
	const userId = c.get("user").id;
	const [{ isClosed, listsOn }, times, works] = await Promise.all([
		readDays(c.env.DB, day, day),
		readTodoTimes(c.env.DB),
		c.env.DB.prepare("SELECT 1 FROM approved_assignments WHERE day = ? AND user_id = ?").bind(day, userId).first()
	]);
	return c.json({
		day,
		closed: isClosed(day),
		mine: Boolean(works),
		lists: listsOn(day).map((list) => ({
			id: list.id,
			name: list.name,
			from: timeOn(times, list.id, day)?.from ?? null,
			to: timeOn(times, list.id, day)?.to ?? null,
			phase: todoPhase(timeOn(times, list.id, day), day),
			items: list.items.map(({ row, tick }) => ({
				id: row.id,
				text: row.text,
				done: tick !== void 0,
				mineAt: tick?.user_id === userId ? tick.ticked_at : null
			}))
		}))
	});
}).put("/:item", async (c) => {
	const body = await readBody(c);
	const { done } = body;
	const day = workDay();
	if (typeof done !== "boolean") return fail("Hibás kérés.");
	if (text(body, "day") !== day) return fail("Új nap kezdődött, ezért frissült a lista. Pipáld ki újra, amit elvégeztél.", 409);
	const id = c.req.param("item");
	if (!await c.env.DB.prepare(`SELECT 1 FROM checklist_items
			 WHERE id = ?1 AND from_day <= ?2 AND (until_day IS NULL OR until_day > ?2)`).bind(id, day).first()) return fail("Ez a tétel már nincs a listán.", 404);
	const userId = c.get("user").id;
	await (done ? c.env.DB.prepare(`INSERT OR IGNORE INTO checklist_ticks (item_id, day, user_id, ticked_at)
					 VALUES (?, ?, ?, ?)`).bind(id, day, userId, Date.now()).run() : c.env.DB.prepare("DELETE FROM checklist_ticks WHERE item_id = ? AND day = ? AND user_id = ?").bind(id, day, userId).run());
	return c.json({ ok: true });
});
function parseList(body) {
	const name = text(body, "name").trim().replaceAll(/\s+/g, " ");
	if (!name || name.length > 40) fail("A lista neve 1 és 40 karakter közötti legyen.");
	const { items: raw } = body;
	if (!Array.isArray(raw)) return fail("Hibás kérés.");
	const items = raw.map((item) => typeof item === "string" ? item.trim().replaceAll(/\s+/g, " ") : "").filter(Boolean);
	if (items.length === 0) fail("Írj be legalább egy tételt.");
	if (items.length > MAX_ITEMS$1) fail(`Egy listán legfeljebb ${MAX_ITEMS$1} tétel lehet.`);
	const long = items.find((item) => item.length > MAX_TEXT);
	if (long) fail(`Egy tétel legfeljebb ${MAX_TEXT} karakter lehet. Túl hosszú: „${long.slice(0, 30)}…”`);
	const twice = items.find((item, index) => items.indexOf(item) !== index);
	if (twice) fail(`Ez a tétel kétszer szerepel: „${twice}”`);
	return {
		name,
		items,
		times: parseTodoTimes(body)
	};
}
async function readLists(db) {
	const [lists, items, times, opening] = await Promise.all([db.prepare("SELECT id, name FROM checklists WHERE archived = 0 ORDER BY position, id").all(), db.prepare("SELECT list_id, text FROM checklist_items WHERE until_day IS NULL ORDER BY position, id").all(), readTodoTimes(db), readOpening(db)]);
	const openDays = opening.findLast((row) => row.from_day <= today())?.days ?? "1111111";
	const closed = Array.from({ length: 7 }, (_, index) => openDays[index] === "0");
	return lists.results.map((list) => ({
		...list,
		closed,
		times: times.get(list.id),
		items: items.results.flatMap((item) => item.list_id === list.id ? [item.text] : [])
	}));
}
async function findList(db, id) {
	return (await db.prepare("SELECT id FROM checklists WHERE id = ? AND archived = 0").bind(id).first())?.id ?? fail("Nincs ilyen lista.", 404);
}
/** Lezárja a lista tételeit; ami csak ma került fel, annak nincs múltja, az törölhető. */
function closeItems(db, listId, keep = []) {
	const day = workDay();
	const kept = JSON.stringify(keep);
	const rest = "list_id = ?1 AND until_day IS NULL AND id NOT IN (SELECT value FROM json_each(?2))";
	return [db.prepare(`DELETE FROM checklist_items WHERE ${rest} AND from_day = ?3`).bind(listId, kept, day), db.prepare(`UPDATE checklist_items SET until_day = ?3 WHERE ${rest}`).bind(listId, kept, day)];
}
function saveTodoTimes(db, listId, times) {
	return [
		db.prepare("DELETE FROM checklist_times WHERE list_id = ?").bind(listId),
		db.prepare("DELETE FROM checklist_day_times WHERE list_id = ?").bind(listId),
		...times.flatMap((time, index) => time ? [db.prepare("INSERT INTO checklist_day_times (list_id, weekday, from_time, to_time) VALUES (?, ?, ?, ?)").bind(listId, index, time.off ? "off" : time.from, time.off ? null : time.to)] : [])
	];
}
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var checklists = new Hono().get("/", async (c) => c.json(await readLists(c.env.DB))).get("/days/:month", async (c) => {
	const month = c.req.param("month");
	if (!isMonth(month)) fail("Nincs ilyen hónap.", 404);
	const current = workDay();
	const days = daysIn(month).filter((day) => day <= current);
	const [{ listsOn }, times] = await Promise.all([readDays(c.env.DB, `${month}-01`, `${month}-31`), readTodoTimes(c.env.DB)]);
	const result = days.toReversed().flatMap((day) => {
		const lists = listsOn(day).map((list) => {
			const time = timeOn(times, list.id, day);
			const later = day === current && todoPhase(time, day) === "kesobb" && time?.from ? `majd ${todoTimeLabel(time.from)} órától` : null;
			return {
				id: list.id,
				name: list.name,
				from: time?.from ?? null,
				to: time?.to ?? null,
				items: list.items.map(({ row, tick }) => ({
					id: row.id,
					text: row.text,
					by: tick?.user_name ?? null,
					at: tick?.ticked_at ?? null,
					later: tick ? null : later
				}))
			};
		});
		return lists.length > 0 ? [{
			day,
			open: day === current,
			lists
		}] : [];
	});
	return c.json(result);
}).post("/", async (c) => {
	const { name, items, times } = parseList(await readBody(c));
	if ((await readLists(c.env.DB)).length >= MAX_LISTS) fail(`Legfeljebb ${MAX_LISTS} lista lehet.`);
	const id = crypto.randomUUID();
	const day = workDay();
	await c.env.DB.batch([
		...saveTodoTimes(c.env.DB, id, times),c.env.DB.prepare(`INSERT INTO checklists (id, name, position)
				 VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM checklists))`).bind(id, name), ...items.map((item, index) => c.env.DB.prepare("INSERT INTO checklist_items (id, list_id, text, position, from_day) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id, item, index, day))]);
	return c.json(await readLists(c.env.DB), 201);
}).put("/:id", async (c) => {
	const listId = await findList(c.env.DB, c.req.param("id"));
	const { name, items, times } = parseList(await readBody(c));
	await ensureTodoTimes(c.env.DB);
	const day = workDay();
	const { results: known } = await c.env.DB.prepare(`SELECT id, text FROM checklist_items WHERE list_id = ? AND (until_day IS NULL OR until_day = ?)
			 ORDER BY until_day IS NULL`).bind(listId, day).all();
	const idOf = new Map(known.map((item) => [item.text, item.id]));
	await c.env.DB.batch([
		c.env.DB.prepare("UPDATE checklists SET name = ? WHERE id = ?").bind(name, listId),
		...saveTodoTimes(c.env.DB, listId, times),
		...closeItems(c.env.DB, listId, items.flatMap((item) => idOf.get(item) ?? [])),
		...items.map((item, index) => {
			const id = idOf.get(item);
			return id ? c.env.DB.prepare("UPDATE checklist_items SET position = ?, until_day = NULL WHERE id = ?").bind(index, id) : c.env.DB.prepare("INSERT INTO checklist_items (id, list_id, text, position, from_day) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), listId, item, index, day);
		})
	]);
	return c.json(await readLists(c.env.DB));
}).post("/:id/delete", async (c) => {
	const listId = await findList(c.env.DB, c.req.param("id"));
	await c.env.DB.batch([...closeItems(c.env.DB, listId), c.env.DB.prepare("UPDATE checklists SET archived = 1 WHERE id = ?").bind(listId)]);
	return c.json(await readLists(c.env.DB));
});
// src/lib/limit.ts
var WINDOW_MS = 9e5;
/**
* Egy próbálkozást ír fel, és megmondja, belefér-e a keretbe. A számlálás a jelszó
* ellenőrzése előtt, egyetlen utasítással történik, így párhuzamos kérésekkel sem kerülhető meg.
*/
async function allowAttempt(db, key, max) {
	const now = Date.now();
	const row = await db.prepare(`INSERT INTO attempts (key, count, window_start) VALUES (?1, 1, ?2)
			 ON CONFLICT (key) DO UPDATE SET
				count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
				window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
			 RETURNING count`).bind(key, now, now - WINDOW_MS).first();
	return row !== null && row.count <= max;
}
async function clearAttempts(db, key) {
	await db.prepare("DELETE FROM attempts WHERE key = ? OR window_start <= ?").bind(key, Date.now() - WINDOW_MS).run();
}
// src/lib/session.ts
var LIFETIME_SECONDS = 2592e3;
function cookieFor(c) {
	const secure = new URL(c.req.url).protocol === "https:";
	return {
		secure,
		name: secure ? "__Host-napolizza" : "napolizza_dev"
	};
}
async function digest(token) {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Buffer.from(bytes).toString("hex");
}
async function startSession(c, db, userId) {
	const token = Buffer.from(crypto.getRandomValues(/* @__PURE__ */ new Uint8Array(32))).toString("base64url");
	const now = Date.now();
	await db.batch([db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now), db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").bind(await digest(token), userId, now + LIFETIME_SECONDS * 1e3)]);
	const { name, secure } = cookieFor(c);
	setCookie(c, name, token, {
		httpOnly: true,
		maxAge: LIFETIME_SECONDS,
		path: "/",
		sameSite: "Lax",
		secure
	});
}
async function readSession(c, db) {
	const token = getCookie(c, cookieFor(c).name);
	if (!token) return null;
	return db.prepare(`SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
			 WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.archived_at IS NULL`).bind(await digest(token), Date.now()).first();
}
async function endSession(c, db) {
	const { name, secure } = cookieFor(c);
	const token = getCookie(c, name);
	if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await digest(token)).run();
	deleteCookie(c, name, {
		path: "/",
		secure
	});
}
// src/materials.ts
var DAY_MS = 864e5;
async function readAll(db) {
	const { results } = await db.prepare("SELECT * FROM materials").all();
	const collator = new Intl.Collator("hu", { numeric: true });
	return results.map((row) => ({
		id: row.id,
		title: row.title,
		category: row.category,
		url: row.url,
		file: row.file_name === null ? null : {
			name: row.file_name,
			type: row.content_type ?? "",
			size: row.size ?? 0
		}
	})).toSorted((a, b) => collator.compare(a.category, b.category) || collator.compare(a.title, b.title));
}
async function findMaterial(db, id) {
	return await db.prepare("SELECT * FROM materials WHERE id = ?").bind(id).first() ?? fail("Ez az anyag már nincs meg.", 404);
}
/** "bytes=10-20", "bytes=10-" és "bytes=-5" alakok; a videók tekeréséhez kell. */
function parseRange(header, size) {
	const [, first = "", last = ""] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
	if (!first && !last) return null;
	const start = first ? Number(first) : Math.max(0, size - Number(last));
	const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
	return {
		start,
		end,
		valid: start <= end
	};
}
/** Minden bejelentkezett felhasználó láthatja. */
var materials = new Hono().get("/", async (c) => c.json(await readAll(c.env.DB))).get("/:id/file", async (c) => {
	const row = await findMaterial(c.env.DB, c.req.param("id"));
	if (row.file_name === null || row.size === null) return fail("Ehhez az anyaghoz nem tartozik fájl.", 404);
	const range = parseRange(c.req.header("Range"), row.size);
	if (range && !range.valid) return c.body(null, 416, { "Content-Range": `bytes */${row.size}` });
	const object = await c.env.FILES.get(row.id, range ? { range: {
		offset: range.start,
		length: range.end - range.start + 1
	} } : {});
	if (!object) return fail("A fájl nem található.", 404);
	const mode = c.req.query("letoltes") === void 0 ? "inline" : "attachment";
	const headers = {
		"Content-Type": row.content_type ?? "application/octet-stream",
		"Content-Disposition": `${mode}; filename*=UTF-8''${encodeURIComponent(row.file_name).replaceAll("'", "%27")}`,
		"Content-Length": String(range ? range.end - range.start + 1 : row.size),
		"Accept-Ranges": "bytes",
		"Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
	};
	if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${row.size}`;
	return c.body(object.body, range ? 206 : 200, headers);
});
function parseTexts(body) {
	const read = (key, label, max) => {
		const value = text(body, key).trim().replaceAll(/\s+/g, " ");
		return value && value.length <= max ? value : fail(`${label} 1 és ${max} karakter közötti legyen.`);
	};
	return {
		title: read("title", "A cím", 100),
		category: read("category", "A kategória", 40)
	};
}
function parseUrl(value) {
	const trimmed = value.trim();
	const url = URL.parse(/^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
	if (!url || url.protocol !== "https:" && url.protocol !== "http:" || !url.hostname.includes(".") || url.href.length > 1e3) return fail("Ez nem érvényes link. Másold be a teljes címet, például: https://youtu.be/…");
	return url.href;
}
/** A közös írásmód szerint menti, hogy a "tészta" és a "Tészta" ne legyen két kategória. */
async function sameCategory(db, category) {
	const known = (await readAll(db)).map((item) => item.category);
	const lower = category.toLocaleLowerCase("hu");
	return known.find((name) => name.toLocaleLowerCase("hu") === lower) ?? category;
}
async function findUpload(db, id) {
	return await db.prepare("SELECT * FROM material_uploads WHERE id = ?").bind(id).first() ?? fail("Ez a feltöltés megszakadt. Kezdd újra.", 404);
}
async function dropUpload(env, row) {
	await env.FILES.resumeMultipartUpload(row.id, row.upload_id).abort().catch(() => void 0);
	await env.DB.prepare("DELETE FROM material_uploads WHERE id = ?").bind(row.id).run();
}
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var materialAdmin = new Hono().post("/uploads", async (c) => {
	const body = await readBody(c);
	const name = text(body, "name").trim().slice(-150);
	const type = FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""];
	const { size } = body;
	if (!type || !name.includes(".")) return fail("PDF, kép (JPG, PNG, WebP, GIF) vagy videó (MP4, MOV, WebM) tölthető fel.");
	if (typeof size !== "number" || !Number.isInteger(size) || size < 1) return fail("Ez a fájl üres.");
	if (size > 524288e3) return fail("A fájl legfeljebb 500 MB lehet. Hosszabb videót tölts fel YouTube-ra, és add meg a linkjét.");
	const { results: old } = await c.env.DB.prepare("SELECT * FROM material_uploads WHERE created_at < ? LIMIT 5").bind(Date.now() - DAY_MS).all();
	await Promise.all(old.map((row) => dropUpload(c.env, row)));
	const id = crypto.randomUUID();
	const upload = await c.env.FILES.createMultipartUpload(id, { httpMetadata: { contentType: type } });
	await c.env.DB.prepare(`INSERT INTO material_uploads (id, upload_id, file_name, content_type, size, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`).bind(id, upload.uploadId, name, type, size, Date.now()).run();
	return c.json({ id }, 201);
}).put("/uploads/:id/parts/:part", async (c) => {
	const row = await findUpload(c.env.DB, c.req.param("id"));
	const part = Number(c.req.param("part"));
	const count = Math.ceil(row.size / PART_SIZE);
	if (!Number.isInteger(part) || part < 1 || part > count) return fail("Hibás feltöltés.");
	const expected = part < count ? PART_SIZE : row.size - (count - 1) * PART_SIZE;
	if (Number(c.req.header("Content-Length")) !== expected) return fail("Hibás feltöltés.");
	const bytes = await c.req.arrayBuffer();
	if (bytes.byteLength !== expected) return fail("Hibás feltöltés.");
	const { etag } = await c.env.FILES.resumeMultipartUpload(row.id, row.upload_id).uploadPart(part, bytes);
	return c.json({ etag });
}).post("/uploads/:id/cancel", async (c) => {
	await dropUpload(c.env, await findUpload(c.env.DB, c.req.param("id")));
	return c.json({ ok: true });
}).post("/", async (c) => {
	const body = await readBody(c);
	const { title, category: typed } = parseTexts(body);
	const category = await sameCategory(c.env.DB, typed);
	const uploadId = text(body, "upload");
	if (!uploadId) {
		await c.env.DB.prepare("INSERT INTO materials (id, title, category, url, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), title, category, parseUrl(text(body, "url")), Date.now()).run();
		return c.json(await readAll(c.env.DB), 201);
	}
	const row = await findUpload(c.env.DB, uploadId);
	const { etags } = body;
	const parts = (Array.isArray(etags) ? etags : []).flatMap((etag, index) => typeof etag === "string" ? [{
		partNumber: index + 1,
		etag
	}] : []);
	if (parts.length !== Math.ceil(row.size / 5242880)) return fail("A feltöltés nem teljes. Próbáld újra.");
	try {
		await c.env.FILES.resumeMultipartUpload(row.id, row.upload_id).complete(parts);
	} catch (error) {
		console.error(JSON.stringify({
			message: "Feltöltés lezárása",
			error: String(error)
		}));
		return fail("A feltöltés nem teljes. Próbáld újra.");
	}
	await c.env.DB.batch([c.env.DB.prepare(`INSERT INTO materials (id, title, category, file_name, content_type, size, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(row.id, title, category, row.file_name, row.content_type, row.size, Date.now()), c.env.DB.prepare("DELETE FROM material_uploads WHERE id = ?").bind(row.id)]);
	return c.json(await readAll(c.env.DB), 201);
}).put("/:id", async (c) => {
	const row = await findMaterial(c.env.DB, c.req.param("id"));
	const body = await readBody(c);
	const { title, category } = parseTexts(body);
	await c.env.DB.prepare("UPDATE materials SET title = ?, category = ?, url = ? WHERE id = ?").bind(title, category.toLocaleLowerCase("hu") === row.category.toLocaleLowerCase("hu") ? category : await sameCategory(c.env.DB, category), row.url === null ? null : parseUrl(text(body, "url")), row.id).run();
	return c.json(await readAll(c.env.DB));
}).post("/:id/delete", async (c) => {
	const row = await findMaterial(c.env.DB, c.req.param("id"));
	await c.env.DB.prepare("DELETE FROM materials WHERE id = ?").bind(row.id).run();
	if (row.file_name !== null) await c.env.FILES.delete(row.id);
	return c.json(await readAll(c.env.DB));
});
// src/pizzas.ts – Új pizzák: útmutató az új pizzák elkészítéséhez (leírás + képek).
var PIZZA_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS pizzas (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		ingredients TEXT NOT NULL DEFAULT '',
		description TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS pizza_images (
		id TEXT PRIMARY KEY,
		pizza_id TEXT NOT NULL REFERENCES pizzas(id) ON DELETE CASCADE,
		content_type TEXT NOT NULL,
		size INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS pizza_images_pizza ON pizza_images (pizza_id, created_at)`
];
var pizzaTablesReady = false;
async function ensurePizzaTables(db) {
	if (pizzaTablesReady) return;
	await db.batch(PIZZA_SCHEMA.map((sql) => db.prepare(sql)));
	pizzaTablesReady = true;
}
var PIZZA_MAX_IMAGES = 12;
var PIZZA_IMAGE_MAX = 10485760;
var PIZZA_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
var pizzaKey = (imageId) => `pizza/${imageId}`;
/** A fájl elejéből ellenőrzi, hogy tényleg kép-e (nem elég, amit a böngésző mond). */
function imageType(bytes) {
	const b = new Uint8Array(bytes.slice(0, 12));
	if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
	if (b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) return "image/png";
	if (b[0] === 71 && b[1] === 73 && b[2] === 70 && b[3] === 56) return "image/gif";
	if (b[0] === 82 && b[1] === 73 && b[2] === 70 && b[3] === 70 && b[8] === 87 && b[9] === 69 && b[10] === 66 && b[11] === 80) return "image/webp";
	return null;
}
async function readPizzas(db) {
	await ensurePizzaTables(db);
	const [{ results: rows }, { results: images }] = await db.batch([db.prepare("SELECT * FROM pizzas ORDER BY created_at DESC"), db.prepare("SELECT id, pizza_id FROM pizza_images ORDER BY created_at, id")]);
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		ingredients: row.ingredients,
		description: row.description,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		images: images.filter((image) => image.pizza_id === row.id).map((image) => image.id)
	}));
}
async function findPizza(db, id) {
	await ensurePizzaTables(db);
	return await db.prepare("SELECT * FROM pizzas WHERE id = ?").bind(id).first() ?? fail("Ez a pizza már nincs meg.", 404);
}
function parsePizza(body) {
	const name = text(body, "name").trim().replaceAll(/\s+/g, " ");
	if (!name || name.length > 80) fail("A pizza neve 1 és 80 karakter közötti legyen.");
	const block = (key, label, max) => {
		const value = text(body, key).replaceAll("\r\n", "\n").replaceAll(/[ \t]+$/gm, "").replaceAll(/\n{3,}/g, "\n\n").trim();
		if (value.length > max) fail(`${label} legfeljebb ${max} karakter lehet.`);
		return value;
	};
	return {
		name,
		ingredients: block("ingredients", "A hozzávalók", 3e3),
		description: block("description", "Az elkészítés leírása", 12e3)
	};
}
/** Minden bejelentkezett felhasználó láthatja. */
var pizzas = new Hono().get("/", async (c) => c.json(await readPizzas(c.env.DB))).get("/images/:id", async (c) => {
	await ensurePizzaTables(c.env.DB);
	const row = await c.env.DB.prepare("SELECT * FROM pizza_images WHERE id = ?").bind(c.req.param("id")).first();
	if (!row) return fail("Ez a kép már nincs meg.", 404);
	const object = await c.env.FILES.get(pizzaKey(row.id));
	if (!object) return fail("A kép nem található.", 404);
	return c.body(object.body, 200, {
		"Content-Type": row.content_type,
		"Content-Length": String(row.size),
		"Cache-Control": "private, max-age=31536000, immutable",
		"Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
	});
});
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be. */
var pizzaAdmin = new Hono().post("/", async (c) => {
	await ensurePizzaTables(c.env.DB);
	const { name, ingredients, description } = parsePizza(await readBody(c));
	const id = crypto.randomUUID();
	const now = Date.now();
	await c.env.DB.prepare("INSERT INTO pizzas (id, name, ingredients, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, name, ingredients, description, now, now).run();
	return c.json({ id, pizzas: await readPizzas(c.env.DB) }, 201);
}).put("/:id", async (c) => {
	const row = await findPizza(c.env.DB, c.req.param("id"));
	const { name, ingredients, description } = parsePizza(await readBody(c));
	await c.env.DB.prepare("UPDATE pizzas SET name = ?, ingredients = ?, description = ?, updated_at = ? WHERE id = ?").bind(name, ingredients, description, Date.now(), row.id).run();
	return c.json(await readPizzas(c.env.DB));
}).post("/:id/delete", async (c) => {
	const row = await findPizza(c.env.DB, c.req.param("id"));
	const { results: images } = await c.env.DB.prepare("SELECT id FROM pizza_images WHERE pizza_id = ?").bind(row.id).all();
	await c.env.DB.batch([c.env.DB.prepare("DELETE FROM pizza_images WHERE pizza_id = ?").bind(row.id), c.env.DB.prepare("DELETE FROM pizzas WHERE id = ?").bind(row.id)]);
	if (images.length > 0) await c.env.FILES.delete(images.map((image) => pizzaKey(image.id)));
	return c.json(await readPizzas(c.env.DB));
}).post("/:id/images", async (c) => {
	const row = await findPizza(c.env.DB, c.req.param("id"));
	const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM pizza_images WHERE pizza_id = ?").bind(row.id).first("n");
	if (count >= PIZZA_MAX_IMAGES) fail(`Egy pizzához legfeljebb ${PIZZA_MAX_IMAGES} kép tartozhat.`);
	const bytes = await c.req.arrayBuffer();
	if (bytes.byteLength === 0) fail("Ez a kép üres.");
	if (bytes.byteLength > PIZZA_IMAGE_MAX) fail("A kép legfeljebb 10 MB lehet.");
	const type = imageType(bytes);
	if (!type || !PIZZA_IMAGE_TYPES.includes(type)) fail("Csak JPG, PNG, WebP vagy GIF kép tölthető fel.");
	const id = crypto.randomUUID();
	await c.env.FILES.put(pizzaKey(id), bytes, { httpMetadata: { contentType: type } });
	await c.env.DB.batch([c.env.DB.prepare("INSERT INTO pizza_images (id, pizza_id, content_type, size, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, row.id, type, bytes.byteLength, Date.now()), c.env.DB.prepare("UPDATE pizzas SET updated_at = ? WHERE id = ?").bind(Date.now(), row.id)]);
	return c.json(await readPizzas(c.env.DB), 201);
}).post("/images/:imageId/delete", async (c) => {
	await ensurePizzaTables(c.env.DB);
	const image = await c.env.DB.prepare("SELECT id FROM pizza_images WHERE id = ?").bind(c.req.param("imageId")).first();
	if (!image) return fail("Ez a kép már nincs meg.", 404);
	await c.env.DB.prepare("DELETE FROM pizza_images WHERE id = ?").bind(image.id).run();
	await c.env.FILES.delete(pizzaKey(image.id));
	return c.json(await readPizzas(c.env.DB));
});
// src/nyitas.ts – Nyitás: a kollégák nyitáskor beírják, hány tészta van aznapra, és lefotózzák a nyitó pizzát.
var NYITAS_SCHEMA = [`CREATE TABLE IF NOT EXISTS opening_reports (
		day TEXT PRIMARY KEY,
		dough INTEGER NOT NULL,
		image_id TEXT NOT NULL,
		content_type TEXT NOT NULL,
		size INTEGER NOT NULL,
		user_id TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`];
var nyitasTablesReady = false;
async function ensureNyitasTables(db) {
	if (nyitasTablesReady) return;
	await db.batch(NYITAS_SCHEMA.map((sql) => db.prepare(sql)));
	nyitasTablesReady = true;
}
var nyitasKey = (imageId) => `nyitas/${imageId}`;
async function readNyitas(db) {
	await ensureNyitasTables(db);
	const { results } = await db.prepare(`SELECT r.*, u.name AS user_name FROM opening_reports r LEFT JOIN users u ON u.id = r.user_id
		ORDER BY r.day DESC LIMIT 60`).all();
	return {
		today: today(),
		reports: results.map((row) => ({
			day: row.day,
			dough: row.dough,
			image: row.image_id,
			userName: row.user_name ?? "ismeretlen",
			at: row.created_at
		}))
	};
}
/** Minden bejelentkezett felhasználó láthatja és beküldheti (csak a mai napra). */
var nyitas = new Hono().get("/", async (c) => c.json(await readNyitas(c.env.DB))).get("/images/:id", async (c) => {
	await ensureNyitasTables(c.env.DB);
	const row = await c.env.DB.prepare("SELECT * FROM opening_reports WHERE image_id = ?").bind(c.req.param("id")).first();
	if (!row) return fail("Ez a kép már nincs meg.", 404);
	const object = await c.env.FILES.get(nyitasKey(row.image_id));
	if (!object) return fail("A kép nem található.", 404);
	return c.body(object.body, 200, {
		"Content-Type": row.content_type,
		"Content-Length": String(row.size),
		"Cache-Control": "private, max-age=31536000, immutable",
		"Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
	});
}).post("/", async (c) => {
	await ensureNyitasTables(c.env.DB);
	const raw = c.req.query("dough") ?? "";
	if (!/^\d{1,4}$/.test(raw) || Number(raw) > 2e3) fail("Írd be, hány tészta van ma (egy szám).");
	const bytes = await c.req.arrayBuffer();
	if (bytes.byteLength === 0) fail("Csatold a nyitó pizza fotóját.");
	if (bytes.byteLength > PIZZA_IMAGE_MAX) fail("A kép legfeljebb 10 MB lehet.");
	const type = imageType(bytes);
	if (!type || !PIZZA_IMAGE_TYPES.includes(type)) fail("Csak JPG, PNG, WebP vagy GIF kép tölthető fel.");
	const day = today();
	const old = await c.env.DB.prepare("SELECT image_id FROM opening_reports WHERE day = ?").bind(day).first();
	const id = crypto.randomUUID();
	await c.env.FILES.put(nyitasKey(id), bytes, { httpMetadata: { contentType: type } });
	await c.env.DB.prepare(`INSERT INTO opening_reports (day, dough, image_id, content_type, size, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (day) DO UPDATE SET dough = excluded.dough, image_id = excluded.image_id, content_type = excluded.content_type,
			size = excluded.size, user_id = excluded.user_id, created_at = excluded.created_at`).bind(day, Number(raw), id, type, bytes.byteLength, c.get("user").id, Date.now()).run();
	if (old) await c.env.FILES.delete(nyitasKey(old.image_id));
	return c.json(await readNyitas(c.env.DB), 201);
});
/** Az útvonal csak az admin-ellenőrzés mögé köthető be. */
var nyitasAdmin = new Hono().post("/:day/delete", async (c) => {
	await ensureNyitasTables(c.env.DB);
	const row = await c.env.DB.prepare("SELECT image_id FROM opening_reports WHERE day = ?").bind(c.req.param("day")).first();
	if (!row) return fail("Ez a bejegyzés már nincs meg.", 404);
	await c.env.DB.prepare("DELETE FROM opening_reports WHERE day = ?").bind(c.req.param("day")).run();
	await c.env.FILES.delete(nyitasKey(row.image_id));
	return c.json(await readNyitas(c.env.DB));
});
// src/chat.ts – Üzenetek: közös csapat-beszélgetés, témacsoportok és privát üzenetek.
var CHAT_SCHEMA = [`CREATE TABLE IF NOT EXISTS chat_rooms (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('team', 'group', 'dm')),
		name TEXT,
		dm_key TEXT UNIQUE,
		created_by TEXT,
		created_at INTEGER NOT NULL
	)`, `CREATE TABLE IF NOT EXISTS chat_members (
		room_id TEXT NOT NULL REFERENCES chat_rooms (id) ON DELETE CASCADE,
		user_id TEXT NOT NULL,
		member INTEGER NOT NULL DEFAULT 1,
		last_read INTEGER NOT NULL DEFAULT 0,
		muted INTEGER NOT NULL DEFAULT 0,
		seen_at INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (room_id, user_id)
	)`, `CREATE INDEX IF NOT EXISTS chat_members_user ON chat_members (user_id)`, `CREATE TABLE IF NOT EXISTS chat_messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		room_id TEXT NOT NULL REFERENCES chat_rooms (id) ON DELETE CASCADE,
		user_id TEXT NOT NULL,
		body TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		deleted_at INTEGER
	)`, `CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages (room_id, id)`, `INSERT OR IGNORE INTO chat_rooms (id, kind, name, created_at) VALUES ('csapat', 'team', 'Csapat', 0)`];
var chatTablesReady = false;
var CHAT_MESSAGE_COLUMNS = [["kind", "TEXT NOT NULL DEFAULT 'text'"], ["image_id", "TEXT"], ["content_type", "TEXT"], ["size", "INTEGER"]];
async function ensureChatTables(db) {
	if (chatTablesReady) return;
	await db.batch([...CHAT_SCHEMA, `CREATE TABLE IF NOT EXISTS chat_polls (
		message_id INTEGER PRIMARY KEY REFERENCES chat_messages (id) ON DELETE CASCADE,
		question TEXT NOT NULL,
		options TEXT NOT NULL,
		multi INTEGER NOT NULL DEFAULT 0,
		closed_at INTEGER
	)`, `CREATE TABLE IF NOT EXISTS chat_votes (
		message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
		user_id TEXT NOT NULL,
		choice INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (message_id, user_id, choice)
	)`].map((sql) => db.prepare(sql)));
	const { results } = await db.prepare("PRAGMA table_info(chat_messages)").all();
	const have = new Set(results.map((row) => row.name));
	for (const [name, type] of CHAT_MESSAGE_COLUMNS) if (!have.has(name)) await db.prepare(`ALTER TABLE chat_messages ADD COLUMN ${name} ${type}`).run().catch((error) => {
		if (!String(error).includes("duplicate column")) throw error;
	});
	chatTablesReady = true;
}
var chatImageKey = (imageId) => `chat/${imageId}`;
var CHAT_POLL_MAX = 10;
/** Az üzenet rövid szöveges alakja (lista, értesítés). */
function chatPreview(kind, body, question) {
	if (kind === "image") return body ? `📷 ${body}` : "📷 Fénykép";
	if (kind === "poll") return `📊 Szavazás: ${question ?? body}`;
	return body;
}
var CHAT_TEAM = "csapat";
var CHAT_MAX_TEXT = 2e3;
var CHAT_PAGE = 150;
/** Ennyi ideig nem küldünk értesítést annak, aki épp nézi a beszélgetést. */
var CHAT_SEEN_MS = 2e4;
var chatName = (body) => {
	const name = text(body, "name").trim().replaceAll(/\s+/g, " ");
	if (name.length < 2 || name.length > 60) fail("A csoport neve 2 és 60 karakter közötti legyen.");
	return name;
};
/** Akik használják az Üzeneteket (a csak pultosok nem látják). */
async function activePeople(db) {
	const { results } = await db.prepare(`SELECT id, name FROM users WHERE archived_at IS NULL AND NOT ${ONLY_PULTOS_SQL} ORDER BY name COLLATE NOCASE`).all();
	return results;
}
async function chatMemberIds(db, room) {
	if (room.kind === "team") return (await activePeople(db)).map((row) => row.id);
	const { results } = await db.prepare(`SELECT m.user_id FROM chat_members m JOIN users u ON u.id = m.user_id
		WHERE m.room_id = ? AND m.member = 1 AND u.archived_at IS NULL AND NOT ${ONLY_PULTOS_SQL}`).bind(room.id).all();
	return results.map((row) => row.user_id);
}
/** A szoba, ha a felhasználó benne van; különben hiba. */
async function chatRoomFor(db, roomId, user) {
	await ensureChatTables(db);
	const room = await db.prepare("SELECT * FROM chat_rooms WHERE id = ?").bind(roomId).first();
	if (!room) return fail("Ez a beszélgetés már nincs meg.", 404);
	if (room.kind !== "team") {
		const row = await db.prepare("SELECT member FROM chat_members WHERE room_id = ? AND user_id = ?").bind(room.id, user.id).first();
		if (!row || row.member !== 1) return fail("Ebben a beszélgetésben nem vagy benne.", 403);
	}
	return room;
}
var chatCanManage = (room, user) => room.kind === "group" && (room.created_by === user.id || user.role === "admin");
async function chatRoomTitle(db, room, userId) {
	if (room.kind !== "dm") return room.name ?? "Csapat";
	const other = await db.prepare("SELECT u.name FROM chat_members m JOIN users u ON u.id = m.user_id WHERE m.room_id = ? AND m.user_id != ?").bind(room.id, userId).first("name");
	return other ?? "Privát beszélgetés";
}
/** Új felhasználónak a régi csapat-üzenetek ne számítsanak olvasatlannak. */
async function ensureTeamRow(db, userId) {
	await db.prepare(`INSERT OR IGNORE INTO chat_members (room_id, user_id, last_read)
		VALUES (?1, ?2, (SELECT COALESCE(MAX(id), 0) FROM chat_messages WHERE room_id = ?1))`).bind(CHAT_TEAM, userId).run();
}
async function readChatList(db, user) {
	await ensureChatTables(db);
	await ensureTeamRow(db, user.id);
	const [{ results: rooms }, people] = await Promise.all([db.prepare(`SELECT r.*, m.last_read, m.muted,
			(SELECT u.name FROM chat_members o JOIN users u ON u.id = o.user_id WHERE r.kind = 'dm' AND o.room_id = r.id AND o.user_id != ?1) AS other_name,
			(SELECT COUNT(*) FROM chat_members o JOIN users u ON u.id = o.user_id WHERE o.room_id = r.id AND o.member = 1 AND u.archived_at IS NULL) AS member_count,
			(SELECT COUNT(*) FROM chat_messages x WHERE x.room_id = r.id AND x.id > m.last_read AND x.user_id != ?1 AND x.deleted_at IS NULL) AS unread,
			(SELECT o.user_id FROM chat_members o WHERE r.kind = 'dm' AND o.room_id = r.id AND o.user_id != ?1) AS other_id,
			lm.id AS last_id, lm.body AS last_body, lm.kind AS last_kind, (SELECT question FROM chat_polls WHERE message_id = lm.id) AS last_question, lm.created_at AS last_at, lm.user_id AS last_user, lu.name AS last_name
		FROM chat_members m JOIN chat_rooms r ON r.id = m.room_id
		LEFT JOIN chat_messages lm ON lm.id = (SELECT MAX(id) FROM chat_messages WHERE room_id = r.id AND deleted_at IS NULL)
		LEFT JOIN users lu ON lu.id = lm.user_id
		WHERE m.user_id = ?1 AND (r.kind = 'team' OR m.member = 1)`).bind(user.id).all(), activePeople(db)]);
	const list = rooms.map((row) => ({
		id: row.id,
		kind: row.kind,
		name: row.kind === "dm" ? row.other_name ?? "Volt kolléga" : row.name,
		otherId: row.kind === "dm" ? row.other_id : null,
		members: row.kind === "team" ? people.length : row.member_count,
		unread: row.unread,
		muted: row.muted === 1,
		last: row.last_id ? {
			name: row.last_name ?? "Volt kolléga",
			mine: row.last_user === user.id,
			text: ((t) => t.length > 120 ? `${t.slice(0, 120)}…` : t)(chatPreview(row.last_kind, row.last_body, row.last_question)),
			at: row.last_at
		} : null
	}));
	list.sort((a, b) => (a.kind === "team" ? -1 : 0) - (b.kind === "team" ? -1 : 0) || (b.last?.at ?? 0) - (a.last?.at ?? 0) || a.name.localeCompare(b.name, "hu"));
	return {
		me: user.id,
		rooms: list,
		unread: list.reduce((sum, room) => sum + room.unread, 0),
		people: people.filter((row) => row.id !== user.id)
	};
}
async function readChatRoom(db, room, user) {
	const [{ results }, row, memberIds, people, title] = await Promise.all([
		db.prepare(`SELECT * FROM (SELECT x.*, u.name AS user_name FROM chat_messages x LEFT JOIN users u ON u.id = x.user_id
			WHERE x.room_id = ? ORDER BY x.id DESC LIMIT ?) ORDER BY id`).bind(room.id, CHAT_PAGE).all(),
		db.prepare("SELECT muted FROM chat_members WHERE room_id = ? AND user_id = ?").bind(room.id, user.id).first(),
		chatMemberIds(db, room),
		activePeople(db),
		chatRoomTitle(db, room, user.id)
	]);
	const names = new Map(people.map((p) => [p.id, p.name]));
	const lastId = results.at(-1)?.id ?? 0;
	const pollIds = results.filter((m) => m.kind === "poll" && !m.deleted_at).map((m) => m.id);
	const polls = new Map();
	if (pollIds.length > 0) {
		const [{ results: pollRows }, { results: voteRows }] = await Promise.all([db.prepare("SELECT * FROM chat_polls WHERE message_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(pollIds)).all(), db.prepare("SELECT v.*, u.name AS user_name FROM chat_votes v LEFT JOIN users u ON u.id = v.user_id WHERE v.message_id IN (SELECT value FROM json_each(?)) ORDER BY v.created_at").bind(JSON.stringify(pollIds)).all()]);
		for (const row of pollRows) {
			const votes = voteRows.filter((v) => v.message_id === row.message_id);
			polls.set(row.message_id, {
				question: row.question,
				multi: row.multi === 1,
				closed: row.closed_at !== null,
				voters: new Set(votes.map((v) => v.user_id)).size,
				options: JSON.parse(row.options).map((label, index) => {
					const mine = votes.filter((v) => v.choice === index);
					return { label, count: mine.length, me: mine.some((v) => v.user_id === user.id), names: mine.map((v) => v.user_name ?? "Volt kolléga") };
				})
			});
		}
	}
	await db.prepare(`INSERT INTO chat_members (room_id, user_id, last_read, seen_at) VALUES (?1, ?2, ?3, ?4)
		ON CONFLICT (room_id, user_id) DO UPDATE SET last_read = MAX(last_read, excluded.last_read), seen_at = excluded.seen_at`).bind(room.id, user.id, lastId, Date.now()).run();
	const canManage = chatCanManage(room, user);
	return {
		room: {
			id: room.id,
			kind: room.kind,
			name: title,
			muted: row?.muted === 1,
			canManage,
			canLeave: room.kind === "group",
			otherId: room.kind === "dm" ? memberIds.find((id) => id !== user.id) ?? null : null,
			createdBy: room.created_by ? names.get(room.created_by) ?? "Volt kolléga" : null,
			members: memberIds.map((id) => ({ id, name: names.get(id) ?? "?" })).sort((a, b) => a.name.localeCompare(b.name, "hu"))
		},
		people: canManage ? people : void 0,
		me: user.id,
		messages: results.map((m) => ({
			id: m.id,
			userId: m.user_id,
			name: m.user_name ?? "Volt kolléga",
			mine: m.user_id === user.id,
			kind: m.kind ?? "text",
			text: m.deleted_at ? null : m.body,
			image: m.deleted_at || m.kind !== "image" ? null : m.image_id,
			poll: m.deleted_at ? null : polls.get(m.id) ?? null,
			canClose: !m.deleted_at && m.kind === "poll" && (m.user_id === user.id || user.role === "admin"),
			deleted: m.deleted_at !== null,
			at: m.created_at,
			canDelete: !m.deleted_at && (m.user_id === user.id || user.role === "admin" && room.kind !== "dm")
		}))
	};
}
async function notifyChat(db, room, sender, raw) {
	const body = raw.length > 0 ? raw : "Új üzenet";
	const ids = (await chatMemberIds(db, room)).filter((id) => id !== sender.id);
	if (ids.length === 0) return;
	const { results } = await db.prepare("SELECT user_id FROM chat_members WHERE room_id = ? AND (muted = 1 OR seen_at > ?)").bind(room.id, Date.now() - CHAT_SEEN_MS).all();
	const skip = new Set(results.map((row) => row.user_id));
	const to = ids.filter((id) => !skip.has(id));
	if (to.length === 0) return;
	const short = body.length > 160 ? `${body.slice(0, 160)}…` : body;
	await notifyUsers(db, to, {
		title: room.kind === "dm" ? sender.name : `${room.name ?? "Csapat"} · ${sender.name}`,
		body: short,
		url: `/#/uzenetek/${room.id}`,
		tag: `chat-${room.id}`
	});
}
function parseMemberIds(body, people, meId) {
	const raw = body["members"];
	if (!Array.isArray(raw)) return fail("Hibás kérés.");
	const known = new Set(people.map((p) => p.id));
	return [...new Set(raw.filter((id) => typeof id === "string" && known.has(id) && id !== meId))];
}
var chat = new Hono().get("/", async (c) => c.json(await readChatList(c.env.DB, c.get("user")))).get("/unread", async (c) => {
	await ensureChatTables(c.env.DB);
	const user = c.get("user");
	await ensureTeamRow(c.env.DB, user.id);
	const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM chat_members m JOIN chat_rooms r ON r.id = m.room_id
		JOIN chat_messages x ON x.room_id = m.room_id AND x.id > m.last_read AND x.user_id != m.user_id AND x.deleted_at IS NULL
		WHERE m.user_id = ? AND (r.kind = 'team' OR m.member = 1)`).bind(user.id).first("n");
	return c.json({ count: count ?? 0 });
}).post("/dm", async (c) => {
	await ensureChatTables(c.env.DB);
	const user = c.get("user");
	const otherId = text(await readBody(c), "userId");
	const other = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ? AND archived_at IS NULL AND NOT ${ONLY_PULTOS_SQL}`).bind(otherId).first();
	if (!other || other.id === user.id) return fail("Nincs ilyen kolléga.", 404);
	const key = [user.id, other.id].sort().join("|");
	const found = await c.env.DB.prepare("SELECT id FROM chat_rooms WHERE dm_key = ?").bind(key).first("id");
	if (found) return c.json({ id: found });
	const id = crypto.randomUUID();
	await c.env.DB.batch([
		c.env.DB.prepare("INSERT INTO chat_rooms (id, kind, dm_key, created_by, created_at) VALUES (?, 'dm', ?, ?, ?)").bind(id, key, user.id, Date.now()),
		c.env.DB.prepare("INSERT INTO chat_members (room_id, user_id) VALUES (?, ?), (?, ?)").bind(id, user.id, id, other.id)
	]);
	return c.json({ id }, 201);
}).post("/groups", async (c) => {
	await ensureChatTables(c.env.DB);
	const user = c.get("user");
	const body = await readBody(c);
	const name = chatName(body);
	const members = parseMemberIds(body, await activePeople(c.env.DB), user.id);
	if (members.length === 0) fail("Válassz legalább egy kollégát a csoportba.");
	const id = crypto.randomUUID();
	await c.env.DB.batch([c.env.DB.prepare("INSERT INTO chat_rooms (id, kind, name, created_by, created_at) VALUES (?, 'group', ?, ?, ?)").bind(id, name, user.id, Date.now()), ...[user.id, ...members].map((uid) => c.env.DB.prepare("INSERT INTO chat_members (room_id, user_id) VALUES (?, ?)").bind(id, uid))]);
	return c.json({ id }, 201);
}).get("/rooms/:id", async (c) => {
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), c.get("user"));
	return c.json(await readChatRoom(c.env.DB, room, c.get("user")));
}).post("/rooms/:id/messages", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const body = text(await readBody(c), "text").replaceAll("\r\n", "\n").trim();
	if (!body) fail("Írj valamit az üzenetbe.");
	if (body.length > CHAT_MAX_TEXT) fail(`Az üzenet legfeljebb ${CHAT_MAX_TEXT} karakter lehet.`);
	if (room.kind === "dm" && (await chatMemberIds(c.env.DB, room)).length < 2) fail("Ő már nem dolgozik itt, nem tudsz neki írni.");
	await c.env.DB.prepare("INSERT INTO chat_messages (room_id, user_id, body, created_at) VALUES (?, ?, ?, ?)").bind(room.id, user.id, body, Date.now()).run();
	notifyLater(c, () => notifyChat(c.env.DB, room, user, body));
	return c.json(await readChatRoom(c.env.DB, room, user), 201);
}).post("/rooms/:id/messages/:mid/delete", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const msg = await c.env.DB.prepare("SELECT * FROM chat_messages WHERE id = ? AND room_id = ?").bind(Number(c.req.param("mid")), room.id).first();
	if (!msg || msg.deleted_at) return fail("Ez az üzenet már nincs meg.", 404);
	if (msg.user_id !== user.id && !(user.role === "admin" && room.kind !== "dm")) fail("Csak a saját üzenetedet törölheted.", 403);
	await c.env.DB.batch([c.env.DB.prepare("UPDATE chat_messages SET deleted_at = ?, body = '' WHERE id = ?").bind(Date.now(), msg.id), c.env.DB.prepare("DELETE FROM chat_votes WHERE message_id = ?").bind(msg.id), c.env.DB.prepare("DELETE FROM chat_polls WHERE message_id = ?").bind(msg.id)]);
	if (msg.image_id) await c.env.FILES.delete(chatImageKey(msg.image_id));
	return c.json(await readChatRoom(c.env.DB, room, user));
}).post("/rooms/:id/mute", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const muted = (await readBody(c))["muted"] === true ? 1 : 0;
	await c.env.DB.prepare(`INSERT INTO chat_members (room_id, user_id, muted) VALUES (?1, ?2, ?3)
		ON CONFLICT (room_id, user_id) DO UPDATE SET muted = excluded.muted`).bind(room.id, user.id, muted).run();
	return c.json(await readChatRoom(c.env.DB, room, user));
}).post("/rooms/:id/settings", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	if (!chatCanManage(room, user)) fail("A csoportot csak az módosíthatja, aki létrehozta (vagy a tulajdonos).", 403);
	const body = await readBody(c);
	const name = chatName(body);
	const people = await activePeople(c.env.DB);
	const members = parseMemberIds(body, people, null);
	if (!members.includes(user.id) && user.id === room.created_by) members.push(user.id);
	if (members.length < 2) fail("Legalább két ember legyen a csoportban.");
	await c.env.DB.batch([
		c.env.DB.prepare("UPDATE chat_rooms SET name = ? WHERE id = ?").bind(name, room.id),
		c.env.DB.prepare("UPDATE chat_members SET member = 0 WHERE room_id = ? AND user_id NOT IN (SELECT value FROM json_each(?))").bind(room.id, JSON.stringify(members)),
		...members.map((uid) => c.env.DB.prepare(`INSERT INTO chat_members (room_id, user_id, last_read) VALUES (?1, ?2, (SELECT COALESCE(MAX(id), 0) FROM chat_messages WHERE room_id = ?1))
			ON CONFLICT (room_id, user_id) DO UPDATE SET member = 1`).bind(room.id, uid))
	]);
	const fresh = await c.env.DB.prepare("SELECT * FROM chat_rooms WHERE id = ?").bind(room.id).first();
	if (!members.includes(user.id)) return c.json({ left: true });
	return c.json(await readChatRoom(c.env.DB, fresh, user));
}).post("/rooms/:id/leave", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	if (room.kind !== "group") fail("Ebből a beszélgetésből nem lehet kilépni.");
	await c.env.DB.prepare("UPDATE chat_members SET member = 0 WHERE room_id = ? AND user_id = ?").bind(room.id, user.id).run();
	return c.json({ left: true });
}).post("/rooms/:id/delete", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	if (!chatCanManage(room, user)) fail("A csoportot csak az törölheti, aki létrehozta (vagy a tulajdonos).", 403);
	const { results: imgs } = await c.env.DB.prepare("SELECT image_id FROM chat_messages WHERE room_id = ? AND image_id IS NOT NULL").bind(room.id).all();
	await c.env.DB.batch([
		c.env.DB.prepare("DELETE FROM chat_votes WHERE message_id IN (SELECT id FROM chat_messages WHERE room_id = ?)").bind(room.id),
		c.env.DB.prepare("DELETE FROM chat_polls WHERE message_id IN (SELECT id FROM chat_messages WHERE room_id = ?)").bind(room.id),
		c.env.DB.prepare("DELETE FROM chat_messages WHERE room_id = ?").bind(room.id),
		c.env.DB.prepare("DELETE FROM chat_members WHERE room_id = ?").bind(room.id),
		c.env.DB.prepare("DELETE FROM chat_rooms WHERE id = ?").bind(room.id)
	]);
	if (imgs.length > 0) await c.env.FILES.delete(imgs.map((row) => chatImageKey(row.image_id)));
	return c.json({ left: true });
}).post("/rooms/:id/images", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const caption = (c.req.query("caption") ?? "").replaceAll("\r\n", "\n").trim();
	if (caption.length > CHAT_MAX_TEXT) fail(`A szöveg legfeljebb ${CHAT_MAX_TEXT} karakter lehet.`);
	if (room.kind === "dm" && (await chatMemberIds(c.env.DB, room)).length < 2) fail("Ő már nem dolgozik itt, nem tudsz neki írni.");
	const bytes = await c.req.arrayBuffer();
	if (bytes.byteLength === 0) fail("Válassz ki egy képet.");
	if (bytes.byteLength > PIZZA_IMAGE_MAX) fail("A kép legfeljebb 10 MB lehet.");
	const type = imageType(bytes);
	if (!type || !PIZZA_IMAGE_TYPES.includes(type)) fail("Csak JPG, PNG, WebP vagy GIF kép küldhető.");
	const id = crypto.randomUUID();
	await c.env.FILES.put(chatImageKey(id), bytes, { httpMetadata: { contentType: type } });
	await c.env.DB.prepare("INSERT INTO chat_messages (room_id, user_id, body, created_at, kind, image_id, content_type, size) VALUES (?, ?, ?, ?, 'image', ?, ?, ?)").bind(room.id, user.id, caption, Date.now(), id, type, bytes.byteLength).run();
	notifyLater(c, () => notifyChat(c.env.DB, room, user, chatPreview("image", caption)));
	return c.json(await readChatRoom(c.env.DB, room, user), 201);
}).get("/images/:id", async (c) => {
	await ensureChatTables(c.env.DB);
	const msg = await c.env.DB.prepare("SELECT * FROM chat_messages WHERE image_id = ? AND deleted_at IS NULL").bind(c.req.param("id")).first();
	if (!msg) return fail("Ez a kép már nincs meg.", 404);
	await chatRoomFor(c.env.DB, msg.room_id, c.get("user"));
	const object = await c.env.FILES.get(chatImageKey(msg.image_id));
	if (!object) return fail("A kép nem található.", 404);
	return c.body(object.body, 200, {
		"Content-Type": msg.content_type,
		"Content-Length": String(msg.size),
		"Cache-Control": "private, max-age=31536000, immutable",
		"Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
	});
}).post("/rooms/:id/polls", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const body = await readBody(c);
	const question = text(body, "question").trim().replaceAll(/\s+/g, " ");
	if (question.length < 2 || question.length > 200) fail("A kérdés 2 és 200 karakter közötti legyen.");
	const raw = Array.isArray(body["options"]) ? body["options"] : [];
	const options = [...new Set(raw.filter((o) => typeof o === "string").map((o) => o.trim().replaceAll(/\s+/g, " ")).filter(Boolean))];
	if (options.length < 2) fail("Adj meg legalább két különböző választ.");
	if (options.length > CHAT_POLL_MAX) fail(`Legfeljebb ${CHAT_POLL_MAX} válasz lehet.`);
	if (options.some((o) => o.length > 100)) fail("Egy válasz legfeljebb 100 karakter lehet.");
	const multi = body["multi"] === true ? 1 : 0;
	const row = await c.env.DB.prepare("INSERT INTO chat_messages (room_id, user_id, body, created_at, kind) VALUES (?, ?, ?, ?, 'poll') RETURNING id").bind(room.id, user.id, question, Date.now()).first();
	await c.env.DB.prepare("INSERT INTO chat_polls (message_id, question, options, multi) VALUES (?, ?, ?, ?)").bind(row.id, question, JSON.stringify(options), multi).run();
	notifyLater(c, () => notifyChat(c.env.DB, room, user, chatPreview("poll", question, question)));
	return c.json(await readChatRoom(c.env.DB, room, user), 201);
}).post("/rooms/:id/polls/:mid/vote", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const poll = await c.env.DB.prepare("SELECT p.* FROM chat_polls p JOIN chat_messages m ON m.id = p.message_id WHERE p.message_id = ? AND m.room_id = ? AND m.deleted_at IS NULL").bind(Number(c.req.param("mid")), room.id).first();
	if (!poll) return fail("Ez a szavazás már nincs meg.", 404);
	if (poll.closed_at !== null) fail("Ez a szavazás már lezárult.");
	const count = JSON.parse(poll.options).length;
	const raw = (await readBody(c))["choices"];
	if (!Array.isArray(raw)) fail("Hibás kérés.");
	const choices = [...new Set(raw.filter((n) => Number.isInteger(n) && n >= 0 && n < count))];
	if (poll.multi !== 1 && choices.length > 1) fail("Ennél a szavazásnál csak egy választ jelölhetsz.");
	const now = Date.now();
	await c.env.DB.batch([c.env.DB.prepare("DELETE FROM chat_votes WHERE message_id = ? AND user_id = ?").bind(poll.message_id, user.id), ...choices.map((n) => c.env.DB.prepare("INSERT INTO chat_votes (message_id, user_id, choice, created_at) VALUES (?, ?, ?, ?)").bind(poll.message_id, user.id, n, now))]);
	return c.json(await readChatRoom(c.env.DB, room, user));
}).post("/rooms/:id/polls/:mid/close", async (c) => {
	const user = c.get("user");
	const room = await chatRoomFor(c.env.DB, c.req.param("id"), user);
	const msg = await c.env.DB.prepare("SELECT * FROM chat_messages WHERE id = ? AND room_id = ? AND kind = 'poll' AND deleted_at IS NULL").bind(Number(c.req.param("mid")), room.id).first();
	if (!msg) return fail("Ez a szavazás már nincs meg.", 404);
	if (msg.user_id !== user.id && user.role !== "admin") fail("A szavazást az zárhatja le, aki indította.", 403);
	await c.env.DB.prepare("UPDATE chat_polls SET closed_at = COALESCE(closed_at, ?) WHERE message_id = ?").bind(Date.now(), msg.id).run();
	return c.json(await readChatRoom(c.env.DB, room, user));
});
// src/avatar.ts – Profilkép: mindenki beállíthat magának egyet, a többiek az Üzeneteknél látják.
var AVATAR_SCHEMA = `CREATE TABLE IF NOT EXISTS user_avatars (
		user_id TEXT PRIMARY KEY,
		image_id TEXT NOT NULL,
		content_type TEXT NOT NULL,
		size INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`;
var avatarTablesReady = false;
async function ensureAvatarTables(db) {
	if (avatarTablesReady) return;
	await db.prepare(AVATAR_SCHEMA).run();
	avatarTablesReady = true;
}
var avatarKey = (imageId) => `profilkep/${imageId}`;
var AVATAR_MAX = 2097152;
async function avatarMap(db) {
	await ensureAvatarTables(db);
	const { results } = await db.prepare("SELECT a.user_id, a.image_id FROM user_avatars a JOIN users u ON u.id = a.user_id WHERE u.archived_at IS NULL").all();
	return Object.fromEntries(results.map((row) => [row.user_id, row.image_id]));
}
/** Minden bejelentkezett felhasználó láthatja a profilképeket, de csak a sajátját állíthatja. */
var avatars = new Hono().get("/", async (c) => c.json(await avatarMap(c.env.DB))).get("/:userId/:imageId", async (c) => {
	await ensureAvatarTables(c.env.DB);
	const row = await c.env.DB.prepare("SELECT * FROM user_avatars WHERE user_id = ? AND image_id = ?").bind(c.req.param("userId"), c.req.param("imageId")).first();
	if (!row) return fail("Nincs ilyen profilkép.", 404);
	const object = await c.env.FILES.get(avatarKey(row.image_id));
	if (!object) return fail("A kép nem található.", 404);
	return c.body(object.body, 200, {
		"Content-Type": row.content_type,
		"Content-Length": String(row.size),
		"Cache-Control": "private, max-age=31536000, immutable",
		"Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
	});
}).post("/", async (c) => {
	await ensureAvatarTables(c.env.DB);
	const bytes = await c.req.arrayBuffer();
	if (bytes.byteLength === 0) fail("Válassz ki egy képet.");
	if (bytes.byteLength > AVATAR_MAX) fail("A kép legfeljebb 2 MB lehet.");
	const type = imageType(bytes);
	if (!type || !PIZZA_IMAGE_TYPES.includes(type)) fail("Csak JPG, PNG, WebP vagy GIF kép tölthető fel.");
	const user = c.get("user");
	const old = await c.env.DB.prepare("SELECT image_id FROM user_avatars WHERE user_id = ?").bind(user.id).first("image_id");
	const id = crypto.randomUUID();
	await c.env.FILES.put(avatarKey(id), bytes, { httpMetadata: { contentType: type } });
	await c.env.DB.prepare(`INSERT INTO user_avatars (user_id, image_id, content_type, size, updated_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (user_id) DO UPDATE SET image_id = excluded.image_id, content_type = excluded.content_type, size = excluded.size, updated_at = excluded.updated_at`).bind(user.id, id, type, bytes.byteLength, Date.now()).run();
	if (old) await c.env.FILES.delete(avatarKey(old));
	return c.json(await avatarMap(c.env.DB), 201);
}).post("/delete", async (c) => {
	await ensureAvatarTables(c.env.DB);
	const user = c.get("user");
	const old = await c.env.DB.prepare("SELECT image_id FROM user_avatars WHERE user_id = ?").bind(user.id).first("image_id");
	if (old) {
		await c.env.DB.prepare("DELETE FROM user_avatars WHERE user_id = ?").bind(user.id).run();
		await c.env.FILES.delete(avatarKey(old));
	}
	return c.json(await avatarMap(c.env.DB));
});
// src/jatek.ts – Pizza-reflex: rövid reflexjáték a csapatnak, heti és mindenkori ranglistával.
var GAME_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS game_runs (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL,
		week TEXT NOT NULL,
		started_at INTEGER NOT NULL,
		finished_at INTEGER,
		score INTEGER,
		hits INTEGER,
		misses INTEGER,
		avg_ms INTEGER,
		best_ms INTEGER
	)`,
	`CREATE INDEX IF NOT EXISTS game_runs_week ON game_runs (week, user_id)`,
	`CREATE INDEX IF NOT EXISTS game_runs_user ON game_runs (user_id, started_at)`
];
var gameTablesReady = false;
async function ensureGameTables(db) {
	if (gameTablesReady) return;
	await db.batch(GAME_SCHEMA.map((sql) => db.prepare(sql)));
	gameTablesReady = true;
}
/** A hét hétfője (budapesti idő szerint): ettől számít a heti ranglista. */
var gameWeek = (day = today()) => addDays(day, -weekday(day));
var GAME_MIN_MS = 3e4;
var GAME_MAX_SCORE = 5e3;
async function gameBoard(db, week) {
	const sql = `SELECT r.user_id AS id, u.name, MAX(r.score) AS best, COUNT(*) AS plays, MIN(r.best_ms) AS fastest
		FROM game_runs r JOIN users u ON u.id = r.user_id
		WHERE r.finished_at IS NOT NULL AND u.archived_at IS NULL${week ? " AND r.week = ?" : ""}
		GROUP BY r.user_id ORDER BY best DESC, fastest ASC, u.name`;
	const stmt = db.prepare(sql);
	const { results } = await (week ? stmt.bind(week) : stmt).all();
	return results;
}
async function readGame(db, user) {
	await ensureGameTables(db);
	const week = gameWeek();
	const [heti, ossz, boss, imgs] = await Promise.all([
		gameBoard(db, week),
		gameBoard(db, null),
		db.prepare("SELECT id, name FROM users WHERE role = 'admin' AND archived_at IS NULL ORDER BY created_at LIMIT 1").first(),
		db.prepare("SELECT id FROM pizza_images ORDER BY created_at DESC LIMIT 6").all().then((r) => r.results.map((x) => x.id)).catch(() => [])
	]);
	return { me: user.id, name: user.name, week, heti, ossz, boss: boss ?? null, pizzaImages: imgs };
}
var jatek = new Hono().get("/", async (c) => c.json(await readGame(c.env.DB, c.get("user")))).post("/start", async (c) => {
	await ensureGameTables(c.env.DB);
	const user = c.get("user");
	const now = Date.now();
	const id = crypto.randomUUID();
	await c.env.DB.batch([
		c.env.DB.prepare("DELETE FROM game_runs WHERE user_id = ? AND finished_at IS NULL AND started_at < ?").bind(user.id, now - 36e5),
		c.env.DB.prepare("INSERT INTO game_runs (id, user_id, week, started_at) VALUES (?, ?, ?, ?)").bind(id, user.id, gameWeek(), now)
	]);
	return c.json({ id }, 201);
}).post("/:id/finish", async (c) => {
	await ensureGameTables(c.env.DB);
	const user = c.get("user");
	const run = await c.env.DB.prepare("SELECT * FROM game_runs WHERE id = ? AND user_id = ?").bind(c.req.param("id"), user.id).first();
	if (!run) fail("Ez a játék nem található. Kezdj újat!", 404);
	if (run.finished_at) fail("Ezt a játékot már elmentettük.");
	const now = Date.now();
	if (now - run.started_at < GAME_MIN_MS || now - run.started_at > 6e5) fail("Ez a játék nem számít. Kezdj újat!");
	const body = await c.req.json().catch(() => ({}));
	const num = (v, max) => Number.isInteger(v) && v >= 0 && v <= max ? v : fail("Hibás eredmény.");
	const score = num(body.score, GAME_MAX_SCORE);
	const hits = num(body.hits, 200);
	const misses = num(body.misses, 200);
	const avgMs = hits > 0 ? num(body.avgMs, 5e3) : null;
	const bestMs = hits > 0 ? num(body.bestMs, 5e3) : null;
	if (hits > 0 && (avgMs < 120 || bestMs < 80)) fail("Ez túl gyors volt ahhoz, hogy igaz legyen. 🙂");
	const before = (await gameBoard(c.env.DB, run.week))[0] ?? null;
	const oldBest = await c.env.DB.prepare("SELECT MAX(score) AS b FROM game_runs WHERE user_id = ? AND finished_at IS NOT NULL").bind(user.id).first("b");
	await c.env.DB.prepare("UPDATE game_runs SET finished_at = ?, score = ?, hits = ?, misses = ?, avg_ms = ?, best_ms = ? WHERE id = ?").bind(now, score, hits, misses, avgMs, bestMs, run.id).run();
	const data = await readGame(c.env.DB, user);
	const leader = data.heti[0];
	// Ha valaki átvette a heti első helyet, az előző bajnok kap egy értesítést.
	if (before && leader && run.week === data.week && leader.id === user.id && before.id !== user.id && score > before.best) notifyLater(c, () => notifyUsers(c.env.DB, [before.id], { title: "Pizza-reflex 🍕", body: `${user.name} elvette tőled a heti első helyet (${score} pont). Visszaveszed?`, url: "/#/jatek", tag: "jatek" }));
	return c.json({ ...data, result: { score, record: oldBest == null || score > oldBest, oldBest: oldBest ?? null } });
});
// src/opening.ts
/** Az útvonal csak az admin-ellenőrzés mögé köthető be (lásd index.ts). */
var opening = new Hono().put("/", async (c) => {
	const { from, days } = await readBody(c);
	if (!Array.isArray(days) || days.length !== 7 || days.some((day) => typeof day !== "boolean")) return fail("Hibás kérés.");
	if (!days.includes(true)) return fail("Legalább egy nap legyen nyitva.");
	if (typeof from !== "string" || !isDay(from) || from < today()) return fail("A változás legkorábban a mai naptól lehet érvényes.");
	const before = await readOpening(c.env.DB);
	const next = {
		from_day: from,
		days: days.map((day) => day === true ? "1" : "0").join("")
	};
	const after = [...before.filter((row) => row.from_day < from), next];
	const { results: custom } = await c.env.DB.prepare("SELECT day FROM schedule_days WHERE day >= ?").bind(from).all();
	const closing = custom.map((row) => row.day).filter((day) => isOpen(before, day) && !isOpen(after, day));
	await c.env.DB.batch([
		c.env.DB.prepare("DELETE FROM opening_days WHERE from_day >= ?").bind(from),
		c.env.DB.prepare("INSERT INTO opening_days (from_day, days) VALUES (?, ?)").bind(next.from_day, next.days),
		c.env.DB.prepare(`UPDATE schedule_days SET need_pizzaiolo = NULL, need_pultos = NULL
			 WHERE day IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(closing))
	]);
	return c.json({ ok: true });
}).put("/hours", async (c) => {
	const { from, hours, delutanos } = await readBody(c);
	if (typeof from !== "string" || !isDay(from) || from < today()) return fail("A változás legkorábban a mai naptól lehet érvényes.");
	if (!Array.isArray(hours) || hours.length !== 7) return fail("Hibás kérés.");
	const names = ["Hétfő", "Kedd", "Szerda", "Csütörtök", "Péntek", "Szombat", "Vasárnap"];
	const days = hours.map((span, index) => span === null ? null : parseSpan(span, names[index]));
	const afternoon = parseSpan(delutanos, "Délutános műszak");
	await c.env.DB.batch([
		c.env.DB.prepare("DELETE FROM opening_hours WHERE from_day >= ?").bind(from),
		c.env.DB.prepare("INSERT INTO opening_hours (from_day, hours, delutanos) VALUES (?, ?, ?)").bind(from, JSON.stringify(days), JSON.stringify(afternoon))
	]);
	return c.json({ ok: true });
});
// src/lib/pay.ts
var NO_CHANGE = {
	absent: false,
	hours: null,
	adjustment: 0,
	note: ""
};
/** times: az adott napra érvényes nyitvatartási idő és délutános idő (lásd hoursOn). */
function payBase(day, kind, rates, change = NO_CHANGE, afternoon = false, times = DEFAULT_HOURS) {
	const worked = kind !== null && !change.absent;
	if (afternoon && kind !== null) {
		const paidHours = worked ? change.hours ?? spanHours(times.delutanos) : 0;
		const perHour = rates.payType === "daily" ? (rates.shortHours > 0 ? rates.shortDayRate / rates.shortHours : 0) : rates.hourlyRate;
		return {
			...change,
			day,
			kind,
			afternoon: true,
			afternoonTime: timeLabel(times.delutanos),
			paidHours,
			amount: Math.round(paidHours * perHour) + change.adjustment
		};
	}
	if (rates.payType === "daily") {
		const rate = kind === "long" ? rates.longDayRate : rates.shortDayRate;
		return {
			...change,
			day,
			kind,
			paidHours: null,
			amount: (worked ? rate : 0) + change.adjustment
		};
	}
	const open = times.hours[weekday(day)];
	const usual = (open ? spanHours(open) : null) ?? (kind === "long" ? rates.longHours : rates.shortHours);
	const paidHours = worked ? change.hours ?? usual : 0;
	return {
		...change,
		day,
		kind,
		paidHours,
		amount: Math.round(paidHours * rates.hourlyRate) + change.adjustment
	};
}
/** Egy óra ára azon a napon: a túlóra ennek arányában jár. */
function hourPrice(day, kind, rates, afternoon, times) {
	if (rates.payType !== "daily") return rates.hourlyRate;
	if (afternoon) return rates.shortHours > 0 ? rates.shortDayRate / rates.shortHours : 0;
	const open = times.hours[weekday(day)];
	const hours = (open ? spanHours(open) : null) ?? (kind === "long" ? rates.longHours : rates.shortHours);
	const rate = kind === "long" ? rates.longDayRate : rates.shortDayRate;
	return hours > 0 ? rate / hours : 0;
}
/** clock: a "Műszak indítása/befejezése" gombbal rögzített idők (lásd clockFacts). Késés és korai távozás csak látszik, a túlóra hozzáadódik. */
function payLine(day, kind, rates, change = NO_CHANGE, afternoon = false, times = DEFAULT_HOURS, clock = null) {
	const line = payBase(day, kind, rates, change, afternoon, times);
	if (!clock || kind === null || change.absent) return line;
	const overtimePay = Math.round(clock.overtime / 60 * hourPrice(day, kind, rates, afternoon, times));
	return {
		...line,
		clockIn: clock.in,
		clockOut: clock.out,
		clockOpen: clock.open,
		clockRemote: clock.remote,
		lateMinutes: clock.late,
		earlyMinutes: clock.early,
		overtimeMinutes: clock.overtime,
		overtimePay,
		amount: line.amount + overtimePay
	};
}
function sum(values) {
	return values.reduce((total, value) => total + value, 0);
}
/** Egy ember havi keresete a jóváhagyott napjaiból és a rögzített módosításokból. */
function monthPay(rates, days, changes, today, openingHours = [DEFAULT_HOURS], clocks = new Map()) {
	const lines = [.../* @__PURE__ */ new Set([...days.keys(), ...changes.keys()])].toSorted().flatMap((day) => {
		const work = days.get(day);
		const line = payLine(day, work?.kind ?? null, rates, changes.get(day), work?.afternoon === true, hoursOn(openingHours, day), clocks.get(day) ?? null);
		return line.kind !== null || line.adjustment !== 0 ? [work?.pult ? { ...line, pult: true } : line] : [];
	});
	const count = (kind) => lines.filter((line) => line.kind === kind && !line.absent && !line.afternoon).length;
	const afternoonLines = lines.filter((line) => line.afternoon && !line.absent);
	const pultLines = lines.filter((line) => line.pult);
	return {
		rates,
		lines,
		longDays: count("long"),
		shortDays: count("short"),
		afternoonDays: afternoonLines.length,
		afternoonPay: sum(afternoonLines.map((line) => line.amount - line.adjustment - (line.overtimePay ?? 0))),
		overtimeMinutes: sum(lines.map((line) => line.overtimeMinutes ?? 0)),
		overtimePay: sum(lines.map((line) => line.overtimePay ?? 0)),
		lateMinutes: sum(lines.map((line) => line.lateMinutes ?? 0)),
		lateCount: lines.filter((line) => (line.lateMinutes ?? 0) > 0).length,
		earlyMinutes: sum(lines.map((line) => line.earlyMinutes ?? 0)),
		earlyCount: lines.filter((line) => (line.earlyMinutes ?? 0) > 0).length,
		hours: rates.payType === "hourly" ? sum(lines.map((line) => line.paidHours ?? 0)) : null,
		adjustments: sum(lines.map((line) => line.adjustment)),
		total: sum(lines.map((line) => line.amount)),
		earned: sum(lines.map((line) => line.day <= today ? line.amount : 0)),
		// A pultos napok bére külön kasszából megy; a napra írt pótlék, levonás és túlóra is ide tartozik.
		pultDays: pultLines.filter((line) => !line.absent).length,
		pultPay: sum(pultLines.map((line) => line.amount)),
		pultEarned: sum(pultLines.map((line) => line.day <= today ? line.amount : 0))
	};
}
/** Táblázatkezelőben a =, +, - vagy @ kezdetű szöveg képletként futna le. */
function cell(value) {
	if (typeof value === "number") return String(value).replace(".", ",");
	return `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll("\"", "\"\"")}"`;
}
/** Magyar Excelhez: pontosvessző, tizedesvessző, és BOM az ékezetekhez. */
function toCsv(rows) {
	return `\uFEFF${rows.map((row) => row.map(cell).join(";")).join("\r\n")}\r\n`;
}
// src/pay.ts
var MAX_ADJUSTMENT = 1e6;
var IN_MONTH$1 = "BETWEEN ?1 || '-01' AND ?1 || '-31'";
function parseMonth$1(value) {
	return isMonth(value) ? value : fail("Nincs ilyen hónap.", 404);
}
function isHours(value) {
	return typeof value === "number" && value >= 0 && value <= 24 && Number.isInteger(value * 4);
}
async function readHours(db) {
	const { results } = await db.prepare("SELECT kind, hours FROM staffing").all();
	const read = (kind) => results.find((row) => row.kind === kind)?.hours ?? 0;
	return {
		long: read("long"),
		short: read("short")
	};
}
function toRates(row) {
	return {
		payType: row.pay_type,
		longDayRate: row.long_day_rate ?? 0,
		shortDayRate: row.short_day_rate ?? 0,
		hourlyRate: row.hourly_rate ?? 0,
		longHours: row.long_hours,
		shortHours: row.short_hours
	};
}
/** Kifizetések: mikor mennyit adott ki a tulajdonos egy embernek, melyik hónap keresetéből. */
var PAYOUT_SCHEMA = `CREATE TABLE IF NOT EXISTS payouts (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id),
	month TEXT NOT NULL,
	day TEXT NOT NULL,
	amount INTEGER NOT NULL CHECK (amount > 0),
	note TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
)`;
var payoutTableReady = false;
async function ensurePayoutTable(db) {
	if (payoutTableReady) return;
	await db.batch([db.prepare(PAYOUT_SCHEMA), db.prepare("CREATE INDEX IF NOT EXISTS payouts_month ON payouts (month, user_id)")]);
	payoutTableReady = true;
}
/** Egy hónap összes bérszámítási adata; "only" megadásakor kizárólag azé az egy emberé. */
async function readPay(db, month, users, only) {
	const read = async (sql, column) => {
		return (await (only ? db.prepare(`${sql} AND ${column} = ?2`).bind(month, only) : db.prepare(sql).bind(month)).all()).results;
	};
	await Promise.all([ensureClockTables(db), ensurePayoutTable(db)]);
	const [hours, approvedAt, work, changes, rates, openingHours, clockRows, payoutRows] = await Promise.all([
		readHours(db),
		db.prepare("SELECT month FROM approved_months WHERE month = ?").bind(month).first(),
		read(`SELECT a.user_id, a.day, d.kind, a.job FROM approved_assignments a
			 JOIN approved_days d ON d.day = a.day WHERE a.day ${IN_MONTH$1}`, "a.user_id"),
		read(`SELECT * FROM work_changes WHERE day ${IN_MONTH$1}`, "user_id"),
		read("SELECT * FROM month_rates WHERE month = ?1", "user_id"),
		readOpeningHours(db),
		read(`SELECT * FROM shift_clock WHERE day ${IN_MONTH$1}`, "user_id"),
		read("SELECT id, user_id, day, amount, note FROM payouts WHERE month = ?1", "user_id")
	]);
	const now = today();
	return {
		hours,
		approved: approvedAt !== null,
		people: users.map((user) => {
			const current = toRates({
				...user,
				pay_type: user.pay_type ?? "daily",
				long_hours: hours.long,
				short_hours: hours.short
			});
			const saved = rates.find((row) => row.user_id === user.id);
			const used = saved ? toRates(saved) : current;
			const days = new Map(work.filter((row) => row.user_id === user.id).map((row) => [row.day, {
				kind: row.kind,
				afternoon: row.job === "délutános",
				pult: row.job === "pultos"
			}]));
			const own = new Map(changes.filter((row) => row.user_id === user.id).map((row) => [row.day, {
				absent: row.absent === 1,
				hours: row.hours,
				adjustment: row.adjustment,
				note: row.note
			}]));
			const clocks = new Map(clockRows.filter((row) => row.user_id === user.id).map((row) => [row.day, clockFacts(row)]));
			const payouts = payoutRows.filter((row) => row.user_id === user.id).map((row) => ({
				id: row.id,
				day: row.day,
				amount: row.amount,
				note: row.note
			})).toSorted((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
			return {
				id: user.id,
				name: user.name,
				archived: user.archived_at !== null,
				onlyPultos: onlyPultos(user),
				ratesDiffer: !onlyPultos(user) && JSON.stringify(used) !== JSON.stringify(current),
				pay: monthPay(used, days, own, now, openingHours, clocks),
				payouts,
				paid: sum(payouts.map((row) => row.amount))
			};
		})
	};
}
async function readTeam(db, month) {
	const { results: users } = await db.prepare("SELECT * FROM users WHERE role = 'employee'").all();
	const collator = new Intl.Collator("hu");
	const team = await readPay(db, month, users);
	return {
		...team,
		people: team.people.filter((person) => person.payouts.length > 0 || (person.onlyPultos ? person.pay.total !== 0 : !person.archived || person.pay.lines.length > 0)).toSorted((a, b) => collator.compare(a.name, b.name))
	};
}
/** Kizárólag a bejelentkezett alkalmazott saját keresete. */
var myPay = new Hono().get("/:month", async (c) => {
	const user = c.get("user");
	if (user.role !== "employee") fail("Ez az oldal az alkalmazottaké.", 403);
	const month = parseMonth$1(c.req.param("month"));
	const { approved, people } = await readPay(c.env.DB, month, [user], user.id);
	const [own] = people;
	return own ? c.json({
		approved,
		pay: own.pay
	}) : fail("Nincs ilyen alkalmazott.", 404);
});
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var teamPay = new Hono().put("/hours", async (c) => {
	const { long, short } = await readBody(c);
	if (!isHours(long) || !isHours(short)) return fail("Az óraszám 0 és 24 közötti legyen, negyedórás pontossággal.");
	await c.env.DB.batch([c.env.DB.prepare("UPDATE staffing SET hours = CASE kind WHEN 'long' THEN ? ELSE ? END").bind(long, short), c.env.DB.prepare("UPDATE month_rates SET long_hours = ?, short_hours = ? WHERE month >= ?").bind(long, short, today().slice(0, 7))]);
	return c.json({ ok: true });
}).get("/:month", async (c) => c.json(await readTeam(c.env.DB, parseMonth$1(c.req.param("month"))))).get("/:month/csv", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const { people } = await readTeam(c.env.DB, month);
	const csv = toCsv([
		[
			"Hónap",
			"Név",
			"Bérezés",
			"Hosszú napok",
			"Rövid napok",
			"Délutános műszakok",
			"Órák",
			"Napok/órák után (Ft)",
			"Túlóra (perc)",
			"Túlóra (Ft)",
			"Késések (perc, nincs levonva)",
			"Korai távozás (perc, nincs levonva)",
			"Pótlék és levonás (Ft)",
			"Összesen bruttó (Ft)",
			"Ebből pultban (Ft)",
			"Ebből pizzaiolóként (Ft)",
			"Kifizetve (Ft)",
			"Még jár (Ft)",
			"Megjegyzések"
		],
		...people.map(({ name, pay, paid }) => [
			month,
			name,
			pay.rates.payType === "daily" ? "napibéres" : "órabéres",
			pay.longDays,
			pay.shortDays,
			pay.afternoonDays,
			pay.hours ?? "",
			pay.total - pay.adjustments - pay.overtimePay,
			pay.overtimeMinutes,
			pay.overtimePay,
			pay.lateMinutes,
			pay.earlyMinutes,
			pay.adjustments,
			pay.total,
			pay.pultPay,
			pay.total - pay.pultPay,
			paid,
			pay.total - paid,
			pay.lines.filter((line) => line.note).map((line) => `${line.day}: ${line.note}`).join(" | ")
		]),
		["Tájékoztató jellegű kimutatás, nem hivatalos bérszámfejtés."]
	]);
	return c.body(csv, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": `attachment; filename="napolizza-kereset-${month}.csv"`
	});
}).post("/:month/:id/rates", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	await c.env.DB.batch([c.env.DB.prepare("DELETE FROM month_rates WHERE user_id = ? AND month = ?").bind(id, month), c.env.DB.prepare(`INSERT INTO month_rates
				 SELECT id, ?, pay_type, long_day_rate, short_day_rate, hourly_rate,
					(SELECT hours FROM staffing WHERE kind = 'long'),
					(SELECT hours FROM staffing WHERE kind = 'short')
				 FROM users WHERE id = ?`).bind(month, id)]);
	return c.json(await readTeam(c.env.DB, month));
}).put("/:month/:id/days/:day", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const user = await findEmployee(c.env.DB, c.req.param("id"));
	const day = c.req.param("day");
	if (!daysIn(month).includes(day)) fail("Nincs ilyen nap.", 404);
	const body = await readBody(c);
	const absent = body["absent"] === true;
	const { hours, adjustment } = body;
	const note = text(body, "note").trim();
	if (hours !== null && !isHours(hours)) return fail("Az óraszám 0 és 24 közötti legyen, negyedórás pontossággal.");
	if (typeof adjustment !== "number" || !Number.isInteger(adjustment) || Math.abs(adjustment) > MAX_ADJUSTMENT) return fail("A pótlék vagy levonás legfeljebb 1 000 000 Ft lehet, egész forintban.");
	if (note.length > 200) return fail("A megjegyzés legfeljebb 200 karakter lehet.");
	if (adjustment !== 0 && !note) return fail("Írd meg, miért jár a pótlék vagy a levonás.");
	if (!await c.env.DB.prepare("SELECT 1 FROM approved_assignments WHERE user_id = ? AND day = ?").bind(user.id, day).first() && (absent || hours !== null)) return fail("Erre a napra nincs jóváhagyott beosztása, csak pótlék vagy levonás rögzíthető.");
	await (absent || hours !== null || adjustment !== 0 || note ? c.env.DB.prepare(`INSERT INTO work_changes (user_id, day, absent, hours, adjustment, note)
					 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, day) DO UPDATE SET
						absent = excluded.absent, hours = excluded.hours,
						adjustment = excluded.adjustment, note = excluded.note`).bind(user.id, day, Number(absent), hours, adjustment, note).run() : c.env.DB.prepare("DELETE FROM work_changes WHERE user_id = ? AND day = ?").bind(user.id, day).run());
	return c.json(await readTeam(c.env.DB, month));
});
// Kifizetések rögzítése (a teamPay után, ugyanazon az útvonalon).
var MAX_PAYOUT = 5e6;
teamPay.post("/:month/:id/payouts", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	const body = await readBody(c);
	const { day, amount } = body;
	const note = text(body, "note").trim();
	if (typeof day !== "string" || !isDay(day)) return fail("Add meg, melyik napon fizetted ki.");
	if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || amount > MAX_PAYOUT) return fail("Az összeg 1 és 5 000 000 Ft közötti egész szám legyen.");
	if (note.length > 200) return fail("A megjegyzés legfeljebb 200 karakter lehet.");
	await ensurePayoutTable(c.env.DB);
	await c.env.DB.prepare("INSERT INTO payouts (id, user_id, month, day, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id, month, day, amount, note, Date.now()).run();
	return c.json(await readTeam(c.env.DB, month));
}).post("/:month/:id/payouts/:pid/delete", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const { id } = await findEmployee(c.env.DB, c.req.param("id"));
	await ensurePayoutTable(c.env.DB);
	await c.env.DB.prepare("DELETE FROM payouts WHERE id = ? AND user_id = ? AND month = ?").bind(c.req.param("pid"), id, month).run();
	return c.json(await readTeam(c.env.DB, month));
});
// src/lib/levels.ts
/** Pizzás szint (P1 leggyengébb, P3 legjobb). Külön táblában, hogy a users táblát ne kelljen átépíteni. */
var LEVEL_SCHEMA = `CREATE TABLE IF NOT EXISTS pizza_levels (
	user_id TEXT PRIMARY KEY REFERENCES users (id),
	level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 3)
)`;
async function readLevels(db) {
	try {
		const { results } = await db.prepare("SELECT user_id, level FROM pizza_levels").all();
		return new Map(results.map((row) => [row.user_id, row.level]));
	} catch (error) {
		if (error instanceof Error && error.message.includes("no such table")) return /* @__PURE__ */ new Map();
		throw error;
	}
}
function parseLevel(value) {
	if (value === null || value === void 0 || value === "") return null;
	return value === 1 || value === 2 || value === 3 ? value : fail("A pizzás szint P1, P2 vagy P3 lehet.");
}
async function saveLevel(db, userId, level, isPizzaiolo) {
	await db.prepare(LEVEL_SCHEMA).run();
	await (level !== null && isPizzaiolo ? db.prepare(`INSERT INTO pizza_levels (user_id, level) VALUES (?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET level = excluded.level`).bind(userId, level).run() : db.prepare("DELETE FROM pizza_levels WHERE user_id = ?").bind(userId).run());
}
/**
* Hosszú napon lehetőleg P3, rövid napon legalább P2 legyen a (teljes napos) pizzaiolo.
* Ha aznap senki ilyen nem ér rá, a legjobb elérhető számít. Akinek nincs szint megadva, P2-nek számít.
*/
var LEVEL_TARGET = {
	long: 3,
	short: 2
};
var DEFAULT_LEVEL = 2;
// src/lib/propose.ts
var LONG_WEIGHT = 2;
/** Minél egyenetlenebb a terhelés, annál nagyobb; ezt csökkentjük. */
function cost(load) {
	return (load.long + load.short) ** 2 + LONG_WEIGHT * load.long ** 2;
}
/**
* Megpróbálja a megadott embereket a nap helyeire ültetni. Aki mindkét munkakört tudja, azt
* szükség esetén átülteti, hogy más is beférjen. Ha nem megy mindenkivel, null az eredmény.
*/
function seat(people, day) {
	const places = [...Array.from({ length: day.needPizzaiolo }, () => "pizzaiolo"), ...Array.from({ length: day.needPultos }, () => "pultos"), ...Array.from({ length: day.needDelutanos ?? 0 }, () => "délutános")];
	const taken = /* @__PURE__ */ new Map();
	const place = (person, tried) => {
		for (const [index, job] of places.entries()) {
			if (!(job === "pultos" ? person.isPultos : person.isPizzaiolo) || job !== "délutános" && person.afternoonOnly?.has(day.day) || tried.has(index)) continue;
			tried.add(index);
			const sitting = taken.get(index);
			if (!sitting || place(sitting, tried)) {
				taken.set(index, person);
				return true;
			}
		}
		return false;
	};
	for (const person of people) if (!place(person, /* @__PURE__ */ new Set())) return null;
	return new Map([...taken].map(([index, person]) => [person, places[index] ?? "pultos"]));
}
/**
* Beosztás-javaslat. Csak elérhető embert oszt be, a saját munkakörébe, naponta egyszer.
*
* 1. Minden napot a lehető legtöbb emberrel tölt fel, mindig a legkevésbé terhelteket választva.
*    Aki csak pultos, az a jelölt napján elsőbbséget kap a pultban azokkal szemben, akik pizzaiolók is.
* 2. Ezután addig ad át napokat (akár több emberen keresztül), amíg a terhelés egyenletesebb lesz.
*    Az átadás a betöltött helyek számát nem csökkenti.
*/
/** Mint a seat, de ha a napnak kell erős pizzaiolo (minLevel), egy ilyen ember biztosan pizzaiolo lesz. */
function seatLevel(people, day) {
	if (!day.minLevel || day.needPizzaiolo < 1) return seat(people, day);
	for (const strong of people) {
		if (!strong.isPizzaiolo || strong.afternoonOnly?.has(day.day) || (strong.level ?? DEFAULT_LEVEL) < day.minLevel) continue;
		const rest = seat(people.filter((person) => person !== strong), {
			...day,
			needPizzaiolo: day.needPizzaiolo - 1
		});
		if (rest) return new Map([[strong, "pizzaiolo"], ...rest]);
	}
	return null;
}
function propose(days, people) {
	const counterOnly = (person) => person.isPultos && !person.isPizzaiolo;
	for (const day of days) {
		const best = Math.max(0, ...people.filter((person) => person.isPizzaiolo && person.available.has(day.day)).map((person) => person.level ?? DEFAULT_LEVEL));
		day.minLevel = day.ownerPizzaiolo ? 0 : Math.min(LEVEL_TARGET[day.kind] ?? 0, best);
	}
	const strong = (person, day) => person.isPizzaiolo && person.available.has(day.day) && (person.level ?? DEFAULT_LEVEL) >= day.minLevel;
	const loads = new Map(people.map((person) => [person, { ...person.fixed }]));
	const loadOf = (person) => loads.get(person) ?? {
		long: 0,
		short: 0
	};
	const costWith = (person, kind, change) => {
		const load = loadOf(person);
		return cost({
			...load,
			[kind]: load[kind] + change
		}) - cost(load);
	};
	const teams = /* @__PURE__ */ new Map();
	const candidates = (day) => people.filter((person) => person.available.has(day.day) || person.afternoonOnly?.has(day.day));
	const spare = (day) => candidates(day).length - day.needPizzaiolo - day.needPultos - (day.needDelutanos ?? 0) - (day.kind === "long" ? .5 : 0);
	for (const day of days.toSorted((a, b) => spare(a) - spare(b))) {
		const team = [];
		const sorted = candidates(day).toSorted((a, b) => costWith(a, day.kind, 1) - costWith(b, day.kind, 1));
		const first = day.minLevel && day.needPizzaiolo > 0 ? sorted.find((person) => strong(person, day)) : void 0;
		const order = [...first ? [first] : [], ...sorted.filter(counterOnly), ...sorted.filter((person) => person !== first && !counterOnly(person))];
		for (const person of order) if (seatLevel([...team, person], day)) team.push(person);
		for (const person of team) loadOf(person)[day.kind] += 1;
		teams.set(day, team);
	}
	const swap = (team, from, to) => team.map((person) => person === from ? to : person);
	/** Keres egy napot, amelyet "from" átadhat "to"-nak. */
	const findHandover = (from, to, kind) => days.find((day) => {
		const team = teams.get(day) ?? [];
		return day.kind === kind && (!counterOnly(from) || counterOnly(to)) && (to.available.has(day.day) || to.afternoonOnly?.has(day.day)) && team.includes(from) && !team.includes(to) && seatLevel(swap(team, from, to), day) !== null;
	});
	/** Átad egy napot "start"-tól a legrövidebb láncon valakinek, akivel egyenletesebb lesz. */
	const balanceFrom = (start, kind) => {
		const gain = costWith(start, kind, -1);
		const previous = /* @__PURE__ */ new Map();
		const queue = [start];
		for (const from of queue) for (const to of people) {
			if (to === start || previous.has(to) || !findHandover(from, to, kind)) continue;
			previous.set(to, from);
			queue.push(to);
			if (gain + costWith(to, kind, 1) >= 0) continue;
			const undo = new Map(teams);
			let receiver = to;
			while (receiver !== start) {
				const giver = previous.get(receiver) ?? start;
				const day = findHandover(giver, receiver, kind);
				if (!day) break;
				teams.set(day, swap(teams.get(day) ?? [], giver, receiver));
				receiver = giver;
			}
			if (receiver === start) {
				loadOf(start)[kind] -= 1;
				loadOf(to)[kind] += 1;
				return true;
			}
			for (const [day, team] of undo) teams.set(day, team);
		}
		return false;
	};
	let improved = true;
	while (improved) improved = people.some((person) => balanceFrom(person, "long") || balanceFrom(person, "short"));
	return new Map(days.map((day) => [day.day, [...seatLevel(teams.get(day) ?? [], day) ?? seat(teams.get(day) ?? [], day) ?? []].map(([person, job]) => ({
		userId: person.id,
		job
	}))]));
}
// src/schedule.ts
var MAX_NEED = 20;
var NOBODY = {
	needPizzaiolo: 0,
	needPultos: 0
};
var IN_MONTH = "day BETWEEN ?1 || '-01' AND ?1 || '-31'";
function parseMonth(value) {
	return isMonth(value) ? value : fail("Nincs ilyen hónap.", 404);
}
function isKind(value) {
	return value === "long" || value === "short";
}
function defaultKind(day) {
	return weekday(day) >= 4 ? "long" : "short";
}
/** Délutános pizzaiolo hely (ideje a beállításokban): alapból pénteken egy. */
function defaultDelutanos(day) {
	return weekday(day) === 4 ? 1 : 0;
}
function parseNeed(value) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_NEED ? value : fail(`A létszám 0 és ${MAX_NEED} közötti egész szám legyen.`);
}
async function readStaffing(db) {
	const { results } = await db.prepare("SELECT * FROM staffing").all();
	const read = (kind) => {
		const row = results.find((candidate) => candidate.kind === kind);
		return {
			needPizzaiolo: row?.need_pizzaiolo ?? 1,
			needPultos: row?.need_pultos ?? 1
		};
	};
	return {
		long: read("long"),
		short: read("short")
	};
}
/** Napi létszám a hét napjaira (0 = hétfő). Külön táblában; amíg nincs mentve, a hosszú/rövid nap régi létszáma érvényes. */
var STAFFING_DAYS_SCHEMA = `CREATE TABLE IF NOT EXISTS staffing_days (
	weekday INTEGER PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6),
	need_pizzaiolo INTEGER NOT NULL CHECK (need_pizzaiolo BETWEEN 0 AND 20),
	need_pultos INTEGER NOT NULL CHECK (need_pultos BETWEEN 0 AND 20)
)`;
async function readStaffingDays(db) {
	let rows = [];
	try {
		rows = (await db.prepare("SELECT * FROM staffing_days").all()).results;
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("no such table"))) throw error;
	}
	const staffing = await readStaffing(db);
	return Array.from({ length: 7 }, (_, index) => {
		const row = rows.find((candidate) => candidate.weekday === index);
		return row ? {
			needPizzaiolo: row.need_pizzaiolo,
			needPultos: row.need_pultos
		} : staffing[index >= 4 ? "long" : "short"];
	});
}
function groupByDay(rows) {
	const byDay = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const list = byDay.get(row.day) ?? [];
		list.push({
			userId: row.user_id,
			job: row.job
		});
		byDay.set(row.day, list);
	}
	return byDay;
}
var signature = (rows) => rows.map((row) => `${row.day} ${row.user_id} ${row.job}`).toSorted().join("\n");
async function readDraft(db, month, me) {
	const [staffing, staffingDays, opening, openingHours] = await Promise.all([readStaffing(db), readStaffingDays(db), readOpening(db), readOpeningHours(db)]);
	const now = today();
	const inMonth = async (sql) => (await db.prepare(sql).bind(month).all()).results;
	const [overrides, draft, approved, approvedDays, marks] = await Promise.all([
		inMonth(`SELECT * FROM schedule_days WHERE ${IN_MONTH}`),
		inMonth(`SELECT * FROM assignments WHERE ${IN_MONTH}`),
		inMonth(`SELECT * FROM approved_assignments WHERE ${IN_MONTH}`),
		inMonth(`SELECT * FROM approved_days WHERE ${IN_MONTH}`),
		inMonth(`SELECT * FROM availability WHERE ${IN_MONTH}`)
	]);
	const { results: users } = await db.prepare("SELECT * FROM users").all();
	const levels = await readLevels(db);
	const overrideOf = new Map(overrides.map((row) => [row.day, row]));
	const assigned = groupByDay(draft);
	const days = daysIn(month).map((day) => {
		const override = overrideOf.get(day);
		const kind = override?.kind ?? defaultKind(day);
		const base = isOpen(opening, day) ? staffingDays[weekday(day)] : NOBODY;
		return {
			day,
			kind,
			needPizzaiolo: override?.need_pizzaiolo ?? base.needPizzaiolo,
			needPultos: override?.need_pultos ?? base.needPultos,
			needDelutanos: override?.need_delutanos ?? (isOpen(opening, day) ? defaultDelutanos(day) : 0),
			assignments: assigned.get(day) ?? []
		};
	});
	const marksOf = /* @__PURE__ */ new Map();
	for (const mark of marks) marksOf.set(mark.user_id, {
		...marksOf.get(mark.user_id),
		[mark.day]: mark.status
	});
	const inDraft = new Set(draft.map((row) => row.user_id));
	const own = users.find((user) => user.id === me);
	const collator = new Intl.Collator("hu");
	const approvedKind = new Map(approvedDays.map((row) => [row.day, row.kind]));
	return {
		days,
		closed: daysIn(month).filter((day) => !isOpen(opening, day)),
		opening: opening.filter((_, index) => (opening[index + 1]?.from_day ?? "9999") > now).map((row) => ({
			from: row.from_day,
			days: Array.from(row.days, (day) => day === "1")
		})),
		openingHours: openingHours.filter((_, index) => (openingHours[index + 1]?.from ?? "9999") > now),
		people: users.filter((user) => inDraft.has(user.id) || user.archived_at === null && (user.role === "employee" || user.is_pizzaiolo + user.is_pultos > 0)).map((user) => ({
			id: user.id,
			name: user.name,
			isPizzaiolo: user.is_pizzaiolo === 1,
			isPultos: user.is_pultos === 1,
			pizzaLevel: user.is_pizzaiolo === 1 ? levels.get(user.id) ?? null : null,
			archived: user.archived_at !== null,
			owner: user.role === "admin",
			days: marksOf.get(user.id) ?? {}
		})).toSorted((a, b) => collator.compare(a.name, b.name)),
		staffing,
		staffingDays,
		me: {
			isPizzaiolo: own?.is_pizzaiolo === 1,
			isPultos: own?.is_pultos === 1
		},
		approved: approvedDays.length > 0,
		changed: approvedDays.length > 0 && (signature(draft) !== signature(approved) || days.some((day) => approvedKind.get(day.day) !== day.kind))
	};
}
async function parseAssignments(db, value, current) {
	if (!Array.isArray(value) || value.length > 60) return fail("Hibás beosztás.");
	const items = value;
	const { results: users } = await db.prepare("SELECT * FROM users").all();
	const result = [];
	for (const item of items) {
		if (typeof item !== "object" || item === null || !("userId" in item) || !("job" in item)) return fail("Hibás beosztás.");
		const { userId, job } = item;
		const user = users.find((candidate) => candidate.id === userId);
		if (!user || job !== "pizzaiolo" && job !== "pultos" && job !== "délutános") return fail("Hibás beosztás.");
		if (result.some((other) => other.userId === user.id)) return fail(`${user.name} egy napon csak egy helyre osztható be.`);
		const kept = current.some((other) => other.userId === user.id && other.job === job);
		if (!kept && user.archived_at !== null) return fail(`${user.name} archivált, nem osztható be.`);
		if (!kept && (job === "pultos" ? user.is_pultos : user.is_pizzaiolo) !== 1) return fail(job === "délutános" ? `${user.name} nem pizzaiolo, ezért délutánosnak sem osztható be.` : `${user.name} nem ${job}.`);
		result.push({
			userId: user.id,
			job
		});
	}
	return result;
}
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var draftSchedule = new Hono().put("/staffing", async (c) => {
	const body = await readBody(c);
	const { days } = body;
	if (!Array.isArray(days) || days.length !== 7) return fail("Hibás kérés. Frissítsd az oldalt, és próbáld újra.");
	const needs = days.map((value) => {
		if (typeof value !== "object" || value === null) return fail("Hibás kérés.");
		return [parseNeed(value.needPizzaiolo), parseNeed(value.needPultos)];
	});
	await c.env.DB.prepare(STAFFING_DAYS_SCHEMA).run();
	const statements = needs.map(([pizzaiolo, pultos], index) => c.env.DB.prepare(`INSERT INTO staffing_days (weekday, need_pizzaiolo, need_pultos) VALUES (?, ?, ?)
			 ON CONFLICT (weekday) DO UPDATE SET need_pizzaiolo = excluded.need_pizzaiolo, need_pultos = excluded.need_pultos`).bind(index, pizzaiolo, pultos));
	await c.env.DB.batch(statements);
	return c.json({ ok: true });
}).put("/me", async (c) => {
	const body = await readBody(c);
	await c.env.DB.prepare("UPDATE users SET is_pizzaiolo = ?, is_pultos = ? WHERE id = ?").bind(Number(body["isPizzaiolo"] === true), Number(body["isPultos"] === true), c.get("user").id).run();
	return c.json({ ok: true });
}).get("/:month", async (c) => c.json(await readDraft(c.env.DB, parseMonth(c.req.param("month")), c.get("user").id))).put("/:month/days/:day", async (c) => {
	const month = parseMonth(c.req.param("month"));
	const day = c.req.param("day");
	if (!daysIn(month).includes(day)) fail("Nincs ilyen nap.", 404);
	const body = await readBody(c);
	const { kind } = body;
	if (!isKind(kind)) return fail("Válaszd ki, hogy hosszú vagy rövid nap.");
	const needPizzaiolo = parseNeed(body["needPizzaiolo"]);
	const needPultos = parseNeed(body["needPultos"]);
	const needDelutanos = parseNeed(body["needDelutanos"] ?? 0);
	const { results } = await c.env.DB.prepare("SELECT * FROM assignments WHERE day = ?").bind(day).all();
	const assignments = await parseAssignments(c.env.DB, body["assignments"], groupByDay(results).get(day) ?? []);
	const dayOpen = isOpen(await readOpening(c.env.DB), day);
	const base = dayOpen ? (await readStaffingDays(c.env.DB))[weekday(day)] : NOBODY;
	const baseDelutanos = dayOpen ? defaultDelutanos(day) : 0;
	await c.env.DB.batch([
		c.env.DB.prepare(`INSERT INTO schedule_days (day, kind, need_pizzaiolo, need_pultos, need_delutanos) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (day) DO UPDATE SET kind = excluded.kind,
					need_pizzaiolo = excluded.need_pizzaiolo, need_pultos = excluded.need_pultos, need_delutanos = excluded.need_delutanos`).bind(day, kind === defaultKind(day) ? null : kind, needPizzaiolo === base.needPizzaiolo ? null : needPizzaiolo, needPultos === base.needPultos ? null : needPultos, needDelutanos === baseDelutanos ? null : needDelutanos),
		c.env.DB.prepare("DELETE FROM assignments WHERE day = ?").bind(day),
		...assignments.map((item) => c.env.DB.prepare("INSERT INTO assignments (day, user_id, job) VALUES (?, ?, ?)").bind(day, item.userId, item.job))
	]);
	return c.json({ ok: true });
}).post("/:month/propose", async (c) => {
	const month = parseMonth(c.req.param("month"));
	const now = today();
	const draft = await readDraft(c.env.DB, month, c.get("user").id);
	const past = draft.days.filter((day) => day.day < now);
	const open = draft.days.filter((day) => day.day >= now);
	if (open.length === 0) fail("Ez a hónap már elmúlt, nem készíthető hozzá javaslat.");
	const worked = (userId, kind) => past.filter((day) => day.kind === kind && day.assignments.some((item) => item.userId === userId)).length;
	const owners = new Set(draft.people.filter((person) => person.owner).map((person) => person.id));
	const ownersOn = (day) => day.assignments.filter((item) => owners.has(item.userId));
	const left = (day, job, need) => Math.max(0, need - ownersOn(day).filter((item) => item.job === job).length);
	const result = propose(open.map((day) => ({
		...day,
		needPizzaiolo: left(day, "pizzaiolo", day.needPizzaiolo),
		needPultos: left(day, "pultos", day.needPultos),
		needDelutanos: left(day, "délutános", day.needDelutanos ?? 0),
		ownerPizzaiolo: ownersOn(day).some((item) => item.job === "pizzaiolo")
	})), draft.people.filter((person) => !person.archived && !person.owner).map((person) => ({
		id: person.id,
		isPizzaiolo: person.isPizzaiolo,
		isPultos: person.isPultos,
		level: person.pizzaLevel ?? void 0,
		available: new Set(Object.keys(person.days).filter((day) => person.days[day] === "yes")),
		afternoonOnly: new Set(Object.keys(person.days).filter((day) => person.days[day] === "afternoon")),
		fixed: {
			long: worked(person.id, "long"),
			short: worked(person.id, "short")
		}
	})));
	const rows = open.flatMap((day) => [...ownersOn(day), ...result.get(day.day) ?? []].map((item) => ({
		day: day.day,
		...item
	})));
	await c.env.DB.batch([c.env.DB.prepare(`DELETE FROM assignments WHERE ${IN_MONTH} AND day >= ?2`).bind(month, now), c.env.DB.prepare(`INSERT INTO assignments (day, user_id, job)
				 SELECT value ->> 'day', value ->> 'userId', value ->> 'job' FROM json_each(?)`).bind(JSON.stringify(rows))]);
	return c.json(await readDraft(c.env.DB, month, c.get("user").id));
}).post("/:month/approve", async (c) => {
	const month = parseMonth(c.req.param("month"));
	const draft = await readDraft(c.env.DB, month, c.get("user").id);
	if (draft.days.every((day) => day.assignments.length === 0)) fail("A beosztás még üres. Előbb készíts javaslatot, vagy ossz be valakit.");
	const kinds = draft.days.map(({ day, kind }) => ({
		day,
		kind
	}));
	const approvedBefore = await c.env.DB.prepare("SELECT 1 FROM approved_months WHERE month = ?").bind(month).first();
	await c.env.DB.batch([
		c.env.DB.prepare(`DELETE FROM approved_assignments WHERE ${IN_MONTH}`).bind(month),
		c.env.DB.prepare(`DELETE FROM approved_days WHERE ${IN_MONTH}`).bind(month),
		c.env.DB.prepare(`INSERT INTO approved_assignments (day, user_id, job)
				 SELECT day, user_id, job FROM assignments WHERE ${IN_MONTH}`).bind(month),
		c.env.DB.prepare(`INSERT INTO approved_days (day, kind)
				 SELECT value ->> 'day', value ->> 'kind' FROM json_each(?)`).bind(JSON.stringify(kinds)),
		c.env.DB.prepare(`INSERT INTO approved_months (month, approved_at) VALUES (?, ?)
				 ON CONFLICT (month) DO UPDATE SET approved_at = excluded.approved_at`).bind(month, Date.now()),
		saveMonthRates(c.env.DB, month)
	]);
	if (month >= today().slice(0, 7)) notifyLater(c, () => notifySchedule(c.env.DB, month, approvedBefore !== null));
	return c.json(await readDraft(c.env.DB, month, c.get("user").id));
});
/** A jóváhagyott beosztás, minden bejelentkezett felhasználónak. Béradat nincs benne. */
var approvedSchedule = new Hono().get("/", async (c) => {
	const { results } = await c.env.DB.prepare(`SELECT approved_months.month FROM approved_months
			 LEFT JOIN schedule_seen ON schedule_seen.month = approved_months.month
				AND schedule_seen.user_id = ?
			 WHERE approved_months.month >= ?
				AND approved_months.approved_at > COALESCE(schedule_seen.approved_at, 0)
			 ORDER BY approved_months.month`).bind(c.get("user").id, today().slice(0, 7)).all();
	return c.json(results.map((row) => row.month));
}).get("/:month", async (c) => {
	const month = parseMonth(c.req.param("month"));
	const { results: days } = await c.env.DB.prepare(`SELECT * FROM approved_days WHERE ${IN_MONTH} ORDER BY day`).bind(month).all();
	const { results: rows } = await c.env.DB.prepare(`SELECT day, user_id, job, users.name FROM approved_assignments
			 JOIN users ON users.id = user_id WHERE ${IN_MONTH}`).bind(month).all();
	const opening = await readOpening(c.env.DB);
	const collator = new Intl.Collator("hu");
	const me = c.get("user").id;
	return c.json({
		approved: days.length > 0,
		days: days.map(({ day, kind }) => ({
			day,
			kind,
			closed: !isOpen(opening, day),
			team: rows.filter((row) => row.day === day).map((row) => ({
				name: row.name,
				job: row.job,
				me: row.user_id === me
			})).toSorted((a, b) => collator.compare(a.job, b.job) || collator.compare(a.name, b.name))
		}))
	});
}).post("/:month/seen", async (c) => {
	await c.env.DB.prepare(`INSERT INTO schedule_seen (user_id, month, approved_at)
			 SELECT ?, month, approved_at FROM approved_months WHERE month = ?
			 ON CONFLICT (user_id, month) DO UPDATE SET approved_at = excluded.approved_at`).bind(c.get("user").id, parseMonth(c.req.param("month"))).run();
	return c.json({ ok: true });
});
// src/stock.ts
var MAX_ITEMS = 200;
var MAX_AMOUNT = 1e5;
var currentDay = () => thursdayOf(workDay());
function isAmount(value) {
	return typeof value === "number" && value >= 0 && value <= MAX_AMOUNT && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}
async function readStock(db, day) {
	const { results } = await db.prepare(`SELECT i.*, c.amount, c.counted_at, u.name AS user_name,
				(SELECT p.amount FROM stock_counts p WHERE p.item_id = i.id AND p.day < ?1
				 ORDER BY p.day DESC LIMIT 1) AS previous
			 FROM stock_items i
			 LEFT JOIN stock_counts c ON c.item_id = i.id AND c.day = ?1
			 LEFT JOIN users u ON u.id = c.user_id
			 WHERE i.from_day <= ?1 AND (i.removed = 0 OR c.amount IS NOT NULL)`).bind(day).all();
	const current = day === currentDay();
	const collator = new Intl.Collator("hu");
	return {
		day,
		current,
		items: results.filter((row) => !current || row.removed === 0).map((row) => ({
			id: row.id,
			name: row.name,
			unit: row.unit,
			target: row.target,
			removed: row.removed === 1,
			amount: row.amount,
			previous: row.previous,
			by: row.user_name,
			at: row.counted_at
		})).toSorted((a, b) => collator.compare(a.name, b.name))
	};
}
async function parseItem(db, body, id) {
	const name = text(body, "name").trim().replaceAll(/\s+/g, " ");
	const unit = text(body, "unit").trim().replaceAll(/\s+/g, " ");
	const { target } = body;
	if (name.length === 0 || name.length > 60) fail("Add meg az alapanyag nevét, legfeljebb 60 karakterrel.");
	if (unit.length === 0 || unit.length > 15) fail("Add meg a mértékegységet, legfeljebb 15 karakterrel.");
	if (target !== null && !isAmount(target)) return fail("A szükséges mennyiség 0 és 100 000 közötti szám legyen.");
	const { results } = await db.prepare("SELECT id, name FROM stock_items WHERE removed = 0").all();
	const others = results.filter((row) => row.id !== id);
	if (others.some((row) => row.name.toLocaleLowerCase("hu") === name.toLocaleLowerCase("hu"))) fail("Ilyen nevű alapanyag már van a listán.", 409);
	if (others.length >= MAX_ITEMS) fail(`Legfeljebb ${MAX_ITEMS} alapanyag lehet a listán.`);
	return {
		name,
		unit,
		target
	};
}
/** A heti számolás: minden bejelentkezett felhasználó látja és töltheti. */
var stock = new Hono().get("/", async (c) => {
	const { day, items } = await readStock(c.env.DB, currentDay());
	return c.json({
		day,
		items: items.map(({ id, name, unit, amount, previous }) => ({
			id,
			name,
			unit,
			amount,
			previous
		}))
	});
}).put("/:id", async (c) => {
	const id = c.req.param("id");
	const { day, amount } = await readBody(c);
	if (day !== currentDay()) return fail("Közben új hét kezdődött. Frissítettem a listát.");
	if (amount !== null && !isAmount(amount)) return fail("A mennyiség 0 és 100 000 közötti szám legyen.");
	if (!await c.env.DB.prepare("SELECT id FROM stock_items WHERE id = ? AND removed = 0").bind(id).first()) fail("Ez az alapanyag már nincs a listán. Frissítettem a listát.", 404);
	await (amount === null ? c.env.DB.prepare("DELETE FROM stock_counts WHERE item_id = ? AND day = ?").bind(id, day) : c.env.DB.prepare(`INSERT INTO stock_counts (item_id, day, amount, user_id, counted_at) VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (item_id, day) DO UPDATE SET amount = excluded.amount,
						user_id = excluded.user_id, counted_at = excluded.counted_at`).bind(id, day, amount, c.get("user").id, Date.now())).run();
	return c.json({ ok: true });
});
/** Az útvonalak csak az admin-ellenőrzés mögé köthetők be (lásd index.ts). */
var stockAdmin = new Hono().get("/:day", async (c) => {
	const day = c.req.param("day");
	if (!isDay(day) || thursdayOf(day) !== day) fail("Nincs ilyen hét.", 404);
	return c.json(await readStock(c.env.DB, day));
}).post("/", async (c) => {
	const { name, unit, target } = await parseItem(c.env.DB, await readBody(c), "");
	const day = currentDay();
	await c.env.DB.prepare("INSERT INTO stock_items (id, name, unit, target, from_day) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), name, unit, target, day).run();
	return c.json(await readStock(c.env.DB, day), 201);
}).put("/:id", async (c) => {
	const id = c.req.param("id");
	const { name, unit, target } = await parseItem(c.env.DB, await readBody(c), id);
	const { meta } = await c.env.DB.prepare("UPDATE stock_items SET name = ?, unit = ?, target = ? WHERE id = ? AND removed = 0").bind(name, unit, target, id).run();
	if (meta.changes === 0) fail("Nincs ilyen alapanyag.", 404);
	return c.json(await readStock(c.env.DB, currentDay()));
}).post("/:id/delete", async (c) => {
	await c.env.DB.prepare("UPDATE stock_items SET removed = 1 WHERE id = ?").bind(c.req.param("id")).run();
	return c.json(await readStock(c.env.DB, currentDay()));
});
// src/swaps.ts
/**
 * Műszakcsere: az egyik dolgozó felajánlja a jóváhagyott beosztásbeli napját egy kollégának
 * (ha akarja, cserébe elvállalja a kolléga egyik napját). A kolléga elfogadja, majd a tulajdonos
 * egy gombbal jóváhagyja; akkor íródik át a beosztás (a jóváhagyott és a tervezet is).
 * Állapotok: asked (a kollégára vár) → waiting (a tulajdonosra vár) → approved;
 * vagy declined (a kolléga nem vállalta), rejected (a tulajdonos elutasította), cancelled (visszavonta).
 */
var SWAP_OPEN = "status IN ('asked', 'waiting')";
var SWAP_SCHEMA = `CREATE TABLE IF NOT EXISTS swap_requests (
	id TEXT PRIMARY KEY,
	day TEXT NOT NULL,
	from_user TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	to_user TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	return_day TEXT,
	note TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL CHECK (status IN ('asked', 'waiting', 'approved', 'declined', 'rejected', 'cancelled')),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
)`;
var swapTableReady = false;
async function ensureSwapTable(db) {
	if (swapTableReady) return;
	await db.prepare(SWAP_SCHEMA).run();
	swapTableReady = true;
}
function canDo(user, job) {
	return user.archived_at === null && (job === "pultos" ? user.is_pultos : user.is_pizzaiolo) === 1;
}
/** A jövőbeli (mai és későbbi) jóváhagyott beosztás, napokra bontva. */
async function readFutureShifts(db) {
	const { results } = await db.prepare("SELECT day, user_id, job FROM approved_assignments WHERE day >= ? ORDER BY day").bind(today()).all();
	const byDay = new Map();
	for (const row of results) byDay.set(row.day, [...byDay.get(row.day) ?? [], row]);
	return byDay;
}
const shiftOf = (byDay, day, userId) => (byDay.get(day) ?? []).find((row) => row.user_id === userId);
/** Ellenőrzi, hogy a csere most is végrehajtható-e; hiba esetén magyar szöveggel áll meg. */
function checkSwap(byDay, users, swap) {
	const from = users.find((user) => user.id === swap.from_user);
	const to = users.find((user) => user.id === swap.to_user);
	if (!from || !to) return fail("Az egyik dolgozó már nincs a csapatban.");
	if (swap.day < today()) return fail("Ez a nap már elmúlt.");
	const given = shiftOf(byDay, swap.day, from.id);
	if (!given) return fail(`${from.name} már nincs beosztva erre a napra.`);
	if (shiftOf(byDay, swap.day, to.id)) return fail(`${to.name} már dolgozik ezen a napon.`);
	if (!canDo(to, given.job)) return fail(`${to.name} nem tudja vállalni (${given.job}).`);
	if (swap.return_day) {
		if (swap.return_day < today()) return fail("A cserenap már elmúlt.");
		const taken = shiftOf(byDay, swap.return_day, to.id);
		if (!taken) return fail(`${to.name} már nincs beosztva a cserenapra.`);
		if (shiftOf(byDay, swap.return_day, from.id)) return fail(`${from.name} már dolgozik a cserenapon.`);
		if (!canDo(from, taken.job)) return fail(`${from.name} nem tudja vállalni a cserenapot (${taken.job}).`);
	}
	return { from, to, given };
}
async function readSwaps(db, user) {
	await ensureSwapTable(db);
	const admin = user.role === "admin";
	const [{ results: users }, byDay, { results: rows }] = await Promise.all([
		db.prepare("SELECT * FROM users").all(),
		readFutureShifts(db),
		db.prepare(`SELECT * FROM swap_requests WHERE (${SWAP_OPEN} OR updated_at > ?2)
				 AND (?1 IS NULL OR from_user = ?1 OR to_user = ?1) ORDER BY day, created_at`).bind(admin ? null : user.id, Date.now() - 14 * DAY_MS$1).all()
	]);
	const nameOf = (id) => users.find((row) => row.id === id)?.name ?? "?";
	const jobOn = (day, id) => day ? shiftOf(byDay, day, id)?.job ?? null : null;
	const requests = rows.map((row) => ({
		id: row.id,
		day: row.day,
		returnDay: row.return_day,
		job: jobOn(row.day, row.from_user) ?? jobOn(row.day, row.to_user),
		returnJob: jobOn(row.return_day, row.to_user) ?? jobOn(row.return_day, row.from_user),
		fromName: nameOf(row.from_user),
		toName: nameOf(row.to_user),
		note: row.note,
		status: row.status,
		mine: row.from_user === user.id,
		forMe: row.to_user === user.id
	}));
	const me = users.find((row) => row.id === user.id);
	const busy = new Set(rows.filter((row) => (row.status === "asked" || row.status === "waiting") && row.from_user === user.id).map((row) => row.day));
	const shifts = [];
	for (const [day, team] of byDay) {
		const own = team.find((row) => row.user_id === user.id);
		if (!own) continue;
		const candidates = users.filter((other) => other.id !== user.id && canDo(other, own.job) && !team.some((row) => row.user_id === other.id)).map((other) => {
			const returnDays = [];
			for (const [otherDay, otherTeam] of byDay) {
				const theirs = otherTeam.find((row) => row.user_id === other.id);
				if (theirs && otherDay !== day && !otherTeam.some((row) => row.user_id === user.id) && canDo(me, theirs.job)) returnDays.push({ day: otherDay, job: theirs.job });
			}
			return { id: other.id, name: other.name, returnDays };
		}).toSorted((a, b) => a.name.localeCompare(b.name, "hu"));
		shifts.push({ day, job: own.job, pending: busy.has(day), candidates });
	}
	return { admin, shifts, requests };
}
async function findSwap(db, id) {
	await ensureSwapTable(db);
	return await db.prepare("SELECT * FROM swap_requests WHERE id = ?").bind(id).first() ?? fail("Nincs ilyen cserekérés.", 404);
}
async function setSwapStatus(db, id, from, to) {
	const { meta } = await db.prepare("UPDATE swap_requests SET status = ?, updated_at = ? WHERE id = ? AND status = ?").bind(to, Date.now(), id, from).run();
	if (meta.changes !== 1) fail("Ezt a kérést közben már valaki módosította. Frissítsd az oldalt.", 409);
}
var swaps = new Hono().get("/", async (c) => c.json(await readSwaps(c.env.DB, c.get("user")))).get("/count", async (c) => {
	const user = c.get("user");
	await ensureSwapTable(c.env.DB);
	const row = user.role === "admin"
		? await c.env.DB.prepare("SELECT COUNT(*) AS n FROM swap_requests WHERE status = 'waiting' AND day >= ?").bind(today()).first()
		: await c.env.DB.prepare("SELECT COUNT(*) AS n FROM swap_requests WHERE status = 'asked' AND to_user = ? AND day >= ?").bind(user.id, today()).first();
	return c.json({ count: row?.n ?? 0, admin: user.role === "admin" });
}).post("/", async (c) => {
	const user = c.get("user");
	const body = await readBody(c);
	const day = text(body, "day");
	const toUser = text(body, "toUserId");
	const returnDay = typeof body["returnDay"] === "string" && body["returnDay"] !== "" ? body["returnDay"] : null;
	const note = (typeof body["note"] === "string" ? body["note"] : "").trim().slice(0, 300);
	if (!isDay(day) || returnDay !== null && !isDay(returnDay)) fail("Hibás nap.");
	await ensureSwapTable(c.env.DB);
	const [{ results: users }, byDay] = await Promise.all([c.env.DB.prepare("SELECT * FROM users").all(), readFutureShifts(c.env.DB)]);
	if (!users.some((row) => row.id === toUser) || toUser === user.id) fail("Válassz egy kollégát.");
	checkSwap(byDay, users, { day, from_user: user.id, to_user: toUser, return_day: returnDay });
	if (await c.env.DB.prepare(`SELECT 1 FROM swap_requests WHERE ${SWAP_OPEN} AND from_user = ? AND day = ?`).bind(user.id, day).first()) fail("Erre a napra már van folyamatban lévő cserekérésed.");
	const now = Date.now();
	await c.env.DB.prepare("INSERT INTO swap_requests (id, day, from_user, to_user, return_day, note, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'asked', ?, ?)").bind(crypto.randomUUID(), day, user.id, toUser, returnDay, note, now, now).run();
	notifyLater(c, () => notifySwap(c.env.DB, { day, from_user: user.id, to_user: toUser, return_day: returnDay }, "asked"));
	return c.json(await readSwaps(c.env.DB, user));
}).post("/:id/accept", async (c) => {
	const user = c.get("user");
	const swap = await findSwap(c.env.DB, c.req.param("id"));
	if (swap.to_user !== user.id) fail("Ezt a kérést nem neked küldték.", 403);
	const [{ results: users }, byDay] = await Promise.all([c.env.DB.prepare("SELECT * FROM users").all(), readFutureShifts(c.env.DB)]);
	checkSwap(byDay, users, swap);
	await setSwapStatus(c.env.DB, swap.id, "asked", "waiting");
	notifyLater(c, () => notifySwap(c.env.DB, swap, "accepted"));
	return c.json(await readSwaps(c.env.DB, user));
}).post("/:id/decline", async (c) => {
	const user = c.get("user");
	const swap = await findSwap(c.env.DB, c.req.param("id"));
	if (swap.to_user !== user.id) fail("Ezt a kérést nem neked küldték.", 403);
	await setSwapStatus(c.env.DB, swap.id, swap.status === "waiting" ? "waiting" : "asked", "declined");
	notifyLater(c, () => notifySwap(c.env.DB, swap, "declined"));
	return c.json(await readSwaps(c.env.DB, user));
}).post("/:id/cancel", async (c) => {
	const user = c.get("user");
	const swap = await findSwap(c.env.DB, c.req.param("id"));
	if (swap.from_user !== user.id) fail("Csak a saját kérésedet vonhatod vissza.", 403);
	await setSwapStatus(c.env.DB, swap.id, swap.status === "waiting" ? "waiting" : "asked", "cancelled");
	return c.json(await readSwaps(c.env.DB, user));
});
/** Csak a tulajdonosnak (az admin-ellenőrzés mögé kötve). */
var swapAdmin = new Hono().post("/:id/approve", async (c) => {
	const db = c.env.DB;
	const swap = await findSwap(db, c.req.param("id"));
	if (swap.status !== "waiting") fail(swap.status === "asked" ? "A kolléga még nem fogadta el a cserét." : "Ez a kérés már le van zárva.", 409);
	const [{ results: users }, byDay] = await Promise.all([db.prepare("SELECT * FROM users").all(), readFutureShifts(db)]);
	checkSwap(byDay, users, swap);
	const move = (day, from, to) => [
		db.prepare("UPDATE approved_assignments SET user_id = ? WHERE day = ? AND user_id = ?").bind(to, day, from),
		db.prepare("UPDATE OR IGNORE assignments SET user_id = ? WHERE day = ? AND user_id = ?").bind(to, day, from)
	];
	const months = [...new Set([swap.day, swap.return_day].filter(Boolean).map((day) => day.slice(0, 7)))];
	await db.batch([
		db.prepare("UPDATE swap_requests SET status = 'approved', updated_at = ? WHERE id = ?").bind(Date.now(), swap.id),
		...move(swap.day, swap.from_user, swap.to_user),
		...swap.return_day ? move(swap.return_day, swap.to_user, swap.from_user) : [],
		...months.map((month) => saveMonthRates(db, month)),
		// Az ugyanerre a napra szóló többi nyitott kérés már nem érvényes.
		db.prepare(`UPDATE swap_requests SET status = 'cancelled', updated_at = ?1 WHERE ${SWAP_OPEN} AND id <> ?2
				 AND (day IN (?3, ?4) OR return_day IN (?3, ?4)) AND (from_user IN (?5, ?6) OR to_user IN (?5, ?6))`).bind(Date.now(), swap.id, swap.day, swap.return_day ?? swap.day, swap.from_user, swap.to_user)
	]);
	notifyLater(c, () => notifySwap(db, swap, "approved"));
	return c.json(await readSwaps(db, c.get("user")));
}).post("/:id/reject", async (c) => {
	const swap = await findSwap(c.env.DB, c.req.param("id"));
	if (swap.status !== "waiting" && swap.status !== "asked") fail("Ez a kérés már le van zárva.", 409);
	await setSwapStatus(c.env.DB, swap.id, swap.status, "rejected");
	notifyLater(c, () => notifySwap(c.env.DB, swap, "rejected"));
	return c.json(await readSwaps(c.env.DB, c.get("user")));
});
// src/push.ts – értesítés a telefonra (Web Push, VAPID + aes128gcm, RFC 8291/8292)
var PUSH_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS push_config (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_jwk TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS push_subscriptions (
	endpoint TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	created_at INTEGER NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions (user_id)`,
	`CREATE TABLE IF NOT EXISTS push_sent (key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)`
];
var PUSH_SUBJECT = "https://napolizza.beosztas.workers.dev";
var pushTablesReady = false;
async function ensurePushTables(db) {
	if (pushTablesReady) return;
	await db.batch(PUSH_SCHEMA.map((sql) => db.prepare(sql)));
	pushTablesReady = true;
}
var enc = new TextEncoder();
function b64u(bytes) {
	let s = "";
	for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(text) {
	const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
	return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
}
function concat(...parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
async function hmac(key, data) {
	const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
/** A program saját VAPID-kulcspárja; az első használatkor jön létre, és az adatbázisban marad. */
async function vapidKeys(db) {
	await ensurePushTables(db);
	let row = await db.prepare("SELECT public_key, private_jwk FROM push_config WHERE id = 1").first();
	if (!row) {
		const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
		const publicKey = b64u(await crypto.subtle.exportKey("raw", pair.publicKey));
		const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
		await db.prepare("INSERT OR IGNORE INTO push_config (id, public_key, private_jwk) VALUES (1, ?, ?)").bind(publicKey, privateJwk).run();
		row = await db.prepare("SELECT public_key, private_jwk FROM push_config WHERE id = 1").first();
	}
	return row;
}
async function vapidHeader(keys, endpoint) {
	const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: PUSH_SUBJECT })));
	const key = await crypto.subtle.importKey("jwk", JSON.parse(keys.private_jwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`));
	return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.public_key}`;
}
/** Az üzenet titkosítása a telefon kulcsával (RFC 8291, aes128gcm). */
async function encryptPush(sub, payload) {
	const uaPublic = unb64u(sub.p256dh);
	const authSecret = unb64u(sub.auth);
	const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
	const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
	const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
	const prkKey = await hmac(authSecret, ecdh);
	const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const prk = await hmac(salt, ikm);
	const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
	const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
	const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(enc.encode(payload), new Uint8Array([2]))));
	const head = new Uint8Array(21);
	head.set(salt, 0);
	new DataView(head.buffer).setUint32(16, 4096);
	head[20] = asPublic.length;
	return concat(head, asPublic, cipher);
}
/** Egy üzenet egy telefonra. Ha a telefon már nem fogadja (lejárt, letiltották), töröljük. */
async function sendOne(db, keys, sub, message) {
	try {
		const res = await fetch(sub.endpoint, {
			method: "POST",
			headers: {
				Authorization: await vapidHeader(keys, sub.endpoint),
				"Content-Encoding": "aes128gcm",
				"Content-Type": "application/octet-stream",
				TTL: String(message.ttl ?? 86400),
				Urgency: "normal"
			},
			body: await encryptPush(sub, JSON.stringify({ title: message.title, body: message.body, url: message.url ?? "/", tag: message.tag }))
		});
		if (res.status === 404 || res.status === 410) await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(sub.endpoint).run();
		else if (!res.ok) console.error(JSON.stringify({ message: "Push hiba", status: res.status, host: new URL(sub.endpoint).host, body: (await res.text()).slice(0, 300) }));
		return res.ok;
	} catch (error) {
		console.error(JSON.stringify({ message: "Push hiba", error: String(error) }));
		return false;
	}
}
/** Értesítés a megadott dolgozóknak (azonosítók), minden bekapcsolt telefonjukra. */
async function notifyUsers(db, userIds, message) {
	const ids = [...new Set(userIds.filter(Boolean))];
	if (ids.length === 0) return 0;
	const keys = await vapidKeys(db);
	const { results } = await db.prepare(`SELECT push_subscriptions.* FROM push_subscriptions JOIN users ON users.id = push_subscriptions.user_id
			 WHERE users.archived_at IS NULL AND push_subscriptions.user_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
	const sent = await Promise.all(results.map((sub) => sendOne(db, keys, sub, message)));
	return sent.filter(Boolean).length;
}
async function adminIds(db) {
	const { results } = await db.prepare("SELECT id FROM users WHERE role = 'admin' AND archived_at IS NULL").all();
	return results.map((row) => row.id);
}
/** A válasz után, a háttérben küld, hogy a gombnyomás ne lassuljon. */
function notifyLater(c, work) {
	const job = work().catch((error) => console.error(JSON.stringify({ message: "Értesítés hiba", error: String(error?.stack ?? error) })));
	try {
		c.executionCtx.waitUntil(job);
	} catch {
		return job;
	}
}
var HU_MONTHS = ["január", "február", "március", "április", "május", "június", "július", "augusztus", "szeptember", "október", "november", "december"];
var HU_DAYS = ["hétfő", "kedd", "szerda", "csütörtök", "péntek", "szombat", "vasárnap"];
var monthName = (month) => `${month.slice(0, 4)}. ${HU_MONTHS[Number(month.slice(5, 7)) - 1]}`;
var monthIn = (month) => `${monthName(month)}${Number(month.slice(5, 7)) >= 9 ? "ben" : "ban"}`;
var dayLabel = (day) => `${HU_MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}. (${HU_DAYS[weekday(day)]})`;
async function userName(db, id) {
	return await db.prepare("SELECT name FROM users WHERE id = ?").bind(id).first("name") ?? "Egy kolléga";
}
/** Cserekérés eseményei: kinek, mit írunk. */
async function notifySwap(db, swap, event) {
	const from = await userName(db, swap.from_user);
	const to = await userName(db, swap.to_user);
	const day = dayLabel(swap.day);
	const url = "/#/csere";
	if (event === "asked") return notifyUsers(db, [swap.to_user], { title: "Cserekérés", body: `${from} megkérdezte, átvennéd-e a napját: ${day}.`, url });
	if (event === "accepted") return notifyUsers(db, await adminIds(db), { title: "Csere jóváhagyásra vár", body: `${to} átvenné ${from} napját: ${day}.`, url });
	if (event === "declined") return notifyUsers(db, [swap.from_user], { title: "A csere nem jött össze", body: `${to} nem tudja átvenni a napodat: ${day}.`, url });
	if (event === "approved") return notifyUsers(db, [swap.from_user, swap.to_user], { title: "Csere jóváhagyva", body: `${day}: ${to} dolgozik ${from} helyett${swap.return_day ? `, cserébe ${dayLabel(swap.return_day)} ${from} ${to} helyett` : ""}.`, url });
	if (event === "rejected") return notifyUsers(db, [swap.from_user, swap.to_user], { title: "Csere elutasítva", body: `A tulajdonos nem hagyta jóvá a cserét (${day}).`, url });
}
/** Új vagy módosított beosztás: minden aktív dolgozónak. */
async function notifySchedule(db, month, again) {
	const { results } = await db.prepare("SELECT id FROM users WHERE role = 'employee' AND archived_at IS NULL").all();
	return notifyUsers(db, results.map((row) => row.id), {
		title: again ? "Változott a beosztás" : "Kész az új beosztás",
		body: `${again ? "Módosult" : "Elkészült"} a beosztás: ${monthName(month)}. Nézd meg, mikor dolgozol.`,
		url: `/#/beosztas/${month}`
	});
}
/** Naponta egyszer (reggel): emlékeztető azoknak, akik még nem jelölték be, mikor dolgoznának. */
async function deadlineReminders(db, now = new Date()) {
	await ensurePushTables(db);
	const day = today(now);
	const first = `${day.slice(0, 7)}-01`;
	let sent = 0;
	for (const step of [0, 1, 2]) {
		const date = new Date(`${first}T00:00:00Z`);
		date.setUTCMonth(date.getUTCMonth() + step);
		const month = date.toISOString().slice(0, 7);
		const lastDay = await customDeadline(db, month) ?? defaultDeadline(month);
		const daysLeft = Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS$1);
		if (daysLeft !== 2 && daysLeft !== 0) continue;
		const key = `deadline:${month}:${day}`;
		const { meta } = await db.prepare("INSERT OR IGNORE INTO push_sent (key, sent_at) VALUES (?, ?)").bind(key, Date.now()).run();
		if (meta.changes !== 1) continue;
		const { results } = await db.prepare(`SELECT id FROM users WHERE role = 'employee' AND archived_at IS NULL
				 AND id NOT IN (SELECT user_id FROM availability WHERE day BETWEEN ? AND ?)`).bind(`${month}-01`, `${month}-31`).all();
		sent += await notifyUsers(db, results.map((row) => row.id), {
			title: daysLeft === 0 ? "Ma jár le a határidő" : "Közeleg a határidő",
			body: `Jelöld be, mikor dolgoznál ${monthIn(month)}. ${daysLeft === 0 ? "Ma van a határidő." : `A határidő: ${dayLabel(lastDay)}.`}`,
			url: `/#/mikor/${month}`
		});
	}
	return sent;
}
/** Telefon fel- és leiratkozása, próbaértesítés. Minden bejelentkezett felhasználónak. */
var pushRoutes = new Hono().get("/", async (c) => {
	const keys = await vapidKeys(c.env.DB);
	const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(c.get("user").id).first();
	return c.json({ publicKey: keys.public_key, devices: row?.n ?? 0 });
}).post("/", async (c) => {
	const body = await readBody(c);
	const endpoint = text(body, "endpoint");
	const keys = body["keys"] && typeof body["keys"] === "object" ? body["keys"] : {};
	const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
	const auth = typeof keys.auth === "string" ? keys.auth : "";
	let host = "";
	try {
		host = new URL(endpoint).protocol === "https:" ? new URL(endpoint).host : "";
	} catch {}
	if (!host || endpoint.length > 1e3 || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth)) fail("Hibás értesítési adat.");
	await ensurePushTables(c.env.DB);
	await c.env.DB.prepare(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`).bind(endpoint, c.get("user").id, p256dh, auth, Date.now()).run();
	return c.json({ ok: true });
}).post("/remove", async (c) => {
	const endpoint = text(await readBody(c), "endpoint");
	await ensurePushTables(c.env.DB);
	await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").bind(endpoint, c.get("user").id).run();
	return c.json({ ok: true });
}).post("/test", async (c) => {
	const user = c.get("user");
	if (!await allowAttempt(c.env.DB, `pushtest:${user.id}`, 10)) fail("Túl sok próba. Várj egy kicsit.", 429);
	const sent = await notifyUsers(c.env.DB, [user.id], { title: "Napolizza", body: "Működik! Ide érkeznek majd az értesítések.", url: "/#/profil" });
	if (sent === 0) fail("Nem sikerült értesítést küldeni. Kapcsold ki, majd be az értesítéseket, és próbáld újra.");
	return c.json({ ok: true, sent });
});
// src/home.ts – kezdőlap és betegség miatti helyettesítés
/**
 * Betegség miatti helyettesítés a már jóváhagyott beosztásban.
 * Állapotok: open (helyettest keresünk) → filled (valaki elvállalta, a beosztás átíródott); vagy cancelled (visszavonták).
 */
var SICK_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS sick_requests (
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
)`,
	`CREATE INDEX IF NOT EXISTS sick_requests_day ON sick_requests (day)`
];
var sickTableReady = false;
async function ensureSickTable(db) {
	if (sickTableReady) return;
	await db.batch(SICK_SCHEMA.map((sql) => db.prepare(sql)));
	sickTableReady = true;
}
/** Egy műszak ideje az adott napon (délutánosnál a délutános idő). */
function shiftTime(openingHours, day, job) {
	const set = hoursOn(openingHours, day);
	const span = job === "délutános" ? set.delutanos : set.hours[weekday(day)];
	return span ? { from: span[0], to: span[1], label: timeLabel(span) } : null;
}
/** Ki ugorhat be: aktív alkalmazott, tudja ezt a munkát, és aznap nincs beosztva. */
function sickCandidates(users, byDay, row) {
	const team = byDay.get(row.day) ?? [];
	return users.filter((other) => other.role === "employee" && other.id !== row.user_id && canDo(other, row.job) && !team.some((shift) => shift.user_id === other.id));
}
/** Ellenőrzi, hogy a helyettesítés most is érvényes-e. */
function checkSick(byDay, users, row, claimerId) {
	const sick = users.find((user) => user.id === row.user_id);
	const claimer = users.find((user) => user.id === claimerId);
	if (row.day < today()) return fail("Ez a nap már elmúlt.");
	if (!sick || !shiftOf(byDay, row.day, sick.id)) return fail(`${sick?.name ?? "A kolléga"} már nincs beosztva erre a napra.`);
	if (!claimer || claimer.role !== "employee") return fail("Csak alkalmazott ugorhat be.", 403);
	if (shiftOf(byDay, row.day, claimer.id)) return fail("Ezen a napon már dolgozol.");
	if (!canDo(claimer, row.job)) return fail(`Ezt a munkát (${row.job}) nem tudod vállalni.`);
	return { sick, claimer };
}
async function findSick(db, id) {
	await ensureSickTable(db);
	return await db.prepare("SELECT * FROM sick_requests WHERE id = ?").bind(id).first() ?? fail("Nincs ilyen kérés.", 404);
}
/** Minden, ami a kezdőlapon kell, egyetlen kérésben. */
async function readHome(db, user) {
	await Promise.all([ensureSickTable(db), ensureSwapTable(db), ensureNyitasTables(db), ensureClockTables(db)]);
	const admin = user.role === "admin";
	const day = today();
	const [{ results: users }, byDay, opening, openingHours, { results: sickRows }, nyitasRow, swapRow, place, { results: clockRows }] = await Promise.all([
		db.prepare("SELECT * FROM users").all(),
		readFutureShifts(db),
		readOpening(db),
		readOpeningHours(db).catch(() => [DEFAULT_HOURS]),
		db.prepare("SELECT * FROM sick_requests WHERE day >= ? AND status IN ('open', 'filled') ORDER BY day, created_at").bind(day).all(),
		db.prepare("SELECT 1 AS ok FROM opening_reports WHERE day = ?").bind(day).first(),
		admin ? db.prepare("SELECT COUNT(*) AS n FROM swap_requests WHERE status = 'waiting' AND day >= ?").bind(day).first() : db.prepare("SELECT COUNT(*) AS n FROM swap_requests WHERE status = 'asked' AND to_user = ? AND day >= ?").bind(user.id, day).first(),
		db.prepare("SELECT * FROM clock_place WHERE id = 1").first(),
		db.prepare("SELECT * FROM shift_clock WHERE day = ? OR (day = ? AND end_at IS NULL)").bind(day, addDays(day, -1)).all()
	]);
	// A saját nyitott tegnapi műszak (éjfél utáni zárás) is látszik, hogy le lehessen zárni.
	const nowMinute = clockTime(Date.now(), day).minute;
	const lateNow = (span) => Boolean(span) && nowMinute > minutes(span.from) && nowMinute < minutes(span.to);
	const clockOf = (userId, yesterday = false) => {
		const row = clockRows.find((r) => r.user_id === userId && r.day === day) ?? (yesterday ? clockRows.find((r) => r.user_id === userId) : void 0);
		return row ? clockFacts(row) : null;
	};
	const me = users.find((row) => row.id === user.id) ?? user;
	const nameOf = (id) => users.find((row) => row.id === id)?.name ?? "?";
	const collator = new Intl.Collator("hu");
	const time = (d, job) => shiftTime(openingHours, d, job);
	const openSick = sickRows.filter((row) => row.status === "open" && shiftOf(byDay, row.day, row.user_id));
	const sickOf = (d, userId) => openSick.find((row) => row.day === d && row.user_id === userId);
	const toSick = (row) => ({
		id: row.id,
		day: row.day,
		job: row.job,
		time: time(row.day, row.job),
		name: nameOf(row.user_id),
		note: row.note,
		status: row.status,
		filledBy: row.filled_by ? nameOf(row.filled_by) : null,
		mine: row.user_id === user.id,
		candidates: row.status === "open" ? sickCandidates(users, byDay, row).length : 0
	});
	const todayTeam = (byDay.get(day) ?? []).map((row) => ({
		id: row.user_id,
		name: nameOf(row.user_id),
		job: row.job,
		time: time(day, row.job),
		me: row.user_id === user.id,
		sick: Boolean(sickOf(day, row.user_id)),
		noClock: users.some((other) => other.id === row.user_id && onlyPultos(other)),
		clock: admin || row.user_id === user.id ? clockOf(row.user_id) : null,
		lateNow: admin && place && !users.some((other) => other.id === row.user_id && onlyPultos(other)) && !clockOf(row.user_id) && !sickOf(day, row.user_id) && lateNow(time(day, row.job))
	})).toSorted((a, b) => (a.time?.from ?? "").localeCompare(b.time?.from ?? "") || collator.compare(a.job, b.job) || collator.compare(a.name, b.name));
	const mine = todayTeam.find((row) => row.me) ?? null;
	const next = [];
	for (const [d, team] of byDay) {
		if (d <= day) continue;
		const own = team.find((row) => row.user_id === user.id);
		if (own) next.push({ day: d, job: own.job, time: time(d, own.job), sickId: sickOf(d, user.id)?.id ?? null });
		if (next.length >= 5) break;
	}
	let todo = null;
	if (!admin && mine) try {
		const work = workDay();
		const { listsOn } = await readDays(db, work, work);
		const items = listsOn(work).flatMap((list) => list.items);
		if (items.length > 0) todo = { done: items.filter((item) => item.tick !== void 0).length, total: items.length };
	} catch {}
	const claimable = admin || me.role !== "employee" ? [] : openSick.filter((row) => row.user_id !== user.id && !shiftOf(byDay, row.day, user.id) && canDo(me, row.job));
	return {
		today: day,
		admin,
		name: me.name,
		open: isOpen(opening, day) || todayTeam.length > 0,
		hours: shiftTime(openingHours, day, "pizzaiolo"),
		mine,
		team: todayTeam,
		next,
		nyitas: Boolean(nyitasRow),
		todo,
		swaps: swapRow?.n ?? 0,
		claimable: claimable.map(toSick),
		clock: {
			placeSet: Boolean(place),
			place: admin && place ? { lat: place.lat, lng: place.lng, radius: place.radius, updatedAt: place.updated_at } : null,
			record: admin ? null : clockOf(user.id, true)
		},
		mySick: sickRows.filter((row) => row.user_id === user.id && (row.status === "filled" || openSick.includes(row))).map(toSick),
		allSick: admin ? sickRows.filter((row) => openSick.includes(row) || row.status === "filled" && row.updated_at > Date.now() - 3 * DAY_MS$1).map(toSick) : []
	};
}
/** Helyettesítés értesítései. */
async function notifySick(db, row, event, claimerId) {
	const name = await userName(db, row.user_id);
	const day = row.day === today() ? `ma (${dayLabel(row.day)})` : dayLabel(row.day);
	const url = "/#/kezdolap";
	if (event === "open") {
		await ensureSickTable(db);
		const [{ results: users }, byDay] = await Promise.all([db.prepare("SELECT * FROM users").all(), readFutureShifts(db)]);
		const candidates = sickCandidates(users, byDay, row);
		const free = candidates.map((user) => user.id);
		const set = hoursOn(await readOpeningHours(db).catch(() => [DEFAULT_HOURS]), row.day);
		const span = row.job === "délutános" ? set.delutanos : set.hours[weekday(row.day)];
		const message = { title: "Helyettes kell", body: `${name} beteg, helyettest keres: ${day}, ${row.job}${span ? `, ${timeLabel(span)}` : ""}. Be tudsz ugrani?` };
		await Promise.all([
			notifyUsers(db, candidates.filter((user) => !onlyPultos(user)).map((user) => user.id), { ...message, url }),
			notifyUsers(db, candidates.filter(onlyPultos).map((user) => user.id), { ...message, url: "/#/beosztas" })
		]);
		const admins = (await adminIds(db)).filter((id) => id !== row.created_by);
		return notifyUsers(db, admins, { title: "Betegség miatt helyettes kell", body: `${name} nem tud jönni: ${day}. ${free.length > 0 ? `Szóltam ${free.length} szabad kollégának.` : "Most nincs szabad kolléga, aki beugorhatna."}`, url });
	}
	if (event === "filled") {
		const claimer = await userName(db, claimerId);
		return notifyUsers(db, [row.user_id, ...await adminIds(db)], { title: "Megvan a helyettes", body: `${claimer} beugrik ${name} helyett: ${day}. A beosztás átíródott.`, url });
	}
}
var home = new Hono().get("/", async (c) => c.json(await readHome(c.env.DB, c.get("user"))));
var sick = new Hono().get("/count", async (c) => {
	const user = c.get("user");
	const data = await readHome(c.env.DB, user);
	return c.json({ count: user.role === "admin" ? data.allSick.filter((row) => row.status === "open").length : data.claimable.length, admin: user.role === "admin", first: (user.role === "admin" ? data.allSick.find((row) => row.status === "open") : data.claimable[0]) ?? null });
}).post("/", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	const body = await readBody(c);
	const day = text(body, "day");
	const note = (typeof body["note"] === "string" ? body["note"] : "").trim().slice(0, 300);
	const forUser = user.role === "admin" && typeof body["userId"] === "string" && body["userId"] ? body["userId"] : user.id;
	if (!isDay(day)) fail("Hibás nap.");
	if (day < today()) fail("Ez a nap már elmúlt.");
	await ensureSickTable(db);
	const byDay = await readFutureShifts(db);
	const shift = shiftOf(byDay, day, forUser);
	if (!shift) fail(forUser === user.id ? "Erre a napra nem vagy beosztva." : "Ő nincs beosztva erre a napra.");
	if (await db.prepare("SELECT 1 FROM sick_requests WHERE status = 'open' AND day = ? AND user_id = ?").bind(day, forUser).first()) fail("Erre a napra már keresünk helyettest.");
	const now = Date.now();
	const row = { id: crypto.randomUUID(), day, user_id: forUser, job: shift.job, note, created_by: user.id };
	await db.prepare("INSERT INTO sick_requests (id, day, user_id, job, note, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)").bind(row.id, day, forUser, shift.job, note, user.id, now, now).run();
	notifyLater(c, () => notifySick(db, row, "open"));
	return c.json(await readHome(db, user), 201);
}).post("/:id/claim", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	const row = await findSick(db, c.req.param("id"));
	if (row.status !== "open") fail(row.status === "filled" ? "Ezt már elvállalta valaki." : "Ezt a kérést közben visszavonták.", 409);
	const [{ results: users }, byDay] = await Promise.all([db.prepare("SELECT * FROM users").all(), readFutureShifts(db)]);
	checkSick(byDay, users, row, user.id);
	await ensureSwapTable(db);
	const now = Date.now();
	// Egy tranzakcióban: csak akkor írjuk át a beosztást, ha tényleg mi foglaltuk le (nem előzött meg senki).
	const mineNow = "EXISTS (SELECT 1 FROM sick_requests WHERE id = ?4 AND status = 'filled' AND filled_by = ?1)";
	const [claimed] = await db.batch([
		db.prepare("UPDATE sick_requests SET status = 'filled', filled_by = ?, updated_at = ? WHERE id = ? AND status = 'open'").bind(user.id, now, row.id),
		db.prepare(`UPDATE approved_assignments SET user_id = ?1 WHERE day = ?2 AND user_id = ?3 AND ${mineNow}`).bind(user.id, row.day, row.user_id, row.id),
		db.prepare(`UPDATE OR IGNORE assignments SET user_id = ?1 WHERE day = ?2 AND user_id = ?3 AND ${mineNow}`).bind(user.id, row.day, row.user_id, row.id),
		saveMonthRates(db, row.day.slice(0, 7)),
		// A beteg kolléga erre a napra szóló cserekérései már nem érvényesek.
		db.prepare(`UPDATE swap_requests SET status = 'cancelled', updated_at = ?5 WHERE ${SWAP_OPEN}
				 AND ((from_user = ?3 AND day = ?2) OR (to_user = ?3 AND return_day = ?2)) AND ${mineNow}`).bind(user.id, row.day, row.user_id, row.id, now)
	]);
	if (claimed.meta.changes !== 1) fail("Valaki közben már elvállalta.", 409);
	notifyLater(c, () => notifySick(db, row, "filled", user.id));
	return c.json(await readHome(db, user));
}).post("/:id/cancel", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	const row = await findSick(db, c.req.param("id"));
	if (row.user_id !== user.id && user.role !== "admin") fail("Csak a saját kérésedet vonhatod vissza.", 403);
	const { meta } = await db.prepare("UPDATE sick_requests SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open'").bind(Date.now(), row.id).run();
	if (meta.changes !== 1) fail(row.status === "filled" ? "Már elvállalta valaki, a beosztás átíródott. Ha mégis jönnél, beszéljétek meg, és kérjetek cserét." : "Ez a kérés már le van zárva.", 409);
	return c.json(await readHome(db, user));
});
// Műszak indítása / befejezése gombnyomással és egyszeri helyellenőrzéssel.
var CLOCK_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS shift_clock (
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
)`,
	`CREATE INDEX IF NOT EXISTS shift_clock_day ON shift_clock (day)`,
	`CREATE TABLE IF NOT EXISTS clock_place (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	lat REAL NOT NULL,
	lng REAL NOT NULL,
	radius INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
)`
];
var clockTablesReady = false;
async function ensureClockTables(db) {
	if (clockTablesReady) return;
	await db.batch(CLOCK_SCHEMA.map((sql) => db.prepare(sql)));
	clockTablesReady = true;
}
/** A túlórát legfeljebb ennyi percig számoljuk (ha valaki elfelejtené lezárni). */
var MAX_OVERTIME = 40;
/** Ennyi métert engedünk a telefon által jelzett pontatlanságból. */
var MAX_SLACK = 50;
var budapestStamp = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** Budapesti idő "13:07" alakban, és a nap éjfélétől eltelt percek (éjfél után 1440 fölött). */
function clockTime(ms, day) {
	const stamp = budapestStamp.format(new Date(ms));
	const time = stamp.slice(11, 16);
	const days = Math.round((Date.parse(`${stamp.slice(0, 10)}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS$1);
	return { time, minute: minutes(time) + days * 1440 };
}
/** Egy rögzített műszak: mikor jött, mikor ment, késés, korai távozás, túlóra (percben). */
function clockFacts(row) {
	const start = clockTime(row.start_at, row.day);
	const end = row.end_at ? clockTime(row.end_at, row.day) : null;
	const planned = row.plan_from && row.plan_to;
	const from = planned ? minutes(row.plan_from) : null;
	const to = planned ? minutes(row.plan_to) : null;
	return {
		day: row.day,
		job: row.job,
		planFrom: row.plan_from,
		planTo: row.plan_to,
		in: start.time,
		out: end?.time ?? null,
		open: !end,
		remote: row.end_remote === 1,
		late: planned ? Math.max(0, start.minute - from) : 0,
		early: planned && end ? Math.max(0, to - end.minute) : 0,
		overtime: planned && end && row.end_remote !== 1 ? Math.min(MAX_OVERTIME, Math.max(0, end.minute - Math.max(to, start.minute))) : 0
	};
}
function distanceMeters(a, b) {
	const rad = (value) => value * Math.PI / 180;
	const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
	return 2 * 6371e3 * Math.asin(Math.min(1, Math.sqrt(h)));
}
function parsePosition(body) {
	const { lat, lng, accuracy } = body;
	const ok = typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
	if (!ok) return fail("Nem sikerült megállapítani a helyedet. Próbáld újra.");
	return { lat, lng, accuracy: typeof accuracy === "number" && accuracy >= 0 ? accuracy : 0 };
}
async function readPlace(db) {
	await ensureClockTables(db);
	return await db.prepare("SELECT * FROM clock_place WHERE id = 1").first();
}
/** Közel van-e a pizzériához. A telefon pontatlanságából legfeljebb MAX_SLACK métert engedünk. */
async function checkNear(db, position) {
	const place = await readPlace(db);
	if (!place) return fail("A tulajdonos még nem állította be az appban a pizzéria helyét, ezért most nem működik a gomb. Szólj neki.");
	const distance = Math.round(distanceMeters(place, position));
	return { distance, near: distance - Math.min(position.accuracy, MAX_SLACK) <= place.radius, accuracy: Math.round(position.accuracy) };
}
/** Ennyi perccel a kezdés után szólunk, ha valaki még nem indította el a műszakot. */
var LATE_ALERT = 10;
/** Cron (5 percenként): aki a kezdés után LATE_ALERT perccel sem indította el a műszakot, arról szól a tulajdonosnak, és emlékezteti a dolgozót; záráskor emlékeztet a lezárásra. */
async function lateWatch(db, now = new Date()) {
	await Promise.all([ensureClockTables(db), ensurePushTables(db), ensureSickTable(db)]);
	if (!await db.prepare("SELECT 1 FROM clock_place WHERE id = 1").first()) return 0;
	const day = today(now);
	const [byDay, openingHours, { results: started }, { results: sickRows }, { results: users }] = await Promise.all([
		readFutureShifts(db),
		readOpeningHours(db).catch(() => [DEFAULT_HOURS]),
		db.prepare("SELECT user_id FROM shift_clock WHERE day = ?").bind(day).all(),
		db.prepare("SELECT user_id FROM sick_requests WHERE day = ? AND status = 'open'").bind(day).all(),
		db.prepare("SELECT * FROM users").all()
	]);
	const minute = clockTime(now.getTime(), day).minute;
	const admins = await adminIds(db);
	let sent = 0;
	for (const row of byDay.get(day) ?? []) {
		if (users.some((u) => u.id === row.user_id && onlyPultos(u))) continue;
		if (started.some((r) => r.user_id === row.user_id) || sickRows.some((r) => r.user_id === row.user_id)) continue;
		const time = shiftTime(openingHours, day, row.job);
		if (!time || minute < minutes(time.from) + LATE_ALERT || minute >= minutes(time.to)) continue;
		const { meta } = await db.prepare("INSERT OR IGNORE INTO push_sent (key, sent_at) VALUES (?, ?)").bind(`late:${day}:${row.user_id}`, Date.now()).run();
		if (meta.changes !== 1) continue;
		const name = users.find((u) => u.id === row.user_id)?.name ?? "Egy kolléga";
		sent += await notifyUsers(db, admins, { title: `${name} még nem indította el a műszakot`, body: `Ma ${time.label} van beosztva (${row.job}), és még nem nyomta meg a Műszak indítása gombot.`, url: "/#/kezdolap" });
		sent += await notifyUsers(db, [row.user_id], { title: "Nem indítottad el a műszakot", body: `Ma ${time.label} vagy beosztva. Ha már a pizzériában vagy, nyomd meg a Műszak indítása gombot.`, url: "/#/kezdolap" });
	}
	// Zárás környékén emlékeztető a lezárásra: záráskor, és ha még nyitva van, amikor a túlóra eléri a felső határt.
	const { results: open } = await db.prepare("SELECT * FROM shift_clock WHERE day = ? AND end_at IS NULL AND plan_to IS NOT NULL").bind(day).all();
	for (const row of open) {
		const end = minutes(row.plan_to);
		const step = minute >= end + MAX_OVERTIME ? "max" : minute >= end ? "zaras" : null;
		if (!step) continue;
		const { meta } = await db.prepare("INSERT OR IGNORE INTO push_sent (key, sent_at) VALUES (?, ?)").bind(`close:${step}:${day}:${row.user_id}`, Date.now()).run();
		if (meta.changes !== 1) continue;
		sent += await notifyUsers(db, [row.user_id], step === "zaras"
			? { title: "Zárás: ne felejtsd el lezárni a műszakot", body: "Amikor végeztél és indulsz, nyomd meg a Műszak befejezése gombot, még a pizzériában. Ha nem zárod le, nem számít túlóra.", url: "/#/kezdolap" }
			: { title: "Még nyitva van a műszakod", body: `Nyomd meg a Műszak befejezése gombot. Túlórát legfeljebb ${MAX_OVERTIME} percet számolunk.`, url: "/#/kezdolap" });
	}
	return sent;
}
var clock = new Hono().post("/start", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	if (user.role !== "employee") fail("A műszakot az alkalmazottak indítják.", 403);
	const position = parsePosition(await readBody(c));
	const day = today();
	await ensureClockTables(db);
	const shift = shiftOf(await readFutureShifts(db), day, user.id);
	if (!shift) fail("Ma nem vagy beosztva, ezért nincs mit elindítani.");
	if (await db.prepare("SELECT 1 FROM shift_clock WHERE user_id = ? AND day = ?").bind(user.id, day).first()) fail("A mai műszakodat már elindítottad.");
	const { distance, near, accuracy } = await checkNear(db, position);
	if (!near) fail(accuracy > 150 ? `A telefon most csak pontatlanul (kb. ${accuracy} m) tudja a helyedet, és így ${distance} m-re lennél a pizzériától. Kapcsold be a pontos helymeghatározást, vagy állj az ablakhoz, és próbáld újra.` : `Most kb. ${distance} m-re vagy a pizzériától. A műszakot csak a pizzériában lehet elindítani.`);
	const time = shiftTime(await readOpeningHours(db).catch(() => [DEFAULT_HOURS]), day, shift.job);
	const now = Date.now();
	await db.prepare(`INSERT INTO shift_clock (id, user_id, day, job, plan_from, plan_to, start_at, start_dist, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, day) DO NOTHING`).bind(crypto.randomUUID(), user.id, day, shift.job, time?.from ?? null, time?.to ?? null, now, distance, now).run();
	const late = time ? clockFacts({ day, start_at: now, plan_from: time.from, plan_to: time.to }).late : 0;
	if (late > 0) notifyLater(c, async () => notifyUsers(db, await adminIds(db), { title: `${user.name} késett`, body: `${clockTime(now, day).time}-kor indította el a műszakot, ${late} perc késéssel (${time.label} volt beosztva, ${shift.job}).`, url: "/#/kezdolap" }));
	return c.json(await readHome(db, user), 201);
}).post("/end", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	const body = await readBody(c);
	const remote = body.remote === true;
	await ensureClockTables(db);
	// Éjfél utáni zárásnál a tegnapi műszak is lezárható.
	const row = await db.prepare("SELECT * FROM shift_clock WHERE user_id = ? AND end_at IS NULL AND day >= ? ORDER BY day DESC LIMIT 1").bind(user.id, addDays(today(), -1)).first();
	if (!row) fail("Nincs elindított műszakod.");
	let distance = null;
	if (!remote) {
		const near = await checkNear(db, parsePosition(body));
		if (!near.near) return c.json({ confirm: { distance: near.distance } });
		distance = near.distance;
	}
	const { meta } = await db.prepare("UPDATE shift_clock SET end_at = ?, end_dist = ?, end_remote = ? WHERE id = ? AND end_at IS NULL").bind(Date.now(), distance, remote ? 1 : 0, row.id).run();
	if (meta.changes !== 1) fail("Ezt a műszakot már lezártad.", 409);
	return c.json(await readHome(db, user));
});
var clockAdmin = new Hono().put("/place", async (c) => {
	const db = c.env.DB;
	const body = await readBody(c);
	const position = parsePosition(body);
	const radius = body.radius;
	if (!Number.isInteger(radius) || radius < 20 || radius > 500) fail("A távolság 20 és 500 méter között legyen.");
	if (position.accuracy > 100) fail(`A telefon most csak kb. ${Math.round(position.accuracy)} m pontossággal tudja a helyedet. Kapcsold be a pontos helymeghatározást, vagy állj az ablakhoz, és próbáld újra.`);
	await ensureClockTables(db);
	await db.prepare(`INSERT INTO clock_place (id, lat, lng, radius, updated_at) VALUES (1, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, radius = excluded.radius, updated_at = excluded.updated_at`).bind(position.lat, position.lng, radius, Date.now()).run();
	return c.json(await readHome(db, c.get("user")));
});
// src/focis.ts – Focis pizzák: a sportklub pizzái, amik nincsenek a PlaccOnban. Az aznap dolgozók írják be a darabszámot a kezdőlapon.
var FOCIS_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS focis_pizzas (
	day TEXT PRIMARY KEY,
	count INTEGER NOT NULL CHECK (count BETWEEN 0 AND 500),
	user_id TEXT NOT NULL,
	updated_at INTEGER NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS focis_rates (
	from_month TEXT PRIMARY KEY,
	rate INTEGER NOT NULL CHECK (rate BETWEEN 0 AND 100000)
)`
];
var FOCIS_MAX = 500;
var focisTablesReady = false;
async function ensureFocisTables(db) {
	if (focisTablesReady) return;
	await db.batch(FOCIS_SCHEMA.map((sql) => db.prepare(sql)));
	focisTablesReady = true;
}
function parseFocisCount(value) {
	return Number.isInteger(value) && value >= 0 && value <= FOCIS_MAX ? value : fail(`Írd be, hány focis pizza volt (0 és ${FOCIS_MAX} között). Ha egy sem, írj 0-t.`);
}
/** Dolgozik-e aznap: a jóváhagyott beosztásban benne van, és nem jelentett beteget. */
async function worksOn(db, day, userId) {
	await ensureSickTable(db);
	return Boolean(await db.prepare(`SELECT 1 FROM approved_assignments a WHERE a.day = ?1 AND a.user_id = ?2
		 AND NOT EXISTS (SELECT 1 FROM sick_requests s WHERE s.day = a.day AND s.user_id = a.user_id AND s.status = 'open')`).bind(day, userId).first());
}
async function saveFocis(db, day, count, userId) {
	await db.prepare(`INSERT INTO focis_pizzas (day, count, user_id, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (day) DO UPDATE SET count = excluded.count, user_id = excluded.user_id, updated_at = excluded.updated_at`).bind(day, count, userId, Date.now()).run();
}
/** A dolgozó csak a mai darabszámot látja, a pizzánkénti összeget soha. A nap hajnali 4-kor vált, mint a teendőknél. */
async function readFocisToday(db, user) {
	await ensureFocisTables(db);
	const day = workDay();
	if (user.role !== "employee" || !await worksOn(db, day, user.id)) return { works: false };
	const row = await db.prepare("SELECT f.count, u.name FROM focis_pizzas f LEFT JOIN users u ON u.id = f.user_id WHERE f.day = ?").bind(day).first();
	return { works: true, day, count: row?.count ?? null, by: row ? row.name ?? "ismeretlen" : null };
}
var focis = new Hono().get("/", async (c) => c.json(await readFocisToday(c.env.DB, c.get("user")))).post("/", async (c) => {
	const db = c.env.DB;
	const user = c.get("user");
	const body = await readBody(c);
	const count = parseFocisCount(body.count);
	await ensureFocisTables(db);
	const day = workDay();
	if (body.day !== day) fail("Közben új nap kezdődött. Frissítsd az oldalt.", 409);
	if (user.role !== "employee" || !await worksOn(db, day, user.id)) fail("Csak az írhatja be, aki ma dolgozik.", 403);
	await saveFocis(db, day, count, user.id);
	return c.json(await readFocisToday(db, user));
});
/** Egy hónap a tulajdonosnak: minden nyitvatartási nap a maival együtt. Hiányzik, ha volt beosztás, de nincs szám, az első valaha beírt nap óta. */
async function readFocisMonth(db, month) {
	await ensureFocisTables(db);
	const [{ results: rows }, { results: worked }, first, rate, opening] = await Promise.all([
		db.prepare("SELECT f.day, f.count, u.name FROM focis_pizzas f LEFT JOIN users u ON u.id = f.user_id WHERE f.day BETWEEN ?1 || '-01' AND ?1 || '-31'").bind(month).all(),
		db.prepare("SELECT DISTINCT day FROM approved_assignments WHERE day BETWEEN ?1 || '-01' AND ?1 || '-31'").bind(month).all(),
		db.prepare("SELECT MIN(day) AS day FROM focis_pizzas").first(),
		db.prepare("SELECT rate FROM focis_rates WHERE from_month <= ? ORDER BY from_month DESC LIMIT 1").bind(month).first(),
		readOpening(db)
	]);
	const now = workDay();
	const days = daysIn(month).filter((day) => day <= now).flatMap((day) => {
		const row = rows.find((other) => other.day === day);
		const shift = worked.some((other) => other.day === day);
		if (!row && !shift && !isOpen(opening, day)) return [];
		return [{ day, count: row?.count ?? null, by: row ? row.name ?? "ismeretlen" : null, missing: !row && shift && Boolean(first?.day) && day >= first.day && day < now }];
	});
	const total = sum(rows.map((row) => row.count));
	return {
		month,
		today: now,
		days: days.toReversed(),
		total,
		rate: rate?.rate ?? null,
		amount: rate ? total * rate.rate : null
	};
}
/** Az útvonal csak az admin-ellenőrzés mögé köthető be. */
var focisAdmin = new Hono().get("/:month", async (c) => c.json(await readFocisMonth(c.env.DB, parseMonth$1(c.req.param("month"))))).put("/:month/rate", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const { rate: value } = await readBody(c);
	if (!Number.isInteger(value) || value < 0 || value > 1e5) fail("Az összeg 0 és 100 000 Ft közötti egész szám legyen.");
	await ensureFocisTables(c.env.DB);
	await c.env.DB.prepare("INSERT INTO focis_rates (from_month, rate) VALUES (?, ?) ON CONFLICT (from_month) DO UPDATE SET rate = excluded.rate").bind(month, value).run();
	return c.json(await readFocisMonth(c.env.DB, month));
}).put("/:month/days/:day", async (c) => {
	const month = parseMonth$1(c.req.param("month"));
	const day = c.req.param("day");
	if (!daysIn(month).includes(day)) fail("Nincs ilyen nap.", 404);
	if (day > workDay()) fail("Ez a nap még nem jött el.");
	const count = parseFocisCount((await readBody(c)).count);
	await ensureFocisTables(c.env.DB);
	await saveFocis(c.env.DB, day, count, c.get("user").id);
	return c.json(await readFocisMonth(c.env.DB, month));
});
// src/index.ts
var LOCAL_HOSTS = /* @__PURE__ */ new Set([
	"localhost",
	"127.0.0.1",
	"[::1]"
]);
var TOO_MANY = "Túl sok próbálkozás. Várj 15 percet, és próbáld újra.";
// src/invites.ts
/** E-mailes meghívó: a tulajdonos megadja a nevet és az e-mail címet, a dolgozó a linken maga választ felhasználónevet és jelszót. */
var INVITE_SCHEMA = [`CREATE TABLE IF NOT EXISTS invites (
	id TEXT PRIMARY KEY,
	token_hash TEXT NOT NULL UNIQUE,
	name TEXT NOT NULL,
	email TEXT NOT NULL,
	is_pizzaiolo INTEGER NOT NULL,
	is_pultos INTEGER NOT NULL,
	pay_type TEXT NOT NULL,
	long_day_rate INTEGER,
	short_day_rate INTEGER,
	hourly_rate INTEGER,
	pizza_level INTEGER,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER,
	user_id TEXT,
	mail_status TEXT
)`, `CREATE TABLE IF NOT EXISTS mail_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`];
var INVITE_DAYS = 14;
async function inviteSchema(db) {
	await db.batch(INVITE_SCHEMA.map((sql) => db.prepare(sql)));
}
function parseEmail(value) {
	const email = (typeof value === "string" ? value : "").trim().toLowerCase();
	if (email.length > 254 || !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/.test(email)) fail("Adj meg egy érvényes e-mail címet.");
	return email;
}
async function readMailConfig(db) {
	try {
		const { results } = await db.prepare("SELECT key, value FROM mail_config").all();
		return Object.fromEntries(results.map((row) => [row.key, row.value]));
	} catch (error) {
		if (error instanceof Error && error.message.includes("no such table")) return {};
		throw error;
	}
}
function escapeHtml(value) {
	return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[ch]);
}
function inviteMail(name, link, pultos = false) {
	const sees = pultos ? "a beosztásodat, itt jelölöd be, mikor dolgoznál, és itt tudsz műszakot cserélni" : "a beosztásodat, a teendőket és a keresetedet";
	const subject = "Meghívó a Napolizza beosztás appba";
	const text = `Szia ${name}!\n\nMeghívtunk a Napolizza beosztás appba. Itt látod majd ${sees}.\n\nA regisztrációhoz nyisd meg ezt a linket, és válassz magadnak felhasználónevet és jelszót:\n${link}\n\nA link ${INVITE_DAYS} napig érvényes, és csak egyszer használható.\n\nNapolizza`;
	const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#222;max-width:520px"><p>Szia ${escapeHtml(name)}!</p><p>Meghívtunk a <strong>Napolizza beosztás</strong> appba. Itt látod majd ${sees}.</p><p>A regisztrációhoz nyomd meg a gombot, és válassz magadnak felhasználónevet és jelszót:</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#1f6b3a;color:#fff;text-decoration:none;padding:12px 22px;border-radius:24px;font-weight:bold">Regisztrálok</a></p><p style="font-size:14px;color:#555">Ha a gomb nem működik, másold be ezt a címet a böngészőbe:<br>${escapeHtml(link)}</p><p style="font-size:14px;color:#555">A link ${INVITE_DAYS} napig érvényes, és csak egyszer használható.</p><p>Napolizza</p></div>`;
	return { subject, text, html };
}
/** A tulajdonos Gmail-fiókjában futó Google Apps Script küldi a levelet. Ha nincs beállítva, false. */
async function sendMail(db, to, mail) {
	const config = await readMailConfig(db);
	if (!config.gmail_url || !config.gmail_secret) return { sent: false, reason: "nincs-beallitva" };
	try {
		const res = await fetch(config.gmail_url, {
			method: "POST",
			headers: { "Content-Type": "text/plain;charset=utf-8" },
			body: JSON.stringify({ secret: config.gmail_secret, to, subject: mail.subject, text: mail.text, html: mail.html, fromName: "Napolizza" }),
			redirect: "follow"
		});
		const answer = await res.text();
		if (res.ok && answer.includes("\"ok\":true")) return { sent: true };
		console.log("gmail hiba", res.status, answer.slice(0, 300));
		return { sent: false, reason: "hiba" };
	} catch (error) {
		console.log("gmail hiba", String(error));
		return { sent: false, reason: "hiba" };
	}
}
function newToken() {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}
function inviteView(row, now = Date.now()) {
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		isPizzaiolo: row.is_pizzaiolo === 1,
		isPultos: row.is_pultos === 1,
		createdAt: row.created_at,
		expired: row.expires_at <= now,
		mailStatus: row.mail_status
	};
}
async function createInviteLink(c, row) {
	const token = newToken();
	const now = Date.now();
	await c.env.DB.prepare("UPDATE invites SET token_hash = ?, created_at = ?, expires_at = ? WHERE id = ?").bind(await digest(token), now, now + INVITE_DAYS * DAY_MS$1, row.id).run();
	const link = `${new URL(c.req.url).origin}/meghivo/${token}`;
	const result = await sendMail(c.env.DB, row.email, inviteMail(row.name, link, row.is_pizzaiolo === 0));
	await c.env.DB.prepare("UPDATE invites SET mail_status = ? WHERE id = ?").bind(result.sent ? "sent" : result.reason, row.id).run();
	const fresh = await c.env.DB.prepare("SELECT * FROM invites WHERE id = ?").bind(row.id).first();
	return { ...inviteView(fresh), link, sent: result.sent, mail: inviteMail(row.name, link, row.is_pizzaiolo === 0) };
}
var invitesAdmin = new Hono().get("/", async (c) => {
	await inviteSchema(c.env.DB);
	const { results } = await c.env.DB.prepare("SELECT * FROM invites WHERE used_at IS NULL ORDER BY created_at DESC").all();
	const config = await readMailConfig(c.env.DB);
	return c.json({ invites: results.map((row) => inviteView(row)), mailReady: Boolean(config.gmail_url && config.gmail_secret) });
}).post("/", async (c) => {
	await inviteSchema(c.env.DB);
	const body = await readBody(c);
	const input = parseEmployee({ ...body, username: "meghivo" });
	const email = parseEmail(body["email"]);
	const level = parseLevel(body["pizzaLevel"]);
	const taken = await c.env.DB.prepare("SELECT 1 FROM invites WHERE email = ? AND used_at IS NULL").bind(email).first();
	if (taken) fail("Erre a címre már ment meghívó. A Csapat oldalon újra elküldheted.", 409);
	const id = crypto.randomUUID();
	const now = Date.now();
	await c.env.DB.prepare(`INSERT INTO invites (id, token_hash, name, email, is_pizzaiolo, is_pultos, pay_type, long_day_rate, short_day_rate, hourly_rate, pizza_level, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, `uj:${id}`, input.name, email, Number(input.isPizzaiolo), Number(input.isPultos), input.payType, input.longDayRate, input.shortDayRate, input.hourlyRate, input.isPizzaiolo ? level : null, now, now).run();
	const row = await c.env.DB.prepare("SELECT * FROM invites WHERE id = ?").bind(id).first();
	return c.json(await createInviteLink(c, row), 201);
}).post("/:id/resend", async (c) => {
	await inviteSchema(c.env.DB);
	const row = await c.env.DB.prepare("SELECT * FROM invites WHERE id = ? AND used_at IS NULL").bind(c.req.param("id")).first() ?? fail("Nincs ilyen meghívó.", 404);
	return c.json(await createInviteLink(c, row));
}).post("/:id/delete", async (c) => {
	await inviteSchema(c.env.DB);
	await c.env.DB.prepare("DELETE FROM invites WHERE id = ? AND used_at IS NULL").bind(c.req.param("id")).run();
	return c.json({ ok: true });
});
var mailAdmin = new Hono().get("/", async (c) => {
	await inviteSchema(c.env.DB);
	let config = await readMailConfig(c.env.DB);
	if (!config.gmail_secret) {
		await c.env.DB.prepare("INSERT OR IGNORE INTO mail_config (key, value) VALUES ('gmail_secret', ?)").bind(newToken()).run();
		config = await readMailConfig(c.env.DB);
	}
	return c.json({ ready: Boolean(config.gmail_url), secret: config.gmail_secret });
}).put("/", async (c) => {
	await inviteSchema(c.env.DB);
	const body = await readBody(c);
	const url = text(body, "url").trim();
	if (url === "") {
		await c.env.DB.prepare("DELETE FROM mail_config WHERE key = 'gmail_url'").run();
		return c.json({ ready: false });
	}
	if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) fail("Ez nem jó cím. A Google szkript közzétételekor kapott, /exec-re végződő webalkalmazás-címet másold be.");
	await c.env.DB.prepare("INSERT INTO mail_config (key, value) VALUES ('gmail_url', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(url).run();
	return c.json({ ready: true });
}).post("/test", async (c) => {
	const body = await readBody(c);
	const email = parseEmail(body["email"]);
	const result = await sendMail(c.env.DB, email, {
		subject: "Napolizza próba e-mail",
		text: "Ez egy próba e-mail a Napolizza appból. Ha megkaptad, működik a meghívók küldése.",
		html: "<p>Ez egy próba e-mail a Napolizza appból. Ha megkaptad, működik a meghívók küldése.</p>"
	});
	if (!result.sent) fail(result.reason === "nincs-beallitva" ? "Előbb add meg a Google szkript címét." : "Nem sikerült elküldeni. Nézd meg, hogy a szkriptet „Bárki” hozzáféréssel tetted-e közzé, és hogy a teljes kódot másoltad-e be.");
	return c.json({ ok: true });
});
async function findInvite(db, token) {
	if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
	await inviteSchema(db);
	return await db.prepare("SELECT * FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(await digest(token), Date.now()).first();
}
var invitePublic = new Hono().get("/:token", async (c) => {
	const row = await findInvite(c.env.DB, c.req.param("token"));
	if (!row) return fail("Ez a meghívó már nem érvényes. Kérj újat a tulajdonostól.", 404);
	return c.json({ name: row.name });
}).post("/:token", async (c) => {
	const ip = c.req.header("CF-Connecting-IP") ?? "helyi";
	if (!await allowAttempt(c.env.DB, `invite:${ip}`, 20)) fail(TOO_MANY, 429);
	const row = await findInvite(c.env.DB, c.req.param("token"));
	if (!row) return fail("Ez a meghívó már nem érvényes. Kérj újat a tulajdonostól.", 404);
	const body = await readBody(c);
	const username = text(body, "username").trim().toLowerCase();
	if (!/^[a-z0-9._-]{3,30}$/.test(username)) fail("A felhasználónév 3–30 karakter: ékezet nélküli betű, szám, pont, kötőjel vagy aláhúzás.");
	const password = parseNewPassword(text(body, "password"), username);
	const id = crypto.randomUUID();
	const claimed = await c.env.DB.prepare("UPDATE invites SET used_at = ?, user_id = ? WHERE id = ? AND used_at IS NULL").bind(Date.now(), id, row.id).run();
	if (claimed.meta.changes !== 1) return fail("Ez a meghívó már nem érvényes. Kérj újat a tulajdonostól.", 404);
	try {
		await usernameGuard(c.env.DB.prepare(`INSERT INTO users (id, name, username, role, password_hash, must_change_password,
					is_pizzaiolo, is_pultos, pay_type, long_day_rate, short_day_rate, hourly_rate, created_at)
				 VALUES (?, ?, ?, 'employee', ?, 0, ?, ?, ?, ?, ?, ?, ?)`).bind(id, row.name, username, await hashPassword(password), row.is_pizzaiolo, row.is_pultos, row.pay_type, row.long_day_rate, row.short_day_rate, row.hourly_rate, Date.now()).run());
	} catch (error) {
		await c.env.DB.prepare("UPDATE invites SET used_at = NULL, user_id = NULL WHERE id = ?").bind(row.id).run();
		throw error;
	}
	if (row.pizza_level) await saveLevel(c.env.DB, id, row.pizza_level, row.is_pizzaiolo === 1);
	await startSession(c, c.env.DB, id);
	return c.json({ ok: true });
});
var INVITE_PAGE = `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Regisztráció – Napolizza</title><link rel="icon" href="/ikon-192.png"><style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f3ec;color:#1d1d1b;font-size:17px;line-height:1.45}
main{max-width:26rem;margin:0 auto;padding:2rem 1.25rem}img{width:72px;height:72px;display:block;margin:0 auto 1rem}h1{font-size:1.5rem;margin:0 0 .5rem;text-align:center}
p{margin:.5rem 0}.hint{color:#5d5a52;font-size:.92rem}form{display:grid;gap:1rem;margin-top:1.5rem;background:#fff;border:1px solid #e2ddd0;border-radius:16px;padding:1.25rem}
label{display:grid;gap:.3rem;font-weight:600}input{font:inherit;padding:.7rem .8rem;border:1px solid #c9c3b4;border-radius:10px;width:100%}input:focus{outline:2px solid #1f6b3a;border-color:#1f6b3a}
button{font:inherit;font-weight:700;background:#1f6b3a;color:#fff;border:0;border-radius:999px;padding:.85rem 1rem;cursor:pointer}button:disabled{opacity:.6}
.error{color:#a3261b;background:#fbe9e7;border-radius:10px;padding:.6rem .8rem;margin:0}.center{text-align:center}a{color:#1f6b3a}
</style></head><body><main><img src="/ikon-192.png" alt=""><h1 id="cim">Regisztráció</h1><p class="center hint" id="al">Betöltés…</p><div id="hely"></div></main>
<script src="/meghivo-oldal.js"></script></body></html>`;
var INVITE_SCRIPT = "(function(){var token=location.pathname.split(\"/\").pop();var hely=document.getElementById(\"hely\"),al=document.getElementById(\"al\"),cim=document.getElementById(\"cim\");\nfunction hiba(t){var p=document.createElement(\"p\");p.className=\"error\";p.textContent=t;return p}\nfetch(\"/api/meghivo/\"+encodeURIComponent(token)).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d}})}).then(function(x){\nif(!x.ok){cim.textContent=\"A megh\u00edv\u00f3 nem \u00e9rv\u00e9nyes\";al.textContent=(x.d&&x.d.error)||\"K\u00e9rj \u00faj megh\u00edv\u00f3t a tulajdonost\u00f3l.\";var a=document.createElement(\"p\");a.className=\"center\";a.innerHTML='<a href=\"/\">Bel\u00e9p\u00e9s az appba</a>';hely.appendChild(a);return}\ncim.textContent=\"Szia, \"+x.d.name+\"!\";al.textContent=\"V\u00e1lassz magadnak felhaszn\u00e1l\u00f3nevet \u00e9s jelsz\u00f3t. Ezekkel l\u00e9psz majd be a Napolizza appba.\";\nvar f=document.createElement(\"form\");f.innerHTML='<label>Felhaszn\u00e1l\u00f3n\u00e9v<input name=\"u\" autocomplete=\"username\" autocapitalize=\"none\" spellcheck=\"false\" required minlength=\"3\" maxlength=\"30\"><span class=\"hint\">\u00c9kezet \u00e9s sz\u00f3k\u00f6z n\u00e9lk\u00fcl, p\u00e9ld\u00e1ul: kata.nagy</span></label><label>Jelsz\u00f3<input name=\"p\" type=\"password\" autocomplete=\"new-password\" required minlength=\"8\" maxlength=\"128\"><span class=\"hint\">Legal\u00e1bb 8 karakter.</span></label><label>Jelsz\u00f3 m\u00e9g egyszer<input name=\"p2\" type=\"password\" autocomplete=\"new-password\" required minlength=\"8\" maxlength=\"128\"></label><div id=\"hiba\"></div><button type=\"submit\">Regisztr\u00e1lok</button>';\nhely.appendChild(f);var hb=f.querySelector(\"#hiba\"),gomb=f.querySelector(\"button\");\nf.addEventListener(\"submit\",function(e){e.preventDefault();hb.textContent=\"\";var u=f.u.value.trim().toLowerCase(),p=f.p.value;if(p!==f.p2.value){hb.appendChild(hiba(\"A k\u00e9t jelsz\u00f3 nem egyezik.\"));return}\ngomb.disabled=true;gomb.textContent=\"Regisztr\u00e1l\u00e1s\u2026\";fetch(\"/api/meghivo/\"+encodeURIComponent(token),{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body:JSON.stringify({username:u,password:p})}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d}})}).then(function(x){\nif(x.ok){location.replace(\"/\");return}hb.appendChild(hiba((x.d&&x.d.error)||\"Nem siker\u00fclt. Pr\u00f3b\u00e1ld \u00fajra.\"));gomb.disabled=false;gomb.textContent=\"Regisztr\u00e1lok\"},function(){hb.appendChild(hiba(\"Nincs internet, pr\u00f3b\u00e1ld \u00fajra.\"));gomb.disabled=false;gomb.textContent=\"Regisztr\u00e1lok\"})})\n},function(){al.textContent=\"Nincs internet, pr\u00f3b\u00e1ld \u00fajra k\u00e9s\u0151bb.\"})})();\n";
var app = new Hono();
app.onError((error, c) => {
	if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
	console.error(JSON.stringify({
		message: "Váratlan hiba",
		path: c.req.path,
		error: error.stack
	}));
	return c.json({ error: "Váratlan hiba történt. Próbáld újra." }, 500);
});
app.use(async (c, next) => {
	const url = new URL(c.req.url);
	if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname)) {
		url.protocol = "https:";
		return c.redirect(url.href, 308);
	}
	await next();
	c.res = new Response(c.res.body, c.res);
	const headers = c.res.headers;
	if (url.protocol === "https:") headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
	if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "same-origin");
	if (url.pathname.startsWith("/api/")) headers.set("Cache-Control", "no-store");
});
var api = new Hono();
var smallBody = bodyLimit({
	maxSize: 16384,
	onError: () => fail("Túl nagy kérés.")
});
var pizzaImageBody = bodyLimit({
	maxSize: PIZZA_IMAGE_MAX,
	onError: () => fail("A kép legfeljebb 10 MB lehet.")
});
var pizzaTextBody = bodyLimit({
	maxSize: 65536,
	onError: () => fail("Túl hosszú a leírás.")
});
api.use(async (c, next) => /^\/api\/admin\/materials\/uploads\/[^/]+\/parts\/\d+$/.test(c.req.path) ? next() : /^\/api\/admin\/pizzas\/[^/]+\/images$/.test(c.req.path) || c.req.path === "/api/nyitas" || c.req.path === "/api/avatars" || /^\/api\/chat\/rooms\/[^/]+\/images$/.test(c.req.path) ? pizzaImageBody(c, next) : /^\/api\/admin\/pizzas(\/[^/]+)?$/.test(c.req.path) ? pizzaTextBody(c, next) : smallBody(c, next));
api.use(async (c, next) => {
	if (c.req.method !== "GET" && c.req.method !== "HEAD") {
		if (c.req.header("Origin") !== new URL(c.req.url).origin) fail("Tiltott kérés.", 403);
	}
	await next();
});
api.post("/login", async (c) => {
	const body = await readBody(c);
	const username = text(body, "username").trim().toLowerCase().slice(0, 100);
	const password = text(body, "password");
	if (!username || !password) fail("Add meg a felhasználónevedet és a jelszavadat.");
	if (password.length > 128) fail("Hibás felhasználónév vagy jelszó.", 401);
	const ip = c.req.header("CF-Connecting-IP") ?? "helyi";
	const userKey = `user:${username}`;
	if (!await allowAttempt(c.env.DB, `ip:${ip}`, 30)) fail(TOO_MANY, 429);
	if (!await allowAttempt(c.env.DB, userKey, 5)) fail(TOO_MANY, 429);
	const user = await c.env.DB.prepare("SELECT * FROM users WHERE username = ? AND archived_at IS NULL").bind(username).first();
	if (!user) await burnPasswordCheck(password);
	if (!user || !await verifyPassword(password, user.password_hash)) return fail("Hibás felhasználónév vagy jelszó.", 401);
	await clearAttempts(c.env.DB, userKey);
	await startSession(c, c.env.DB, user.id);
	return c.json(toProfile(user));
});
api.route("/meghivo", invitePublic);
api.post("/logout", async (c) => {
	await endSession(c, c.env.DB);
	return c.json({ ok: true });
});
api.use(async (c, next) => {
	const user = await readSession(c, c.env.DB);
	if (!user) return fail("Jelentkezz be.", 401);
	c.set("user", user);
	return next();
});
api.get("/me", (c) => c.json(toProfile(c.get("user"))));
api.post("/password", async (c) => {
	const user = c.get("user");
	const body = await readBody(c);
	const key = `password:${user.id}`;
	if (!await allowAttempt(c.env.DB, key, 5)) fail(TOO_MANY, 429);
	if (user.must_change_password === 0 && !await verifyPassword(text(body, "currentPassword"), user.password_hash)) fail("A jelenlegi jelszó nem jó.");
	const password = parseNewPassword(text(body, "newPassword"), user.username);
	if (await verifyPassword(password, user.password_hash)) fail("Az új jelszó különbözzön a régitől.");
	const hash = await hashPassword(password);
	await c.env.DB.batch([c.env.DB.prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?").bind(hash, user.id), c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id)]);
	await clearAttempts(c.env.DB, key);
	await startSession(c, c.env.DB, user.id);
	return c.json(toProfile({
		...user,
		must_change_password: 0
	}));
});
api.use(async (c, next) => {
	if (c.get("user").must_change_password === 1) fail("Előbb változtasd meg a jelszavadat.", 403);
	await next();
});
/** A csak pultos ezeket éri el: beosztás, mikor dolgoznál, csere, és ami ezekhez kell (betegség miatti helyettes, értesítések, bemutató). */
var PULTOS_PATHS = /^\/api\/(schedule|availability|swaps|sick|home|push|bemutato|focis)(\/|$)/;
api.use(async (c, next) => {
	if (onlyPultos(c.get("user")) && !PULTOS_PATHS.test(c.req.path)) fail("Ehhez nincs jogosultságod.", 403);
	await next();
});
api.route("/availability", myAvailability);
api.route("/schedule", approvedSchedule);
api.route("/pay", myPay);
api.get("/teendo-szam", async (c) => c.json({ count: await todoCount(c.env.DB, c.get("user")) }));
// Bemutató első belépéskor: melyik változatát látta már a felhasználó (a táblát magától létrehozza).
var tourReady = false;
async function ensureTourTable(db) {
	if (tourReady) return;
	await db.prepare("CREATE TABLE IF NOT EXISTS tour_seen (user_id TEXT PRIMARY KEY, version INTEGER NOT NULL, seen_at TEXT NOT NULL)").run();
	tourReady = true;
}
api.get("/bemutato", async (c) => {
	await ensureTourTable(c.env.DB);
	const row = await c.env.DB.prepare("SELECT version FROM tour_seen WHERE user_id = ?").bind(c.get("user").id).first();
	return c.json({ version: row?.version ?? 0 });
});
api.post("/bemutato", async (c) => {
	await ensureTourTable(c.env.DB);
	const body = await readBody(c);
	const version = Math.max(1, Math.min(100, Math.trunc(Number(body?.version) || 1)));
	await c.env.DB.prepare("INSERT INTO tour_seen (user_id, version, seen_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET version = MAX(version, excluded.version), seen_at = excluded.seen_at").bind(c.get("user").id, version, (/* @__PURE__ */ new Date()).toISOString()).run();
	return c.json({ version });
});
api.route("/checklist", todayLists);
api.route("/materials", materials);
api.route("/pizzas", pizzas);
api.route("/nyitas", nyitas);
api.route("/stock", stock);
api.route("/swaps", swaps);
api.route("/push", pushRoutes);
api.route("/home", home);
api.route("/sick", sick);
api.route("/focis", focis);
api.route("/clock", clock);
api.route("/chat", chat);
api.route("/avatars", avatars);
api.route("/jatek", jatek);
api.use("/admin/*", async (c, next) => {
	if (c.get("user").role !== "admin") fail("Ehhez nincs jogosultságod.", 403);
	await next();
});
api.route("/admin/employees", employees);
api.route("/admin/availability", teamAvailability);
api.route("/admin/schedule", draftSchedule);
api.route("/admin/pay", teamPay);
api.route("/admin/checklists", checklists);
api.route("/admin/opening", opening);
api.route("/admin/materials", materialAdmin);
api.route("/admin/pizzas", pizzaAdmin);
api.route("/admin/nyitas", nyitasAdmin);
api.route("/admin/focis", focisAdmin);
api.route("/admin/stock", stockAdmin);
api.route("/admin/swaps", swapAdmin);
api.route("/admin/clock", clockAdmin);
api.route("/admin/invites", invitesAdmin);
api.route("/admin/mail", mailAdmin);
api.all("*", () => fail("Nincs ilyen oldal.", 404));
app.route("/api", api);

/** Délutános műszak a felületen: a lefordított felület javítása kiszolgáláskor (nincs meg a forrása). */
var FRONT_FILE = "/assets/index-COghpdJm.js";
var FRONT_PATCHES = [["var rn=[`pizzaiolo`,`pultos`],", "var rn=[`pizzaiolo`,`pultos`,`délutános`],"], ["on=(e,t)=>t===`pizzaiolo`?e.needPizzaiolo:e.needPultos,", "on=(e,t)=>t===`pizzaiolo`?e.needPizzaiolo:t===`délutános`?e.needDelutanos??0:e.needPultos,"], ["sn=(e,t)=>e===`pizzaiolo`?{needPizzaiolo:t}:{needPultos:t},", "sn=(e,t)=>e===`pizzaiolo`?{needPizzaiolo:t}:e===`délutános`?{needDelutanos:t}:{needPultos:t},"], ["rn.map(r=>W(ln,{label:r,value:on(t[e],r)", "rn.slice(0,2).map(r=>W(ln,{label:r,value:on(t[e],r)"], ["r=o===`pizzaiolo`?e.isPizzaiolo:e.isPultos;", "r=o===`pultos`?e.isPultos:e.isPizzaiolo;"], ["if(e.absent)return`nem dolgozott`;let t=e.kind===`long`", "if(e.absent)return`nem dolgozott`;if(e.afternoon)return`délutános (${e.afternoonTime??`17–21`}), ${Vt(e.paidHours??0)}`;let t=e.kind===`long`"], ["[`${e.shortDays} rövid nap × ${G(t.shortDayRate)}`,e.shortDays*t.shortDayRate]]:", "[`${e.shortDays} rövid nap × ${G(t.shortDayRate)}`,e.shortDays*t.shortDayRate],...(e.afternoonDays>0?[[`${e.afternoonDays} délutános`,e.afternoonPay]]:[])]:"], ["function Qt(e){let t=`${e.longDays} hosszú, ${e.shortDays} rövid nap`;", "function Qt(e){let t=`${e.longDays} hosszú, ${e.shortDays} rövid nap${e.afternoonDays>0?`, ${e.afternoonDays} délutános`:``}`;"]];
var FRONT_PATCHES_2 = [["var ct={yes:`dolgoznék`,no:`nem tudok`},lt={yes:`dolgozna`,no:`nem tud`};", "var ct={yes:`dolgoznék`,afternoon:`pénteken csak délután (17–21)`,no:`nem tudok`},lt={yes:`dolgozna`,afternoon:`csak délután`,no:`nem tud`};"], ["function dt(e){return e===void 0?`yes`:e===`yes`?`no`:null}", "function dt(e,d){return e===void 0?`yes`:e===`yes`?(d&&B(d)===4?`afternoon`:`no`):e===`afternoon`?`no`:null}"], ["W(`li`,{children:[W(`span`,{class:`mark mark-no`}),` `,e.no]}),", "W(`li`,{children:[W(`span`,{class:`mark mark-afternoon`}),` `,e.afternoon]}),W(`li`,{children:[W(`span`,{class:`mark mark-no`}),` `,e.no]}),"], ["u({[e]:dt(i)})", "u({[e]:dt(i,e)})"], ["d(e.id,t,dt(n))", "d(e.id,t,dt(n,t))"], ["egyszer, ha dolgoznál, kétszer, ha nem tudsz.", "egyszer, ha dolgoznál, kétszer, ha nem tudsz. Pénteken kétszer: csak délután (17–21), háromszor: nem tudsz."], ["class:r===`yes`||n.owner?`pick-note`", "class:r===`yes`||n.owner||r===`afternoon`&&o===`délutános`?`pick-note`"], ["{yes:`dolgozna`,no:`nem tud`}[r]", "{yes:`dolgozna`,afternoon:`csak délután`,no:`nem tud`}[r]"], ["return!r?.owner&&r?.days[t.day]!==`yes`}", "return!r?.owner&&r?.days[t.day]!==`yes`&&!(r?.days[t.day]===`afternoon`&&e.job===`délutános`)}"]];
/** Adminnál a Teendők a Kereset helyén. */
var FRONT_PATCHES_3 = [["{id:`kereset`,label:`Kereset`},{id:`keszlet`,label:`Készlet`},{id:`teendok`,label:`Teendők`},{id:`oktatas`,label:`Oktatás`},{id:`csapat`,label:`Csapat`}","{id:`teendok`,label:`Teendők`},{id:`keszlet`,label:`Készlet`},{id:`kereset`,label:`Kereset`},{id:`oktatas`,label:`Oktatás`},{id:`csapat`,label:`Csapat`}"]];
/** Nyitvatartási idő és délutános idő beállítása a Beosztás oldalon (admin). */
var FRONT_PATCHES_IDO = [["W(nn,{opening:n.opening,onSaved:()=>void o()},JSON.stringify(n.opening)),", "W(nn,{opening:n.opening,onSaved:()=>void o()},JSON.stringify(n.opening)),n.openingHours&&W(NzIdo,{hours:n.openingHours,onSaved:()=>void o()},JSON.stringify(n.openingHours)),"], ["var Wn=document.querySelector(`#app`);", "function NzIdoSum(e){let t=[];e.hours.forEach((n,r)=>{if(n)t.push(`${et[r]} ${NzIdoLabel(n)}`)});return`${t.join(`, `)||`nincs megadva`}; délutános ${NzIdoLabel(e.delutanos)}`}function NzIdoLabel(e){let t=e=>e.endsWith(`:00`)?String(Number(e.slice(0,2))):e.replace(/^0/,``);return`${t(e[0])}–${t(e[1])}`}function NzIdo(e){let[t,...n]=e.hours,l0=e.hours.at(-1),[r,i]=F(l0.hours.map(e=>e?[...e]:[``,``])),[d,f]=F([...l0.delutanos]),[a,o]=F(R()),{busy:s,error:c,run:l}=q(),u=n.some(e=>e.from>=a),p=(e,t,n)=>W(`input`,{type:`time`,step:900,value:e,\"aria-label\":t,onInput:e=>n(e.currentTarget.value)});return W(`details`,{children:[W(`summary`,{children:[`Nyitvatartási idő: `,NzIdoSum(t),n.map(e=>W(`span`,{class:`later`,children:[at(e.from),` naptól `,NzIdoSum(e)]},e.from))]}),W(`form`,{onSubmit:e=>e.preventDefault(),children:[W(`fieldset`,{children:[W(`legend`,{children:`Mikor nyitsz és zársz?`}),W(`p`,{class:`hint`,children:`Az órabéreseknek ennyi órát számol a program. Zárt napnál hagyd üresen.`}),$e.map((e,t)=>W(`div`,{class:`nz-time`,children:[W(`span`,{children:e}),p(r[t][0],`${e}: nyitás`,e=>i(r.with(t,[e,r[t][1]]))),`–`,p(r[t][1],`${e}: zárás`,e=>i(r.with(t,[r[t][0],e])))]},e))]}),W(`fieldset`,{children:[W(`legend`,{children:`Délutános műszak (pénteken)`}),W(`div`,{class:`nz-time`,children:[W(`span`,{children:`kezdés–vége`}),p(d[0],`Délutános kezdete`,e=>f([e,d[1]])),`–`,p(d[1],`Délutános vége`,e=>f([d[0],e]))]})]}),W(J,{label:`Mikortól érvényes`,hint:`Az előtte lévő napok nem változnak.`,children:W(`input`,{type:`date`,value:a,min:R(),onInput:e=>o(e.currentTarget.value),required:!0})}),W(K,{text:c}),W(Y,{label:`Nyitvatartási idő mentése`,primary:!0,disabled:s||!a,ask:u,title:`Felülírod a későbbi változást?`,text:`Már be van állítva egy változás erre a napra vagy későbbre. Mentés után az már nem lesz érvényes.`,onConfirm:()=>void l(async()=>{await H(`/admin/opening/hours`,{method:`PUT`,body:{from:a,hours:r.map(e=>e[0]||e[1]?e:null),delutanos:d}}),e.onSaved()})})]})]})}var Wn=document.querySelector(`#app`);"]];
/** Műszakcsere oldal (Csere menüpont) és értesítő sáv; a felület ide tartozó része. */
var FRONT_PATCHES_4 = [
	["var Wn=document.querySelector(`#app`);", "var NpCsereAllapot={asked:`a kollégára vár`,waiting:`jóváhagyásra vár`,approved:`jóváhagyva`,declined:`a kolléga nem vállalta`,rejected:`elutasítva`,cancelled:`visszavonva`};\nfunction NpCsereNap(d,j){return[X(d),`, `,Z(d),j?[` `,W(`span`,{class:`job job-${j}`,children:j})]:null]}\nfunction NpCsereSor(e){let{r,act,run,busy,admin}=e;return W(`li`,{class:`swap-item swap-${r.status}`,children:[W(`p`,{children:[W(`strong`,{children:r.fromName}),` napját `,W(`strong`,{children:r.toName}),` veszi át: `,NpCsereNap(r.day,r.job)]}),r.returnDay&&W(`p`,{children:[`Cserébe `,W(`strong`,{children:r.fromName}),` dolgozik `,W(`strong`,{children:r.toName}),` helyett: `,NpCsereNap(r.returnDay,r.returnJob)]}),r.note&&W(`p`,{class:`hint`,children:[`„`,r.note,`”`]}),W(`p`,{class:`swap-status`,children:NpCsereAllapot[r.status]??r.status}),W(`div`,{class:`swap-buttons`,children:[admin&&r.status===`waiting`&&W(`button`,{type:`button`,class:`button primary`,disabled:busy,onClick:()=>act(`/admin/swaps/${r.id}/approve`),children:`Jóváhagyom`}),admin&&(r.status===`waiting`||r.status===`asked`)&&W(`button`,{type:`button`,class:`button outline`,disabled:busy,onClick:()=>act(`/admin/swaps/${r.id}/reject`),children:`Elutasítom`}),!admin&&r.forMe&&r.status===`asked`&&W(`button`,{type:`button`,class:`button primary`,disabled:busy,onClick:()=>act(`/swaps/${r.id}/accept`),children:`Elvállalom`}),r.forMe&&(r.status===`asked`||r.status===`waiting`)&&W(`button`,{type:`button`,class:`button outline`,disabled:busy,onClick:()=>act(`/swaps/${r.id}/decline`),children:r.status===`asked`?`Nem vállalom`:`Mégsem vállalom`}),r.mine&&(r.status===`asked`||r.status===`waiting`)&&W(`button`,{type:`button`,class:`button quiet`,disabled:busy,onClick:()=>act(`/swaps/${r.id}/cancel`),children:`Visszavonom`})]})]},r.id)}\nfunction NpCsereUj(e){let{shifts,send,busy}=e,free=shifts.filter(s=>!s.pending),[d,setD]=F(``),[u,setU]=F(``),[rd,setRd]=F(``),[n,setN]=F(``),shift=free.find(s=>s.day===d),cand=shift?.candidates.find(c=>c.id===u);if(shifts.length===0)return W(`p`,{class:`hint`,children:`Most nincs olyan jövőbeli napod a jóváhagyott beosztásban, amit átadhatnál.`});if(free.length===0)return W(`p`,{class:`hint`,children:`Minden napodra van már folyamatban lévő kérésed.`});return W(`form`,{class:`swap-form`,onSubmit:ev=>{ev.preventDefault();send({day:d,toUserId:u,returnDay:rd,note:n}).then(ok=>{ok&&(setD(``),setU(``),setRd(``),setN(``))})},children:[W(J,{label:`Melyik napodat adnád át?`,children:W(`select`,{value:d,required:!0,onChange:ev=>{setD(ev.currentTarget.value);setU(``);setRd(``)},children:[W(`option`,{value:``,children:`Válassz napot`}),free.map(s=>W(`option`,{value:s.day,children:`${X(s.day)}, ${Z(s.day)} (${s.job})`},s.day))]})}),shift&&(shift.candidates.length===0?W(`p`,{class:`hint`,children:`Erre a napra most senki nem tud beugrani (vagy már dolgozik, vagy nem ez a munkája).`}):W(J,{label:`Kinek adnád át?`,hint:`Csak azok látszanak, akik aznap szabadok és tudják ezt a munkát.`,children:W(`select`,{value:u,required:!0,onChange:ev=>{setU(ev.currentTarget.value);setRd(``)},children:[W(`option`,{value:``,children:`Válassz kollégát`}),shift.candidates.map(c=>W(`option`,{value:c.id,children:c.name},c.id))]})})),cand&&W(J,{label:`Cserébe elvállalod az egyik napját?`,hint:`Nem kötelező. Ha nem választasz, ő egyszerűen átveszi a napodat.`,children:W(`select`,{value:rd,onChange:ev=>setRd(ev.currentTarget.value),children:[W(`option`,{value:``,children:`Nem, csak átadom a napot`}),cand.returnDays.map(r=>W(`option`,{value:r.day,children:`${X(r.day)}, ${Z(r.day)} (${r.job})`},r.day))]})}),cand&&W(J,{label:`Üzenet (nem kötelező)`,children:W(`input`,{value:n,maxLength:300,onInput:ev=>setN(ev.currentTarget.value),placeholder:`pl. orvoshoz megyek`})}),W(`button`,{type:`submit`,class:`button primary`,disabled:busy||!cand,children:busy?`Küldés…`:`Kérés elküldése`})]})}\nfunction NpCsere(e){let{data:t,setData:n,error:r,load:i}=$(`/swaps`),{busy:a,error:o,run:s}=q(),[m,setM]=F(``),act=(path,body)=>{let ok=!1;return s(async()=>{setM(``);n(await H(path,{method:`POST`,body:body??{}}));ok=!0}).then(()=>ok)};if(!t)return r?W(K,{text:r}):W(`p`,{class:`hint`,children:`Betöltés…`});let open=x=>x.status===`asked`||x.status===`waiting`,forMe=t.requests.filter(x=>x.forMe&&x.status===`asked`),waiting=t.requests.filter(x=>x.status===`waiting`),asked=t.requests.filter(x=>x.status===`asked`&&!x.forMe),mine=t.requests.filter(x=>open(x)&&!forMe.includes(x)&&!(t.admin&&waiting.includes(x))&&!(t.admin&&asked.includes(x))),done=t.requests.filter(x=>!open(x)),list=(items)=>W(`ul`,{class:`swap-list`,children:items.map(x=>W(NpCsereSor,{r:x,act,busy:a,admin:t.admin}))});return W(y,{children:[W(`div`,{children:[W(`h1`,{children:`Műszakcsere`}),W(`p`,{class:`hint`,children:t.admin?`Ha két dolgozó megegyezett egy cseréről, itt egy gombbal jóváhagyod, és a beosztás magától átíródik.`:`Ha nem érsz rá egy beosztott napodon, itt átadhatod egy kollégának. Ha ő elfogadja, a tulajdonos jóváhagyja, és a beosztás magától átíródik.`})]}),W(K,{text:o}),W(K,{text:m,kind:`ok`}),t.admin&&W(`section`,{children:[W(`h2`,{children:`Jóváhagyásra vár`}),waiting.length?list(waiting):W(`p`,{class:`hint`,children:`Most nincs jóváhagyásra váró csere.`}),asked.length>0&&W(y,{children:[W(`h2`,{children:`Még a kollégára vár`}),list(asked)]})]}),forMe.length>0&&W(`section`,{children:[W(`h2`,{children:`Tőled kérik`}),list(forMe)]}),(!t.admin||t.shifts.length>0)&&W(`section`,{children:[W(`h2`,{children:`Cserét kérek`}),W(NpCsereUj,{shifts:t.shifts,busy:a,send:b=>act(`/swaps`,b).then(ok=>(ok&&setM(`Elküldtük a kérést. Ha a kolléga elfogadja, a tulajdonos hagyja jóvá.`),ok))})]}),mine.length>0&&W(`section`,{children:[W(`h2`,{children:`Folyamatban lévő kéréseid`}),list(mine)]}),done.length>0&&W(`section`,{children:[W(`h2`,{children:`Az elmúlt két hét lezárt kérései`}),list(done)]})]})}\nfunction NpCsereJelzo(e){let[t,n]=F(null);I(()=>{H(`/swaps/count`).then(n,()=>void 0)},[e.page]);return t&&t.count>0&&e.page!==`csere`?W(`p`,{class:`notice`,children:[t.admin?`${t.count} műszakcsere vár a jóváhagyásodra. `:`Egy kolléga cserét kér tőled. `,W(`a`,{href:`#/csere`,children:`Megnézem`})]}):null}\nvar Wn=document.querySelector(`#app`);"],
	["{id:`mikor`,label:`Mikor dolgoznál?`},{id:`teendok`,label:`Teendők`},", "{id:`mikor`,label:`Mikor dolgoznál?`},{id:`teendok`,label:`Teendők`},{id:`csere`,label:`Csere`},"],
	["{id:`mikor`,label:`Mikor dolgoznál?`},{id:`kereset`,label:`Kereset`},", "{id:`mikor`,label:`Mikor dolgoznál?`},{id:`csere`,label:`Csere`},{id:`kereset`,label:`Kereset`},"],
	["h===`profil`&&W(Qe,", "h===`csere`&&W(NpCsere,{admin:p}),h===`profil`&&W(Qe,"],
	["h===`csapat`&&W(Bn,{selected:a})", "W(NpCsereJelzo,{page:h}),h===`csapat`&&W(Bn,{selected:a})"]
];
/** Értesítések a telefonra: beállítás a Profilom oldalon, sáv a többi oldalon, leiratkozás kilépéskor. */
var FRONT_PATCHES_PUSH = [["var Wn=document.querySelector(`#app`);", "var NpPushOk=()=>`serviceWorker`in navigator&&`PushManager`in window&&`Notification`in window;\nvar NpIos=()=>/iPhone|iPad|iPod/.test(navigator.userAgent)||navigator.platform===`MacIntel`&&navigator.maxTouchPoints>1;\nvar NpStandalone=()=>matchMedia(`(display-mode: standalone)`).matches||navigator.standalone===!0;\nfunction NpKulcs(k){let s=atob(k.replace(/-/g,`+`).replace(/_/g,`/`)+`===`.slice((k.length+3)%4));return Uint8Array.from(s,c=>c.charCodeAt(0))}\nasync function NpFeliratkozas(){let r=await navigator.serviceWorker.getRegistration(`/`);return r?await r.pushManager.getSubscription():null}\nasync function NpPushBe(){let p=await Notification.requestPermission();if(p!==`granted`)throw new Error(p===`denied`?`Letiltottad az értesítéseket. A telefon beállításaiban engedélyezheted újra.`:`Nem engedélyezted az értesítéseket.`);let{publicKey:k}=await H(`/push`);await navigator.serviceWorker.register(`/sw.js`);let r=await navigator.serviceWorker.ready,s=await r.pushManager.getSubscription();if(s){let o=s.options?.applicationServerKey;if(o&&btoa(String.fromCharCode(...new Uint8Array(o))).replace(/\\+/g,`-`).replace(/\\//g,`_`).replace(/=+$/,``)!==k){await s.unsubscribe();s=null}}s??=await r.pushManager.subscribe({userVisibleOnly:!0,applicationServerKey:NpKulcs(k)});await H(`/push`,{method:`POST`,body:s.toJSON()})}\nasync function NpPushLe(){try{if(!NpPushOk())return;let s=await NpFeliratkozas();if(s){await H(`/push/remove`,{method:`POST`,body:{endpoint:s.endpoint}}).catch(()=>void 0);await s.unsubscribe()}}catch{}}\nfunction NpErtesites(){let[st,setSt]=F(`betolt`),{busy:b,error:er,run:run}=q(),[ok,setOk]=F(``),check=async()=>{if(!NpPushOk())return setSt(NpIos()&&!NpStandalone()?`ios`:`nincs`);if(Notification.permission===`denied`)return setSt(`tiltva`);let s=await NpFeliratkozas();setSt(s&&Notification.permission===`granted`?`be`:`ki`)};I(()=>{check().catch(()=>setSt(`ki`))},[]);return W(`section`,{children:[W(`h2`,{children:`Értesítések a telefonra`}),W(`p`,{class:`hint`,children:`Szól a telefonod, ha kész az új beosztás, ha cserét kérnek tőled vagy válaszoltak a cserekérésedre, és ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál.`}),st===`ios`&&W(`div`,{class:`notice`,children:[W(`p`,{children:`iPhone-on akkor működik, ha az app ki van téve a kezdőképernyőre:`}),W(`ol`,{children:[W(`li`,{children:`Safariban koppints a Megosztás gombra (négyzet felfelé mutató nyíllal).`}),W(`li`,{children:`Válaszd a „Főképernyőhöz adás” lehetőséget.`}),W(`li`,{children:`Nyisd meg az appot a kezdőképernyőről, és itt kapcsold be az értesítéseket.`})]})]}),st===`nincs`&&W(`p`,{children:`Ez a böngésző nem tud értesítést fogadni. Androidon Chrome-mal, iPhone-on a kezdőképernyőre tett appal működik.`}),st===`tiltva`&&W(`p`,{children:`Az értesítések le vannak tiltva ennél az appnál. Engedélyezd a telefon beállításaiban (vagy a böngészőben a cím melletti ikonnál), majd nyisd meg újra az appot.`}),st===`be`&&W(`p`,{children:[W(`strong`,{children:`Be vannak kapcsolva`}),` ezen a készüléken.`]}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),st===`ki`&&W(`button`,{type:`button`,class:`button primary`,disabled:b,onClick:()=>void run(async()=>{setOk(``);await NpPushBe();await check()}),children:`Értesítések bekapcsolása`}),st===`be`&&W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button outline`,disabled:b,onClick:()=>void run(async()=>{setOk(``);await H(`/push/test`,{method:`POST`});setOk(`Elküldtem. Pár másodpercen belül meg kell jelennie.`)}),children:`Próbaértesítés`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>void run(async()=>{setOk(``);await NpPushLe();await check()}),children:`Kikapcsolás`})]})]})}\nfunction NpErtesitoSav(e){let[show,setShow]=F(``);I(()=>{try{if(NpPushOk()&&Notification.permission===`granted`){NpFeliratkozas().then(s=>{s&&H(`/push`,{method:`POST`,body:s.toJSON()}).catch(()=>void 0)},()=>void 0);return}if(localStorage.getItem(`npErtesitesKesobb`))return;if(NpPushOk()&&Notification.permission===`default`)setShow(`be`);else if(!NpPushOk()&&NpIos()&&!NpStandalone())setShow(`ios`)}catch{}},[]);if(!show||e.page===`profil`)return null;return W(`p`,{class:`notice`,children:[show===`ios`?`Tedd ki az appot a kezdőképernyőre, és a telefonod szól az új beosztásról és a cserékről. `:`Kapcsold be az értesítéseket, és a telefonod szól az új beosztásról és a cserékről. `,W(`span`,{class:`swap-buttons`,children:[W(`a`,{class:`button primary`,href:`#/profil`,children:show===`ios`?`Megmutatom, hogyan`:`Bekapcsolom`}),W(`button`,{type:`button`,class:`button quiet`,onClick:()=>{try{localStorage.setItem(`npErtesitesKesobb`,`1`)}catch{}setShow(``)},children:`Most nem`})]})]})}\nvar Wn=document.querySelector(`#app`);"], ["W(`section`,{children:[W(`h2`,{children:`Jelszó megváltoztatása`})", "W(NpErtesites,{}),W(`section`,{children:[W(`h2`,{children:`Jelszó megváltoztatása`})"], ["W(NpCsereJelzo,{page:h}),", "W(NpCsereJelzo,{page:h}),W(NpErtesitoSav,{page:h}),"], ["H(`/logout`,{method:`POST`})", "NpPushLe().then(()=>H(`/logout`,{method:`POST`}))"]];
var SW_SCRIPT = "// Napolizza – értesítések fogadása a telefonon.\nself.addEventListener(\"install\", () => self.skipWaiting());\nself.addEventListener(\"activate\", (event) => event.waitUntil(self.clients.claim()));\nself.addEventListener(\"push\", (event) => {\n\tlet data = {};\n\ttry { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : \"\" }; }\n\tevent.waitUntil(self.registration.showNotification(data.title || \"Napolizza\", {\n\t\tbody: data.body || \"\",\n\t\ticon: \"/ikon-192.png\",\n\t\tbadge: \"/ikon-192.png\",\n\t\tlang: \"hu\",\n\t\tdata: { url: data.url || \"/\" },\n\t\t...(data.tag ? { tag: data.tag, renotify: true } : {})\n\t}));\n});\nself.addEventListener(\"notificationclick\", (event) => {\n\tevent.notification.close();\n\tconst url = new URL(event.notification.data?.url || \"/\", self.location.origin).href;\n\tevent.waitUntil((async () => {\n\t\tconst windows = await self.clients.matchAll({ type: \"window\", includeUncontrolled: true });\n\t\tfor (const client of windows) {\n\t\t\tif (new URL(client.url).origin !== self.location.origin) continue;\n\t\t\ttry { await client.focus(); } catch {}\n\t\t\ttry { await client.navigate(url); return; } catch {}\n\t\t\tclient.postMessage({ type: \"open\", url });\n\t\t\treturn;\n\t\t}\n\t\tawait self.clients.openWindow(url);\n\t})());\n});\n";
var MANIFEST = {
	name: "Napolizza beosztás",
	short_name: "Napolizza",
	lang: "hu",
	start_url: "/",
	scope: "/",
	display: "standalone",
	background_color: "#ffffff",
	theme_color: "#92b481",
	icons: [
		{ src: "/ikon-192.png", sizes: "192x192", type: "image/png" },
		{ src: "/ikon-512.png", sizes: "512x512", type: "image/png" }
	]
};
app.get("/meghivo-oldal.js", (c) => c.body(INVITE_SCRIPT, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" }));
app.get("/meghivo/:token", (c) => c.body(INVITE_PAGE, 200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }));
app.get("/sw.js", (c) => c.body(SW_SCRIPT, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" }));
app.get("/manifest.webmanifest", (c) => c.body(JSON.stringify(MANIFEST), 200, { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" }));
/** Új pizzák (az Oktatás helyén): útmutató az új pizzák elkészítéséhez, leírással és képekkel. */
var FRONT_PATCHES_PIZZA = [
	["{id:`oktatas`,label:`Oktatás`}", "{id:`oktatas`,label:`Új pizzák`}"],
	["{id:`oktatas`,label:`Oktatás`}", "{id:`oktatas`,label:`Új pizzák`}"],
	["h===`oktatas`&&W(Lt,{admin:p})", "h===`oktatas`&&W(NpPizzak,{admin:p})"],
	["var Wn=document.querySelector(`#app`);", "var NpPizzaNap=new Intl.DateTimeFormat(`hu-HU`,{year:`numeric`,month:`long`,day:`numeric`});\nvar NpPizzaKep=e=>`/api/pizzas/images/${e}`;\nasync function NpPizzaKicsi(f){if(f.type===`image/gif`)return f;try{let b=await createImageBitmap(f,{imageOrientation:`from-image`}),m=1600,s=Math.min(1,m/Math.max(b.width,b.height)),c=document.createElement(`canvas`);c.width=Math.max(1,Math.round(b.width*s));c.height=Math.max(1,Math.round(b.height*s));let x=c.getContext(`2d`);x.fillStyle=`#fff`;x.fillRect(0,0,c.width,c.height);x.drawImage(b,0,0,c.width,c.height);b.close?.();let o=await new Promise(r=>c.toBlob(r,`image/jpeg`,.85));if(o&&o.size>0)return o}catch{}return f}\nasync function NpPizzaFeltolt(id,f){let b=await NpPizzaKicsi(f);if(b.size>10485760)throw Error(`A kép (${f.name}) túl nagy, legfeljebb 10 MB lehet.`);let r;try{r=await fetch(`/api/admin/pizzas/${id}/images`,{method:`POST`,headers:{\"Content-Type\":b.type||`application/octet-stream`},body:b})}catch{throw Error(`Nincs kapcsolat. Ellenőrizd az internetet, és próbáld újra.`)}let d=await r.json().catch(()=>null);if(!r.ok)throw Error(d&&typeof d.error==`string`?d.error:`A képet nem sikerült feltölteni. Próbáld újra.`);return d}\nfunction NpPizzaKepek(e){let{images:t,admin:n,onRemove:r,busy:i}=e;return t.length===0?null:W(`div`,{class:`pizza-kepek`,children:t.map(t=>W(`figure`,{children:[W(`a`,{href:NpPizzaKep(t),target:`_blank`,rel:`noreferrer`,children:W(`img`,{src:NpPizzaKep(t),alt:``,loading:`lazy`})}),n&&W(`button`,{type:`button`,class:`pizza-kep-torol`,disabled:i,\"aria-label\":`Kép törlése`,onClick:()=>r(t),children:`×`})]},t))})}\nfunction NpPizzaUrlap(e){let{item:t,onSaved:n,onCancel:r}=e,[i,a]=F(t?.name??``),[o,s]=F(t?.ingredients??``),[c,l]=F(t?.description??``),[u,d]=F([]),[f,p]=F(``),[w,x]=F(t?.id??null),m=ye(null),{busy:h,error:g,run:_}=q(),v=t?.images??[],b=v.length+u.length>12;return W(`form`,{class:`pizza-urlap`,onSubmit:e=>{e.preventDefault(),_(async()=>{if(b)throw Error(`Egy pizzához legfeljebb 12 kép tartozhat.`);let e={name:i,ingredients:o,description:c},a=w;if(a)n(await H(`/admin/pizzas/${a}`,{method:`PUT`,body:e}),a,!1);else{let t=await H(`/admin/pizzas`,{method:`POST`,body:e});a=t.id,x(a),n(t.pizzas,a,!1)}let r=[...u];try{for(let[e,t]of r.entries()){p(`Képek feltöltése: ${e+1} / ${r.length}`);n(await NpPizzaFeltolt(a,t),a,!1);d(e=>e.slice(1))}}finally{p(``)}m.current&&(m.current.value=``),n(null,a,!0)})},children:[W(J,{label:`A pizza neve`,children:W(`input`,{value:i,maxLength:80,onInput:e=>a(e.currentTarget.value),required:!0,disabled:h})}),W(J,{label:`Hozzávalók`,hint:`Soronként egy, mennyiséggel együtt. Például: 80 g mozzarella`,children:W(`textarea`,{rows:5,value:o,maxLength:3e3,onInput:e=>s(e.currentTarget.value),disabled:h})}),W(J,{label:`Elkészítés`,hint:`Írd le lépésről lépésre, mit milyen sorrendben kell rátenni, mennyi ideig sül, mire figyeljenek.`,children:W(`textarea`,{rows:10,value:c,maxLength:12e3,onInput:e=>l(e.currentTarget.value),disabled:h})}),W(J,{label:v.length?`További képek`:`Képek`,hint:`Választhatsz egyszerre többet is, vagy fotózhatsz a telefonnal. Legfeljebb 12 kép.`,children:W(`input`,{ref:m,type:`file`,accept:`image/*`,multiple:!0,disabled:h,onChange:e=>d([...e.currentTarget.files??[]])})}),u.length>0&&W(`p`,{class:`hint`,children:`${u.length} kép kiválasztva, mentéskor feltöltöm.`}),b&&W(K,{text:`Egy pizzához legfeljebb 12 kép tartozhat.`}),W(K,{text:g}),f&&W(`p`,{class:`hint`,role:`status`,children:f}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`submit`,class:`button primary`,disabled:h||b,children:h?`Mentés…`:t?`Módosítás mentése`:`Pizza mentése`}),W(`button`,{type:`button`,class:`button quiet`,disabled:h,onClick:r,children:`Mégse`})]})]})}\nfunction NpPizzaReszlet(e){let{item:t,admin:n,onData:r}=e,[i,a]=F(!1),{busy:o,error:s,run:c}=q();return W(`div`,{class:`day-editor pizza-reszlet`,children:[i?W(NpPizzaUrlap,{item:t,onSaved:(e,t,n)=>{e&&r(e),n&&a(!1)},onCancel:()=>a(!1)}):W(y,{children:[W(NpPizzaKepek,{images:t.images,admin:n,busy:o,onRemove:e=>c(async()=>{r(await H(`/admin/pizzas/images/${e}/delete`,{method:`POST`}))})}),t.ingredients&&W(`section`,{children:[W(`h3`,{children:`Hozzávalók`}),W(`p`,{class:`pizza-szoveg`,children:t.ingredients})]}),t.description&&W(`section`,{children:[W(`h3`,{children:`Elkészítés`}),W(`p`,{class:`pizza-szoveg`,children:t.description})]}),!t.ingredients&&!t.description&&t.images.length===0&&W(`p`,{class:`hint`,children:`Ehhez a pizzához még nincs leírás.`}),W(K,{text:s}),n&&W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button outline`,disabled:o,onClick:()=>a(!0),children:`Szerkesztés`}),W(Y,{label:`Törlés`,primary:!1,disabled:o,ask:!0,title:`Törlöd ezt: ${t.name}?`,text:`A leírás és a képek végleg törlődnek.`,onConfirm:()=>void c(async()=>{r(await H(`/admin/pizzas/${t.id}/delete`,{method:`POST`}))})})]})]})]})}\nfunction NpPizzak({admin:e}){let{data:t,setData:n,error:r}=$(`/pizzas`),[i,a]=F(``);if(!t)return r?W(K,{text:r}):W(`p`,{class:`hint`,children:`Betöltés…`});return W(y,{children:[W(`h1`,{children:`Új pizzák`}),W(`p`,{class:`hint`,children:e?`Ha bevezetsz egy új pizzát, itt írd le, hogyan kell elkészíteni, és tegyél hozzá képeket. Mindenki látja az appban.`:`Itt találod, hogyan kell elkészíteni az új pizzákat. Koppints egy pizzára a részletekért.`}),e&&(i===`new`?W(`section`,{class:`new-material`,children:[W(`h2`,{children:`Új pizza`}),W(NpPizzaUrlap,{item:null,onSaved:(e,t,r)=>{e&&n(e),r&&a(t)},onCancel:()=>a(``)})]}):W(`button`,{type:`button`,class:`button primary`,onClick:()=>a(`new`),children:`Új pizza felvétele`})),t.length===0&&i!==`new`&&W(`p`,{children:e?`Még nincs egy pizza sem. Vedd fel az elsőt a fenti gombbal.`:`Még nincs leírás. Itt fogod látni, amint a tulajdonos felvesz egy új pizzát.`}),t.length>0&&W(`ul`,{class:`plan pizza-lista`,children:t.map(t=>W(`li`,{class:`plan-day`,children:[W(`button`,{type:`button`,class:`person-pay-head pizza-fej`,\"aria-expanded\":i===t.id,onClick:()=>a(i===t.id?``:t.id),children:[t.images[0]?W(`img`,{class:`pizza-kiskep`,src:NpPizzaKep(t.images[0]),alt:``,loading:`lazy`}):W(`span`,{class:`pizza-kiskep pizza-nincs-kep`,\"aria-hidden\":`true`,children:`🍕`}),W(`span`,{class:`person-name`,children:t.name}),W(`span`,{class:`pay-note`,children:`felvéve: ${NpPizzaNap.format(t.createdAt)}`})]}),i===t.id&&W(NpPizzaReszlet,{item:t,admin:e,onData:n})]},t.id))})]})}\nvar Wn=document.querySelector(`#app`);"]
];
var CSS_PIZZA = ".pizza-szoveg{white-space:pre-wrap;margin:0}.pizza-reszlet h3{margin:0 0 .25rem;font-size:1rem}.pizza-reszlet section{margin:0;padding:0;display:grid;gap:.25rem}.pizza-kepek{display:grid;grid-template-columns:repeat(auto-fill,minmax(8.5rem,1fr));gap:.5rem}.pizza-kepek figure{position:relative;margin:0}.pizza-kepek img{display:block;width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;background:#eef4ea}.pizza-kep-torol{position:absolute;top:.25rem;right:.25rem;width:2.25rem;height:2.25rem;border:0;border-radius:50%;background:#fffffff0;color:var(--paradicsom);font-size:1.4rem;line-height:1;cursor:pointer}.pizza-fej{grid-template-columns:3.5rem 1fr;align-items:center}.pizza-fej .pay-note{grid-column:2}.pizza-kiskep{grid-row:span 2;width:3.5rem;height:3.5rem;object-fit:cover;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:1.75rem;background:#eef4ea}.pizza-urlap{gap:1rem;display:grid}.pizza-urlap textarea{min-height:7rem}";
/** Nyitás menüpont: napi tésztaszám + fotó a nyitó pizzáról (minden kolléga). */
var FRONT_PATCHES_NYITAS = [
	["{id:`teendok`,label:`Teendők`},{id:`beosztas`,label:`Beosztás`}", "{id:`teendok`,label:`Teendők`},{id:`nyitas`,label:`Nyitás`},{id:`beosztas`,label:`Beosztás`}"],
	["{id:`csere`,label:`Csere`},{id:`keszlet`,label:`Készlet`}", "{id:`csere`,label:`Csere`},{id:`nyitas`,label:`Nyitás`},{id:`keszlet`,label:`Készlet`}"],
	["h===`csere`&&W(NpCsere,{admin:p}),", "h===`csere`&&W(NpCsere,{admin:p}),h===`nyitas`&&W(NpNyitas,{admin:p}),"],
	["var Wn=document.querySelector(`#app`);", "var NpNyitasIdo=new Intl.DateTimeFormat(`hu-HU`,{hour:`2-digit`,minute:`2-digit`,timeZone:`Europe/Budapest`});\nvar NpNyitasKep=e=>`/api/nyitas/images/${e}`;\nfunction NpNyitas({admin:e}){let{data:t,setData:n,error:r}=$(`/nyitas`),[d,sd]=F(``),[k,sk]=F(null),[el,sel]=F(``),[j,sj]=F(!1),[ok,sok]=F(``),m=ye(null),{busy:b,error:er,run:run}=q();I(()=>{if(!k){sel(``);return}let o=!0,f=new FileReader;f.onload=()=>{o&&sel(String(f.result))};f.readAsDataURL(k);return()=>{o=!1}},[k]);if(!t)return r?W(K,{text:r}):W(`p`,{class:`hint`,children:`Betöltés…`});let ma=t.reports.find(x=>x.day===t.today),urlap=!ma||j,korabbi=t.reports.filter(x=>x.day!==t.today);return W(y,{children:[W(`h1`,{children:`Nyitás`}),W(`p`,{class:`hint`,children:e?`Nyitáskor a kollégák itt írják be, hány tészta van aznapra, és feltöltenek egy fotót a nyitó pizzáról.`:`Nyitáskor írd be, hány tészta van aznapra, és tölts fel egy fotót a nyitó pizzáról.`}),W(`section`,{class:`nyitas-ma`,children:[W(`h2`,{children:[`Ma, `,X(t.today),`, `,Z(t.today)]}),ma&&!j&&W(y,{children:[W(`p`,{class:`nyitas-szam`,children:[W(`strong`,{children:ma.dough}),` tészta`]}),W(`p`,{class:`hint`,children:`Beküldte: ${ma.userName}, ${NpNyitasIdo.format(ma.at)}`}),W(`a`,{href:NpNyitasKep(ma.image),target:`_blank`,rel:`noreferrer`,children:W(`img`,{class:`nyitas-foto`,src:NpNyitasKep(ma.image),alt:`A mai nyitó pizza`})}),W(`button`,{type:`button`,class:`button outline`,onClick:()=>{sok(``);sd(String(ma.dough));sj(!0)},children:`Javítás`})]}),!ma&&W(`p`,{class:`notice`,children:`Ma még senki nem küldte be.`}),urlap&&W(`form`,{class:`pizza-urlap`,onSubmit:x=>{x.preventDefault(),run(async()=>{if(!/^\\d{1,4}$/.test(d.trim()))throw Error(`Írd be, hány tészta van ma (egy szám).`);if(!k)throw Error(`Csatold a nyitó pizza fotóját.`);let bl=await NpPizzaKicsi(k);if(bl.size>10485760)throw Error(`A kép túl nagy, legfeljebb 10 MB lehet.`);let rs;try{rs=await fetch(`/api/nyitas?dough=${encodeURIComponent(d.trim())}`,{method:`POST`,headers:{\"Content-Type\":bl.type||`application/octet-stream`},body:bl})}catch{throw Error(`Nincs kapcsolat. Ellenőrizd az internetet, és próbáld újra.`)}let dt=await rs.json().catch(()=>null);if(!rs.ok)throw Error(dt&&typeof dt.error==`string`?dt.error:`Nem sikerült beküldeni. Próbáld újra.`);n(dt);sd(``);sk(null);m.current&&(m.current.value=``);sj(!1);sok(`Köszönöm, beküldve.`)})},children:[W(J,{label:`Hány tészta van ma?`,children:W(`input`,{type:`number`,inputmode:`numeric`,min:0,max:2e3,step:1,value:d,onInput:x=>sd(x.currentTarget.value),required:!0,disabled:b})}),W(J,{label:`Fotó a nyitó pizzáról`,hint:`Koppints ide, és fotózd le a telefonnal.`,children:W(`input`,{ref:m,type:`file`,accept:`image/*`,capture:`environment`,required:!0,disabled:b,onChange:x=>sk(x.currentTarget.files?.[0]??null)})}),el&&W(`img`,{class:`nyitas-foto`,src:el,alt:`A kiválasztott fotó`}),W(K,{text:er}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`submit`,class:`button primary`,disabled:b,children:b?`Küldés…`:`Beküldés`}),j&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>{sj(!1);sk(null)},children:`Mégse`})]})]}),W(K,{text:ok,kind:`ok`})]}),korabbi.length>0&&W(`section`,{children:[W(`h2`,{children:`Előző napok`}),W(`ul`,{class:`plan nyitas-lista`,children:korabbi.map(x=>W(`li`,{class:`plan-day nyitas-sor`,children:[W(`a`,{href:NpNyitasKep(x.image),target:`_blank`,rel:`noreferrer`,children:W(`img`,{class:`pizza-kiskep`,src:NpNyitasKep(x.image),alt:`Nyitó pizza, ${X(x.day)}`,loading:`lazy`})}),W(`div`,{children:[W(`p`,{children:[W(`strong`,{children:[X(x.day),`, `,Z(x.day)]}),`: `,x.dough,` tészta`]}),W(`p`,{class:`hint`,children:`${x.userName}, ${NpNyitasIdo.format(x.at)}`})]}),e&&W(Y,{label:`Törlés`,primary:!1,disabled:b,ask:!0,title:`Törlöd a(z) ${X(x.day)} bejegyzést?`,text:`A tésztaszám és a fotó végleg törlődik.`,onConfirm:()=>void run(async()=>{n(await H(`/admin/nyitas/${x.day}/delete`,{method:`POST`}))})})]},x.day))})]})]})}\nvar Wn=document.querySelector(`#app`);"]
];
var CSS_NYITAS = ".nyitas-ma{display:grid;gap:.75rem}.nyitas-ma h2,.nyitas-ma p{margin:0}.nyitas-szam{font-size:1.25rem}.nyitas-foto{display:block;width:100%;max-width:28rem;max-height:24rem;object-fit:cover;border-radius:8px;background:#eef4ea}.nyitas-sor{display:grid;grid-template-columns:3.5rem 1fr auto;gap:.75rem;align-items:center}.nyitas-sor p{margin:0}.nyitas-sor .button{width:auto}";
/** Kezdőlap (belépés után ez fogad) és betegség miatti helyettesítés. */
var FRONT_PATCHES_KEZDO = [["var Wn=document.querySelector(`#app`);", "var NpKezdoOra=t=>t.endsWith(`:00`)?String(Number(t.slice(0,2))):t.replace(/^0/,``);\nvar NpKezdoIdo=t=>t?`${NpKezdoOra(t.from)} órától ${NpKezdoOra(t.to)} óráig`:``;\nvar NpKezdoNap=(d,ma)=>d===ma?`ma`:`${X(d)}, ${Z(d)}`;\nvar NpKezdoMunka=(j,t)=>[W(`span`,{class:`job job-${j}`,children:j}),t?` ${t.label}`:null];\nfunction NpBetegUrlap(e){let{day:d,userId:u,name:nm,busy:b,act:act,onClose:cl}=e,[n,sn]=F(``);return W(`form`,{class:`kezdo-urlap`,onSubmit:x=>{x.preventDefault();act(`/sick`,{day:d,userId:u,note:n},nm?`Szóltunk a szabad kollégáknak, hogy ${nm} helyett kellene valaki.`:`Szóltunk a szabad kollégáknak. Értesítünk, amint valaki elvállalja. Jobbulást!`).then(ok=>ok&&cl())},children:[W(`p`,{class:`hint`,children:nm?`A szabad kollégák értesítést kapnak, hogy ${nm} helyett be kellene ugrani. Aki elsőként elvállalja, arra íródik át a beosztás.`:`A szabad kollégák értesítést kapnak a telefonjukra. Aki elsőként elvállalja, arra íródik át a beosztás, és ezt a napot neki számolja a kereset.`}),W(J,{label:`Üzenet a kollégáknak (nem kötelező)`,children:W(`input`,{type:`text`,value:n,maxLength:300,placeholder:`pl. lázas vagyok`,onInput:x=>sn(x.currentTarget.value)})}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`submit`,class:`button primary`,disabled:b,children:b?`Küldés…`:`Helyettest kérek`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:cl,children:`Mégse`})]})]})}\nfunction NpKezdo(e){let{admin:adm}=e,{data:t,setData:sd,error:er}=$(`/home`),{busy:b,error:e2,run:run}=q(),[ok,sok]=F(``),[fm,sf]=F(``),act=(path,body,msg)=>{let r=!1;return run(async()=>{sok(``);sd(await H(path,{method:`POST`,body:body??{}}));r=!0;msg&&sok(msg)}).then(()=>r)};if(!t)return er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`});\nlet ma=t.today,mySickToday=t.mySick.find(s=>s.day===ma),openSick=t.allSick.filter(s=>s.status===`open`),filledSick=t.allSick.filter(s=>s.status===`filled`),urlap=(key,d,u,nm)=>fm===key?W(NpBetegUrlap,{day:d,userId:u,name:nm,busy:b,act:act,onClose:()=>sf(``)}):null,\ncancel=(s,label)=>W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>void act(`/sick/${s.id}/cancel`,{},`Visszavontad a kérést.`),children:label}),\nteendo=[];\nif(adm){t.swaps>0&&teendo.push(W(`li`,{children:W(`a`,{href:`#/csere`,children:`${t.swaps} műszakcsere vár a jóváhagyásodra`})},`csere`));openSick.forEach(s=>teendo.push(W(`li`,{class:`kezdo-sor`,children:[W(`span`,{children:[W(`strong`,{children:`Helyettes kell: `}),`${s.name}, ${NpKezdoNap(s.day,ma)} `,...NpKezdoMunka(s.job,s.time),W(`span`,{class:`hint`,children:s.candidates>0?` Szóltunk ${s.candidates} szabad kollégának, még senki nem vállalta.`:` Nincs szabad kolléga, aki beugorhatna.`})]}),cancel(s,`Visszavonom`)]},s.id)));filledSick.forEach(s=>teendo.push(W(`li`,{children:[W(`strong`,{children:s.filledBy}),` beugrik `,W(`strong`,{children:s.name}),` helyett: ${NpKezdoNap(s.day,ma)}. A beosztás átíródott.`]},s.id)));t.open&&t.team.length>0&&!t.nyitas&&teendo.push(W(`li`,{children:W(`a`,{href:`#/nyitas`,children:`A mai nyitás (tészta, fotó) még nincs beküldve`})},`nyitas`))}\nelse{t.swaps>0&&teendo.push(W(`li`,{children:W(`a`,{href:`#/csere`,children:`Egy kolléga cserét kér tőled`})},`csere`));t.mine&&!mySickToday&&!t.nyitas&&teendo.push(W(`li`,{children:W(`a`,{href:`#/nyitas`,children:`A mai nyitás (tészta, fotó) még nincs beküldve`})},`nyitas`));t.mine&&t.todo&&teendo.push(W(`li`,{children:W(`a`,{href:`#/teendok`,children:`Mai teendők: ${t.todo.done} / ${t.todo.total} kész`})},`teendok`));t.mySick.filter(s=>s.status===`filled`&&s.day!==ma).forEach(s=>teendo.push(W(`li`,{children:[W(`strong`,{children:s.filledBy}),` beugrik helyetted: ${NpKezdoNap(s.day,ma)}.`]},s.id)))}\nlet gombok=adm?[[`beosztas`,`Beosztás`],[`csere`,`Csere`],[`nyitas`,`Nyitás`],[`teendok`,`Teendők`],[`kereset`,`Kereset`],[`csapat`,`Csapat`]]:[[`teendok`,`Teendők`],[`nyitas`,`Nyitás`],[`beosztas`,`Beosztás`],[`csere`,`Csere`],[`kereset`,`Kereset`],[`mikor`,`Mikor dolgoznál?`]];\nlet mai;if(adm)mai=W(`section`,{class:`kezdo-ma`,children:[W(`h2`,{children:`Ma dolgozik`}),!t.open?W(`p`,{children:`Ma zárva vagyunk.`}):t.team.length===0?W(`p`,{class:`hint`,children:`Mára nincs jóváhagyott beosztás.`}):W(`ul`,{class:`kezdo-lista`,children:t.team.map(m=>W(`li`,{children:[W(`div`,{class:`kezdo-sor`,children:[W(`span`,{children:[W(`strong`,{children:m.name}),` `,...NpKezdoMunka(m.job,m.time),m.sick&&W(`span`,{class:`kezdo-beteg`,children:` beteg, helyettest keresünk`})]}),!m.sick&&fm!==`${ma}|${m.id}`&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>{sok(``);sf(`${ma}|${m.id}`)},children:`Beteg lett`})]}),urlap(`${ma}|${m.id}`,ma,m.id,m.name)]},m.id))})]});\nelse if(t.mine)mai=W(`section`,{class:`kezdo-ma kezdo-dolgozol`,children:[W(`h2`,{children:`Ma dolgozol`}),W(`p`,{class:`kezdo-ido`,children:NpKezdoIdo(t.mine.time)||`Ma`}),W(`p`,{children:[W(`span`,{class:`job job-${t.mine.job}`,children:t.mine.job}),t.team.length>1&&[` Veled dolgozik: `,t.team.filter(m=>!m.me).map(m=>`${m.name} (${m.job})`).join(`, `)]]}),mySickToday?W(`div`,{class:`notice`,children:[W(`p`,{children:[`Jelezted, hogy beteg vagy. `,mySickToday.candidates>0?`Szóltunk ${mySickToday.candidates} szabad kollégának, értesítünk, amint valaki elvállalja.`:`Most nincs szabad kolléga, aki beugorhatna. A tulajdonos tud róla.`]}),W(`div`,{class:`swap-buttons`,children:cancel(mySickToday,`Mégis be tudok jönni`)})]}):null]});\nelse{let pot=t.mySick.find(s=>s.day===ma&&s.status===`filled`);mai=W(`section`,{class:`kezdo-ma`,children:[W(`h2`,{children:`Ma nem dolgozol`}),pot?W(`p`,{children:[W(`strong`,{children:pot.filledBy}),` dolgozik helyetted. Jobbulást!`]}):W(`p`,{class:`hint`,children:t.open?(t.hours?`Ma ${NpKezdoOra(t.hours.from)} és ${NpKezdoOra(t.hours.to)} óra között vagyunk nyitva.`:`Ma nyitva vagyunk.`):`Ma zárva vagyunk.`})]})}\nreturn W(y,{children:[W(`div`,{children:[W(`h1`,{children:`Szia, ${t.name}!`}),W(`p`,{class:`hint`,children:`Ma ${X(ma)}, ${Z(ma)}`})]}),W(K,{text:e2}),W(K,{text:ok,kind:`ok`}),t.claimable.map(s=>W(`section`,{class:`notice kezdo-kell`,children:[W(`p`,{children:[W(`strong`,{children:`Helyettes kell! `}),`${s.name} beteg: `,W(`strong`,{children:NpKezdoNap(s.day,ma)}),`, `,...NpKezdoMunka(s.job,s.time)]}),s.note&&W(`p`,{class:`hint`,children:`„${s.note}”`}),W(`div`,{class:`swap-buttons`,children:W(Y,{label:`Beugrom helyette`,primary:!0,disabled:b,ask:!0,title:`Beugrasz ${s.name} helyett?`,text:`${NpKezdoNap(s.day,ma)}${s.time?`, ${NpKezdoIdo(s.time)}`:``} (${s.job}). A beosztás átíródik a nevedre, és ezt a napot neked számolja a kereset.`,onConfirm:()=>void act(`/sick/${s.id}/claim`,{},`Köszönjük! Beírtunk a beosztásba.`)})})]},s.id)),mai,teendo.length>0&&W(`section`,{children:[W(`h2`,{children:adm?`Mi vár rád`:`Teendőid`}),W(`ul`,{class:`kezdo-lista`,children:teendo})]}),adm&&teendo.length===0&&W(`section`,{children:[W(`h2`,{children:`Mi vár rád`}),W(`p`,{class:`hint`,children:`Most nincs teendőd.`})]}),!adm&&W(`section`,{children:[W(`h2`,{children:`Következő napjaid`}),t.next.length===0?W(`p`,{class:`hint`,children:`A jóváhagyott beosztásban most nincs több napod.`}):W(`ul`,{class:`kezdo-lista`,children:t.next.map(n=>W(`li`,{children:[W(`div`,{class:`kezdo-sor`,children:[W(`span`,{children:[W(`strong`,{children:`${X(n.day)}, ${Z(n.day)}`}),` `,...NpKezdoMunka(n.job,n.time),n.sickId&&W(`span`,{class:`kezdo-beteg`,children:` helyettest keresünk`})]}),n.sickId&&cancel({id:n.sickId},`Visszavonom`)]})]},n.day))})]}),W(`nav`,{class:`kezdo-gombok`,\"aria-label\":`Gyors elérés`,children:gombok.map(([id,l])=>W(`a`,{class:`button outline`,href:`#/${id}`,children:l},id))})]})}\nfunction NpSajatNap({day:d}){let[o,so]=F(!1),[s,ss]=F(null),[fm,sf]=F(!1),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),pick=h=>ss(h.mySick.find(x=>x.day===d&&x.status===`open`)??null),act=(path,body,msg)=>{let r=!1;return run(async()=>{sok(``);pick(await H(path,{method:`POST`,body:body??{}}));r=!0;msg&&sok(msg)}).then(()=>r)};return W(`details`,{class:`np-egyeb`,onToggle:x=>{let v=x.currentTarget.open;so(v);v&&H(`/home`).then(pick,()=>void 0)},children:[W(`summary`,{children:`Egyéb`}),o&&W(`div`,{class:`np-egyeb-tartalom`,children:[W(`a`,{href:`#/csere`,children:`Cserét kérek erre a napra`}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),s?W(`div`,{class:`kezdo-sor`,children:[W(`span`,{children:`Helyettest keresünk erre a napra.`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>void act(`/sick/${s.id}/cancel`,{},`Visszavontad a kérést.`),children:`Mégis be tudok jönni`})]}):fm?W(NpBetegUrlap,{day:d,busy:b,act:act,onClose:()=>sf(!1)}):W(`button`,{type:`button`,class:`button quiet np-beteg-gomb`,onClick:()=>{sok(``);sf(!0)},children:`Beteg vagyok, helyettes kell`})]})]})}\nfunction NpBetegJelzo(e){let[t,n]=F(null);I(()=>{H(`/sick/count`).then(n,()=>void 0)},[e.page]);return t&&t.count>0&&e.page!==`kezdolap`?W(`p`,{class:`notice`,children:[t.admin?`${t.count} beteg kollégához még nincs helyettes. `:`Helyettes kell: ${t.first.name} beteg (${t.first.day===R()?`ma`:X(t.first.day)}). `,W(`a`,{href:`#/kezdolap`,children:`Megnézem`})]}):null}\nvar Wn=document.querySelector(`#app`);"], ["h=m.find(e=>e.id===i)?.id??m[0]?.id", "h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`}),m.find(e=>e.id===i)?.id??m[0]?.id)"], ["h===`nyitas`&&W(NpNyitas,{admin:p}),", "h===`nyitas`&&W(NpNyitas,{admin:p}),h===`kezdolap`&&W(NpKezdo,{admin:p}),"], ["W(NpCsereJelzo,{page:h}),", "W(NpCsereJelzo,{page:h}),W(NpBetegJelzo,{page:h}),"], ["W(`ul`,{class:`plan`,children:(i?s:n.days).map(e=>W(`li`,{class:e.team.some(e=>e.me)?`plan-day plan-mine`:`plan-day`,children:W(`div`,{class:`plan-head`,children:[W(`span`,{class:`plan-date`,children:[X(e.day),W(`span`,{children:[Z(e.day),!(e.closed&&e.team.length===0)&&`, ${an[e.kind]}`]})]}),W(`span`,{class:`plan-team`,children:[e.team.map(e=>W(`span`,{children:[e.me?W(`strong`,{children:`Te`}):e.name,`, `,e.job]},`${e.name}-${e.job}`)),e.team.length===0&&W(`span`,{class:`hint`,children:e.closed?`zárva`:`nincs beosztás`})]})]})},e.day))})]})}", "W(`ul`,{class:`plan`,children:(i?s:n.days).map(e=>W(`li`,{class:e.team.some(e=>e.me)?`plan-day plan-mine`:`plan-day`,children:[W(`div`,{class:`plan-head`,children:[W(`span`,{class:`plan-date`,children:[X(e.day),W(`span`,{children:[Z(e.day),!(e.closed&&e.team.length===0)&&`, ${an[e.kind]}`]})]}),W(`span`,{class:`plan-team`,children:[e.team.map(e=>W(`span`,{children:[e.me?W(`strong`,{children:`Te`}):e.name,`, `,e.job]},`${e.name}-${e.job}`)),e.team.length===0&&W(`span`,{class:`hint`,children:e.closed?`zárva`:`nincs beosztás`})]})]}),e.team.some(m=>m.me)&&e.day>=R()&&W(NpSajatNap,{day:e.day})]},e.day))})]})}"]];
var CSS_KEZDO = ".kezdo-ma,.kezdo-kell{display:grid;gap:.5rem}.kezdo-ma p,.kezdo-kell p{margin:0}.kezdo-dolgozol{border:2px solid var(--zold);border-radius:8px;padding:1rem}.kezdo-ido{font-size:1.5rem;font-weight:700;font-family:Sansita,Asap Variable,sans-serif}.kezdo-ma .button,.kezdo-kell .button{width:auto}.kezdo-lista{list-style:none;margin:0;padding:0;display:grid;gap:.5rem}.kezdo-lista>li{border:1px solid var(--vonal);border-radius:6px;padding:.625rem .75rem;display:block}.kezdo-lista>li>*+*{margin-top:.5rem}.kezdo-sor{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}.kezdo-sor .button{width:auto;min-height:2.5rem;padding:.25rem .75rem}.kezdo-beteg{color:var(--paradicsom);font-weight:600}.kezdo-urlap{display:grid;gap:.75rem}.np-egyeb{margin-top:.25rem;padding:0 .75rem .5rem}.np-egyeb summary{cursor:pointer;color:var(--szurke);font-size:.9375rem;padding:.25rem 0}.np-egyeb-tartalom{display:grid;gap:.75rem;padding:.5rem 0}.np-beteg-gomb{width:auto;justify-self:start;color:var(--paradicsom);min-height:2.5rem;padding:.25rem 0}.kezdo-gombok{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.625rem}.kezdo-gombok .button{max-width:none;min-height:3.5rem}.kezdo-kell{border-left:4px solid var(--paradicsom)}";
/** Műszak indítása / befejezése a kezdőlapon, késés, korai távozás és túlóra a keresetnél. */
var FRONT_PATCHES_MUSZAK = [["var Wn=document.querySelector(`#app`);", "function NpPerc(m){let h=Math.floor(m/60),p=m%60;return h>0?`${h} óra${p>0?` ${p} perc`:``}`:`${p} perc`}\nasync function NpHely(){if(!(`geolocation`in navigator))throw Error(`Ez a telefon vagy böngésző nem tudja megmondani a helyedet.`);return await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(p=>ok({lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy}),e=>no(Error(e.code===1?`Nem engedélyezted, hogy az app lássa a helyedet. Engedélyezd a telefon beállításaiban (iPhone-on: Beállítások › Adatvédelem › Helymeghatározás), majd próbáld újra.`:`Nem sikerült megállapítani a helyedet. Kapcsold be a helymeghatározást, és próbáld újra.`)),{enableHighAccuracy:!0,timeout:2e4,maximumAge:0}))}\nfunction NpMuszakSorok(r){return[W(`p`,{children:[`Elkezdted: `,W(`strong`,{children:r.in}),r.late>0?W(`span`,{class:`pay-keses`,children:[` · késés: `,NpPerc(r.late)]}):r.planFrom?` · időben`:null]}),r.out?W(`p`,{children:[`Befejezted: `,W(`strong`,{children:r.out}),r.early>0&&W(`span`,{class:`pay-keses`,children:[` · korai távozás: `,NpPerc(r.early)]}),r.overtime>0&&W(`span`,{class:`pay-tulora`,children:[` · túlóra: `,NpPerc(r.overtime),`, hozzáadjuk a keresetedhez`]}),r.remote&&W(`span`,{class:`hint`,children:` · nem a pizzériában zártad le, túlóra nem számít`})]}):null]}\nfunction NpMuszak(e){let{c:c,sd:sd}=e,r=c.record,[cf,scf]=F(null),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),\nstart=()=>void run(async()=>{sok(``);let p=await NpHely();sd(await H(`/clock/start`,{method:`POST`,body:p}));sok(`Elindítottad a műszakot. Jó munkát!`)}),\nend=rm=>void run(async()=>{sok(``);let p=null;if(!rm){try{p=await NpHely()}catch(x){scf({err:x.message});return}}let d=await H(`/clock/end`,{method:`POST`,body:{...(p??{}),remote:!!rm}});if(d.confirm){scf(d.confirm);return}scf(null);sd(d);sok(`Befejezted a műszakot. Köszönjük!`)});\nif(!r&&!c.placeSet)return null;\nreturn W(`div`,{class:`kezdo-muszak`,children:[r&&r.day!==R()&&W(`p`,{class:`hint`,children:`Tegnapi műszak:`}),r&&NpMuszakSorok(r),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),\n!r&&W(`button`,{type:`button`,class:`button primary kezdo-nagy`,disabled:b,onClick:start,children:b?`Hely ellenőrzése…`:`Műszak indítása`}),\n!r&&W(`p`,{class:`hint`,children:`Amikor megérkeztél, nyomd meg. A telefon egyszer megnézi, hogy a pizzériában vagy-e.`}),\nr&&r.open&&!cf&&W(`button`,{type:`button`,class:`button primary kezdo-nagy`,disabled:b,onClick:()=>end(!1),children:b?`Hely ellenőrzése…`:`Műszak befejezése`}),\ncf&&W(`div`,{class:`notice`,children:[W(`p`,{children:cf.err?`${cf.err} Lezárod hely nélkül?`:`Most kb. ${cf.distance} m-re vagy a pizzériától. Lezárod így is?`}),W(`p`,{class:`hint`,children:`Ha nem a pizzériában zárod le, a túlórát nem számolja a program.`}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button primary`,disabled:b,onClick:()=>end(!0),children:`Igen, lezárom`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>scf(null),children:`Mégse`})]})]})]})}\nfunction NpMuszakRovid(m){let c=m.clock,piros=t=>W(`strong`,{class:`pay-keses`,children:t});if(!c)return m.lateNow?piros(`Késik: még nem indította el a műszakot`):`még nem indította el a műszakot`;return[`érkezett ${c.in}`,c.late>0&&[`, `,piros(`késett ${NpPerc(c.late)}`)],c.out?`, elment ${c.out}`:``,c.early>0&&[`, `,piros(`korán ment el (${NpPerc(c.early)})`)],c.overtime>0?`, túlóra ${NpPerc(c.overtime)}`:``,c.remote?`, nem a pizzériában zárta le`:``]}\nfunction NpHelyBeall(e){let{place:p,sd:sd}=e,[rad,srad]=F(String(p?.radius??50)),[co,sco]=F(``),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),\nsave=(h,msg)=>void run(async()=>{sok(``);let x=await h();sd(await H(`/admin/clock/place`,{method:`PUT`,body:{...x,radius:Math.round(Number(rad))}}));sok(msg(x))}),\nkezi=async()=>{let m=co.replace(/\\s/g,``).match(/^(-?\\d{1,2}(?:\\.\\d+)?),(-?\\d{1,3}(?:\\.\\d+)?)$/);if(!m)throw Error(`Így írd be: 47.4979, 19.0402 (szélesség, hosszúság, ponttal).`);return{lat:Number(m[1]),lng:Number(m[2]),accuracy:0}};\nreturn W(`details`,{class:`np-hely`,open:!p,children:[W(`summary`,{children:p?`Műszak indítása: a pizzéria helye beállítva (${p.radius} m-en belül)`:`Műszak indítása: állítsd be a pizzéria helyét`}),W(`div`,{class:`np-egyeb-tartalom`,children:[\nW(`p`,{class:`hint`,children:`A dolgozók itt, a kezdőlapon nyomják meg a „Műszak indítása” gombot, amikor megérkeztek, és a „Műszak befejezése” gombot, amikor elmennek. A telefon csak ekkor nézi meg egyszer a helyüket, és csak a pizzéria közelében enged. A késést és a korai távozást látod, de nem vonjuk le. A zárás utáni túlórát (legfeljebb 40 percet) arányosan hozzáadjuk a keresethez, külön feltüntetve. Ha valaki nem zárja le a műszakot, nem számolunk túlórát.`}),\np&&W(`p`,{children:[W(`a`,{href:`https://www.google.com/maps?q=${p.lat},${p.lng}`,target:`_blank`,rel:`noreferrer`,children:`Megnézem a térképen, hova van állítva`})]}),\nW(J,{label:`Milyen közel kell lenniük? (méter)`,hint:`Az 50 méter általában jó. Ha bent a pizzériában nem engedi, emeld meg.`,children:W(`input`,{type:`number`,min:20,max:500,step:10,value:rad,onInput:x=>srad(x.currentTarget.value)})}),\nW(K,{text:er}),W(K,{text:ok,kind:`ok`}),\nW(`button`,{type:`button`,class:`button primary`,disabled:b,onClick:()=>save(NpHely,x=>`Elmentettem a pizzéria helyét (a telefon pontossága kb. ${Math.round(x.accuracy)} m volt).`),children:b?`Mentés…`:`Most a pizzériában vagyok, ez a hely`}),\nW(J,{label:`Vagy írd be a koordinátát`,hint:`Google Térképen nyomd hosszan a pizzériát, és másold ide a megjelenő két számot.`,children:W(`input`,{type:`text`,inputMode:`decimal`,value:co,placeholder:`47.4979, 19.0402`,onInput:x=>sco(x.currentTarget.value)})}),\nW(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button outline`,disabled:b||!co.trim(),onClick:()=>save(kezi,()=>`Elmentettem a pizzéria helyét.`),children:`Koordináta mentése`}),p&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>save(async()=>({lat:p.lat,lng:p.lng,accuracy:0}),()=>`Elmentettem a távolságot.`),children:`Csak a távolságot mentem`})]})]})]})}\nfunction NpMunkaido(e){if(!e.clockIn)return[];let s=(c,t)=>W(`span`,{class:`pay-note ${c}`,children:t});return[s(``,`Érkezett ${e.clockIn}${e.clockOut?`, elment ${e.clockOut}`:`, a műszakot nem zárta le, ezért túlóra nem számít`}`),e.lateMinutes>0&&s(`pay-keses`,`Késés: ${NpPerc(e.lateMinutes)} (nincs levonva)`),e.earlyMinutes>0&&s(`pay-keses`,`Korai távozás: ${NpPerc(e.earlyMinutes)} (nincs levonva)`),e.overtimeMinutes>0&&s(`pay-tulora`,`Túlóra: ${NpPerc(e.overtimeMinutes)}, +${G(e.overtimePay)} (benne van az összegben)`),e.clockRemote&&s(``,`Nem a pizzériában zárta le, ezért túlóra nem számít.`)]}\nvar Wn=document.querySelector(`#app`);"], ["mySickToday?W(`div`,{class:`notice`,children:[W(`p`,{children:[`Jelezted, hogy beteg vagy. `", "!mySickToday&&W(NpMuszak,{c:t.clock,sd:sd}),mySickToday?W(`div`,{class:`notice`,children:[W(`p`,{children:[`Jelezted, hogy beteg vagy. `"], ["mai=W(`section`,{class:`kezdo-ma`,children:[W(`h2`,{children:`Ma nem dolgozol`}),", "mai=W(`section`,{class:`kezdo-ma`,children:[W(`h2`,{children:`Ma nem dolgozol`}),t.clock?.record?.open&&W(NpMuszak,{c:t.clock,sd:sd}),"], ["m.sick&&W(`span`,{class:`kezdo-beteg`,children:` beteg, helyettest keresünk`})]})", "m.sick&&W(`span`,{class:`kezdo-beteg`,children:` beteg, helyettest keresünk`}),!m.sick&&t.clock?.placeSet&&W(`span`,{class:`hint kezdo-ora`,children:NpMuszakRovid(m)})]})"], ["),mai,teendo.length>0&&", "),mai,adm&&W(NpHelyBeall,{place:t.clock?.place,sd:sd},JSON.stringify(t.clock?.place??null)),teendo.length>0&&"], ["e.note&&W(`span`,{class:`pay-note`,children:e.note})]})]})}", "e.note&&W(`span`,{class:`pay-note`,children:e.note}),...NpMunkaido(e)]})]})}"], ["e.total-e.adjustments]]", "e.total-e.adjustments-(e.overtimePay??0)]]"], ["e.adjustments!==0&&W(`div`,{children:[W(`dt`,{children:`Pótlék és levonás`})", "(e.overtimePay??0)>0&&W(`div`,{children:[W(`dt`,{children:`Túlóra (${NpPerc(e.overtimeMinutes)})`}),W(`dd`,{children:G(e.overtimePay)})]}),(e.lateMinutes??0)>0&&W(`div`,{children:[W(`dt`,{children:`Késés: ${e.lateCount} alkalom, összesen`}),W(`dd`,{children:[NpPerc(e.lateMinutes),` (nincs levonva)`]})]}),(e.earlyMinutes??0)>0&&W(`div`,{children:[W(`dt`,{children:`Korai távozás: ${e.earlyCount} alkalom, összesen`}),W(`dd`,{children:[NpPerc(e.earlyMinutes),` (nincs levonva)`]})]}),e.adjustments!==0&&W(`div`,{children:[W(`dt`,{children:`Pótlék és levonás`})"], ["return e.hours===null?t:`${t}, ${Vt(e.hours)}`}function $t(", "e.hours!==null&&(t+=`, ${Vt(e.hours)}`);(e.overtimeMinutes??0)>0&&(t+=`, túlóra ${NpPerc(e.overtimeMinutes)}`);(e.lateCount??0)>0&&(t+=`, ${e.lateCount}× késett`);(e.earlyCount??0)>0&&(t+=`, ${e.earlyCount}× korán ment el`);return t}function $t("]];
var CSS_MUSZAK = ".kezdo-muszak{display:grid;gap:.5rem;margin-top:.25rem}.kezdo-ma .kezdo-nagy{width:100%;max-width:none;min-height:3.5rem;font-size:1.125rem}.pay-keses{color:var(--paradicsom)}.pay-note.pay-keses{color:var(--paradicsom)}.pay-tulora,.pay-note.pay-tulora{color:#2f6b2f;font-weight:600}.kezdo-ora{display:block;font-size:.875rem}.np-hely{border:1px solid var(--vonal);border-radius:6px;padding:.5rem .75rem}.np-hely summary{cursor:pointer;font-weight:600}.np-hely .button{width:auto}.np-hely[open] summary{margin-bottom:.25rem}";
var FRONT_PATCHES_SZINT = [["[f,p]=F(t?.payType??`daily`)", "[f,p]=F(t?.payType??`daily`),[NpSz,NpSzS]=F(t?.pizzaLevel??null)"], ["isPultos:u,payType:f,", "isPultos:u,pizzaLevel:c?NpSz:null,payType:f,"], ["W(`span`,{class:`hint`,children:`Ha mindkettőt tudja, jelöld be mindkettőt.`})]})", "W(`span`,{class:`hint`,children:`Ha mindkettőt tudja, jelöld be mindkettőt.`})]}),c&&W(NpSzintValaszto,{value:NpSz,onValue:NpSzS})"], ["e.isPizzaiolo&&W(`span`,{class:`job job-pizzaiolo`,children:`pizzaiolo`}),e.isPultos&&W(`span`,{class:`job job-pultos`,children:`pultos`})]}),W(`span`,{class:`person-pay`", "e.isPizzaiolo&&W(`span`,{class:`job job-pizzaiolo`,children:`pizzaiolo`}),e.isPizzaiolo&&e.pizzaLevel&&NpSzintJel(e.pizzaLevel),e.isPultos&&W(`span`,{class:`job job-pultos`,children:`pultos`})]}),W(`span`,{class:`person-pay`"], [".toSorted((e,t)=>i(e)-i(t))", ".toSorted((e,t)=>i(e)-i(t)||(o===`pultos`?0:(t.pizzaLevel??0)-(e.pizzaLevel??0)))"], ["W(`span`,{class:`pick-name`,children:n.name})", "W(`span`,{class:`pick-name`,children:[n.name,o!==`pultos`&&n.pizzaLevel?[` `,NpSzintJel(n.pizzaLevel)]:null]})"], ["var Wn=document.querySelector(`#app`);", "function NpSzintJel(l){return W(`span`,{class:`np-szint np-szint-${l}`,title:`Pizzás szint: P${l}`,children:`P${l}`})}\nfunction NpSzintValaszto(e){let{value:v,onValue:set}=e;return W(`fieldset`,{children:[W(`legend`,{children:`Pizzás szint`}),W(`div`,{class:`choices`,children:[[null,`Nincs megadva`],[1,`P1`],[2,`P2`],[3,`P3`]].map(([l,t])=>W(`label`,{children:[W(`input`,{type:`radio`,name:`pizzaLevel`,checked:v===l,onChange:()=>set(l)}),W(`span`,{children:t})]},t))}),W(`span`,{class:`hint`,children:`P3 a legjobb, P1 a leggyengébb. A javaslat hosszú napokra (péntek, szombat, vasárnap) lehetőleg P3-at tesz, rövid napra legalább P2-t, és P1-et csak akkor oszt be egyedül, ha senki jobb nem ér rá. Akinél nincs megadva, P2-nek számít.`})]})}\nvar Wn=document.querySelector(`#app`);"]];
var CSS_SZINT = ".np-szint{display:inline-block;margin-left:.25rem;padding:0 .4rem;border-radius:999px;font-size:.75rem;font-weight:700;line-height:1.5;vertical-align:middle;border:1px solid currentColor}.np-szint-1{color:#7a4b00;background:#fde9c4}.np-szint-2{color:#1f5a8a;background:#e2eef8}.np-szint-3{color:#2f6b2f;background:#e3f1df}";
var FRONT_PATCHES_SZEP = [["let gombok=adm?[[`beosztas`,`Beosztás`],[`csere`,`Csere`],[`nyitas`,`Nyitás`],[`teendok`,`Teendők`],[`kereset`,`Kereset`],[`csapat`,`Csapat`]]:[[`teendok`,`Teendők`],[`nyitas`,`Nyitás`],[`beosztas`,`Beosztás`],[`csere`,`Csere`],[`kereset`,`Kereset`],[`mikor`,`Mikor dolgoznál?`]];", "let npNyHiany=adm?t.open&&t.team.length>0&&!t.nyitas:!!t.mine&&!mySickToday&&!t.nyitas,gombok=[[`teendok`,`Teendők`,t.todo?`Ma ${t.todo.done} / ${t.todo.total} kész`:`Napi feladatok`,!1],[`nyitas`,`Nyitás`,t.nyitas?`Ma beküldve`:npNyHiany?`Még nincs beküldve`:`Tészta és fotó`,npNyHiany]],gyors=W(`div`,{class:`kezdo-gombok`,role:`group`,\"aria-label\":`Gyors elérés`,children:gombok.map(([id,l,al,fig])=>W(`a`,{class:`kezdo-gomb kezdo-gomb-${id}${fig?` kezdo-gomb-figyel`:``}`,href:`#/${id}`,children:[W(`span`,{class:`kezdo-gomb-ikon`,\"aria-hidden\":`true`}),W(`span`,{class:`kezdo-gomb-cim`,children:l}),W(`span`,{class:`kezdo-gomb-al`,children:al})]},id))});"], [",W(`nav`,{class:`kezdo-gombok`,\"aria-label\":`Gyors elérés`,children:gombok.map(([id,l])=>W(`a`,{class:`button outline`,href:`#/${id}`,children:l},id))})]})}", "]})}"], ["),mai,adm&&W(NpHelyBeall", "),mai,gyors,adm&&W(NpHelyBeall"], ["t.mine&&!mySickToday&&!t.nyitas&&teendo.push(W(`li`,{children:W(`a`,{href:`#/nyitas`,children:`A mai nyitás (tészta, fotó) még nincs beküldve`})},`nyitas`));t.mine&&t.todo&&teendo.push(W(`li`,{children:W(`a`,{href:`#/teendok`,children:`Mai teendők: ${t.todo.done} / ${t.todo.total} kész`})},`teendok`));", ""], ["t.open&&t.team.length>0&&!t.nyitas&&teendo.push(W(`li`,{children:W(`a`,{href:`#/nyitas`,children:`A mai nyitás (tészta, fotó) még nincs beküldve`})},`nyitas`))", ""], ["W(`li`,{children:[W(`span`,{children:t.text}),t.by!==null&&t.at!==null?", "W(`li`,{class:t.by!==null&&t.at!==null?`todo-kesz`:`todo-nincs`,children:[W(`span`,{children:t.text}),t.by!==null&&t.at!==null?"], ["class:e.open?`pay-note`:`shortage`,children:e.open?`még nincs kész`", "class:`shortage`,children:e.open?`még nincs kész`"]];
var CSS_SZEP = ":root{--lap:#f3f7f0;--halvany:#e6efe0;--kerek:14px}.shell header{display:flex;align-items:center;gap:.625rem}.shell header .wordmark{display:inline-flex;align-items:center;gap:.625rem}.shell header .wordmark:before{content:\"\";width:2.25rem;height:2.25rem;flex:none;border-radius:50%;background:#fff url(/ikon-192.png) center/cover;box-shadow:0 0 0 2px #ffffff99}.shell header nav a:before,.shell header nav .more:before,.kezdo-gomb-ikon:before{content:\"\";width:1.5rem;height:1.5rem;flex:none;background:currentColor;-webkit-mask:var(--ikon) center/contain no-repeat;mask:var(--ikon) center/contain no-repeat}@media (width<48rem){.shell header nav{gap:.25rem;padding:.375rem .375rem max(.375rem,env(safe-area-inset-bottom));border-top:1px solid var(--vonal);box-shadow:0 -6px 18px #22331b14}.shell header nav>a,.shell header nav>.more{position:relative;flex:1 1 0;min-width:0;flex-direction:column;gap:.1875rem;min-height:3.5rem;padding:.25rem .125rem;border:0;border-radius:12px;color:var(--szurke);font-size:.75rem;font-weight:600;line-height:1.15;white-space:normal;text-align:center;transition:background-color .15s}.shell header nav>a[aria-current],.shell header nav>.more-current,.shell header nav>.more[aria-expanded=true]{color:var(--melyzold);background:var(--halvany);font-weight:700}.shell header nav .badge{position:absolute;top:.125rem;left:calc(50% + .5rem);padding:0 .3rem;font-size:.6875rem;line-height:1.35}.shell header nav .extra-open{bottom:calc(100% + .5rem);right:.5rem;min-width:15rem;padding:.375rem;gap:.125rem;border:1px solid var(--vonal);border-radius:18px;box-shadow:0 12px 32px #22331b2e}.shell header nav .extra a{flex-direction:row;justify-content:flex-start;gap:.875rem;min-height:3.25rem;padding:0 .875rem;border:0;border-radius:12px;color:var(--tinta);font-size:1.0625rem;font-weight:500}.shell header nav .extra a[aria-current]{background:var(--halvany);color:var(--melyzold);font-weight:700}.shell header nav .extra a:before{color:var(--melyzold)}}@media (width>=48rem){.shell header{padding:.625rem 2rem;gap:.5rem 1.5rem}.shell header nav{gap:.25rem;padding:0 0 .25rem;box-shadow:none;border:0}.shell header nav a,.shell header nav .extra a{flex-direction:row;gap:.5rem;min-height:2.75rem;padding:0 .875rem;border:0;border-radius:999px;color:var(--tinta);font-size:.9375rem;font-weight:600;background:0 0}.shell header nav a:before{width:1.25rem;height:1.25rem}.shell header nav a[aria-current],.shell header nav .extra a[aria-current]{background:#ffffffc7;color:var(--melyzold);font-weight:700}.shell header nav a:hover{background:#ffffff73}.shell header nav .badge{margin-left:.125rem}}[href=\"#/kezdolap\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z'/></svg>\")}[href=\"#/beosztas\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><rect x='3' y='5' width='18' height='16' rx='2'/><path d='M3 10h18M8 3v4M16 3v4M7.5 14h2M11 14h2M14.5 14h2M7.5 17.5h2M11 17.5h2'/></svg>\")}[href=\"#/mikor\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><rect x='3' y='5' width='18' height='16' rx='2'/><path d='M3 10h18M8 3v4M16 3v4M9 15.5l2 2 4-4'/></svg>\")}[href=\"#/teendok\"],.kezdo-gomb-teendok{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M3.5 6l1.75 1.75L8.5 4.5M3.5 12.5l1.75 1.75L8.5 11M3.5 19l1.75 1.75L8.5 17.5M12 6h8.5M12 12.5h8.5M12 19h8.5'/></svg>\")}[href=\"#/nyitas\"],.kezdo-gomb-nyitas{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><g transform='rotate(-35 12 12)'><path d='M12 22 4.3 8.2M12 22l7.7-13.8'/><path d='M3.2 6.3a16 16 0 0 1 17.6 0l-1.1 1.9a13.5 13.5 0 0 0-15.4 0z'/><circle cx='10' cy='12' r='1.2'/><circle cx='14' cy='13.5' r='1.2'/><circle cx='12' cy='17.5' r='1.2'/></g></svg>\")}[href=\"#/csere\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M7 3.5 3 7.5l4 4M3 7.5h14M17 12.5l4 4-4 4M21 16.5H7'/></svg>\")}[href=\"#/kereset\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><rect x='2' y='6' width='20' height='12' rx='2'/><circle cx='12' cy='12' r='2.5'/><path d='M6 12h.01M18 12h.01'/></svg>\")}[href=\"#/keszlet\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z'/><path d='M3 7.5l9 4.5 9-4.5M12 12v9'/></svg>\")}[href=\"#/oktatas\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='12' cy='12' r='9'/><path d='M12 3v9l6.4 6.4M12 12l-8.6 2.6'/><circle cx='8.5' cy='8.5' r='.8'/><circle cx='15.5' cy='9' r='.8'/><circle cx='9.5' cy='17' r='.8'/></svg>\")}[href=\"#/csapat\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='9' cy='8' r='3.5'/><path d='M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7'/></svg>\")}[href=\"#/profil\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='12' cy='8' r='4'/><path d='M4 21c0-4.2 3.6-7 8-7s8 2.8 8 7'/></svg>\")}.shell header nav .more{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round'><path d='M4 7h16M4 12h16M4 17h16'/></svg>\")}.button{border-radius:12px;transition:transform .1s,background-color .15s}.button:active:not(:disabled){transform:scale(.98)}input:not([type=checkbox],[type=radio]),select,textarea{border-radius:12px}.notice,.message{border-radius:12px}.month-nav a{border-radius:12px}dialog{border-radius:18px}.kezdo-dolgozol{position:relative;overflow:hidden;gap:.625rem;padding:1.25rem 1.25rem 1.375rem;border:0;border-radius:20px;color:#fff;background:var(--melyzold)}.kezdo-dolgozol:before{content:\"\";position:absolute;inset:-10px -30px auto auto;width:150px;height:150px;background:url(/minta.svg) 0 0/120px;opacity:.35;pointer-events:none}.kezdo-dolgozol>*{position:relative}.kezdo-dolgozol h2{font-size:1.125rem;color:#d9e8cf}.kezdo-dolgozol .kezdo-ido{font-size:2.125rem;line-height:1.1;color:#fff}.kezdo-dolgozol .hint{color:#d9e8cf}.kezdo-dolgozol a,.kezdo-dolgozol .button.quiet{color:#fff}.kezdo-dolgozol .button.primary{background:#fff;color:var(--melyzold);box-shadow:0 4px 14px #0000002e}.kezdo-dolgozol .button.primary:active{background:#eef4ea}.kezdo-dolgozol .notice{background:#ffffff1f;color:#fff}.kezdo-dolgozol .pay-keses{color:#ffc2b8}.kezdo-dolgozol .pay-tulora{color:#c9f0b8}.kezdo-dolgozol .job-pultos{background:#e6efe0}.kezdo-gombok{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.75rem}.kezdo-gomb{display:grid;align-content:start;gap:.125rem;min-height:7.25rem;padding:1rem;border-radius:18px;background:var(--lap);border:1px solid var(--vonal);color:var(--tinta);text-decoration:none;transition:transform .1s,background-color .15s}.kezdo-gomb:active{transform:scale(.98);background:var(--halvany)}.kezdo-gomb-ikon{position:relative;display:grid;place-items:center;width:2.75rem;height:2.75rem;margin-bottom:.5rem;border-radius:50%;background:var(--melyzold);color:#fff}.kezdo-gomb-figyel .kezdo-gomb-ikon:after{content:\"\";position:absolute;top:-1px;right:-1px;width:.75rem;height:.75rem;border-radius:50%;background:var(--paradicsom);box-shadow:0 0 0 2px var(--lap)}.kezdo-gomb-cim{font-family:Sansita,Asap Variable,sans-serif;font-size:1.3125rem;font-weight:700;line-height:1.15}.kezdo-gomb-al{color:var(--szurke);font-size:.875rem;line-height:1.3}.kezdo-gomb-figyel .kezdo-gomb-al{color:var(--paradicsom);font-weight:600}.kezdo-lista>li{border-radius:14px;padding:.75rem .875rem}.np-hely{border-radius:14px}@media (prefers-reduced-motion:reduce){.button,.kezdo-gomb,.shell header nav>a{transition:none}.button:active:not(:disabled),.kezdo-gomb:active{transform:none}}.todo .picks label:has(input:not(:checked))>span:first-of-type{color:var(--paradicsom);font-weight:600}.todo .picks label:has(input:not(:checked)) input{border-color:var(--paradicsom)}.todo .title-row:has(+.picks input:not(:checked)) .todo-count{color:var(--paradicsom);font-weight:600}.todo-log .todo-nincs>span:first-child{color:var(--paradicsom);font-weight:600}";
/** Kereset: kifizetések rögzítése emberenként, kifizetve / még jár. */
var FRONT_PATCHES_KIFIZ = [["var Wn=document.querySelector(`#app`);", "function NpFt(v){return Number(String(v).replace(/[\\s.]/g,``).replace(`Ft`,``))}\nfunction NpKifizetes(e){let{month:mo,person:pe,onSaved:sv}=e,{pay:py}=pe,base=`/admin/pay/${mo}/${pe.id}/payouts`,ma=R(),[d,sd]=F(ma),[a,sa]=F(``),[n,sn]=F(``),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),marad=py.total-pe.paid,most=mo===ma.slice(0,7)&&py.earned!==py.total,\nsor=(t,v,c)=>W(`div`,{class:c,children:[W(`dt`,{children:t}),W(`dd`,{children:v})]},t);\nreturn W(`section`,{class:`np-kifizetes`,children:[W(`h3`,{children:`Kifizetések`}),W(`dl`,{class:`facts`,children:[sor(`Kereset a hónapban (bruttó)`,G(py.total)),most&&sor(`Ebből eddig ledolgozva`,G(py.earned)),sor(`Kifizetve eddig`,G(pe.paid)),marad>=0?sor(`Még jár neki`,G(marad),`np-marad`):sor(`Többet kapott a keresetnél`,G(-marad),`np-marad np-tobb`),most&&py.earned-pe.paid>0&&sor(`Az eddig ledolgozott napok után még jár`,G(py.earned-pe.paid))]}),\npe.payouts.length>0&&W(`ul`,{class:`np-kifiz-lista`,children:pe.payouts.map(x=>W(`li`,{children:[W(`span`,{children:[W(`strong`,{children:G(x.amount)}),` · ${x.day.slice(0,4)}. ${X(x.day)}`,x.note&&W(`span`,{class:`hint`,children:` · ${x.note}`})]}),W(Y,{label:`Törlés`,disabled:b,ask:!0,title:`Törlöd ezt a kifizetést?`,text:`${G(x.amount)}, ${x.day.slice(0,4)}. ${X(x.day)}. Utána újra jár neki ez az összeg.`,onConfirm:()=>void run(async()=>{sok(``);sv(await H(`${base}/${x.id}/delete`,{method:`POST`}));sok(`Töröltem a kifizetést.`)})})]},x.id))}),\nW(`form`,{class:`np-kifiz-urlap`,onSubmit:x=>{x.preventDefault();let v=NpFt(a);run(async()=>{sok(``);if(!Number.isInteger(v)||v<=0)throw Error(`Írd be az összeget forintban, pl. 50000.`);sv(await H(base,{method:`POST`,body:{day:d,amount:v,note:n}}));sa(``);sn(``);sok(`Rögzítettem: ${G(v)}.`)})},children:[W(`p`,{class:`hint`,children:`Ha kifizettél neki valamennyit ennek a hónapnak a keresetéből, írd be ide, és levonjuk abból, ami még jár neki.`}),W(`div`,{class:`pair`,children:[W(J,{label:`Mikor fizetted ki?`,children:W(`input`,{type:`date`,value:d,required:!0,onInput:x=>sd(x.currentTarget.value)})}),W(J,{label:`Összeg (Ft)`,children:W(`input`,{type:`text`,inputMode:`numeric`,value:a,required:!0,placeholder:`pl. 50000`,onInput:x=>sa(x.currentTarget.value)})})]}),W(J,{label:`Megjegyzés (nem kötelező)`,children:W(`input`,{type:`text`,value:n,maxLength:200,placeholder:`pl. előleg, készpénz`,onInput:x=>sn(x.currentTarget.value)})}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),W(`button`,{type:`submit`,class:`button primary`,disabled:b,children:b?`Mentés…`:`Kifizetés rögzítése`})]})]})}\nvar Wn=document.querySelector(`#app`);"], ["W(`div`,{class:`day-editor`,children:[W(qt,{pay:i}),", "W(`div`,{class:`day-editor`,children:[W(qt,{pay:i}),W(NpKifizetes,{month:t,person:n,onSaved:r}),"], ["children:[Qt(t.pay),t.archived&&`, archivált`]})", "children:[Qt(t.pay),t.archived&&`, archivált`]}),t.paid>0&&W(`span`,{class:`pay-note np-fej-kifiz`,children:[`kifizetve ${G(t.paid)}, `,W(`strong`,{children:t.pay.total-t.paid>=0?`még jár ${G(t.pay.total-t.paid)}`:`többet kapott ${G(t.paid-t.pay.total)}`})]})"], ["W(`p`,{class:`pay-sum`,children:[`Összesen (bruttó) `,W(`strong`,{children:G(s)})]}),", "W(`p`,{class:`pay-sum`,children:[`Összesen (bruttó) `,W(`strong`,{children:G(s)})]}),t.people.some(x=>x.paid>0)&&W(`p`,{class:`pay-sum`,children:[`Kifizetve `,W(`strong`,{children:G(t.people.reduce((a,x)=>a+x.paid,0))})]}),t.people.some(x=>x.paid>0)&&W(`p`,{class:`pay-sum`,children:[`Még jár `,W(`strong`,{children:G(t.people.reduce((a,x)=>a+Math.max(0,x.pay.total-x.paid),0))})]}),"]];
var CSS_KIFIZ = ".np-kifizetes{display:grid;gap:.75rem;margin:.25rem 0 1rem;padding:.875rem;border:1px solid var(--vonal);border-radius:10px;background:#fff}.np-kifizetes h3{margin:0;font-size:1.0625rem}.np-kifizetes .facts{margin:0}.np-marad dt,.np-marad dd{color:#2f6b2f;font-weight:700;font-size:1.0625rem}.np-tobb dt,.np-tobb dd{color:var(--paradicsom)}.np-kifiz-lista{list-style:none;margin:0;padding:0;display:grid;gap:.375rem}.np-kifiz-lista>li{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;padding:.375rem 0;border-bottom:1px solid var(--vonal)}.np-kifiz-lista .button{width:auto;min-height:2.25rem;padding:.25rem .75rem}.np-kifiz-urlap{display:grid;gap:.75rem}.np-kifiz-urlap .button{width:auto;justify-self:start}.np-fej-kifiz strong{white-space:normal;color:#2f6b2f}.np-kifizetes .facts dd{white-space:nowrap}.np-kifiz-urlap .pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr));gap:.75rem}.np-kifiz-urlap input{min-width:0;width:100%;box-sizing:border-box}.np-kifiz-lista>li{flex-wrap:nowrap}";
/** Üzenetek: csapat, témacsoportok, privát üzenetek (oldal, menüpont, olvasatlan-jelzés). */
var FRONT_PATCHES_CHAT = [["h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`}),", "h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`},{id:`uzenetek`,label:`Üzenetek`}),"], ["h===`kezdolap`&&W(NpKezdo,{admin:p}),", "h===`kezdolap`&&W(NpKezdo,{admin:p}),h===`uzenetek`&&W(NpUzenetek,{room:a}),"], ["W(NpCsereJelzo,{page:h}),", "W(NpCsereJelzo,{page:h}),W(NpUzenetJelzo,{page:h,sub:a}),"], ["és ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál.", "ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál, és ha új üzeneted jön."], ["W(NpErtesites,{}),", "W(NpProfilkep,{}),W(NpErtesites,{}),"], ["var Wn=document.querySelector(`#app`);", "var NpAvatarok=null,NpAvP=null,NpAvFigyelok=new Set;\nfunction NpAvBetolt(friss){if(friss||!NpAvP)NpAvP=H(`/avatars`).then(x=>{NpAvatarok=x;NpAvFigyelok.forEach(f=>f(x));return x},()=>{NpAvP=null;return NpAvatarok??{}});return NpAvP}\nfunction NpAvBeallit(x){NpAvatarok=x;NpAvP=Promise.resolve(x);NpAvFigyelok.forEach(f=>f(x))}\nfunction NpAvHook(){let[m,sm]=F(NpAvatarok);I(()=>{NpAvFigyelok.add(sm);NpAvBetolt();return()=>NpAvFigyelok.delete(sm)},[]);return m}\nasync function NpAvKicsi(f){let b=await createImageBitmap(f,{imageOrientation:`from-image`}),o=Math.min(b.width,b.height),m=Math.min(512,o),c=document.createElement(`canvas`);c.width=c.height=m;let x=c.getContext(`2d`);x.fillStyle=`#fff`;x.fillRect(0,0,m,m);x.drawImage(b,(b.width-o)/2,(b.height-o)/2,o,o,0,0,m,m);b.close?.();let r=await new Promise(r=>c.toBlob(r,`image/jpeg`,.88));if(!r)throw Error(`Ezt a képet nem sikerült feldolgozni. Próbálj egy másikat.`);return r}\nfunction NpProfilkep(){let av=NpAvHook(),[me,sme]=F(null),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),fi=ye(null);I(()=>{H(`/me`).then(sme,()=>void 0)},[]);if(!me)return null;let kep=av&&av[me.id],\nfeltolt=f=>run(async()=>{sok(``);let bl=await NpAvKicsi(f),r;try{r=await fetch(`/api/avatars`,{method:`POST`,headers:{\"Content-Type\":`image/jpeg`},body:bl})}catch{throw Error(`Nincs kapcsolat. Ellenőrizd az internetet, és próbáld újra.`)}let d=await r.json().catch(()=>null);if(!r.ok)throw Error(d&&typeof d.error==`string`?d.error:`Nem sikerült feltölteni. Próbáld újra.`);NpAvBeallit(d);sok(`Kész, ez lett a profilképed.`);fi.current&&(fi.current.value=``)});\nreturn W(`section`,{class:`np-profilkep`,children:[W(`h2`,{children:`Profilkép`}),W(`div`,{class:`np-profilkep-sor`,children:[W(NpKep,{kind:`dm`,name:me.name,id:me.id,user:me.id,big:!0}),W(`div`,{class:`np-profilkep-gombok`,children:[W(`p`,{class:`hint`,children:`Ezt látják a kollégák az Üzeneteknél a neved mellett.`}),W(`input`,{ref:fi,type:`file`,accept:`image/*`,hidden:!0,onChange:x=>{let f=x.currentTarget.files?.[0];f&&feltolt(f)}}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button primary`,disabled:b,onClick:()=>fi.current?.click(),children:b?`Feltöltés…`:kep?`Másik kép`:`Kép kiválasztása`}),kep&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>run(async()=>{sok(``);NpAvBeallit(await H(`/avatars/delete`,{method:`POST`}));sok(`Levettem a profilképet.`)}),children:`Kép törlése`})]})]})]}),W(K,{text:er}),W(K,{text:ok,kind:`ok`})]})}\nvar NpChatNapF=new Intl.DateTimeFormat(`sv-SE`,{timeZone:`Europe/Budapest`});\nvar NpChatOraF=new Intl.DateTimeFormat(`hu-HU`,{hour:`2-digit`,minute:`2-digit`,timeZone:`Europe/Budapest`});\nvar NpChatNapNev=new Intl.DateTimeFormat(`hu-HU`,{month:`long`,day:`numeric`,weekday:`long`,timeZone:`Europe/Budapest`});\nvar NpChatRovidNap=new Intl.DateTimeFormat(`hu-HU`,{month:`short`,day:`numeric`,timeZone:`Europe/Budapest`});\nfunction NpChatNap(ts){return NpChatNapF.format(new Date(ts))}\nfunction NpChatTegnap(){let d=new Date();d.setDate(d.getDate()-1);return NpChatNapF.format(d)}\nfunction NpChatMikor(ts){let n=NpChatNap(ts);return n===R()?NpChatOraF.format(new Date(ts)):n===NpChatTegnap()?`tegnap`:NpChatRovidNap.format(new Date(ts))}\nfunction NpChatNapCim(ts){let n=NpChatNap(ts);return n===R()?`Ma`:n===NpChatTegnap()?`Tegnap`:NpChatNapNev.format(new Date(ts))}\nfunction NpMonogram(n){let p=(n||`?`).split(/\\s+/).filter(Boolean);return(p.length>1?p[0][0]+p[1][0]:(p[0]||`?`).slice(0,2)).toUpperCase()}\nfunction NpSzin(id){let h=0;for(let c of String(id))h=(h*31+c.charCodeAt(0))>>>0;return h%6}\nfunction NpKep(e){let{kind:k,name:n,id:id,small:s,user:u,big:bg}=e,av=NpAvHook(),img=u&&av&&av[u];return W(`span`,{class:`np-chat-kep np-chat-kep-${k}${k===`dm`?` np-szin-${NpSzin(u??id)}`:``}${s?` np-chat-kep-kicsi`:``}${bg?` np-chat-kep-nagy`:``}${img?` np-chat-kep-foto`:``}`,\"aria-hidden\":`true`,children:img?W(`img`,{src:`/api/avatars/${u}/${img}`,alt:``,loading:`lazy`}):k===`dm`?NpMonogram(n):null})}\nfunction NpChatJel(n){try{let h=document.documentElement;h.classList.toggle(`np-van-uzenet`,n>0);h.style.setProperty(`--np-uzenet`,`\"${n>99?`99+`:n}\"`)}catch{}}\nfunction NpUzenetJelzo(e){I(()=>{let ok=!0,f=()=>{document.hidden||H(`/chat/unread`).then(x=>{ok&&NpChatJel(x.count)},()=>void 0)};f();let t=setInterval(f,3e4);addEventListener(`visibilitychange`,f);return()=>{ok=!1;clearInterval(t);removeEventListener(`visibilitychange`,f)}},[e.page,e.sub]);return null}\nfunction NpUzenetek(e){let r=e.room;if(r===`uj`)return W(NpUjCsoport,{});if(r===`privat`)return W(NpPrivatValaszt,{});if(r)return W(NpBeszelgetes,{id:r},r);return W(NpUzenetLista,{})}\nfunction NpChatFej(e){return W(`div`,{class:`np-chat-oldalfej`,children:[W(`a`,{class:`np-vissza`,href:`#/uzenetek`,\"aria-label\":`Vissza az üzenetekhez`,children:``}),W(`h1`,{children:e.title})]})}\nfunction NpUzenetLista(){let{data:t,setData:sd,error:er}=$(`/chat`);I(()=>{let f=()=>{document.hidden||H(`/chat`).then(sd,()=>void 0)},x=setInterval(f,15e3);return()=>clearInterval(x)},[]);I(()=>{t&&NpChatJel(t.unread)},[t]);if(!t)return er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`});\nreturn W(y,{children:[W(`div`,{class:`np-chat-cim`,children:[W(`h1`,{children:`Üzenetek`}),t.unread>0&&W(`span`,{class:`np-chat-cim-uj`,children:`${t.unread} olvasatlan`})]}),\nW(`div`,{class:`np-chat-gyors`,children:[W(`a`,{class:`np-chat-gyors-gomb np-gy-csoport`,href:`#/uzenetek/uj`,children:[W(`span`,{class:`np-gy-ikon`,\"aria-hidden\":`true`}),W(`span`,{children:[W(`strong`,{children:`Új csoport`}),W(`small`,{children:`Több embernek`})]})]}),W(`a`,{class:`np-chat-gyors-gomb np-gy-privat`,href:`#/uzenetek/privat`,children:[W(`span`,{class:`np-gy-ikon`,\"aria-hidden\":`true`}),W(`span`,{children:[W(`strong`,{children:`Privát üzenet`}),W(`small`,{children:`Kettesben`})]})]})]}),\nW(`ul`,{class:`np-chat-lista`,children:t.rooms.map(r=>W(`li`,{children:W(`a`,{href:`#/uzenetek/${r.id}`,class:`np-chat-sor${r.unread>0?` np-chat-sor-uj`:``}`,children:[W(NpKep,{kind:r.kind,name:r.name,id:r.id,user:r.otherId}),W(`span`,{class:`np-chat-sor-szoveg`,children:[W(`span`,{class:`np-chat-nev`,children:[r.name,r.muted&&W(`span`,{class:`np-chat-nema`,title:`Némítva`,\"aria-label\":`némítva`})]}),W(`span`,{class:`np-chat-elonezet`,children:r.last?`${r.last.mine?`Te`:r.last.name}: ${r.last.text}`:r.kind===`team`?`Az egész csapat közös beszélgetése`:`Még nincs üzenet`})]}),W(`span`,{class:`np-chat-jobb`,children:[r.last&&W(`span`,{class:`np-chat-ido`,children:NpChatMikor(r.last.at)}),r.unread>0?W(`span`,{class:`np-chat-szam`,children:r.unread}):r.kind!==`dm`?W(`span`,{class:`np-chat-fo`,children:`${r.members} fő`}):null]})]})},r.id))})]})}\nfunction NpPrivatValaszt(){let{data:t,error:er}=$(`/chat`),[k,sk]=F(``),{busy:b,error:e2,run:run}=q();if(!t)return er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`});let dm=id=>void run(async()=>{let x=await H(`/chat/dm`,{method:`POST`,body:{userId:id}});location.hash=`#/uzenetek/${x.id}`}),l=t.people.filter(p=>p.name.toLowerCase().includes(k.trim().toLowerCase()));\nreturn W(y,{children:[W(NpChatFej,{title:`Privát üzenet`}),W(`p`,{class:`hint`,children:`Kinek írsz? Amit egymásnak írtok, azt csak ti ketten látjátok.`}),t.people.length>6&&W(`input`,{type:`search`,class:`np-chat-kereso`,placeholder:`Keresés név szerint`,value:k,onInput:x=>sk(x.currentTarget.value)}),W(K,{text:e2}),t.people.length===0?W(`p`,{class:`hint`,children:`Még nincs más a csapatban.`}):W(`ul`,{class:`np-chat-lista`,children:l.map(p=>W(`li`,{children:W(`button`,{type:`button`,class:`np-chat-sor`,disabled:b,onClick:()=>dm(p.id),children:[W(NpKep,{kind:`dm`,name:p.name,id:p.id,user:p.id}),W(`span`,{class:`np-chat-sor-szoveg`,children:W(`span`,{class:`np-chat-nev`,children:p.name})}),W(`span`,{class:`np-chat-nyil`,\"aria-hidden\":`true`})]})},p.id))})]})}\nfunction NpTagok(e){let{people:pp,value:v,onValue:set,me:me}=e,l=pp.filter(p=>p.id!==me);return W(`fieldset`,{class:`np-chat-tag-mezo`,children:[W(`legend`,{children:`Kik legyenek benne?`}),W(`div`,{class:`np-chat-tag-gombok`,children:[W(`button`,{type:`button`,class:`np-link`,onClick:()=>set(l.map(p=>p.id)),children:`Mindenki`}),W(`button`,{type:`button`,class:`np-link`,onClick:()=>set([]),children:`Senki`})]}),W(`div`,{class:`np-chat-tagok`,children:l.map(p=>W(`label`,{class:v.includes(p.id)?`np-tag-be`:void 0,children:[W(`input`,{type:`checkbox`,checked:v.includes(p.id),onChange:x=>set(x.currentTarget.checked?[...v,p.id]:v.filter(i=>i!==p.id))}),W(NpKep,{kind:`dm`,name:p.name,id:p.id,user:p.id,small:!0}),W(`span`,{children:p.name})]},p.id))})]})}\nfunction NpUjCsoport(){let{data:t,error:er}=$(`/chat`),[n,sn]=F(``),[v,sv]=F([]),{busy:b,error:e2,run:run}=q();if(!t)return er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`});return W(y,{children:[W(NpChatFej,{title:`Új csoport`}),W(`form`,{class:`np-chat-urlap`,onSubmit:x=>{x.preventDefault();run(async()=>{let r=await H(`/chat/groups`,{method:`POST`,body:{name:n,members:v}});location.hash=`#/uzenetek/${r.id}`})},children:[W(J,{label:`A csoport neve`,hint:`pl. Pizzaiolók, Hétvégi csapat, Takarítás`,children:W(`input`,{type:`text`,value:n,maxLength:60,required:!0,onInput:x=>sn(x.currentTarget.value)})}),W(NpTagok,{people:[{id:t.me},...t.people],me:t.me,value:v,onValue:sv}),W(`p`,{class:`hint`,children:`Te is benne leszel. Később is hozzáadhatsz vagy kivehetsz embereket.`}),W(K,{text:e2}),W(`button`,{type:`submit`,class:`button primary`,disabled:b||!n.trim()||v.length===0,children:b?`Létrehozás…`:v.length>0?`Csoport létrehozása (${v.length+1} fő)`:`Csoport létrehozása`})]})]})}\nfunction NpCsoportBeall(e){let{d:d,onData:od}=e,[n,sn]=F(d.room.name),[v,sv]=F(d.room.members.map(m=>m.id)),{busy:b,error:er,run:run}=q(),[ok,sok]=F(``);return W(`form`,{class:`np-chat-urlap`,onSubmit:x=>{x.preventDefault();run(async()=>{sok(``);let r=await H(`/chat/rooms/${d.room.id}/settings`,{method:`POST`,body:{name:n,members:v}});if(r.left){location.hash=`#/uzenetek`;return}od(r);sok(`Elmentve.`)})},children:[W(J,{label:`A csoport neve`,children:W(`input`,{type:`text`,value:n,maxLength:60,required:!0,onInput:x=>sn(x.currentTarget.value)})}),W(NpTagok,{people:d.people,me:null,value:v,onValue:sv}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),W(`button`,{type:`submit`,class:`button primary`,disabled:b,children:`Csoport mentése`})]})}\nfunction NpSzavazas(e){let{m:m,act:act,busy:b,id:id}=e,p=m.poll,[open,so]=F(!1),valaszt=i=>{if(p.closed||b)return;let cur=p.options.map((o,j)=>o.me?j:-1).filter(j=>j>=0),next=p.multi?(cur.includes(i)?cur.filter(j=>j!==i):[...cur,i]):cur.includes(i)?[]:[i];act(`/chat/rooms/${id}/polls/${m.id}/vote`,{choices:next})},max=Math.max(1,...p.options.map(o=>o.count));\nreturn W(`div`,{class:`np-szavazas${p.closed?` np-szavazas-zart`:``}`,children:[W(`div`,{class:`np-szavazas-fej`,children:[W(`span`,{class:`np-szavazas-ikon`,\"aria-hidden\":`true`}),W(`span`,{children:[W(`strong`,{children:p.question}),W(`small`,{children:p.closed?`Lezárt szavazás`:p.multi?`Több választ is jelölhetsz`:`Egy választ jelölhetsz`})]})]}),\nW(`ul`,{children:p.options.map((o,i)=>W(`li`,{children:W(`button`,{type:`button`,class:`np-opcio${o.me?` np-opcio-en`:``}${o.count===max&&o.count>0?` np-opcio-vezet`:``}`,disabled:p.closed,\"aria-pressed\":o.me,onClick:()=>valaszt(i),children:[W(`span`,{class:`np-opcio-sav`,style:`width:${p.voters?Math.round(o.count/p.voters*100):0}%`}),W(`span`,{class:`np-opcio-jel`,\"aria-hidden\":`true`}),W(`span`,{class:`np-opcio-szoveg`,children:o.label}),W(`span`,{class:`np-opcio-szam`,children:o.count})]})},i))}),\nW(`div`,{class:`np-szavazas-lab`,children:[W(`button`,{type:`button`,class:`np-link`,onClick:()=>so(!open),children:p.voters===0?`Még senki nem szavazott`:`${p.voters} fő szavazott${open?``:` · ki mit?`}`}),m.canClose&&!p.closed&&W(`button`,{type:`button`,class:`np-link`,disabled:b,onClick:()=>act(`/chat/rooms/${id}/polls/${m.id}/close`),children:`Lezárom`})]}),open&&p.voters>0&&W(`ul`,{class:`np-szavazok`,children:p.options.filter(o=>o.count>0).map((o,i)=>W(`li`,{children:[W(`strong`,{children:`${o.label}: `}),o.names.join(`, `)]},i))})]})}\nfunction NpSzavazasUrlap(e){let{id:id,onDone:done,onCancel:cancel}=e,[k,sk]=F(``),[o,so]=F([``,``]),[mu,smu]=F(!1),{busy:b,error:er,run:run}=q();return W(`form`,{class:`np-chat-urlap np-szav-urlap`,onSubmit:x=>{x.preventDefault();run(async()=>{done(await H(`/chat/rooms/${id}/polls`,{method:`POST`,body:{question:k,options:o.filter(v=>v.trim()),multi:mu}}))})},children:[W(`h2`,{children:`Új szavazás`}),W(J,{label:`Kérdés`,children:W(`input`,{type:`text`,value:k,maxLength:200,required:!0,placeholder:`pl. Mikor legyen a karácsonyi vacsora?`,onInput:x=>sk(x.currentTarget.value)})}),W(`fieldset`,{class:`np-szav-valaszok`,children:[W(`legend`,{children:`Válaszok`}),o.map((v,i)=>W(`div`,{class:`np-szav-sor`,children:[W(`input`,{type:`text`,value:v,maxLength:100,placeholder:`${i+1}. válasz`,\"aria-label\":`${i+1}. válasz`,onInput:x=>so(o.with(i,x.currentTarget.value))}),o.length>2&&W(`button`,{type:`button`,class:`np-szav-torol`,\"aria-label\":`Válasz törlése`,onClick:()=>so(o.filter((_,j)=>j!==i)),children:`×`})]},i)),o.length<10&&W(`button`,{type:`button`,class:`np-link`,onClick:()=>so([...o,``]),children:`+ Újabb válasz`})]}),W(`label`,{class:`np-chat-kapcsolo`,children:[W(`input`,{type:`checkbox`,checked:mu,onChange:x=>smu(x.currentTarget.checked)}),W(`span`,{children:`Több választ is lehessen jelölni`})]}),W(K,{text:er}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`submit`,class:`button primary`,disabled:b||!k.trim()||o.filter(v=>v.trim()).length<2,children:b?`Küldés…`:`Szavazás indítása`}),W(`button`,{type:`button`,class:`button quiet`,onClick:cancel,children:`Mégse`})]})]})}\nasync function NpChatKepKuld(id,f,caption){let b=await NpPizzaKicsi(f);if(b.size>10485760)throw Error(`A kép túl nagy, legfeljebb 10 MB lehet.`);let r;try{r=await fetch(`/api/chat/rooms/${id}/images?caption=${encodeURIComponent(caption)}`,{method:`POST`,headers:{\"Content-Type\":b.type||`application/octet-stream`},body:b})}catch{throw Error(`Nincs kapcsolat. Ellenőrizd az internetet, és próbáld újra.`)}let d=await r.json().catch(()=>null);if(!r.ok)throw Error(d&&typeof d.error==`string`?d.error:`A képet nem sikerült elküldeni. Próbáld újra.`);return d}\nfunction NpBeszelgetes({id:id}){let[d,sd]=F(null),[er,ser]=F(``),[sz,ssz]=F(``),[sel,ssel]=F(null),[beall,sbeall]=F(!1),[menu,smenu]=F(!1),[szav,sszav]=F(!1),[kep,skep]=F(null),[nagy,snagy]=F(null),[ku,sku]=F(``),{busy:b,error:e2,run:run}=q(),lent=ye(!0),db=ye(0),ta=ye(null),fi=ye(null),\nhoz=()=>H(`/chat/rooms/${id}`).then(x=>{sd(x);ser(``)},x=>ser(U(x)));\nI(()=>{hoz();let f=()=>{document.hidden||hoz()},t=setInterval(f,5e3);addEventListener(`visibilitychange`,f);return()=>{clearInterval(t);removeEventListener(`visibilitychange`,f)}},[id]);\nI(()=>{if(!d)return;let n=d.messages.length?d.messages.at(-1).id:0;if(n!==db.current&&(lent.current||db.current===0||d.messages.at(-1)?.mine))requestAnimationFrame(()=>scrollTo(0,document.documentElement.scrollHeight));db.current=n;H(`/chat/unread`).then(x=>NpChatJel(x.count),()=>void 0)},[d]);\nI(()=>{let f=()=>{lent.current=innerHeight+scrollY>=document.documentElement.scrollHeight-160};addEventListener(`scroll`,f,{passive:!0});return()=>removeEventListener(`scroll`,f)},[]);\nI(()=>{sku(``);if(!kep)return;let ok=!0,fr=new FileReader;fr.onload=()=>{ok&&sku(String(fr.result))};fr.readAsDataURL(kep);return()=>{ok=!1}},[kep]);\nif(!d)return W(y,{children:[W(NpChatFej,{title:`Üzenetek`}),er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`})]});\nlet{room:r}=d,uresit=()=>{ssz(``);ta.current&&(ta.current.style.height=``)},\nkuld=()=>{let s=sz.trim();if(b)return;if(kep){run(async()=>{lent.current=!0;sd(await NpChatKepKuld(id,kep,s));skep(null);fi.current&&(fi.current.value=``);uresit()});return}if(!s)return;run(async()=>{lent.current=!0;sd(await H(`/chat/rooms/${id}/messages`,{method:`POST`,body:{text:s}}));uresit()})},\nact=(path,body,next)=>void run(async()=>{let x=await H(path,{method:`POST`,body:body??{}});if(x.left){location.hash=`#/uzenetek`;return}sd(x);next&&next()}),\nalcim=r.kind===`team`?`Az egész csapat · ${r.members.length} fő`:r.kind===`dm`?`Privát beszélgetés`:r.members.map(m=>m.id===d.me?`te`:m.name.split(` `).at(-1)).join(`, `),\nsorok=[],elozo=null;\nd.messages.forEach((m,i)=>{let nap=NpChatNap(m.at);if(nap!==elozo){sorok.push(W(`li`,{class:`np-chat-nap`,children:W(`span`,{children:NpChatNapCim(m.at)})},`n${nap}`));elozo=nap}let p=d.messages[i-1],nx=d.messages[i+1],folyt=p&&p.userId===m.userId&&NpChatNap(p.at)===nap&&m.at-p.at<3e5,utolso=!(nx&&nx.userId===m.userId&&NpChatNap(nx.at)===nap&&nx.at-m.at<3e5),mutat=!m.mine&&r.kind!==`dm`;\nlet tartalom=m.deleted?W(`div`,{class:`np-buborek np-buborek-torolt`,children:`Ezt az üzenetet törölték.`}):m.kind===`poll`&&m.poll?W(NpSzavazas,{m:m,act:act,busy:b,id:id}):W(`div`,{class:`np-buborek${m.kind===`image`?` np-buborek-kep`:``}`,role:m.canDelete?`button`:void 0,tabIndex:m.canDelete?0:void 0,onClick:m.canDelete?()=>ssel(sel===m.id?null:m.id):void 0,children:[m.image&&W(`img`,{src:`/api/chat/images/${m.image}`,alt:m.text||`Fénykép`,loading:`lazy`,onClick:x=>{x.stopPropagation();snagy(m)},onLoad:()=>{lent.current&&scrollTo(0,document.documentElement.scrollHeight)}}),m.text&&W(`span`,{class:`np-buborek-szoveg`,children:m.text}),W(`span`,{class:`np-uzenet-ido`,children:NpChatOraF.format(new Date(m.at))})]});\nsorok.push(W(`li`,{class:`np-uzenet${m.mine?` np-uzenet-sajat`:``}${folyt?` np-uzenet-folyt`:``}${utolso?` np-uzenet-utolso`:``}${mutat?` np-uzenet-masok`:``}`,children:[mutat&&(utolso?W(NpKep,{kind:`dm`,name:m.name,id:m.userId,user:m.userId,small:!0}):W(`span`,{class:`np-chat-kep-hely`})),W(`div`,{class:`np-uzenet-test`,children:[mutat&&!folyt&&W(`span`,{class:`np-uzenet-nev np-szin-szoveg-${NpSzin(m.userId)}`,children:m.name}),tartalom,(sel===m.id||m.kind===`poll`&&sel===m.id)&&m.canDelete&&W(`div`,{class:`np-uzenet-muvelet`,children:[W(`button`,{type:`button`,class:`np-link np-link-piros`,disabled:b,onClick:()=>act(`/chat/rooms/${id}/messages/${m.id}/delete`,{},()=>ssel(null)),children:`Üzenet törlése`}),W(`button`,{type:`button`,class:`np-link`,onClick:()=>ssel(null),children:`Mégse`})]}),m.kind===`poll`&&m.canDelete&&sel!==m.id&&!m.deleted&&W(`button`,{type:`button`,class:`np-link np-szav-torles`,onClick:()=>ssel(m.id),children:`Törlés…`})]})]},m.id))});\nreturn W(y,{children:[W(`div`,{class:`np-chat-sav`,children:[W(`a`,{class:`np-vissza`,href:`#/uzenetek`,\"aria-label\":`Vissza az üzenetekhez`}),W(`button`,{type:`button`,class:`np-chat-sav-cim`,\"aria-expanded\":beall,onClick:()=>{beall||scrollTo(0,0);sbeall(!beall)},children:[W(NpKep,{kind:r.kind,name:r.name,id:r.id,user:r.otherId}),W(`span`,{children:[W(`strong`,{children:r.name}),W(`small`,{children:alcim})]})]}),W(`button`,{type:`button`,class:`np-chat-info${beall?` np-chat-info-be`:``}`,\"aria-label\":`Beállítások`,\"aria-expanded\":beall,onClick:()=>{beall||scrollTo(0,0);sbeall(!beall)}})]}),\nbeall&&W(`section`,{class:`np-chat-beall`,children:[W(`label`,{class:`np-chat-kapcsolo`,children:[W(`input`,{type:`checkbox`,checked:!r.muted,disabled:b,onChange:x=>act(`/chat/rooms/${id}/mute`,{muted:!x.currentTarget.checked})}),W(`span`,{children:`Értesítést kérek a telefonomra az új üzenetekről`})]}),r.kind===`team`&&W(`p`,{class:`hint`,children:`Ebben a beszélgetésben mindenki benne van, aki a csapatban dolgozik.`}),r.kind===`dm`&&W(`p`,{class:`hint`,children:`Amit itt írtok, azt csak ti ketten látjátok.`}),r.kind===`group`&&!r.canManage&&W(y,{children:[W(`p`,{class:`hint`,children:`Tagok: ${r.members.map(m=>m.name).join(`, `)}`}),W(`p`,{class:`hint`,children:`A csoportot ${r.createdBy??`a létrehozója`} hozta létre. Ő vagy a tulajdonos tud tagokat hozzáadni vagy kivenni.`})]}),r.canManage&&d.people&&W(NpCsoportBeall,{d:d,onData:sd},r.members.map(m=>m.id).join()+r.name),(r.canLeave||r.canManage)&&W(`div`,{class:`swap-buttons`,children:[r.canLeave&&W(Y,{label:`Kilépek a csoportból`,ask:!0,disabled:b,title:`Kilépsz a csoportból?`,text:`Nem látod többé az üzeneteit, és nem kapsz róla értesítést. Visszatenni a csoport létrehozója tud.`,onConfirm:()=>act(`/chat/rooms/${id}/leave`)}),r.canManage&&W(Y,{label:`Csoport törlése`,ask:!0,disabled:b,title:`Törlöd a csoportot?`,text:`A csoport és minden üzenete, képe és szavazása végleg törlődik, mindenkinél.`,onConfirm:()=>act(`/chat/rooms/${id}/delete`)})]})]}),\nW(K,{text:er}),d.messages.length===0?W(`div`,{class:`np-chat-ures`,children:[W(NpKep,{kind:r.kind,name:r.name,id:r.id,user:r.otherId}),W(`p`,{children:r.kind===`dm`?`Még nem írtatok egymásnak. Írd meg az első üzenetet!`:`Még nincs üzenet. Írd meg az elsőt, küldj egy képet, vagy indíts szavazást!`})]}):W(`ul`,{class:`np-uzenetek`,children:sorok}),\nszav&&W(NpSzavazasUrlap,{id:id,onDone:x=>{lent.current=!0;sd(x);sszav(!1)},onCancel:()=>sszav(!1)}),\n!szav&&W(`form`,{class:`np-chat-iro`,onSubmit:x=>{x.preventDefault();kuld()},children:[W(K,{text:e2}),kep&&W(`div`,{class:`np-kep-elonezet`,children:[ku&&W(`img`,{src:ku,alt:``}),W(`span`,{children:`A kép mellé írhatsz szöveget is.`}),W(`button`,{type:`button`,class:`np-szav-torol`,\"aria-label\":`Kép eltávolítása`,onClick:()=>{skep(null);fi.current&&(fi.current.value=``)},children:`×`})]}),menu&&W(`div`,{class:`np-plusz-menu`,children:[W(`button`,{type:`button`,class:`np-plusz-elem np-pe-kep`,onClick:()=>{smenu(!1);fi.current?.click()},children:[W(`span`,{\"aria-hidden\":`true`}),`Fénykép`]}),W(`button`,{type:`button`,class:`np-plusz-elem np-pe-szav`,onClick:()=>{smenu(!1);sszav(!0)},children:[W(`span`,{\"aria-hidden\":`true`}),`Szavazás`]})]}),W(`input`,{ref:fi,type:`file`,accept:`image/*`,hidden:!0,onChange:x=>{let f=x.currentTarget.files?.[0];f&&skep(f)}}),\nW(`div`,{class:`np-chat-iro-sor`,children:[W(`button`,{type:`button`,class:`np-plusz${menu?` np-plusz-nyitva`:``}`,\"aria-label\":`Kép vagy szavazás`,\"aria-expanded\":menu,onClick:()=>smenu(!menu)}),W(`textarea`,{ref:ta,rows:1,value:sz,maxLength:2e3,placeholder:kep?`Szöveg a képhez (nem kötelező)`:`Üzenet…`,\"aria-label\":`Üzenet`,onInput:x=>{let el=x.currentTarget;ssz(el.value);el.style.height=``;el.style.height=`${Math.min(el.scrollHeight,160)}px`},onKeyDown:x=>{x.key===`Enter`&&!x.shiftKey&&!x.isComposing&&matchMedia(`(hover: hover) and (pointer: fine)`).matches&&(x.preventDefault(),kuld())}}),W(`button`,{type:`submit`,class:`np-kuld`,disabled:b||!sz.trim()&&!kep,\"aria-label\":`Küldés`})]})]}),\nnagy&&W(`div`,{class:`np-nagykep`,role:`dialog`,\"aria-label\":`Fénykép`,onClick:()=>snagy(null),children:[W(`img`,{src:`/api/chat/images/${nagy.image}`,alt:nagy.text||`Fénykép`}),W(`p`,{children:[W(`strong`,{children:nagy.name}),` · ${NpChatMikor(nagy.at)}`,nagy.text?` · ${nagy.text}`:``]}),W(`button`,{type:`button`,class:`np-nagykep-bezar`,\"aria-label\":`Bezárás`,children:`×`})]})]})}\nvar Wn=document.querySelector(`#app`);"]];
var CSS_CHAT = "[href=\"#/uzenetek\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z'/><path d='M8 8.5h8M8 12h5'/></svg>\")}\n.np-van-uzenet .shell header nav [href=\"#/uzenetek\"]:after{content:var(--np-uzenet);color:#fff;background:var(--paradicsom);border-radius:999px;padding:0 .35rem;min-width:1.1rem;font-size:.6875rem;font-weight:700;line-height:1.45;text-align:center}\n@media (width<48rem){.np-van-uzenet .shell header nav>[href=\"#/uzenetek\"]:after{position:absolute;top:.125rem;left:calc(50% + .375rem)}}\n.np-ik:before,.np-vissza:before,.np-chat-info:before,.np-plusz:before,.np-kuld:before,.np-gy-ikon:before,.np-plusz-elem span:before,.np-szavazas-ikon:before,.np-chat-nyil:before,.np-chat-nema:before{content:\"\";display:block;width:100%;height:100%;background:currentColor;-webkit-mask:var(--ik) center/contain no-repeat;mask:var(--ik) center/contain no-repeat}\n.np-vissza{--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><path d='M15 5l-7 7 7 7'/></svg>\");display:flex;width:2.5rem;height:2.5rem;padding:.5rem;flex:none;border-radius:50%;color:var(--melyzold)}\n.np-vissza:hover{background:var(--halvany,#e6efe0)}\n.np-chat-oldalfej{display:flex;align-items:center;gap:.25rem;margin-left:-.5rem}\n.np-chat-oldalfej h1{margin:0}\n.np-chat-cim{display:flex;align-items:baseline;justify-content:space-between;gap:.5rem}\n.np-chat-cim h1{margin:0}\n.np-chat-cim-uj{font-size:.875rem;font-weight:700;color:var(--paradicsom)}\n.np-chat-gyors{display:grid;grid-template-columns:1fr 1fr;gap:.625rem}\n.np-chat-gyors-gomb{display:flex;align-items:center;gap:.625rem;padding:.75rem;border-radius:16px;background:var(--halvany,#e6efe0);color:var(--tinta);text-decoration:none;min-width:0}\n.np-chat-gyors-gomb:hover{background:#dbe8d3}\n.np-chat-gyors-gomb strong,.np-chat-gyors-gomb small{display:block;line-height:1.25}\n.np-chat-gyors-gomb small{color:var(--szurke);font-size:.8125rem}\n.np-gy-ikon{width:2.5rem;height:2.5rem;padding:.55rem;border-radius:50%;background:var(--melyzold);color:#fff;flex:none}\n.np-gy-csoport .np-gy-ikon{--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><circle cx='9' cy='8' r='3.2'/><path d='M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M19 8v6M16 11h6'/></svg>\")}\n.np-gy-privat .np-gy-ikon{background:#c76b2a;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><circle cx='12' cy='8' r='3.5'/><path d='M5 20c0-3.9 3.1-7 7-7s7 3.1 7 7'/></svg>\")}\n.np-chat-lista{list-style:none;margin:0;padding:0;display:grid;gap:.125rem}\n.np-chat-sor{display:grid;grid-template-columns:3rem 1fr auto;gap:.75rem;align-items:center;width:100%;padding:.625rem .5rem;border:0;border-radius:14px;background:none;color:var(--tinta);font:inherit;text-align:left;text-decoration:none;cursor:pointer}\n.np-chat-sor:hover{background:#f3f7f0}\n.np-chat-sor-szoveg{display:grid;min-width:0}\n.np-chat-nev{font-weight:600;font-size:1.0625rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:flex;align-items:center;gap:.375rem}\n.np-chat-nema{display:inline-block;width:.95rem;height:.95rem;color:var(--szurke);flex:none;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><path d='M6 16V11a6 6 0 0 1 9.5-4.9M18 11v5l2 2H7M10 21h4M3 3l18 18'/></svg>\")}\n.np-chat-elonezet{color:var(--szurke);font-size:.9375rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.np-chat-sor-uj .np-chat-nev,.np-chat-sor-uj .np-chat-elonezet{font-weight:700;color:var(--tinta)}\n.np-chat-jobb{display:grid;justify-items:end;gap:.3rem;align-self:start;padding-top:.25rem}\n.np-chat-ido{font-size:.8125rem;color:var(--szurke)}\n.np-chat-sor-uj .np-chat-ido{color:var(--paradicsom);font-weight:700}\n.np-chat-fo{font-size:.75rem;color:var(--szurke)}\n.np-chat-szam{min-width:1.375rem;padding:0 .4rem;border-radius:999px;background:var(--paradicsom);color:#fff;font-size:.75rem;font-weight:700;line-height:1.375rem;text-align:center}\n.np-chat-nyil{width:1.25rem;height:1.25rem;color:var(--szurke);--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><path d='M9 5l7 7-7 7'/></svg>\")}\n.np-chat-kereso{width:100%}\n.np-chat-kep{width:3rem;height:3rem;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:1.0625rem;letter-spacing:.02em;color:#fff;background:var(--zold);flex:none;padding:.75rem}\n.np-chat-kep-kicsi{width:2rem;height:2rem;font-size:.75rem;padding:.4rem}\n.np-chat-kep-team{background:var(--melyzold);--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='9' cy='8' r='3.2'/><path d='M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6'/><circle cx='17' cy='9' r='2.5'/><path d='M16.5 14.2c2.6.2 4.5 2.6 4.5 5.8'/></svg>\")}\n.np-chat-kep-group{background:#4f7f9c;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='12' cy='7.5' r='2.8'/><circle cx='5.5' cy='10' r='2.2'/><circle cx='18.5' cy='10' r='2.2'/><path d='M7 20c0-2.8 2.2-5 5-5s5 2.2 5 5M1.5 19c0-2.3 1.8-4 4-4 .8 0 1.5.2 2.1.6M22.5 19c0-2.3-1.8-4-4-4-.8 0-1.5.2-2.1.6'/></svg>\")}\n.np-chat-kep-team:before,.np-chat-kep-group:before{content:\"\";display:block;width:100%;height:100%;background:currentColor;-webkit-mask:var(--ik) center/contain no-repeat;mask:var(--ik) center/contain no-repeat}\n.np-szin-0{background:#3f6230}.np-szin-1{background:#c76b2a}.np-szin-2{background:#4f7f9c}.np-szin-3{background:#8a5a9e}.np-szin-4{background:#b0453a}.np-szin-5{background:#2f8a7a}\n.np-szin-szoveg-0{color:#3f6230}.np-szin-szoveg-1{color:#b25d20}.np-szin-szoveg-2{color:#3f6f8c}.np-szin-szoveg-3{color:#7a4a8e}.np-szin-szoveg-4{color:#a03a30}.np-szin-szoveg-5{color:#257566}\n.np-chat-urlap{display:grid;gap:1rem}\n.np-chat-tag-mezo{position:relative}\n.np-chat-tag-gombok{display:flex;gap:1rem;justify-content:flex-end;margin-top:-.25rem}\n.np-chat-tagok{display:grid;grid-template-columns:repeat(auto-fill,minmax(12rem,1fr));gap:.375rem}\n.np-chat-tagok label{display:flex;gap:.625rem;align-items:center;padding:.5rem .625rem;border:1.5px solid var(--vonal);border-radius:12px;cursor:pointer;transition:background-color .15s,border-color .15s}\n.np-chat-tagok label.np-tag-be{border-color:var(--melyzold);background:var(--halvany,#e6efe0)}\n.np-chat-tagok input{width:1.25rem;height:1.25rem;flex:none;accent-color:var(--melyzold)}\n.np-link{background:none;border:0;padding:.25rem 0;color:var(--melyzold);font:inherit;font-weight:600;font-size:.9375rem;cursor:pointer;text-decoration:underline;text-underline-offset:2px}\n.np-link:disabled{opacity:.5;cursor:default}\n.np-link-piros{color:var(--paradicsom)}\n.np-chat-sav{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:.25rem;margin:-1.5rem -1.25rem 0;padding:.5rem .75rem .5rem .5rem;background:#fffffff5;border-bottom:1px solid var(--vonal);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}\n@media (width>=48rem){.np-chat-sav{margin-top:-2.5rem;border-radius:0 0 16px 16px}}\n.np-chat-sav-cim{flex:1;min-width:0;display:flex;align-items:center;gap:.625rem;padding:.25rem;border:0;border-radius:12px;background:none;font:inherit;color:var(--tinta);text-align:left;cursor:pointer}\n.np-chat-sav-cim .np-chat-kep{width:2.5rem;height:2.5rem;font-size:.9375rem;padding:.6rem}\n.np-chat-sav-cim>span:last-child{display:grid;min-width:0}\n.np-chat-sav-cim strong{font-size:1.0625rem;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.np-chat-sav-cim small{color:var(--szurke);font-size:.8125rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.np-chat-info{width:2.5rem;height:2.5rem;padding:.55rem;border:0;border-radius:50%;background:none;color:var(--melyzold);cursor:pointer;flex:none;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round'><circle cx='12' cy='12' r='9'/><path d='M12 11v5.5M12 7.5v.5'/></svg>\")}\n.np-chat-info:hover,.np-chat-info-be{background:var(--halvany,#e6efe0)}\n.np-chat-beall{padding:1rem;border-radius:16px;background:#f3f7f0;gap:1rem}\n.np-chat-beall p{margin:0}\n.np-chat-beall .button{width:auto}\n.np-chat-kapcsolo{display:flex;gap:.625rem;align-items:center;cursor:pointer;font-weight:500}\n.np-chat-kapcsolo input{width:1.25rem;height:1.25rem;flex:none;accent-color:var(--melyzold)}\n.np-chat-ures{display:grid;justify-items:center;gap:.75rem;padding:3rem 1rem;text-align:center;color:var(--szurke)}\n.np-chat-ures .np-chat-kep{width:4rem;height:4rem;padding:1rem;font-size:1.25rem}\n.np-chat-ures p{margin:0;max-width:20rem}\n.np-uzenetek{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.125rem}\n.np-chat-nap{align-self:center;margin:.875rem 0 .5rem;font-size:.75rem;color:var(--szurke);font-weight:700;text-transform:uppercase;letter-spacing:.04em}\n.np-chat-nap span{background:#f0f3ee;border-radius:999px;padding:.25rem .75rem}\n.np-uzenet{display:flex;align-items:flex-end;gap:.5rem;max-width:85%;margin-top:.625rem}\n.np-uzenet-folyt{margin-top:.125rem}\n.np-uzenet-sajat{align-self:flex-end}\n.np-uzenet-test{display:flex;flex-direction:column;align-items:flex-start;min-width:0}\n.np-uzenet-sajat .np-uzenet-test{align-items:flex-end}\n.np-chat-kep-hely{width:2rem;flex:none}\n.np-uzenet-masok .np-chat-kep{margin-bottom:.125rem}\n.np-uzenet-nev{font-size:.8125rem;font-weight:700;margin:0 0 .1875rem .875rem}\n.np-buborek{position:relative;background:#eef2eb;border-radius:20px;padding:.5rem .875rem;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.4;max-width:100%}\n.np-uzenet:not(.np-uzenet-sajat).np-uzenet-folyt .np-buborek{border-top-left-radius:6px}\n.np-uzenet:not(.np-uzenet-sajat):not(.np-uzenet-utolso) .np-buborek{border-bottom-left-radius:6px}\n.np-uzenet-sajat.np-uzenet-folyt .np-buborek{border-top-right-radius:6px}\n.np-uzenet-sajat:not(.np-uzenet-utolso) .np-buborek{border-bottom-right-radius:6px}\n.np-buborek[role=button]{cursor:pointer}\n.np-uzenet-sajat .np-buborek{background:var(--melyzold);color:#fff}\n.np-uzenet-ido{float:right;margin:.375rem 0 0 .625rem;font-size:.6875rem;line-height:1;opacity:.6;white-space:nowrap}\n.np-buborek-kep{padding:.25rem;overflow:hidden}\n.np-buborek-kep img{display:block;width:100%;max-width:16rem;max-height:20rem;min-height:6rem;object-fit:cover;border-radius:16px;background:#dfe6da;cursor:zoom-in}\n.np-buborek-kep .np-buborek-szoveg{display:block;padding:.375rem .625rem .125rem}\n.np-buborek-kep .np-uzenet-ido{position:absolute;right:.875rem;bottom:.75rem;margin:0;padding:.2rem .4rem;border-radius:999px;background:#0000008c;color:#fff;opacity:1}\n.np-buborek-kep .np-buborek-szoveg+.np-uzenet-ido{position:static;float:right;background:none;color:inherit;opacity:.6;margin:.25rem .5rem .25rem .625rem;padding:0}\n.np-buborek-torolt{background:none!important;color:var(--szurke)!important;border:1px dashed var(--vonal);font-style:italic}\n.np-uzenet-muvelet{display:flex;gap:1rem;padding:.125rem .5rem}\n.np-szav-torles{font-size:.8125rem;color:var(--szurke);padding:.125rem .5rem;font-weight:500}\n.np-szavazas{width:min(20rem,72vw);padding:.875rem;border-radius:20px;background:#fff;border:1.5px solid var(--vonal);display:grid;gap:.625rem;color:var(--tinta)}\n.np-uzenet-sajat .np-szavazas{border-color:var(--melyzold)}\n.np-szavazas-fej{display:flex;gap:.625rem;align-items:flex-start}\n.np-szavazas-fej strong{display:block;font-size:1.0625rem;line-height:1.3}\n.np-szavazas-fej small{color:var(--szurke);font-size:.8125rem}\n.np-szavazas-ikon{width:2.25rem;height:2.25rem;padding:.5rem;border-radius:10px;background:#fde9c4;color:#a0620a;flex:none;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round'><path d='M5 20V12M12 20V5M19 20v-5'/></svg>\")}\n.np-szavazas ul{list-style:none;margin:0;padding:0;display:grid;gap:.375rem}\n.np-opcio{position:relative;display:flex;align-items:center;gap:.625rem;width:100%;min-height:2.75rem;padding:.375rem .75rem;border:1.5px solid var(--vonal);border-radius:12px;background:#fff;font:inherit;color:var(--tinta);text-align:left;cursor:pointer;overflow:hidden}\n.np-opcio:disabled{cursor:default}\n.np-opcio>span{position:relative}\n.np-opcio-sav{position:absolute!important;inset:0 auto 0 0;background:var(--halvany,#e6efe0);transition:width .3s}\n.np-opcio-en{border-color:var(--melyzold)}\n.np-opcio-en .np-opcio-sav{background:#cfe2c4}\n.np-opcio-jel{width:1.125rem;height:1.125rem;border:2px solid var(--vonal);border-radius:50%;flex:none;background:#fff}\n.np-opcio-en .np-opcio-jel{border-color:var(--melyzold);background:var(--melyzold);box-shadow:inset 0 0 0 2px #fff}\n.np-opcio-szoveg{flex:1;min-width:0;overflow-wrap:anywhere}\n.np-opcio-szam{font-weight:700;font-size:.9375rem}\n.np-opcio-vezet .np-opcio-szoveg{font-weight:700}\n.np-szavazas-zart .np-opcio-jel{display:none}\n.np-szavazas-lab{display:flex;justify-content:space-between;gap:.5rem;font-size:.875rem}\n.np-szavazas-lab .np-link{font-size:.875rem}\n.np-szavazok{font-size:.875rem;color:var(--szurke)}\n.np-szav-urlap{padding:1rem;border-radius:16px;background:#f3f7f0}\n.np-szav-urlap h2{margin:0}\n.np-szav-valaszok{display:grid;gap:.5rem}\n.np-szav-sor{display:flex;gap:.375rem;align-items:center}\n.np-szav-sor input{flex:1}\n.np-szav-torol{width:2.25rem;height:2.25rem;flex:none;border:0;border-radius:50%;background:#fff;color:var(--paradicsom);font-size:1.4rem;line-height:1;cursor:pointer}\n.np-szav-valaszok .np-link{justify-self:start}\n.np-chat-iro{position:sticky;bottom:0;z-index:2;display:grid;gap:.5rem;margin:0 -1.25rem;padding:.625rem .75rem;background:#fffffff5;border-top:1px solid var(--vonal);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}\n@media (width<48rem){.np-chat-iro{bottom:calc(4.375rem + env(safe-area-inset-bottom))}}\n.np-chat-iro-sor{display:flex;gap:.375rem;align-items:flex-end}\n.np-chat-iro textarea{flex:1;min-height:2.75rem;max-height:10rem;resize:none;border-radius:22px;padding:.5rem 1rem;line-height:1.5;font:inherit;background:#f3f7f0}\n.np-plusz,.np-kuld{width:2.75rem;height:2.75rem;flex:none;border:0;border-radius:50%;cursor:pointer;padding:.65rem}\n.np-plusz{background:var(--halvany,#e6efe0);color:var(--melyzold);transition:transform .15s;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round'><path d='M12 5v14M5 12h14'/></svg>\")}\n.np-plusz-nyitva{transform:rotate(45deg)}\n.np-kuld{background:var(--melyzold);color:#fff;padding:.7rem .6rem .7rem .8rem;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='black'><path d='M3.4 20.4 21 12 3.4 3.6l-.1 6.5L15 12 3.3 13.9z'/></svg>\")}\n.np-kuld:disabled{background:var(--vonal);cursor:default}\n.np-plusz-menu{display:flex;gap:.5rem}\n.np-plusz-elem{display:flex;align-items:center;gap:.5rem;padding:.5rem .875rem .5rem .5rem;border:1.5px solid var(--vonal);border-radius:999px;background:#fff;font:inherit;font-weight:600;color:var(--tinta);cursor:pointer}\n.np-plusz-elem span{width:2rem;height:2rem;padding:.4rem;border-radius:50%;color:#fff}\n.np-pe-kep span{background:#4f7f9c;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><rect x='3' y='5' width='18' height='15' rx='3'/><circle cx='9' cy='10.5' r='1.8'/><path d='M21 16l-5-5-9 9'/></svg>\")}\n.np-pe-szav span{background:#c78a1a;--ik:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round'><path d='M5 20V12M12 20V5M19 20v-5'/></svg>\")}\n.np-kep-elonezet{display:flex;align-items:center;gap:.75rem;font-size:.875rem;color:var(--szurke)}\n.np-kep-elonezet img{width:3.5rem;height:3.5rem;object-fit:cover;border-radius:10px}\n.np-kep-elonezet span{flex:1}\n.np-nagykep{position:fixed;inset:0;z-index:50;display:grid;place-items:center;align-content:center;gap:.75rem;padding:1rem;background:#0f160ce8;color:#fff;cursor:zoom-out}\n.np-nagykep img{max-width:100%;max-height:80vh;object-fit:contain;border-radius:8px}\n.np-nagykep p{margin:0;font-size:.9375rem;text-align:center}\n.np-nagykep-bezar{position:absolute;top:max(1rem,env(safe-area-inset-top));right:1rem;width:2.75rem;height:2.75rem;border:0;border-radius:50%;background:#ffffff26;color:#fff;font-size:1.75rem;cursor:pointer}\n.np-chat-kep-foto{padding:0!important;overflow:hidden;background:#dfe6da}\n.np-chat-kep-foto img{width:100%;height:100%;object-fit:cover;display:block}\n.np-chat-kep-nagy{width:5.5rem;height:5.5rem;font-size:1.75rem}\n.np-profilkep-sor{display:flex;gap:1.25rem;align-items:center}\n.np-profilkep-gombok{display:grid;gap:.75rem}\n.np-profilkep-gombok p{margin:0}\n.np-profilkep .button{width:auto}";
/** Teendők az alsó menüben piros számmal, listánként időablakkal. */
var FRONT_PATCHES_TEENDO = [["m=p?[{id:`beosztas`,label:`Beosztás`},{id:`mikor`,label:`Mikor dolgoznál?`},{id:`teendok`,label:`Teendők`},","m=p?[{id:`teendok`,label:`Teendők`},{id:`beosztas`,label:`Beosztás`},{id:`mikor`,label:`Mikor dolgoznál?`},"],["W(NpUzenetJelzo,{page:h,sub:a}),","W(NpUzenetJelzo,{page:h,sub:a}),W(NpTeendoJelzo,{page:h}),"],["var Wn=document.querySelector(`#app`);","function NpTeendoJel(n){try{let h=document.documentElement;h.classList.toggle(`np-van-teendo`,n>0);h.style.setProperty(`--np-teendo`,`\"${n>99?`99+`:n}\"`)}catch{}}\nfunction NpTeendoSzam(d){return d&&d.mine?d.lists.filter(l=>l.phase!==`kesobb`).reduce((s,l)=>s+l.items.filter(i=>!i.done).length,0):0}\nfunction NpTeendoJelzo(e){I(()=>{let ok=!0,f=()=>{document.hidden||H(`/teendo-szam`).then(x=>{ok&&NpTeendoJel(x.count)},()=>void 0)};f();let t=setInterval(f,e.page===`teendok`?2e4:6e4);addEventListener(`visibilitychange`,f);return()=>{ok=!1;clearInterval(t);removeEventListener(`visibilitychange`,f)}},[e.page]);return null}\nfunction NpTeendoIdoSzoveg(l){let o=NpKezdoOra;return l.from&&l.to?`${o(l.from)} órától ${o(l.to)} óráig`:l.from?`${o(l.from)} órától`:l.to?`${o(l.to)} óráig`:``}\nfunction NpTeendoAllapot(l){if(!l.from&&!l.to)return null;let o=NpKezdoOra,kesz=l.items.every(i=>i.done);if(l.phase===`kesobb`)return W(`p`,{class:`np-teendo-ido np-teendo-kesobb`,children:`Ráér: ${o(l.from)} órától kell megcsinálni${l.to?`, ${o(l.to)} óráig`:``}.`});if(kesz)return W(`p`,{class:`np-teendo-ido`,children:NpTeendoIdoSzoveg(l)});if(l.phase===`lejart`)return W(`p`,{class:`np-teendo-ido np-teendo-lejart`,children:`Lejárt: ${o(l.to)} óráig meg kellett volna csinálni!`});return W(`p`,{class:`np-teendo-ido np-teendo-most`,children:l.to?`Most kell: ${o(l.to)} óráig legyen kész.`:`Most kell megcsinálni (${o(l.from)} órától).`})}\nfunction NpTeendoOsszeg(tm){let v=(tm??[]).filter(x=>x&&!x.off);if(!v.length)return(tm??[]).some(x=>x?.off)?`nem minden nap`:``;let k=v.map(NpTeendoIdoSzoveg);return v.length===7&&k.every(x=>x===k[0])?k[0]:`időpont naponként`}\nfunction NpTeendoNapok(e){let{times:tm,set:st,closed:zr}=e,napok=[`Hétfő`,`Kedd`,`Szerda`,`Csütörtök`,`Péntek`,`Szombat`,`Vasárnap`],rov=[`H`,`K`,`Sze`,`Cs`,`P`,`Szo`,`V`],[sel,ssel]=F([]),[f,sf]=F(``),[t,stt]=F(``),\ninp=(v,s,l)=>W(`input`,{type:`time`,step:300,value:v,\"aria-label\":l,onInput:x=>s(x.currentTarget.value)}),\nvalt=i=>{if(sel.includes(i)){ssel(sel.filter(x=>x!==i));return}sel.length===0&&tm[i]&&!tm[i].off&&(sf(tm[i].from??``),stt(tm[i].to??``));ssel([...sel,i])},\nbeall=v=>{st(tm.map((x,i)=>sel.includes(i)?v:x));ssel([])};\nreturn W(`fieldset`,{class:`np-teendo-mezok`,children:[W(`legend`,{children:`Mikor kell megcsinálni? (nem kötelező)`}),\nW(`p`,{class:`hint`,children:`Jelöld ki a napokat (pl. szerda és csütörtök), írd be, hány órától hány óráig, és nyomd meg a „Beállítom” gombot. A kezdő időpont előtt a lista nem piros, és nem számít bele a piros számba. Ha egy napon nem kell ez a lista, kapcsold ki azon a napon. Amikor zárva vagyunk, egyik lista sem jelenik meg.`}),\nW(`div`,{class:`np-napok`,role:`group`,\"aria-label\":`Napok`,children:rov.map((r,i)=>W(`button`,{type:`button`,class:`np-nap${sel.includes(i)?` np-nap-ki`:``}`,\"aria-pressed\":sel.includes(i),title:napok[i],onClick:()=>valt(i),children:r},i))}),\nW(`div`,{class:`nz-time`,children:[inp(f,sf,`Mettől`),W(`span`,{class:`np-teendo-kotojel`,children:`–`}),inp(t,stt,`Meddig`)]}),\nW(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button outline`,disabled:sel.length===0||!f&&!t,onClick:()=>beall({from:f||null,to:t||null}),children:`Beállítom a kijelölt napokra`}),W(`button`,{type:`button`,class:`button outline`,disabled:sel.length===0,onClick:()=>beall({off:!0}),children:`Kikapcsolom ezeken a napokon`}),W(`button`,{type:`button`,class:`button quiet`,disabled:sel.length===0||!sel.some(i=>tm[i]),onClick:()=>beall(null),children:`Visszaállítom: egész nap`})]}),\nW(`ul`,{class:`np-nap-lista`,children:napok.map((n,i)=>W(`li`,{class:sel.includes(i)?`np-nap-sor-ki`:void 0,onClick:()=>valt(i),children:[W(`span`,{children:n}),W(`span`,{class:tm[i]&&!tm[i].off?`np-nap-ido`:`hint`,children:tm[i]?.off?`kikapcsolva`:zr?.[i]?`zárva vagyunk`:tm[i]?NpTeendoIdoSzoveg(tm[i]):`egész nap`})]},i))}),\nW(`p`,{class:`hint`,children:`Utána ne felejtsd el megnyomni a „Lista mentése” gombot.`})]})}\nvar Wn=document.querySelector(`#app`);"],["o=a.state===`idle`||a.state===`saved`;if(I(","o=a.state===`idle`||a.state===`saved`;I(()=>{e&&NpTeendoJel(NpTeendoSzam(e))},[e]);if(I("],["return W(`section`,{class:`todo`,children:[W(`div`,{class:`title-row`,children:[W(`h2`,{children:e.name}),W(`span`,{class:t===e.items.length?`todo-count todo-full`:`todo-count`,children:t===e.items.length?`Minden kész`:`${t} / ${e.items.length} kész`})]}),","return W(`section`,{class:`todo${e.phase===`kesobb`?` todo-kesobb`:``}`,children:[W(`div`,{class:`title-row`,children:[W(`h2`,{children:e.name}),W(`span`,{class:t===e.items.length?`todo-count todo-full`:`todo-count`,children:t===e.items.length?`Minden kész`:`${t} / ${e.items.length} kész`})]}),NpTeendoAllapot(e),"],["let{list:t,onSaved:n}=e,[r,i]=F(t?.name??``),","let{list:t,onSaved:n}=e,[r,i]=F(t?.name??``),[npT,npTS]=F(t?.times??[null,null,null,null,null,null,null]),"],["body:{name:r,items:a.split(","body:{times:npT,name:r,items:a.split("],["W(K,{text:c}),W(`button`,{type:`submit`,class:`button primary`,disabled:s,children:`Lista mentése`})","W(NpTeendoNapok,{times:npT,set:npTS,closed:t?.closed}),W(K,{text:c}),W(`button`,{type:`submit`,class:`button primary`,disabled:s,children:`Lista mentése`})"],["W(`span`,{children:[e.items.length,` tétel`]})","W(`span`,{children:[e.items.length,` tétel`,NpTeendoOsszeg(e.times)&&`, ${NpTeendoOsszeg(e.times)}`]})"],["W(`h2`,{children:t.name}),W(`ul`,{class:`todo-log`,children:t.items.map(t=>W(`li`,{class:t.by!==null&&t.at!==null?`todo-kesz`:`todo-nincs`,","W(`h2`,{children:[t.name,(t.from||t.to)&&W(`span`,{class:`np-teendo-ido-kicsi`,children:` ${NpTeendoIdoSzoveg(t)}`})]}),W(`ul`,{class:`todo-log`,children:t.items.map(t=>W(`li`,{class:t.by!==null&&t.at!==null?`todo-kesz`:t.later?`todo-kesobb`:`todo-nincs`,"],["W(`span`,{class:`shortage`,children:e.open?`még nincs kész`:`kimaradt`})","t.later?W(`span`,{class:`pay-note`,children:t.later}):W(`span`,{class:`shortage`,children:e.open?`még nincs kész`:`kimaradt`})"]];
var CSS_TEENDO = ".np-van-teendo .shell header nav [href=\"#/teendok\"]:after{content:var(--np-teendo);color:#fff;background:var(--paradicsom);border-radius:999px;padding:0 .35rem;min-width:1.1rem;font-size:.6875rem;font-weight:700;line-height:1.45;text-align:center}\n@media (width<48rem){.np-van-teendo .shell header nav>[href=\"#/teendok\"]:after{position:absolute;top:.125rem;left:calc(50% + .375rem)}}\n.todo:not(.todo-kesobb):has(.picks input:not(:checked)) .todo-count{color:var(--paradicsom);font-weight:600}\n.todo.todo-kesobb .picks label:has(input:not(:checked))>span:first-of-type{color:var(--szurke);font-weight:400}\n.todo.todo-kesobb .picks label:has(input:not(:checked)) input{border-color:var(--vonal)}\n.todo.todo-kesobb h2{color:var(--szurke)}\n.np-teendo-ido{margin:0 0 .5rem;font-size:.9375rem;color:var(--szurke)}\n.np-teendo-most{color:var(--melyzold);font-weight:600}\n.np-teendo-lejart{color:var(--paradicsom);font-weight:700}\n.np-teendo-ido-kicsi{font-size:.875rem;font-weight:400;color:var(--szurke)}\n.todo-log .todo-kesobb>span:first-child{color:var(--szurke)}\n.np-teendo-mezok{border:0;margin:0;padding:0;display:grid;gap:.375rem}\n.np-teendo-mezok legend{font-weight:600;padding:0;margin-bottom:.375rem}\n.np-teendo-mezok .nz-time{max-width:20rem}\n.np-teendo-mezok .np-teendo-kotojel{flex:none}\n.np-teendo-mezok .button{justify-self:start;width:auto}\n.np-napok{display:flex;gap:.3rem}\n.np-nap{flex:1 1 0;min-width:0;min-height:2.75rem;padding:0 .125rem;border:1px solid var(--vonal);border-radius:12px;background:#fff;color:var(--tinta);font:inherit;font-weight:600;cursor:pointer}\n.np-nap-ki{background:var(--melyzold);border-color:var(--melyzold);color:#fff}\n.np-nap-lista{list-style:none;margin:.25rem 0 0;padding:0;display:grid}\n.np-nap-lista li{display:flex;justify-content:space-between;gap:1rem;padding:.5rem .25rem;border-bottom:1px solid var(--vonal);cursor:pointer}\n.np-nap-lista li.np-nap-sor-ki{background:var(--halvany,#e6efe0)}\n.np-nap-ido{font-weight:600;color:var(--melyzold)}";
var FRONT_PATCHES_SUGO = [["h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`},{id:`uzenetek`,label:`Üzenetek`}),","h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`},{id:`uzenetek`,label:`Üzenetek`}),m.push({id:`sugo`,label:`Súgó`}),"],["W(NpErtesitoSav,{page:h}),","W(NpErtesitoSav,{page:h}),W(NpBemutato,{admin:p,page:h}),"],["h===`profil`&&W(Qe,","h===`kezdolap`&&W(`p`,{class:`np-sugo-link`,children:W(`a`,{href:`#/sugo`,children:`Elakadtál? Nézd meg a Súgót`})}),h===`sugo`&&W(NpSugo,{admin:p}),h===`profil`&&W(Qe,"],["var Wn=document.querySelector(`#app`);","var NpBemutatoVerzio=1;\nfunction NpBemutatoLepesek(adm){let tobb=`(Ha nem látod a menüben, a „Több” alatt van.)`;return adm?[\n{t:`Üdv a Napolizza appban!`,x:`Megmutatom pár lépésben, mi hol van, és mit hogyan csinálhatsz. Bármikor kihagyhatod, és később a Súgóban újra elindíthatod.`},\n{p:`kezdolap`,t:`Kezdőlap`,x:`Itt látod, ki dolgozik ma és mikor érkezett meg (a késést pirossal jelöli). Ha valaki megbetegszik, a neve mellett nyomd meg a „Beteg lett” gombot: a szabad kollégák értesítést kapnak, és aki elvállalja, arra átíródik a beosztás.`},\n{p:`kezdolap`,s:`.np-hely`,t:`Műszak indítása`,x:`A dolgozók a kezdőlapon indítják és fejezik be a műszakot, a telefon megnézi, hogy a pizzériában vannak-e. Ehhez egyszer állítsd be itt a pizzéria helyét: állj a pizzériában, és nyomd meg a „Most a pizzériában vagyok” gombot.`},\n{p:`uzenetek`,t:`Üzenetek`,x:`Csapat-beszélgetés mindenkivel, külön csoportok (pl. pizzaiolók) és privát üzenetek. Küldhetsz képet, és indíthatsz szavazást is.`},\n{p:`teendok`,t:`Teendők`,x:`Itt állítod össze a napi listákat (pl. nyitás, zárás), és azt is, hogy melyik napon hány órától hány óráig kell megcsinálni. A piros szám mutatja, hány dolog vár még ma.`},\n{p:`beosztas`,t:`Beosztás`,x:`A „Javaslat készítése” gomb a jelölések alapján magától elkészíti a hónapot. Koppints egy napra, ha valakit cserélnél, végül a „Jóváhagyás” gombbal küldöd ki a csapatnak. ${tobb}`},\n{p:`mikor`,t:`Mikor dolgoznál?`,x:`Itt látod, ki melyik napon ér rá, és itt adod meg a határidőt, ameddig jelölniük kell. ${tobb}`},\n{p:`csere`,t:`Csere`,x:`Ha két dolgozó megegyezik egy cseréről, itt egy gombbal jóváhagyod, és a beosztás magától átíródik. ${tobb}`},\n{p:`kereset`,t:`Kereset`,x:`Kiszámolja, kinek mennyi jár a jóváhagyott beosztás alapján, a túlórával együtt. Itt rögzíted a kifizetéseket és a pótlékot vagy levonást is. ${tobb}`},\n{p:`csapat`,t:`Csapat`,x:`Itt veszel fel új dolgozót, és itt állítod a munkakörét, a bérét és a pizzás szintjét (P1–P3). ${tobb}`},\n{p:`sugo`,t:`Súgó`,x:`Ha elakadsz, itt lépésről lépésre leírva megtalálod, mit hogyan kell csinálni. Innen ezt a bemutatót is újra elindíthatod. Jó munkát!`}]:[\n{t:`Üdv a Napolizza appban!`,x:`Megmutatom pár lépésben, mi hol van, és mit hogyan kell csinálni. Bármikor kihagyhatod, és később a Súgóban újra elindíthatod.`},\n{p:`kezdolap`,t:`Kezdőlap`,x:`Itt látod, ma dolgozol-e, mettől meddig és kivel, és mi a teendőd. Ha egy kolléga beteg, itt jelenik meg, hogy be tudsz-e ugrani helyette.`},\n{p:`kezdolap`,s:`.kezdo-muszak`,t:`Műszak indítása és befejezése`,x:`Amikor megérkeztél a pizzériába, nyomd meg a „Műszak indítása” gombot, amikor mész, a „Műszak befejezése” gombot. A telefon egyszer megnézi, hogy a pizzériában vagy-e. Ha nem zárod le a műszakot, a túlóra nem számít.`},\n{p:`uzenetek`,t:`Üzenetek`,x:`Itt beszélget a csapat. Írhatsz mindenkinek, egy csoportnak vagy privátban egy kollégának. Küldhetsz képet, és szavazhatsz is.`},\n{p:`teendok`,t:`Teendők`,x:`Itt van az aznapi lista (pl. nyitás, zárás). Pipáld ki, amit megcsináltál. A piros szám a menüben azt mutatja, hány dolog vár még.`},\n{p:`nyitas`,t:`Nyitás`,x:`Nyitáskor írd be, hány tészta van aznapra, és fotózd le a nyitó pizzát.`},\n{p:`mikor`,t:`Mikor dolgoznál?`,x:`A határidőig jelöld be, mely napokon érsz rá: koppints egyszer, ha dolgoznál, kétszer, ha nem tudsz. Ebből készül a beosztás. (Ha nem látod a menüben, a „Több” alatt van.)`},\n{p:`beosztas`,t:`Beosztás`,x:`Itt látod a jóváhagyott beosztást, a saját napjaid ki vannak emelve. Ha beteg vagy, a saját napodnál nyisd le az „Egyéb” részt. (Ha nem látod a menüben, a „Több” alatt van.)`},\n{p:`csere`,t:`Csere`,x:`Ha nem érsz rá egy beosztott napodon, itt átadhatod egy kollégának. Ha ő elfogadja és a tulajdonos jóváhagyja, a beosztás magától átíródik. (Ha nem látod a menüben, a „Több” alatt van.)`},\n{p:`profil`,t:`Profilom: kapcsold be az értesítéseket!`,x:`Itt kapcsolhatod be, hogy a telefonod szóljon az új beosztásról, a cserékről, az üzenetekről és a határidőkről. Itt változtathatod meg a jelszavadat is. (Ha nem látod a menüben, a „Több” alatt van.)`},\n{p:`sugo`,t:`Súgó`,x:`Ha elakadsz, itt lépésről lépésre leírva megtalálod, mit hogyan kell csinálni. Innen ezt a bemutatót is újra elindíthatod. Jó munkát!`}]}\nfunction NpBemutatoCel(l){if(l.s){let el=document.querySelector(l.s);if(el&&el.getClientRects().length)return{el,menu:!1};return null}if(!l.p)return null;for(let el of document.querySelectorAll(`.shell header nav [href=\"#/${l.p}\"]`))if(el.getClientRects().length&&el.getBoundingClientRect().width>0)return{el,menu:!0};let m=document.querySelector(`.shell header nav .more`);return m&&m.getClientRects().length?{el:m,menu:!0,tobb:!0}:null}\nfunction NpBemutatoTobbNyit(l){if(!l.p||l.s)return;let c=NpBemutatoCel(l);if(c&&c.tobb&&c.el.getAttribute(`aria-expanded`)!==`true`)c.el.click()}\nfunction NpBemutato(e){let{admin:adm}=e,[nyit,sny]=F(!1),[i,si]=F(0),[,tick]=F(0),lep=NpBemutatoLepesek(!1),l=lep[Math.min(i,lep.length-1)];\nI(()=>{let ok=!0;adm||H(`/bemutato`).then(x=>{ok&&x&&x.version<NpBemutatoVerzio&&(si(0),sny(!0))},()=>void 0);let start=()=>{si(0);sny(!0)};addEventListener(`np-bemutato`,start);return()=>{ok=!1;removeEventListener(`np-bemutato`,start)}},[]);\nI(()=>{if(!nyit)return;let cel=l.p&&(location.hash.replace(/^#\\/?/,``).split(`/`)[0]||`kezdolap`)!==l.p;cel&&(location.hash=`#/${l.p}`);let f=()=>{NpBemutatoTobbNyit(l);tick(n=>n+1)},t=[setTimeout(f,60),setTimeout(f,400),setTimeout(f,1200)];addEventListener(`resize`,f);addEventListener(`scroll`,f,!0);return()=>{t.forEach(clearTimeout);removeEventListener(`resize`,f);removeEventListener(`scroll`,f,!0)}},[nyit,i]);\nI(()=>{if(!nyit)return;let k=x=>{x.key===`Escape`?vege():x.key===`ArrowRight`?tovabb():x.key===`ArrowLeft`&&i>0&&si(i-1)};addEventListener(`keydown`,k);document.documentElement.classList.add(`np-bemutato-fut`);return()=>{removeEventListener(`keydown`,k);document.documentElement.classList.remove(`np-bemutato-fut`)}},[nyit,i]);\nif(!nyit)return null;\nfunction vege(){sny(!1);adm||H(`/bemutato`,{method:`POST`,body:{version:NpBemutatoVerzio}}).catch(()=>void 0);location.hash=`#/kezdolap`}\nfunction tovabb(){i<lep.length-1?si(i+1):vege()}\nlet cel=NpBemutatoCel(l),r=cel?.el.getBoundingClientRect(),pad=6,vh=innerHeight,vw=innerWidth,\nlyuk=r?{top:`${r.top-pad}px`,left:`${r.left-pad}px`,width:`${r.width+pad*2}px`,height:`${r.height+pad*2}px`}:null,\nlent=r&&r.top+r.height/2>vh/2,\nkartya=!r?{}:lent?{bottom:`${Math.max(12,vh-r.top+pad+12)}px`}:{top:`${Math.min(vh-200,r.bottom+pad+12)}px`},\nalap=l.x.replace(/ ?\\(Ha nem látod a menüben, a „Több” alatt van\\.\\)/,``),mv=document.querySelector(`.shell header nav .more`),szoveg=cel&&(cel.tobb||cel.el.closest(`.extra`)&&mv&&mv.getClientRects().length>0&&mv.getBoundingClientRect().width>0)?`${alap} Ezt a „Több” menüben találod.`:alap;\nreturn W(`div`,{class:`np-bemutato`,role:`dialog`,\"aria-modal\":`true`,\"aria-label\":`Bemutató`,children:[\nlyuk?W(`div`,{class:`np-bemutato-lyuk`,style:lyuk}):W(`div`,{class:`np-bemutato-hatter`}),\nW(`div`,{class:`np-bemutato-kartya${r?``:` np-bemutato-kozep`}`,style:kartya,children:[\nW(`p`,{class:`np-bemutato-szam`,children:`${i+1} / ${lep.length}`}),\nW(`h2`,{children:l.t}),W(`p`,{children:szoveg}),\nW(`div`,{class:`np-bemutato-pottyok`,\"aria-hidden\":`true`,children:lep.map((_,j)=>W(`span`,{class:j===i?`np-potty-most`:j<i?`np-potty-volt`:``},j))}),\nW(`div`,{class:`np-bemutato-gombok`,children:[\ni<lep.length-1?W(`button`,{type:`button`,class:`button quiet`,onClick:vege,children:`Kihagyom`}):W(`span`,{}),\nW(`span`,{class:`np-bemutato-lep`,children:[i>0&&W(`button`,{type:`button`,class:`button outline`,onClick:()=>si(i-1),children:`Vissza`}),\nW(`button`,{type:`button`,class:`button primary`,onClick:tovabb,children:i===0?`Mutasd!`:i<lep.length-1?`Tovább`:`Kész, kezdjük!`})]})]})]})]})}\nfunction NpSugoTemak(adm){let m=!adm,a=adm,T=[\n{c:`Alapok`,w:1,t:`Hogyan tegyem ki az appot a telefonom kezdőképernyőjére?`,l:[`iPhone: nyisd meg az appot Safariban, koppints a Megosztás gombra (négyzet felfelé mutató nyíllal), majd válaszd a „Főképernyőhöz adás” lehetőséget.`,`Android: Chrome-ban koppints a jobb felső sarokban a három pöttyre, majd a „Hozzáadás a kezdőképernyőhöz” (vagy „Alkalmazás telepítése”) lehetőségre.`,`Ezután úgy nyílik meg, mint egy rendes app, és így működnek az értesítések is.`]},\n{c:`Alapok`,w:1,t:`Hogyan kapcsolom be az értesítéseket?`,l:[`Menj a Profilom oldalra.`,`Nyomd meg az „Értesítések bekapcsolása” gombot, és engedélyezd, amikor a telefon rákérdez.`,`A „Próbaértesítés” gombbal ki is próbálhatod.`,`iPhone-on csak akkor működik, ha az app ki van téve a kezdőképernyőre (lásd fent), és onnan nyitod meg.`],o:`profil`},\n{c:`Alapok`,w:1,t:`Hogyan változtatom meg a jelszavam?`,l:[`Menj a Profilom oldalra.`,`A „Jelszó megváltoztatása” résznél írd be a mostanit, majd az újat (legalább 8 karakter).`,m?`Ha elfelejtetted a jelszavad, szólj a tulajdonosnak, ő tud újat adni.`:`Ha egy dolgozó elfelejti a jelszavát, a Csapat oldalon a nevére koppintva adhatsz neki új kezdő jelszót.`],o:`profil`},\n{c:`Alapok`,w:1,t:`Hogyan állítok be profilképet?`,l:[`Menj a Profilom oldalra.`,`A „Profilkép” résznél válassz egy képet a telefonodról, vagy készíts egy fotót.`,`A többiek az Üzeneteknél látják a neved mellett.`],o:`profil`},\n{c:`Alapok`,w:1,t:`Hol látom, mi a dolgom ma?`,l:[m?`A Kezdőlapon: ott van, ma dolgozol-e, mettől meddig és kivel, és a mai teendőid.`:`A Kezdőlapon: ott van, ki dolgozik ma, ki érkezett meg, és mi vár rád (pl. jóváhagyásra váró csere).`,`A menüben a piros szám a Teendőknél azt mutatja, hány dolog vár még ma.`],o:`kezdolap`},\n{c:`Műszak`,w:m,t:`Hogyan indítom és fejezem be a műszakot?`,l:[`Amikor megérkeztél a pizzériába, nyisd meg a Kezdőlapot, és nyomd meg a „Műszak indítása” gombot.`,`A telefon egyszer megkérdezi, hogy megnézheti-e a helyedet: engedélyezd. Csak a pizzéria közelében enged.`,`Amikor mész, nyomd meg a „Műszak befejezése” gombot.`,`A zárás utáni túlórát (legfeljebb 40 percet) hozzáadjuk a keresetedhez. Ha nem zárod le a műszakot, vagy nem a pizzériában zárod le, a túlóra nem számít.`,`Ha a telefon nem engedi a helymeghatározást: iPhone-on Beállítások › Adatvédelem › Helymeghatározás, Androidon a böngésző beállításainál engedélyezd.`],o:`kezdolap`},\n{c:`Műszak`,w:a,t:`Hogyan állítom be a pizzéria helyét a műszak indításához?`,l:[`Menj a Kezdőlapra, és nyisd le a „Műszak indítása: állítsd be a pizzéria helyét” részt.`,`Állj a pizzériában, és nyomd meg a „Most a pizzériában vagyok, ez a hely” gombot. Vagy Google Térképen nyomd hosszan a pizzériát, és másold be a megjelenő két számot.`,`Az 50 méter általában jó. Ha bent a pizzériában nem engedi a dolgozóknak, emeld meg.`],o:`kezdolap`},\n{c:`Műszak`,w:a,t:`Hol látom, ki késett, és ki zárta le a műszakot?`,l:[`A Kezdőlapon a mai csapatnál ott van, ki mikor érkezett. A késést pirossal jelöli.`,`Ha valaki 10 perccel a kezdés után sem indította el a műszakot, értesítést kapsz róla.`,`A Kereset oldalon havonta is látod a késéseket és a túlórát. A késést nem vonjuk le, csak jelezzük.`],o:`kezdolap`},\n{c:`Beosztás`,w:m,t:`Hogyan jelölöm be, mikor dolgoznék?`,l:[`Menj a „Mikor dolgoznál?” oldalra.`,`Koppints a napokra: egyszer, ha dolgoznál, kétszer, ha nem tudsz. Pénteken kétszer: csak délután, háromszor: nem tudsz.`,`Minden azonnal mentődik. A határidőig módosíthatod, utána szólj a tulajdonosnak, ha változott valami.`],o:`mikor`},\n{c:`Beosztás`,w:m,t:`Hol látom a beosztásomat?`,l:[`A Beosztás oldalon: a saját napjaid ki vannak emelve.`,`A Kezdőlapon a „Következő napjaid” résznél is ott vannak.`,`Ha kész az új beosztás, értesítést kapsz (ha be vannak kapcsolva az értesítések).`],o:`beosztas`},\n{c:`Beosztás`,w:a,t:`Hogyan készítem el a havi beosztást?`,l:[`Előbb a „Mikor dolgoznál?” oldalon add meg a határidőt, ameddig a csapat jelölhet.`,`A határidő után menj a Beosztás oldalra, és nyomd meg a „Javaslat készítése” gombot: a jelölések és a pizzás szintek alapján magától kitölti a hónapot. Aki csak pultos, az a bejelölt napjain mindig a pultba kerül.`,`Ha valamit másképp szeretnél, koppints a napra, és pipáld be, ki dolgozzon. Ez magától mentődik piszkozatként.`,`Ha kész, nyomd meg a „Jóváhagyás” gombot: a csapat ekkor látja, és értesítést kap.`,`Vigyázz: az „Új javaslat” a mai naptól felülírja a kézi módosításaidat is.`],o:`beosztas`},\n{c:`Beosztás`,w:a,t:`Hogyan állítom be a nyitvatartást és a napok hosszát?`,l:[`A Beosztás oldalon nyisd le a „Nyitvatartási idő” részt, írd be napokra a nyitást és a zárást, és add meg, mikortól érvényes.`,`Az órabéreseknek ennyi órát számol a program. Zárt napnál hagyd üresen.`,`Itt állítod a pénteki délutános műszak idejét is.`],o:`beosztas`},\n{c:`Csere és betegség`,w:m,t:`Hogyan adok át egy napot egy kollégának (csere)?`,l:[`Menj a Csere oldalra, vagy a Beosztásban a saját napodnál nyisd le az „Egyéb” részt, és válaszd a „Cserét kérek erre a napra” lehetőséget.`,`Válaszd ki a napot és a kollégát. Csak azok látszanak, akik aznap szabadok és tudják ezt a munkát.`,`Ha szeretnéd, választhatsz egy napot, amikor cserébe te dolgozol helyette. Ez nem kötelező.`,`Ha a kolléga elfogadja, a tulajdonos jóváhagyja, és a beosztás magától átíródik.`],o:`csere`},\n{c:`Csere és betegség`,w:m,t:`Mit csináljak, ha cserét kértek tőlem?`,l:[`A Kezdőlapon és a Csere oldalon megjelenik a kérés.`,`Nyomd meg az „Elvállalom” vagy a „Nem vállalom” gombot.`,`Ha elvállalod, a tulajdonos még jóváhagyja, utána kerül át a nap hozzád.`],o:`csere`},\n{c:`Csere és betegség`,w:m,t:`Beteg vagyok, mit csináljak?`,l:[`Menj a Beosztás oldalra, és a saját napodnál nyisd le az „Egyéb” részt.`,`Nyomd meg a „Beteg vagyok, helyettes kell” gombot. Írhatsz üzenetet is a kollégáknak.`,`A szabad kollégák értesítést kapnak. Aki elsőként elvállalja, arra íródik át a beosztás, és neki számolja a keresetet.`,`Ha mégis be tudsz jönni, a „Mégis be tudok jönni” gombbal visszavonhatod.`,`Ha sürgős, írj a tulajdonosnak is az Üzenetekben.`],o:`beosztas`},\n{c:`Csere és betegség`,w:m,t:`Hogyan ugrom be egy beteg kolléga helyett?`,l:[`Ha egy kolléga beteg, értesítést kapsz, és a Kezdőlapon megjelenik a „Helyettes kell!” doboz.`,`Nyomd meg a „Beugrom helyette” gombot. A beosztás a nevedre íródik, és ezt a napot neked számolja a kereset.`],o:`kezdolap`},\n{c:`Csere és betegség`,w:a,t:`Hogyan hagyok jóvá egy cserét?`,l:[`Ha két dolgozó megegyezett, a Kezdőlapon megjelenik, hogy csere vár a jóváhagyásodra.`,`Menj a Csere oldalra, és nyomd meg a „Jóváhagyom” vagy az „Elutasítom” gombot.`,`Jóváhagyás után a beosztás és a kereset magától átíródik.`],o:`csere`},\n{c:`Csere és betegség`,w:a,t:`Valaki beteg lett, hogyan keresek helyettest?`,l:[`A Kezdőlapon a mai csapatnál a neve mellett nyomd meg a „Beteg lett” gombot.`,`A szabad kollégák értesítést kapnak. Aki elsőként elvállalja, arra íródik át a beosztás, és neki számolja a keresetet.`,`A Kezdőlapon látod, hogy elvállalta-e már valaki. Ha nincs szabad kolléga, azt is kiírja.`],o:`kezdolap`},\n{c:`Napi munka`,w:m,t:`Hogyan pipálom ki a teendőket?`,l:[`Menj a Teendők oldalra. Ott vannak az aznapi listák (pl. nyitás, zárás).`,`Koppints a tételre, amit megcsináltál.`,`A piros lista azt jelenti, hogy most kell megcsinálni. A szürke még ráér, a „Lejárt” pedig azt, hogy már kész kellett volna lennie.`],o:`teendok`},\n{c:`Napi munka`,w:a,t:`Hogyan állítom össze a teendőlistákat?`,l:[`Menj a Teendők oldalra, és vegyél fel egy listát (pl. Nyitás). Minden tétel új sorba kerüljön, abban a sorrendben, ahogy kell.`,`A „Mikor kell megcsinálni?” résznél jelöld ki a napokat, írd be, hány órától hány óráig, és nyomd meg a „Beállítom” gombot. Ha egy napon nem kell a lista, kapcsold ki azon a napon.`,`A végén nyomd meg a „Lista mentése” gombot. A mai naptól jelenik meg a csapatnál.`],o:`teendok`},\n{c:`Napi munka`,w:1,t:m?`Mit kell beküldeni nyitáskor?`:`Hol látom a nyitáskori tésztát és fotót?`,l:m?[`Menj a Nyitás oldalra.`,`Írd be, hány tészta van aznapra.`,`Koppints a fotónál, és fotózd le a nyitó pizzát, majd nyomd meg a „Beküldés” gombot.`,`Ha rosszul írtad be, küldd be újra, az felülírja.`]:[`A Nyitás oldalon látod a mai tésztaszámot és a nyitó pizza fotóját, és a korábbi napokat is.`,`Ha még nincs beküldve, a Kezdőlapon szól róla.`],o:`nyitas`},\n{c:`Napi munka`,w:1,t:`Mi a Készlet, és mikor kell számolni?`,l:m?[`Csütörtökönként meg kell számolni az alapanyagokat. Az app szól, amikor itt az ideje.`,`Menj a Készlet oldalra, és írd be, miből mennyi van (csak számot, pl. 3 vagy 2,5).`]:[`A Készlet oldalon állítod össze az alapanyagok listáját, és megadhatod, miből mennyinek kell lennie.`,`Csütörtökönként a csapat megszámolja, és a program kiírja, miből mennyit kell rendelni.`],o:`keszlet`},\n{c:`Napi munka`,w:1,t:m?`Hol találom az új pizzák receptjét?`:`Hogyan veszek fel új pizzát?`,l:m?[`Az „Új pizzák” oldalon. Koppints egy pizzára, és ott van a hozzávalók listája, az elkészítés és a képek.`]:[`Menj az „Új pizzák” oldalra, és vegyél fel egy új pizzát.`,`Írd be a hozzávalókat soronként és az elkészítést lépésről lépésre, és tegyél hozzá képeket (legfeljebb 12-t).`,`Mindenki azonnal látja az appban.`],o:`oktatas`},\n{c:`Üzenetek`,w:1,t:`Hogyan írok a csapatnak vagy egy kollégának?`,l:[`Menj az Üzenetek oldalra.`,`A „Csapat” beszélgetésben mindenki benne van. A „Privát üzenet” gombbal egy kollégának írhatsz, ezt csak ti ketten látjátok.`,`Az „Új csoport” gombbal csoportot is csinálhatsz (pl. Pizzaiolók). Te leszel benne, és később hozzáadhatsz vagy kivehetsz embereket.`]},\n{c:`Üzenetek`,w:1,t:`Hogyan küldök képet vagy indítok szavazást?`,l:[`Nyisd meg a beszélgetést.`,`Az üzenetíró mező melletti + gombbal válaszd a „Fénykép” lehetőséget: lefotózhatod, vagy választhatsz a telefonodról.`,`Ugyanitt a „Szavazás” lehetőséggel írd be a kérdést és legalább két választ. Beállíthatod, hogy több választ is lehessen jelölni.`]},\n{c:`Üzenetek`,w:1,t:`Hogyan némítok le egy beszélgetést?`,l:[`Nyisd meg a beszélgetést, és koppints fent a nevére (vagy a mellette lévő i gombra).`,`Vedd ki a pipát az „Értesítést kérek a telefonomra az új üzenetekről” elől. Az üzeneteket továbbra is látod, csak a telefon nem szól.`]},\n{c:`Pénz`,w:m,t:`Hol látom, mennyit kerestem?`,l:[`A Kereset oldalon. Ott van, mennyit kerestél az adott hónapban, és mennyi várható a beosztásod alapján.`,`Ha volt túlóra, pótlék vagy levonás, azt is külön látod.`,`Ez tájékoztató számítás, nem hivatalos bérszámfejtés.`],o:`kereset`},\n{c:`Pénz`,w:a,t:`Hogyan látom a béreket, és rögzítek kifizetést?`,l:[`Menj a Kereset oldalra, és válaszd ki a hónapot. A jóváhagyott beosztásból és a túlórából számol.`,`Koppints egy dolgozóra: itt adhatsz pótlékot vagy levonást (indoklással, ő is látja).`,`A „Kifizetés rögzítése” résznél írd be, mennyit fizettél ki neki, és levonjuk abból, ami még jár.`,`Az adatokat ki is másolhatod táblázatba.`],o:`kereset`},\n{c:`Csapat`,w:a,t:`Hogyan veszek fel új dolgozót?`,l:[`Menj a Csapat oldalra, és nyomd meg az „Új alkalmazott” gombot.`,`A „Hogyan lép be?” résznél hagyd az „E-mailes meghívóval” lehetőséget, és add meg a nevét, az e-mail-címét, a munkakörét (pizzaiolo, pultos vagy mindkettő) és a bérét.`,`Nyomd meg a „Meghívó küldése” gombot. E-mailt kap egy „Regisztrálok” gombbal, és ő maga választ felhasználónevet és jelszót. A link 14 napig érvényes, egyszer használható.`,`Az elküldött meghívókat a Csapat oldalon a „Meghívók” résznél látod, ott újraküldheted vagy törölheted.`,`Ha nincs e-mail-címe, válaszd az „Én adok neki kezdő jelszót” lehetőséget, és add át neki a belépési adatokat.`,`Első belépéskor az app egy rövid bemutatóval végigvezeti rajta, mi hol van.`],o:`csapat`},\n{c:`Csapat`,w:a,t:`Mi a pizzás szint (P1–P3)?`,l:[`A Csapat oldalon a pizzaioloknál megadhatod a szintjüket. P3 a legjobb, P1 a leggyengébb.`,`A javaslat hosszú napokra (péntek, szombat, vasárnap) lehetőleg P3-at tesz, rövid napra legalább P2-t. Akinél nincs megadva, P2-nek számít.`],o:`csapat`},\n{c:`Csapat`,w:a,t:`Hogyan veszek ki valakit a csapatból?`,l:[`A Csapat oldalon koppints a nevére, és nyomd meg az „Archiválás” gombot.`,`Nem tud többé belépni, és nem kerül új beosztásba. A korábbi adatai megmaradnak, és bármikor visszaállíthatod.`],o:`csapat`}];\nreturn T.filter(x=>x.w)}\nvar NpSugoNorm=s=>s.normalize(`NFD`).replace(/[\\u0300-\\u036f]/g,``).toLowerCase();\nvar NpSugoNev={kezdolap:`Kezdőlap`,profil:`Profilom`,mikor:`Mikor dolgoznál?`,beosztas:`Beosztás`,csere:`Csere`,teendok:`Teendők`,nyitas:`Nyitás`,keszlet:`Készlet`,oktatas:`Új pizzák`,kereset:`Kereset`,csapat:`Csapat`,uzenetek:`Üzenetek`};\nfunction NpSugo(e){let{admin:adm}=e,[k,sk]=F(``),T=NpSugoTemak(adm),n=NpSugoNorm(k.trim()),szur=n?T.filter(x=>NpSugoNorm(x.t+` `+x.l.join(` `)+` `+x.c).includes(n)):T,kat=[...new Set(szur.map(x=>x.c))];\nreturn W(y,{children:[W(`div`,{children:[W(`h1`,{children:`Súgó`}),W(`p`,{class:`hint`,children:`Itt megtalálod, mit hogyan kell csinálni az appban. Koppints egy kérdésre a válaszért.`})]}),\nW(`section`,{class:`np-sugo-bemutato`,children:[W(`div`,{children:[W(`strong`,{children:adm?`A dolgozók bemutatója`:`Bemutató`}),W(`p`,{class:`hint`,children:adm?`Az új dolgozóknak első belépéskor pár lépésben megmutatja, mi hol van. Itt megnézheted, mit látnak.`:`Pár lépésben megmutatja, mi hol van az appban.`})]}),W(`button`,{type:`button`,class:`button outline`,onClick:()=>dispatchEvent(new Event(`np-bemutato`)),children:adm?`Megnézem`:`Bemutató indítása`})]}),\nW(`input`,{type:`search`,class:`np-sugo-kereso`,placeholder:`Keresés, pl. csere, beteg, jelszó`,value:k,\"aria-label\":`Keresés a súgóban`,onInput:x=>sk(x.currentTarget.value)}),\nszur.length===0&&W(`p`,{class:`hint`,children:`Erre nem találtam semmit. Próbáld másik szóval${adm?`.`:`, vagy kérdezd meg a tulajdonost az Üzenetekben.`}`}),\nkat.map(c=>W(`section`,{class:`np-sugo-kat`,children:[W(`h2`,{children:c}),szur.filter(x=>x.c===c).map(x=>W(`details`,{class:`np-sugo-tema`,open:!!n&&szur.length<=3,children:[W(`summary`,{children:x.t}),W(`ol`,{children:x.l.map((s,j)=>W(`li`,{children:s},j))}),x.o&&W(`a`,{class:`button outline np-sugo-ugras`,href:`#/${x.o}`,children:`Megnyitom: ${NpSugoNev[x.o]}`})]},x.t))]},c)),\n!adm&&W(`p`,{class:`hint np-sugo-veg`,children:[`Nem találod, amit keresel? Írj a tulajdonosnak az `,W(`a`,{href:`#/uzenetek`,children:`Üzenetekben`}),`.`]})]})}\nvar Wn=document.querySelector(`#app`);"]];
var CSS_SUGO = "[href=\"#/sugo\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><circle cx='12' cy='12' r='9'/><path d='M9.5 9.2a2.6 2.6 0 0 1 5 1c0 1.8-2.5 2.3-2.5 3.8'/><path d='M12 17.2h.01'/></svg>\")}.np-bemutato{position:fixed;inset:0;z-index:1000}.np-bemutato-hatter{position:fixed;inset:0;background:#17201399}.np-bemutato-lyuk{position:fixed;border-radius:12px;box-shadow:0 0 0 3px #fff,0 0 0 200vmax #17201399;transition:top .25s,left .25s,width .25s,height .25s;pointer-events:none}.np-bemutato-kartya{position:fixed;left:50%;transform:translateX(-50%);width:min(26rem,calc(100vw - 1.5rem));box-sizing:border-box;background:#fff;border-radius:16px;padding:1.125rem 1.125rem 1rem;box-shadow:0 12px 40px #0004;display:grid;gap:.5rem}.np-bemutato-kozep{top:50%;transform:translate(-50%,-50%)}.np-bemutato-kartya h2{margin:0;font-size:1.25rem}.np-bemutato-kartya p{margin:0;line-height:1.45}.np-bemutato-szam{color:var(--szurke);font-size:.8125rem;font-weight:600}.np-bemutato-pottyok{display:flex;gap:.3rem;flex-wrap:wrap;margin:.25rem 0}.np-bemutato-pottyok span{width:.45rem;height:.45rem;border-radius:50%;background:var(--vonal)}.np-bemutato-pottyok .np-potty-volt{background:var(--zold)}.np-bemutato-pottyok .np-potty-most{background:#3d6b2c;width:1.1rem;border-radius:999px}.np-bemutato-gombok{display:flex;justify-content:space-between;align-items:center;gap:.5rem}.np-bemutato-lep{display:flex;gap:.5rem}.np-bemutato-gombok .button{width:auto;min-height:2.75rem;padding:.25rem 1rem}.np-bemutato-gombok .button.quiet{padding-left:0}.np-bemutato-fut body{overflow:hidden}.np-sugo-bemutato{display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;border:1px solid var(--vonal);border-radius:var(--kerek,8px);padding:.875rem 1rem;background:var(--halvany,#eef4ea)}.np-sugo-bemutato p{margin:.125rem 0 0}.np-sugo-bemutato .button{width:auto}.np-sugo-kereso{width:100%;box-sizing:border-box}.np-sugo-kat{display:grid;gap:.5rem}.np-sugo-kat h2{margin:.5rem 0 0;font-size:1.0625rem}.np-sugo-tema{border:1px solid var(--vonal);border-radius:var(--kerek,8px);background:#fff;padding:0 .875rem}.np-sugo-tema summary{cursor:pointer;padding:.75rem 0;font-weight:600}.np-sugo-tema[open] summary{border-bottom:1px solid var(--vonal)}.np-sugo-tema ol{margin:.75rem 0;padding-left:1.25rem;display:grid;gap:.4rem;line-height:1.45}.np-sugo-ugras{width:auto;display:inline-flex;margin:0 0 .875rem;min-height:2.5rem;padding:.25rem .875rem}.np-sugo-veg{margin-top:1rem}.np-sugo-link{text-align:center;margin:1rem 0 0}";
var CSS_FILE = "/assets/index-DLL1E4Mc.css";
var CSS_EXTRA = ".day.mark-afternoon,.cell.mark-afternoon,.mark.mark-afternoon{color:#7a4b00;background:#fde9c4;border-color:#f3c77a}.mark-afternoon:after{content:\"D\"}.job-délutános{color:#7a4b00;background:#fde9c4}.swap-list{gap:.75rem;margin:0;padding:0;list-style:none;display:grid}.swap-item{border:1px solid #d9d4c7;border-radius:6px;gap:.25rem;padding:.75rem .875rem;display:grid}.swap-item p{margin:0}.swap-status{font-size:.875rem;font-weight:600;color:#5b5548}.swap-waiting .swap-status{color:#7a4b00}.swap-approved .swap-status{color:#2f6b2f}.swap-buttons{flex-wrap:wrap;gap:.5rem;margin-top:.25rem;display:flex}.swap-buttons .button{width:auto;min-height:2.75rem}.swap-form{gap:1rem;display:grid}.nz-time{display:flex;align-items:center;gap:.4rem;margin:.35rem 0;min-width:0}.nz-time input{padding-left:.5rem;padding-right:.25rem}.nz-time>span{flex:0 0 5.5rem}.nz-time input{flex:1 1 0;min-width:0;width:auto}";
app.get(CSS_FILE, async (c) => {
	const res = await c.env.ASSETS.fetch(new Request(new URL(CSS_FILE, c.req.url)));
	if (!res.ok) return res;
	const body = await res.text() + "\n" + CSS_EXTRA + CSS_PIZZA + CSS_NYITAS + CSS_KEZDO + CSS_MUSZAK + CSS_SZINT + CSS_SZEP + CSS_KIFIZ + CSS_CHAT + CSS_TEENDO + CSS_MEGHIVO + CSS_SUGO + CSS_JATEK + CSS_LETSZAM + CSS_PULTBER + CSS_FOCIS;
	const headers = new Headers(res.headers);
	headers.delete("ETag");
	headers.delete("Content-Length");
	headers.set("Cache-Control", "no-cache");
	return new Response(body, { status: 200, headers });
});
/** E-mailes meghívó a Csapat oldalon. */
var FRONT_PATCHES_MEGHIVO = [["[NpSz,NpSzS]=F(t?.pizzaLevel??null)","[NpSz,NpSzS]=F(t?.pizzaLevel??null),[NpMh,NpMhS]=F(!t),[NpEm,NpEmS]=F(``)"],["t?null:{password:o}},a=t?await H(","t?null:{password:o}};if(!t&&NpMh){e.onSaved(null,null,await H(`/admin/invites`,{method:`POST`,body:{...r,email:NpEm}}));return}let a=t?await H("],["W(J,{label:`Felhasználónév`,hint:`Ezzel lép be.","!t&&W(NpBelepesMod,{value:NpMh,onValue:NpMhS}),!t&&NpMh&&W(J,{label:`E-mail cím`,hint:`Erre a címre küldjük a meghívót.`,children:W(`input`,{type:`email`,value:NpEm,onInput:e=>NpEmS(e.currentTarget.value),autocomplete:`off`,autocapitalize:`none`,spellcheck:!1,required:!0,maxLength:254})}),!(!t&&NpMh)&&W(J,{label:`Felhasználónév`,hint:`Ezzel lép be."],["!t&&W(J,{label:`Kezdő jelszó`","!t&&!NpMh&&W(J,{label:`Kezdő jelszó`"],["t?`Módosítások mentése`:`Alkalmazott felvétele`","t?`Módosítások mentése`:NpMh?`Meghívó küldése`:`Alkalmazott felvétele`"],["W(In,{person:null,onSaved:(e,t)=>o({person:e,password:t})},`uj`)","W(In,{person:null,onSaved:(e,t,m)=>o(m?{invite:m}:{person:e,password:t})},`uj`)"],["if(a)return W(Fn,{...a});","if(a)return a.invite?W(NpMeghivoKesz,{m:a.invite}):W(Fn,{...a});"],["W(`a`,{class:`button primary`,href:`#/csapat/uj`,children:`Új alkalmazott`})","W(`a`,{class:`button primary`,href:`#/csapat/uj`,children:`Új alkalmazott`}),W(NpMeghivok,{})"],["var Wn=document.querySelector(`#app`);","function NpBelepesMod(e){let{value:v,onValue:set}=e;return W(`fieldset`,{children:[W(`legend`,{children:`Hogyan lép be?`}),W(`div`,{class:`choices np-mod`,children:[W(`label`,{children:[W(`input`,{type:`radio`,name:`npMod`,checked:v,onChange:()=>set(!0)}),W(`span`,{children:`E-mailes meghívóval`})]}),W(`label`,{children:[W(`input`,{type:`radio`,name:`npMod`,checked:!v,onChange:()=>set(!1)}),W(`span`,{children:`Én adok neki kezdő jelszót`})]})]}),W(`span`,{class:`hint`,children:v?`Kap egy e-mailt egy linkkel, és ott maga választ felhasználónevet és jelszót.`:`Te adod meg a felhasználónevét és a kezdő jelszavát, és átadod neki.`})]})}\nfunction NpMeghivoKuldes(e){let{m:m}=e,[cp,scp]=F(!1),mailto=`mailto:${encodeURIComponent(m.email)}?subject=${encodeURIComponent(m.mail.subject)}&body=${encodeURIComponent(m.mail.text)}`;return W(`div`,{class:`swap-buttons np-meghivo-gombok`,children:[W(`a`,{class:m.sent?`button outline`:`button primary`,href:mailto,children:`Megnyitás a levelezőben`}),W(`button`,{type:`button`,class:`button outline`,onClick:()=>void navigator.clipboard.writeText(m.link).then(()=>scp(!0)),children:cp?`Kimásolva`:`Link másolása`}),navigator.share&&W(`button`,{type:`button`,class:`button outline`,onClick:()=>void navigator.share({title:m.mail.subject,text:`Szia ${m.name}! Ezen a linken tudsz regisztrálni a Napolizza appba:`,url:m.link}).catch(()=>void 0),children:`Megosztás`})]})}\nfunction NpMeghivoKesz(e){let{m:m}=e;return W(y,{children:[W(`h1`,{children:[`Meghívó: `,m.name]}),m.sent?W(y,{children:[W(`p`,{class:`np-meghivo-ok`,children:[`Elküldtük a meghívót ide: `,W(`strong`,{children:m.email})]}),W(`p`,{class:`hint`,children:`Ha nem találja, nézze meg a Spam vagy a Promóciók mappát is. Ha a linkre koppint, maga választ felhasználónevet és jelszót, és utána megjelenik a csapatban.`}),W(`details`,{children:[W(`summary`,{children:`Más módon is elküldöm (pl. Messengeren)`}),W(NpMeghivoKuldes,{m:m})]})]}):W(y,{children:[W(`p`,{class:`notice`,children:[`A meghívó elkészült, de az e-mailt most nem tudtuk magunktól elküldeni `,W(`strong`,{children:m.email}),` címre. Küldd el neki te: a gomb megnyitja a leveleződet a kész levéllel, csak a Küldés gombot kell megnyomnod.`]}),W(NpMeghivoKuldes,{m:m})]}),W(`p`,{class:`hint`,children:`A link 14 napig érvényes, és csak egyszer használható. Újat a Csapat oldalon, a Meghívók résznél küldhetsz.`}),W(`a`,{class:`button primary`,href:`#/csapat`,children:`Kész`})]})}\nvar NP_SZKRIPT=s=>`var TITOK = \"${s}\";\\n\\nfunction doPost(e) {\\n  var d = JSON.parse(e.postData.contents);\\n  if (d.secret !== TITOK) return ContentService.createTextOutput('{\"ok\":false}');\\n  MailApp.sendEmail({ to: d.to, subject: d.subject, body: d.text, htmlBody: d.html, name: d.fromName });\\n  return ContentService.createTextOutput('{\"ok\":true}').setMimeType(ContentService.MimeType.JSON);\\n}\\n`;\nfunction NpGmailBeall(e){let{ready:rd,onChange:ch}=e,[cfg,scfg]=F(null),[u,su]=F(``),[te,ste]=F(``),[cp,scp]=F(!1),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),load=()=>H(`/admin/mail`).then(scfg,()=>void 0);return W(`details`,{class:`np-gmail`,onToggle:x=>{x.currentTarget.open&&!cfg&&load()},children:[W(`summary`,{children:rd?`Automatikus e-mail küldés: be van állítva (a Gmailedből)`:`Automatikus e-mail küldés: még nincs beállítva`}),W(`div`,{class:`np-egyeb-tartalom`,children:!cfg?W(`p`,{class:`hint`,children:`Betöltés…`}):[W(`p`,{class:`hint`,children:`A meghívókat a saját Gmail-fiókod küldi el, egy ingyenes Google szkripttel. Ezt egyszer kell beállítani, kb. 5 perc.`}),W(`ol`,{class:`np-lepesek`,children:[W(`li`,{children:[`Nyisd meg a `,W(`a`,{href:`https://script.google.com/home/projects/create`,target:`_blank`,rel:`noreferrer`,children:`script.google.com`}),` oldalt a Gmail-fiókoddal. Megnyílik egy új projekt.`]}),W(`li`,{children:[`Töröld ki, ami a szerkesztőben van, és másold be ezt a kódot: `,W(`button`,{type:`button`,class:`button outline`,onClick:()=>void navigator.clipboard.writeText(NP_SZKRIPT(cfg.secret)).then(()=>scp(!0)),children:cp?`Kimásolva`:`Kód másolása`})]}),W(`li`,{children:`Mentsd el (floppy ikon), majd jobb fent: Telepítés › Új telepítés. A fogaskeréknél válaszd: Webalkalmazás. Végrehajtás: „Én”, Hozzáférés: „Bárki”. Nyomd meg: Telepítés.`}),W(`li`,{children:`Engedélyezd a hozzáférést a Google-fiókodhoz. Ha figyelmeztet, hogy nem ellenőrzött alkalmazás: Speciális › Ugrás a projekthez.`}),W(`li`,{children:`Másold be ide a kapott webalkalmazás-címet (…/exec a vége), és mentsd el.`})]}),W(`pre`,{class:`np-kod`,children:NP_SZKRIPT(cfg.secret)}),W(J,{label:`Webalkalmazás címe`,children:W(`input`,{type:`url`,value:u,placeholder:`https://script.google.com/macros/s/…/exec`,onInput:x=>su(x.currentTarget.value)})}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),W(`div`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button primary`,disabled:b||!u.trim(),onClick:()=>void run(async()=>{sok(``);await H(`/admin/mail`,{method:`PUT`,body:{url:u}});su(``);sok(`Elmentettem. Küldj egy próba e-mailt magadnak!`);ch()}),children:`Mentés`}),rd&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>void run(async()=>{sok(``);await H(`/admin/mail`,{method:`PUT`,body:{url:``}});sok(`Kikapcsoltam az automatikus küldést.`);ch()}),children:`Kikapcsolás`})]}),rd&&W(y,{children:[W(J,{label:`Próba e-mail ide`,children:W(`input`,{type:`email`,value:te,placeholder:`te@gmail.com`,onInput:x=>ste(x.currentTarget.value)})}),W(`button`,{type:`button`,class:`button outline`,disabled:b||!te.trim(),onClick:()=>void run(async()=>{sok(``);await H(`/admin/mail/test`,{method:`POST`,body:{email:te}});sok(`Elküldtem. Nézd meg a postafiókodat!`)}),children:`Próba e-mail küldése`})]})]})]})}\nfunction NpMeghivok(){let[d,sd]=F(null),[kesz,sk]=F(null),[ok,sok]=F(``),{busy:b,error:er,run:run}=q(),load=()=>H(`/admin/invites`).then(sd,()=>void 0);I(()=>{load()},[]);if(!d)return null;if(kesz)return W(`section`,{class:`np-meghivok`,children:[W(NpMeghivoKesz,{m:kesz})]});return W(`section`,{class:`np-meghivok`,children:[d.invites.length>0&&W(y,{children:[W(`h2`,{children:`Meghívók`}),W(`p`,{class:`hint`,children:`Ők még nem regisztráltak. Amint regisztrálnak, megjelennek a csapatban.`}),W(`ul`,{class:`kezdo-lista`,children:d.invites.map(m=>W(`li`,{children:W(`div`,{class:`kezdo-sor`,children:[W(`span`,{children:[W(`strong`,{children:m.name}),` `,W(`span`,{class:`hint`,children:[m.email,` · `,m.expired?`lejárt`:m.mailStatus===`sent`?`e-mail elküldve`:`nem ment ki e-mail`]})]}),W(`span`,{class:`swap-buttons`,children:[W(`button`,{type:`button`,class:`button outline`,disabled:b,onClick:()=>void run(async()=>{sok(``);let r=await H(`/admin/invites/${m.id}/resend`,{method:`POST`});await load();r.sent?sok(`Újra elküldtem ${m.name} meghívóját.`):sk(r)}),children:`Újraküldés`}),W(Y,{label:`Törlés`,disabled:b,ask:!0,title:`Törlöd ${m.name} meghívóját?`,text:`A link nem fog működni. Később újra meghívhatod.`,onConfirm:()=>void run(async()=>{sok(``);await H(`/admin/invites/${m.id}/delete`,{method:`POST`});await load()})})]})]})},m.id))})]}),W(K,{text:er}),W(K,{text:ok,kind:`ok`}),W(NpGmailBeall,{ready:d.mailReady,onChange:load})]})}\nvar Wn=document.querySelector(`#app`);"]];
var CSS_MEGHIVO = ".np-kod{background:#f4f1ea;border:1px solid #e2ddd0;border-radius:10px;padding:.75rem;font-size:.78rem;white-space:pre-wrap;word-break:break-all;max-height:14rem;overflow:auto}.np-lepesek{padding-left:1.25rem;display:grid;gap:.5rem}.np-lepesek .button{margin-left:.25rem;padding:.25rem .75rem;min-height:0}.np-meghivo-ok{font-size:1.1rem}.np-meghivok{display:grid;gap:.75rem}.np-meghivok .kezdo-sor{flex-wrap:wrap;gap:.5rem}.np-meghivo-gombok{flex-wrap:wrap}";
/** Pizza-reflex játék (menü: Játék). Forrás: tools/jatek/front.js + front.css, beágyazva: tools/jatek/embed.py */
var FRONT_PATCHES_JATEK = [["m.push({id:`sugo`,label:`Súgó`})", "m.push({id:`jatek`,label:`Játék`},{id:`sugo`,label:`Súgó`})"], ["h===`sugo`&&W(NpSugo,{admin:p}),", "h===`sugo`&&W(NpSugo,{admin:p}),h===`jatek`&&W(NpJatekok,{}),"], ["];\nreturn T.filter(x=>x.w)}", ",\n{c:`Alapok`,w:1,t:`Milyen játékok vannak? Mi az a Pizza-reflex?`,l:[`A Játék menüben (a „Több” alatt) két játék van: a Pizza-reflex és a Blackjack. A Pizza-reflex egy rövid reflexjáték a csapatnak.`,`30 másodperc alatt kapd el a felbukkanó pizzákat. Az égett pizzát és az ananászt hagyd ki, mert pontlevonás jár érte.`,`A ranglistán látod a heti és a minden idők legjobbjait. Ha valaki elveszi tőled a heti első helyet, szól a telefonod.`],o:`jatek`}];\nreturn T.filter(x=>x.w)}"], ["uzenetek:`Üzenetek`};", "uzenetek:`Üzenetek`,jatek:`Játék`};"], ["var Wn=document.querySelector(`#app`);", "var NpJatekIdo=3e4;\nvar NpJatekSvg={\npizza:`<svg viewBox=\"0 0 100 100\"><circle cx=\"50\" cy=\"50\" r=\"46\" fill=\"#e7a94f\"/><circle cx=\"50\" cy=\"50\" r=\"38\" fill=\"#d9442e\"/><g fill=\"#fbeaa8\"><circle cx=\"38\" cy=\"36\" r=\"9\"/><circle cx=\"64\" cy=\"40\" r=\"8\"/><circle cx=\"46\" cy=\"64\" r=\"10\"/><circle cx=\"68\" cy=\"63\" r=\"7\"/><circle cx=\"30\" cy=\"56\" r=\"6\"/></g><g fill=\"#3f8a3a\"><ellipse cx=\"52\" cy=\"47\" rx=\"6\" ry=\"3.5\" transform=\"rotate(-30 52 47)\"/><ellipse cx=\"34\" cy=\"70\" rx=\"5\" ry=\"3\" transform=\"rotate(25 34 70)\"/><ellipse cx=\"70\" cy=\"28\" rx=\"5\" ry=\"3\" transform=\"rotate(10 70 28)\"/></g></svg>`,\narany:`<svg viewBox=\"0 0 100 100\"><circle cx=\"50\" cy=\"50\" r=\"46\" fill=\"#f2c230\"/><circle cx=\"50\" cy=\"50\" r=\"38\" fill=\"#ffd95a\"/><g fill=\"#fff6c8\"><circle cx=\"38\" cy=\"36\" r=\"9\"/><circle cx=\"64\" cy=\"40\" r=\"8\"/><circle cx=\"46\" cy=\"64\" r=\"10\"/><circle cx=\"68\" cy=\"63\" r=\"7\"/></g><path d=\"M50 30l5 11 12 1-9 8 3 12-11-6-11 6 3-12-9-8 12-1z\" fill=\"#fff\" stroke=\"#e0a400\" stroke-width=\"2\"/></svg>`,\negett:`<svg viewBox=\"0 0 100 100\"><circle cx=\"50\" cy=\"54\" r=\"42\" fill=\"#3b2a20\"/><circle cx=\"50\" cy=\"54\" r=\"34\" fill=\"#22170f\"/><g fill=\"#4a3426\"><circle cx=\"38\" cy=\"44\" r=\"7\"/><circle cx=\"62\" cy=\"50\" r=\"6\"/><circle cx=\"48\" cy=\"68\" r=\"8\"/></g><g fill=\"none\" stroke=\"#8a8a8a\" stroke-width=\"4\" stroke-linecap=\"round\"><path d=\"M34 22c-5-6 5-9 0-16\"/><path d=\"M52 20c-5-6 5-9 0-16\"/><path d=\"M70 22c-5-6 5-9 0-16\"/></g></svg>`,\nananasz:`<svg viewBox=\"0 0 100 100\"><g fill=\"#3f8a3a\"><path d=\"M50 30L40 4l10 12L60 4z\"/><path d=\"M50 30L28 12l18 8z\"/><path d=\"M50 30l22-18-18 8z\"/></g><ellipse cx=\"50\" cy=\"62\" rx=\"26\" ry=\"33\" fill=\"#f3b72b\"/><g stroke=\"#c98a12\" stroke-width=\"2.5\" fill=\"none\"><path d=\"M30 44l40 40M28 60l30 30M36 34l38 38M62 32L28 70M72 46L38 86M70 66L54 90\"/></g></svg>`};\nvar NpJatekFajtak={pizza:{p:10},arany:{p:50},fonok:{p:30},egett:{p:-20},ananasz:{p:-15}};\nfunction NpJatekMegjegyzes(r){if(r.ananasz>=3)return`Az ananászt hagyd a hawaii pizzériáknak! 🍍`;if(r.egett>=3)return`Ennyi égett pizzát a kemence se látott még. 🔥`;if(r.bestCombo>=16)return`${r.bestCombo} pizza egymás után, hiba nélkül. Ez már mesterszint!`;if(r.avgMs&&r.avgMs<380)return`Villámkezű pizzaiolo! Átlag ${r.avgMs} ms.`;if(r.fonok>0)return`Pacsiztál a főnökkel. 🙌`;if(r.hits===0)return`Hoppá, ez most nem jött össze. Próbáld újra!`;return`Szép munka! Átlagos reakcióidőd: ${r.avgMs} ms.`}\nfunction NpJatekFut(el,opt,vege){\nlet pal=[...el.querySelectorAll(`.np-jatek-hely`)],pontEl=el.querySelector(`.np-jatek-pont`),comboEl=el.querySelector(`.np-jatek-combo`),idoEl=el.querySelector(`.np-jatek-ido i`),\nst={score:0,hits:0,misses:0,combo:0,bestCombo:0,rts:[],ananasz:0,egett:0,fonok:0,arany:0},aktiv=new Map,t0=performance.now(),kov=t0+400,fonokDb=0,vege2=!1,raf=0,timers=new Set;\nlet szorzo=()=>st.combo>=16?3:st.combo>=8?2:1;\nlet rajz=()=>{pontEl.textContent=st.score;let m=szorzo();comboEl.textContent=m>1?`×${m} sorozat!`:st.combo>=3?`${st.combo} egymás után`:``;comboEl.classList.toggle(`np-jatek-tuz`,m>1)};\nlet lebeg=(i,txt,jo)=>{let s=document.createElement(`span`);s.className=`np-jatek-lebeg ${jo?`jo`:`rossz`}`;s.textContent=txt;pal[i].appendChild(s);let t=setTimeout(()=>{s.remove();timers.delete(t)},700);timers.add(t)};\nlet eltuntet=(i,kapott)=>{let a=aktiv.get(i);if(!a)return;aktiv.delete(i);a.node.classList.add(kapott?`np-jatek-kapott`:`np-jatek-el`);let t=setTimeout(()=>{a.node.remove();timers.delete(t)},kapott?180:150);timers.add(t);if(!kapott&&(a.f===`pizza`||a.f===`arany`)){st.misses++;st.combo=0;rajz()}};\nlet valaszt=most=>{let el2=(most-t0)/NpJatekIdo,r=Math.random();if(opt.boss&&fonokDb<2&&el2>.25&&r<.035)return`fonok`;if(r<.09)return`arany`;if(r<.25)return`egett`;if(r<.38)return`ananasz`;return`pizza`};\nlet tesz=most=>{let el2=Math.min(1,(most-t0)/NpJatekIdo),max=el2<.27?1:el2<.66?2:3;if(aktiv.size>=max)return;let szabad=pal.map((_,i)=>i).filter(i=>!aktiv.has(i));if(!szabad.length)return;let i=szabad[Math.floor(Math.random()*szabad.length)],f=valaszt(most);f===`fonok`&&fonokDb++;\nlet n=document.createElement(`button`);n.type=`button`;n.className=`np-jatek-elem np-jatek-${f}`;n.setAttribute(`aria-label`,{pizza:`pizza`,arany:`aranypizza`,egett:`égett pizza`,ananasz:`ananász`,fonok:`főnök`}[f]);\nif(f===`pizza`&&opt.kepek.length&&Math.random()<.5){let im=document.createElement(`img`);im.src=`/api/pizzas/images/${opt.kepek[Math.floor(Math.random()*opt.kepek.length)]}`;im.alt=``;n.appendChild(im)}\nelse if(f===`fonok`){if(opt.boss.img){let im=document.createElement(`img`);im.src=opt.boss.img;im.alt=``;n.appendChild(im)}else{let s=document.createElement(`span`);s.className=`np-jatek-mono`;s.textContent=(opt.boss.name||`F`).trim().split(/\\s+/).map(x=>x[0]).slice(0,2).join(``).toUpperCase();n.appendChild(s)}let k=document.createElement(`span`);k.className=`np-jatek-sapka`;k.textContent=`👑`;n.appendChild(k)}\nelse n.innerHTML=NpJatekSvg[f];\nlet elet=(1250-600*el2)*(f===`arany`?.8:f===`fonok`?.9:1),a={f,node:n,t:most,elet};\nn.addEventListener(`pointerdown`,ev=>{ev.preventDefault();if(vege2||aktiv.get(i)!==a)return;let rt=performance.now()-a.t,p=NpJatekFajtak[f].p,txt;\nif(p>0){if(f===`pizza`)p+=Math.max(0,Math.round(10*(1-rt/a.elet)));if(f!==`fonok`){st.combo++;st.bestCombo=Math.max(st.bestCombo,st.combo);st.rts.push(rt)}p*=f===`fonok`?1:szorzo();st.hits++;f!==`pizza`&&st[f]++;txt=f===`fonok`?`Pacsi! +${p}`:`+${p}`}else{st.combo=0;st[f]++;txt=`${p}`;try{navigator.vibrate?.(120)}catch{}el.classList.remove(`np-jatek-raz`);void el.offsetWidth;el.classList.add(`np-jatek-raz`)}\nst.score=Math.max(0,st.score+p);lebeg(i,txt,p>0);eltuntet(i,!0);rajz()});\npal[i].appendChild(n);aktiv.set(i,a)};\nlet lep=most=>{if(vege2)return;let el2=(most-t0)/NpJatekIdo;idoEl.style.transform=`scaleX(${Math.max(0,1-el2)})`;if(el2>=1){vege2=!0;aktiv.forEach((_,i)=>eltuntet(i,!1));let rts=st.rts,ok={score:st.score,hits:st.hits,misses:st.misses,avgMs:rts.length?Math.round(rts.reduce((a,b)=>a+b,0)/rts.length):0,bestMs:rts.length?Math.round(Math.min(...rts)):0,bestCombo:st.bestCombo,ananasz:st.ananasz,egett:st.egett,fonok:st.fonok,arany:st.arany};vege(ok);return}\naktiv.forEach((a,i)=>{most-a.t>a.elet&&eltuntet(i,!1)});if(most>=kov){tesz(most);kov=most+(820-420*Math.min(1,el2))*(.75+Math.random()*.5)}raf=requestAnimationFrame(lep)};\nrajz();raf=requestAnimationFrame(lep);\nreturn()=>{vege2=!0;cancelAnimationFrame(raf);timers.forEach(clearTimeout)}}\nfunction NpJatekPalya(e){let r=ye(null),cb=ye(e.onEnd);cb.current=e.onEnd;I(()=>NpJatekFut(r.current,e.opt,x=>cb.current(x)),[]);return W(`div`,{class:`np-jatek-palya`,ref:r,children:[W(`div`,{class:`np-jatek-fej`,children:[W(`span`,{class:`np-jatek-pont`,children:`0`}),W(`span`,{class:`np-jatek-combo`})]}),W(`div`,{class:`np-jatek-ido`,children:W(`i`,{})}),W(`div`,{class:`np-jatek-racs`,children:Array.from({length:9},(_,i)=>W(`div`,{class:`np-jatek-hely`},i))})]})}\nfunction NpJatekVissza(e){let[n,sn]=F(3),cb=ye(e.onDone);cb.current=e.onDone;I(()=>{if(n<=0){cb.current();return}let t=setTimeout(()=>sn(n-1),700);return()=>clearTimeout(t)},[n]);return W(`div`,{class:`np-jatek-palya np-jatek-vissza`,children:W(`span`,{children:n>0?n:`Rajta!`},n)})}\nfunction NpJatekLista(e){let{rows:rows,me:me}=e;if(!rows.length)return W(`p`,{class:`hint`,children:e.ures});return W(`ol`,{class:`np-jatek-lista`,children:rows.map((x,i)=>W(`li`,{class:x.id===me?`np-jatek-en`:``,children:[W(`span`,{class:`np-jatek-hely-szam`,children:i<3?[`🥇`,`🥈`,`🥉`][i]:`${i+1}.`}),W(NpKep,{kind:`dm`,name:x.name,user:x.id,small:!0}),W(`span`,{class:`np-jatek-nev`,children:[x.id===me?`Te`:x.name,W(`small`,{children:`${x.plays} játék${x.fastest?` · leggyorsabb ${x.fastest} ms`:``}`})]}),W(`strong`,{children:x.best})]},x.id))})}\nfunction NpJatek(){let{data:d,setData:sd,error:er}=$(`/jatek`),[fazis,sf]=F(`menu`),[run,sr]=F(null),[eredm,se]=F(null),[tab,st]=F(`heti`),{busy:b,error:e2,run:futtat}=q(),av=NpAvHook();\nif(!d)return er?W(K,{text:er}):W(`p`,{class:`hint`,children:`Betöltés…`});\nlet heti=d.heti,sajat=heti.findIndex(x=>x.id===d.me),en=heti[sajat],ossz=d.ossz.find(x=>x.id===d.me),bajnok=heti[0],\ninditas=()=>void futtat(async()=>{se(null);let r=await H(`/jatek/start`,{method:`POST`});(d.pizzaImages||[]).forEach(id=>{new Image().src=`/api/pizzas/images/${id}`});sr(r.id);sf(`vissza`)}),\nkesz=x=>{sf(`vege`);se({...x,mentes:!0});futtat(async()=>{let r=await H(`/jatek/${run}/finish`,{method:`POST`,body:{score:x.score,hits:x.hits,misses:x.misses,avgMs:x.avgMs,bestMs:x.bestMs}});sd(r);se({...x,...r.result,mentes:!1})}).then(()=>se(y2=>y2&&{...y2,mentes:!1}))},\nboss=d.boss&&d.boss.id!==d.me?{name:d.boss.name,img:av&&av[d.boss.id]?`/api/avatars/${d.boss.id}/${av[d.boss.id]}`:null}:null;\nif(fazis===`vissza`)return W(y,{children:W(NpJatekVissza,{onDone:()=>sf(`fut`)})});\nif(fazis===`fut`)return W(y,{children:W(NpJatekPalya,{opt:{boss:boss,kepek:d.pizzaImages||[]},onEnd:kesz})});\nlet cel=null;if(eredm&&!eredm.mentes){let i=heti.findIndex(x=>x.id===d.me);cel=i===0?W(`p`,{class:`np-jatek-cel`,children:`👑 Te vagy a hét bajnoka!`}):i>0?W(`p`,{class:`np-jatek-cel`,children:[`Még `,W(`strong`,{children:`${heti[i-1].best-heti[i].best+1} pont`}),`, és megelőzöd: `,heti[i-1].name,` (${i}. hely).`]}):null}\nreturn W(y,{children:[\nW(`div`,{children:[W(`h1`,{children:`Pizza-reflex`}),W(`p`,{class:`hint`,children:`Kapd el a pizzákat, mielőtt kihűlnek! 30 másodperc, minden héten új ranglista.`})]}),\nW(K,{text:e2}),\neredm?W(`section`,{class:`np-jatek-eredmeny`,children:[eredm.record&&!eredm.mentes&&W(`p`,{class:`np-jatek-rekord`,children:eredm.oldBest==null?`🎉 Megvan az első eredményed!`:`🎉 Új egyéni rekord!`}),W(`p`,{class:`np-jatek-nagy`,children:[eredm.score,W(`small`,{children:` pont`})]}),W(`p`,{class:`np-jatek-stat`,children:[`${eredm.hits} találat`,eredm.avgMs?` · átlag ${eredm.avgMs} ms`:``,eredm.bestMs?` · leggyorsabb ${eredm.bestMs} ms`:``,eredm.bestCombo>=3?` · leghosszabb sorozat ${eredm.bestCombo}`:``]}),W(`p`,{children:NpJatekMegjegyzes(eredm)}),eredm.mentes?W(`p`,{class:`hint`,children:`Mentés…`}):cel]}):\nW(`section`,{class:`np-jatek-en-kartya`,children:[W(NpKep,{kind:`dm`,name:d.name,user:d.me,big:!0}),W(`div`,{children:[W(`strong`,{children:`Szia, ${d.name.split(` `).at(-1)}!`}),W(`p`,{class:`hint`,children:ossz?`Rekordod: ${ossz.best} pont${en?` · ezen a héten ${sajat+1}. vagy`:` · ezen a héten még nem játszottál`}`:`Még nem játszottál. Lássuk, milyen gyors vagy!`}),bajnok&&bajnok.id!==d.me&&W(`p`,{class:`hint`,children:`A hét bajnoka: ${bajnok.name} 👑 (${bajnok.best} pont)`})]})]}),\nW(`button`,{type:`button`,class:`button primary np-jatek-start`,disabled:b,onClick:inditas,children:eredm?`Még egy kör!`:`Játék indítása`}),\nW(`details`,{class:`np-jatek-szabaly`,open:!ossz&&!eredm,children:[W(`summary`,{children:`Hogyan kell játszani?`}),W(`ul`,{children:[\nW(`li`,{children:[W(`span`,{class:`np-jatek-ikon`,dangerouslySetInnerHTML:{__html:NpJatekSvg.pizza}}),W(`span`,{children:[`Pizza: koppints rá minél gyorsabban, `,W(`strong`,{children:`10–20 pont`}),`. Ha sorban sokat elkapsz, dupla, aztán tripla pont jár.`]})]}),\nW(`li`,{children:[W(`span`,{class:`np-jatek-ikon`,dangerouslySetInnerHTML:{__html:NpJatekSvg.arany}}),W(`span`,{children:[`Aranypizza: ritka és gyors, `,W(`strong`,{children:`50 pont`}),`.`]})]}),\nboss&&W(`li`,{children:[W(`span`,{class:`np-jatek-ikon np-jatek-ikon-fonok`,children:`👑`}),W(`span`,{children:[`Ha felbukkan ${boss.name.trim().split(/\\s+/).at(-1)}, adj neki egy pacsit: `,W(`strong`,{children:`30 pont`}),`.`]})]}),\nW(`li`,{children:[W(`span`,{class:`np-jatek-ikon`,dangerouslySetInnerHTML:{__html:NpJatekSvg.egett}}),W(`span`,{children:[`Égett pizza: ne nyúlj hozzá, `,W(`strong`,{children:`−20 pont`}),`.`]})]}),\nW(`li`,{children:[W(`span`,{class:`np-jatek-ikon`,dangerouslySetInnerHTML:{__html:NpJatekSvg.ananasz}}),W(`span`,{children:[`Ananász: nálunk nem kell, `,W(`strong`,{children:`−15 pont`}),`.`]})]})]})]}),\nW(`section`,{class:`np-jatek-rangsor`,children:[W(`h2`,{children:`Ranglista`}),W(`div`,{class:`np-jatek-fulek`,role:`tablist`,children:[[`heti`,`Ezen a héten`],[`ossz`,`Minden idők`]].map(([k,l])=>W(`button`,{type:`button`,role:`tab`,\"aria-selected\":tab===k,class:tab===k?`aktiv`:``,onClick:()=>st(k),children:l},k))}),\nW(NpJatekLista,{rows:tab===`heti`?heti:d.ossz,me:d.me,ures:tab===`heti`?`Ezen a héten még senki nem játszott. Legyél te az első!`:`Még senki nem játszott.`}),\ntab===`heti`&&W(`p`,{class:`hint`,children:`A heti ranglista hétfőn indul újra. Ha valaki elveszi tőled az első helyet, szól a telefonod.`})]})]})}\nvar NpBjSzin=[`♠`,`♥`,`♦`,`♣`],NpBjErtek=[`A`,`2`,`3`,`4`,`5`,`6`,`7`,`8`,`9`,`10`,`J`,`Q`,`K`];\nfunction NpBjPakli(){let p=[];for(let i=0;i<4;i++)for(let s of NpBjSzin)for(let v of NpBjErtek)p.push({s,v});for(let i=p.length-1;i>0;i--){let j=Math.floor(Math.random()*(i+1));[p[i],p[j]]=[p[j],p[i]]}return p}\nfunction NpBjOsszeg(k){let t=0,a=0;for(let c of k){if(c.v===`A`){a++;t+=11}else t+=[`J`,`Q`,`K`].includes(c.v)?10:Number(c.v)}while(t>21&&a>0){t-=10;a--}return t}\nvar NpBjBj=k=>k.length===2&&NpBjOsszeg(k)===21;\nfunction NpBjLap(e){let{c:c,rejtett:r}=e;if(r)return W(`span`,{class:`np-bj-lap np-bj-hatlap`,\"aria-label\":`lefordított lap`});let piros=c.s===`♥`||c.s===`♦`;return W(`span`,{class:`np-bj-lap${piros?` piros`:``}`,\"aria-label\":`${c.v}${c.s}`,children:[W(`span`,{class:`np-bj-sarok`,children:[c.v,W(`br`,{}),c.s]}),W(`span`,{class:`np-bj-kozep`,children:c.s})]})}\nfunction NpBjMerleg(){try{return JSON.parse(localStorage.getItem(`npBjMerleg`))||{w:0,l:0,p:0,sor:0,best:0}}catch{return{w:0,l:0,p:0,sor:0,best:0}}}\nfunction NpBlackjack(){let{data:d}=$(`/jatek`),pk=ye(null),huz=()=>{if(!pk.current||pk.current.length<15)pk.current=NpBjPakli();return pk.current.shift()},[en,se]=F([]),[oszto,so]=F([]),[all,sa]=F(`uj`),[uz,su]=F(``),[m,sm]=F(NpBjMerleg),\nvege=(eredm,szoveg)=>{sa(`vege`);su(szoveg);sm(x=>{let y2={...x};eredm===`w`?(y2.w++,y2.sor++,y2.best=Math.max(y2.best,y2.sor)):eredm===`l`?(y2.l++,y2.sor=0):y2.p++;try{localStorage.setItem(`npBjMerleg`,JSON.stringify(y2))}catch{}return y2})},\nujKor=()=>{let e=[huz(),huz()],o=[huz(),huz()];se(e);so(o);su(``);\nif(NpBjBj(e)||NpBjBj(o)){if(NpBjBj(e)&&NpBjBj(o))vege(`p`,`Mindkettőtöknek blackjack. Döntetlen.`);else if(NpBjBj(e))vege(`w`,`Blackjack! 🎉 Nyertél!`);else vege(`l`,`${osztoNev} blackjacket húzott. Vesztettél.`)}else sa(`jatszik`)},\nlapot=()=>{let e=[...en,huz()];se(e);let t=NpBjOsszeg(e);if(t>21)vege(`l`,`${t}, besokalltál. 😬 Vesztettél.`);else if(t===21)megall(e)},\nmegall=(e=en)=>{let o=[...oszto];while(NpBjOsszeg(o)<17)o.push(huz());so(o);let a=NpBjOsszeg(e),b=NpBjOsszeg(o);\nif(b>21)vege(`w`,`${osztoNev} besokallt (${b}). Nyertél! 🎉`);else if(a>b)vege(`w`,`${a} a ${b} ellen. Nyertél! 🎉`);else if(a<b)vege(`l`,`${a} a ${b} ellen. Most ${osztoNev===`Az osztó`?`az osztó`:osztoNev} nyert.`);else vege(`p`,`${a}–${b}, döntetlen.`)},\nbossId=d&&d.boss&&d.boss.id,osztoNev=d&&d.boss&&d.boss.id!==d.me?d.boss.name.trim().split(/\\s+/).at(-1):`Az osztó`,rejt=all===`jatszik`;\nreturn W(y,{children:[W(`div`,{children:[W(`h1`,{children:`Blackjack`}),W(`p`,{class:`hint`,children:`Gyűjts minél közelebb 21-hez, de ne lépd túl! Csak játékból, pénz nélkül.`})]}),\nW(`section`,{class:`np-bj-asztal`,children:[\nW(`div`,{class:`np-bj-sor`,children:[W(`div`,{class:`np-bj-ki`,children:[bossId?W(NpKep,{kind:`dm`,name:d.boss.name,user:bossId,small:!0}):null,W(`span`,{children:[osztoNev===`Az osztó`?`Az osztó`:`${osztoNev} osztja`,oszto.length>0&&W(`strong`,{children:rejt?` ?`:` ${NpBjOsszeg(oszto)}`})]})]}),W(`div`,{class:`np-bj-lapok`,children:oszto.map((c,i)=>W(NpBjLap,{c,rejtett:rejt&&i===1},i))})]}),\nW(`div`,{class:`np-bj-sor`,children:[W(`div`,{class:`np-bj-ki`,children:[d&&W(NpKep,{kind:`dm`,name:d.name,user:d.me,small:!0}),W(`span`,{children:[`Te`,en.length>0&&W(`strong`,{children:` ${NpBjOsszeg(en)}`})]})]}),W(`div`,{class:`np-bj-lapok`,children:en.map((c,i)=>W(NpBjLap,{c},i))})]}),\nuz&&W(`p`,{class:`np-bj-uzenet`,children:uz}),\nall===`uj`&&W(`p`,{class:`np-bj-uzenet`,children:`Nyomd meg az „Osztás” gombot!`})]}),\nall===`jatszik`?W(`div`,{class:`np-bj-gombok`,children:[W(`button`,{type:`button`,class:`button primary`,onClick:lapot,children:`Lapot kérek`}),W(`button`,{type:`button`,class:`button outline`,onClick:()=>megall(),children:`Megállok`})]}):\nW(`button`,{type:`button`,class:`button primary np-jatek-start`,onClick:ujKor,children:all===`uj`?`Osztás`:`Új kör`}),\nW(`p`,{class:`hint np-bj-merleg`,children:`Mérleged ezen a telefonon: ${m.w} győzelem, ${m.l} vereség, ${m.p} döntetlen${m.best>1?` · leghosszabb nyerő sorozat: ${m.best}`:``}`}),\nW(`details`,{class:`np-jatek-szabaly`,children:[W(`summary`,{children:`Szabályok`}),W(`ul`,{class:`np-bj-szabaly`,children:[W(`li`,{children:`A számos lap annyit ér, amennyi rá van írva, a J, Q, K 10-et, az ász 11-et vagy 1-et.`}),W(`li`,{children:`„Lapot kérek”: kapsz még egy lapot. Ha 21 fölé mész, vesztettél.`}),W(`li`,{children:`„Megállok”: az osztó addig húz, amíg legalább 17-e nincs. Akinek közelebb van 21-hez, az nyer.`}),W(`li`,{children:`Ász és tízes értékű lap az első két lapból: blackjack, azonnal nyersz.`})]})]})]})}\nfunction NpJatekok(){let[t,st]=F(()=>{try{return localStorage.getItem(`npJatekFul`)||`reflex`}catch{return`reflex`}}),v=k=>{st(k);try{localStorage.setItem(`npJatekFul`,k)}catch{}};\nreturn W(`div`,{class:`np-jatekok`,children:[W(`div`,{class:`np-jatek-fulek np-jatekok-fulek`,role:`tablist`,children:[[`reflex`,`🍕 Pizza-reflex`],[`bj`,`🃏 Blackjack`]].map(([k,l])=>W(`button`,{type:`button`,role:`tab`,\"aria-selected\":t===k,class:t===k?`aktiv`:``,onClick:()=>v(k),children:l},k))}),t===`bj`?W(NpBlackjack,{}):W(NpJatek,{})]})}\nvar Wn=document.querySelector(`#app`);"]];
var CSS_JATEK = "[href=\"#/jatek\"]{--ikon:url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M12 21L3.5 6.5a14 14 0 0 1 17 0z'/><path d='M5.6 9.8a11 11 0 0 1 12.8 0'/><circle cx='12' cy='12.5' r='1.2'/><circle cx='9.3' cy='11.8' r='.6'/><circle cx='14' cy='15.6' r='.6'/></svg>\")} .np-jatek-en-kartya{display:flex;gap:.875rem;align-items:center}.np-jatek-en-kartya p{margin:.125rem 0 0}.np-jatek-en-kartya strong{font-size:1.125rem} .np-jatek-start{min-height:3.5rem;font-size:1.125rem} .np-jatek-szabaly summary{cursor:pointer;font-weight:600;padding:.25rem 0}.np-jatek-szabaly ul{list-style:none;margin:.5rem 0 0;padding:0;display:grid;gap:.5rem}.np-jatek-szabaly li{display:flex;align-items:center;gap:.625rem;line-height:1.35} .np-jatek-ikon{flex:none;width:2.25rem;height:2.25rem;display:inline-flex;align-items:center;justify-content:center;font-size:1.5rem}.np-jatek-ikon svg{width:100%;height:100%} .np-jatek-palya{display:grid;gap:.625rem;user-select:none;-webkit-user-select:none;touch-action:manipulation;-webkit-tap-highlight-color:transparent} .np-jatek-fej{display:flex;align-items:baseline;justify-content:space-between;gap:.5rem;min-height:2.5rem} .np-jatek-pont{font:700 2.25rem/1 Sansita,Asap Variable,sans-serif;color:#2c4a22} .np-jatek-combo{font-weight:700;color:var(--szurke);font-size:1rem}.np-jatek-combo.np-jatek-tuz{color:#c2410c;animation:np-jatek-pulzus .5s ease-in-out infinite alternate} .np-jatek-ido{height:.5rem;border-radius:999px;background:#e6e1d4;overflow:hidden}.np-jatek-ido i{display:block;height:100%;background:linear-gradient(90deg,#d9442e,#e7a94f,#3f8a3a);transform-origin:left} .np-jatek-racs{display:grid;grid-template-columns:repeat(3,1fr);gap:.625rem;padding:.75rem;border-radius:20px;background:radial-gradient(circle at 50% 120%,#7a3b16,#3b1d0c 70%);box-shadow:inset 0 0 0 4px #5a2c12} .np-jatek-hely{position:relative;aspect-ratio:1;border-radius:50%;background:radial-gradient(circle,#5c2d12 55%,#4a230d);box-shadow:inset 0 4px 10px #0008} .np-jatek-elem{position:absolute;inset:4%;border:0;padding:0;margin:0;background:none;border-radius:50%;cursor:pointer;animation:np-jatek-be .14s ease-out;touch-action:manipulation} .np-jatek-elem svg,.np-jatek-elem img{width:100%;height:100%;display:block;border-radius:50%;object-fit:cover;pointer-events:none} .np-jatek-pizza img{box-shadow:0 0 0 4px #e7a94f} .np-jatek-arany{filter:drop-shadow(0 0 10px #ffd95a)} .np-jatek-fonok img,.np-jatek-mono{box-shadow:0 0 0 4px #ffd95a,0 0 16px #ffd95a} .np-jatek-mono{width:100%;height:100%;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#3f8a3a;color:#fff;font:700 1.75rem Sansita,sans-serif} .np-jatek-sapka{position:absolute;top:-22%;left:50%;transform:translateX(-50%) rotate(-8deg);font-size:1.75rem;pointer-events:none} .np-jatek-kapott{animation:np-jatek-ki .18s ease-in forwards}.np-jatek-el{animation:np-jatek-hul .15s ease-in forwards} .np-jatek-lebeg{position:absolute;left:50%;top:30%;transform:translateX(-50%);font:700 1.375rem Sansita,sans-serif;pointer-events:none;animation:np-jatek-fel .7s ease-out forwards;z-index:2;text-shadow:0 2px 4px #0009;white-space:nowrap}.np-jatek-lebeg.jo{color:#fff}.np-jatek-lebeg.rossz{color:#ff8a7a} .np-jatek-raz .np-jatek-racs{animation:np-jatek-razas .25s} .np-jatek-vissza{min-height:60vh;place-items:center}.np-jatek-vissza span{font:700 5rem Sansita,sans-serif;color:#d9442e;animation:np-jatek-be .35s ease-out} .np-jatek-eredmeny{text-align:center;display:grid;gap:.375rem;border:2px solid var(--zold);border-radius:16px;padding:1rem}.np-jatek-eredmeny p{margin:0} .np-jatek-nagy{font:700 3.5rem/1 Sansita,Asap Variable,sans-serif;color:#2c4a22}.np-jatek-nagy small{font-size:1.25rem} .np-jatek-rekord{font-weight:700;color:#c2410c;font-size:1.125rem}.np-jatek-stat{color:var(--szurke);font-size:.9375rem}.np-jatek-cel{font-size:1.0625rem;margin-top:.25rem!important} .np-jatek-fulek{display:flex;gap:.375rem;background:#efeadf;border-radius:999px;padding:.25rem}.np-jatek-fulek button{flex:1;border:0;background:none;border-radius:999px;padding:.5rem;font:inherit;font-weight:600;color:var(--szurke);cursor:pointer}.np-jatek-fulek .aktiv{background:#fff;color:inherit;box-shadow:0 1px 3px #0002} .np-jatek-rangsor{display:grid;gap:.75rem}.np-jatek-rangsor h2{margin:0}.np-jatek-rangsor>p{margin:0} .np-jatek-lista{list-style:none;margin:0;padding:0;display:grid;gap:.375rem}.np-jatek-lista li{display:flex;align-items:center;gap:.625rem;padding:.5rem .75rem;border:1px solid var(--vonal);border-radius:12px}.np-jatek-lista li.np-jatek-en{border-color:var(--zold);background:#eef6ea} .np-jatek-hely-szam{width:1.75rem;text-align:center;font-weight:700;font-size:1.125rem}.np-jatek-nev{flex:1;display:grid;min-width:0}.np-jatek-nev small{color:var(--szurke);font-size:.8125rem}.np-jatek-lista strong{font:700 1.25rem Sansita,sans-serif} @keyframes np-jatek-be{from{transform:scale(.3);opacity:0}to{transform:scale(1);opacity:1}} @keyframes np-jatek-ki{to{transform:scale(1.25);opacity:0}} @keyframes np-jatek-hul{to{transform:scale(.4);opacity:0}} @keyframes np-jatek-fel{from{opacity:1;transform:translate(-50%,0)}to{opacity:0;transform:translate(-50%,-2.5rem)}} @keyframes np-jatek-pulzus{to{transform:scale(1.08)}} @keyframes np-jatek-razas{25%{transform:translateX(-6px)}75%{transform:translateX(6px)}} @media (prefers-reduced-motion:reduce){.np-jatek-elem,.np-jatek-lebeg,.np-jatek-combo{animation:none!important}} .np-jatekok{display:grid;gap:1.25rem}.np-jatekok:has(.np-jatek-palya) .np-jatekok-fulek{display:none} .np-bj-asztal{background:radial-gradient(circle at 50% 30%,#2f7a3a,#1d5226);border-radius:20px;padding:1rem;display:grid;gap:1rem;color:#fff;box-shadow:inset 0 0 0 4px #5a2c12} .np-bj-sor{display:grid;gap:.5rem}.np-bj-ki{display:flex;align-items:center;gap:.5rem;font-weight:600}.np-bj-ki strong{font:700 1.25rem Sansita,sans-serif;margin-left:.25rem} .np-bj-lapok{display:flex;flex-wrap:wrap;gap:.375rem;min-height:5.75rem} .np-bj-lap{position:relative;width:4rem;height:5.75rem;border-radius:8px;background:#fff;color:#1d1d1d;box-shadow:0 2px 6px #0005;animation:np-jatek-be .2s ease-out;flex:none}.np-bj-lap.piros{color:#c62828} .np-bj-sarok{position:absolute;top:.25rem;left:.375rem;font-weight:700;font-size:.9375rem;line-height:1.05;text-align:center}.np-bj-kozep{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:2rem} .np-bj-hatlap{background:repeating-linear-gradient(45deg,#d9442e 0 6px,#b8321f 6px 12px);border:3px solid #fff} .np-bj-uzenet{margin:0;text-align:center;font:700 1.25rem Sansita,sans-serif} .np-bj-gombok{display:grid;grid-template-columns:1fr 1fr;gap:.625rem}.np-bj-gombok .button{min-height:3.5rem;font-size:1.0625rem;max-width:none} .np-bj-merleg{margin:0}.np-bj-szabaly{list-style:disc!important;padding-left:1.25rem!important}.np-bj-szabaly li{display:list-item!important}";
/** Csak pultos munkakör: szűkített menü (Beosztás, Mikor dolgoznál?, Csere, Profilom), bérezés nélkül. */
var FRONT_PATCHES_PULTOS = [
	[
		"var Wn=document.querySelector(`#app`);",
		"var NpCsakPultos=e=>!!e&&e.role===`employee`&&e.isPultos&&!e.isPizzaiolo;\nvar NpPultosMenu=[{id:`beosztas`,label:`Beosztás`},{id:`mikor`,label:`Mikor dolgoznál?`},{id:`csere`,label:`Csere`},{id:`profil`,label:`Profilom`}];\nvar NpPultosLepesek=[\n{t:`Üdv a Napolizza appban!`,x:`Megmutatom pár lépésben, mi hol van. Bármikor kihagyhatod.`},\n{p:`beosztas`,t:`Beosztás`,x:`Itt látod a jóváhagyott beosztást, a saját napjaid ki vannak emelve. Ha beteg vagy, a saját napodnál nyisd le az „Egyéb” részt. Ha egy kolléga beteg, itt jelenik meg, hogy be tudsz-e ugrani helyette.`},\n{p:`mikor`,t:`Mikor dolgoznál?`,x:`A határidőig jelöld be, mely napokon érsz rá: koppints egyszer, ha dolgoznál, kétszer, ha nem tudsz. Ebből készül a beosztás.`},\n{p:`csere`,t:`Csere`,x:`Ha nem érsz rá egy beosztott napodon, itt átadhatod egy kollégának. Ha ő elfogadja és a tulajdonos jóváhagyja, a beosztás magától átíródik.`},\n{p:`profil`,t:`Profilom: kapcsold be az értesítéseket!`,x:`Itt kapcsolhatod be, hogy a telefonod szóljon az új beosztásról, a cserékről és a határidőkről. Itt változtathatod meg a jelszavadat is. Jó munkát!`}];\nfunction NpBeugras(){let{data:t,setData:sd}=$(`/home`),{busy:b,error:er,run:run}=q(),[ok,sok]=F(``);if(!t)return null;return W(y,{children:[W(K,{text:er}),W(K,{text:ok,kind:`ok`}),t.claimable.map(s=>W(`section`,{class:`notice kezdo-kell`,children:[W(`p`,{children:[W(`strong`,{children:`Helyettes kell! `}),`${s.name} beteg: `,W(`strong`,{children:NpKezdoNap(s.day,t.today)}),`, `,...NpKezdoMunka(s.job,s.time)]}),s.note&&W(`p`,{class:`hint`,children:`„${s.note}”`}),W(`div`,{class:`swap-buttons`,children:W(Y,{label:`Beugrom helyette`,primary:!0,disabled:b,ask:!0,title:`Beugrasz ${s.name} helyett?`,text:`${NpKezdoNap(s.day,t.today)}${s.time?`, ${NpKezdoIdo(s.time)}`:``} (${s.job}). A beosztás átíródik a nevedre.`,onConfirm:()=>void run(async()=>{sd(await H(`/sick/${s.id}/claim`,{method:`POST`,body:{}}));sok(`Köszönjük! Beírtunk a beosztásba.`)})})})]},s.id))]})}\nvar Wn=document.querySelector(`#app`);"
	],
	[
		"h=(m.unshift({id:`kezdolap`,label:`Kezdőlap`},{id:`uzenetek`,label:`Üzenetek`}),m.push({id:`jatek`,label:`Játék`},{id:`sugo`,label:`Súgó`}),",
		"np=NpCsakPultos(e),h=(np?m=NpPultosMenu:(m.unshift({id:`kezdolap`,label:`Kezdőlap`},{id:`uzenetek`,label:`Üzenetek`}),m.push({id:`jatek`,label:`Játék`},{id:`sugo`,label:`Súgó`})),"
	],
	[
		"I(()=>{o&&B(R())===3?",
		"I(()=>{o&&!NpCsakPultos(e)&&B(R())===3?"
	],
	[
		"W(NpUzenetJelzo,{page:h,sub:a}),W(NpTeendoJelzo,{page:h}),W(NpBetegJelzo,{page:h}),",
		"!np&&W(NpUzenetJelzo,{page:h,sub:a}),!np&&W(NpTeendoJelzo,{page:h}),W(NpBetegJelzo,{page:h,cel:np?`beosztas`:`kezdolap`}),"
	],
	[
		"return t&&t.count>0&&e.page!==`kezdolap`?",
		"return t&&t.count>0&&e.page!==e.cel?"
	],
	[
		"X(t.first.day)}). `,W(`a`,{href:`#/kezdolap`",
		"X(t.first.day)}). `,W(`a`,{href:`#/${e.cel}`"
	],
	[
		"h===`beosztas`&&W(gn,{admin:p,",
		"np&&h===`beosztas`&&W(NpBeugras,{}),h===`beosztas`&&W(gn,{admin:p,"
	],
	[
		"W(NpBemutato,{admin:p,page:h})",
		"W(NpBemutato,{admin:p,page:h,pultos:np})"
	],
	[
		"lep=NpBemutatoLepesek(!1)",
		"lep=e.pultos?NpPultosLepesek:NpBemutatoLepesek(!1)"
	],
	[
		"location.hash=`#/kezdolap`}\nfunction tovabb",
		"location.hash=e.pultos?`#/beosztas`:`#/kezdolap`}\nfunction tovabb"
	],
	[
		"t.role===`employee`&&t.payType===`hourly`&&W(`div`",
		"t.role===`employee`&&!NpCsakPultos(t)&&t.payType===`hourly`&&W(`div`"
	],
	[
		"W(NpProfilkep,{}),W(NpErtesites,{}),",
		"!NpCsakPultos(t)&&W(NpProfilkep,{}),W(NpErtesites,{pultos:NpCsakPultos(t)}),"
	],
	[
		"function NpErtesites(){",
		"function NpErtesites(e){"
	],
	[
		"ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál, és ha új üzeneted jön.`",
		"${e.pultos?`és ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál.`:`ha közeleg a határidő, ameddig be kell jelölnöd, mikor dolgoznál, és ha új üzeneted jön.`}`"
	],
	[
		"[v,y]=F(String(t?.hourlyRate??``))",
		"[v,y]=F(String((NpCsakPultos(t)?null:t?.hourlyRate)??``))"
	],
	[
		"c&&W(NpSzintValaszto,{value:NpSz,onValue:NpSzS}),W(`fieldset`,{children:[W(`legend`,{children:`Bérezés`})",
		"c&&W(NpSzintValaszto,{value:NpSz,onValue:NpSzS}),u&&!c?W(`p`,{class:`notice`,children:`Csak pultosként a Beosztást, a Mikor dolgoznál? és a Csere oldalt látja, meg a saját profilját. Keresetet nem kell megadni.`}):W(`fieldset`,{children:[W(`legend`,{children:`Bérezés`})"
	],
	[
		"f===`daily`?W(`div`,{class:`pair`",
		"u&&!c?null:f===`daily`?W(`div`,{class:`pair`"
	],
	[
		"W(`span`,{class:`person-pay`,children:Nn(e)})",
		"!(e.isPultos&&!e.isPizzaiolo)&&W(`span`,{class:`person-pay`,children:Nn(e)})"
	],
	[
		"!m.sick&&t.clock?.placeSet&&",
		"!m.sick&&(!m.noClock||m.clock)&&t.clock?.placeSet&&"
	],
	[
		"}];\nreturn T.filter(x=>x.w)}",
		"},\n{c:`Csapat`,w:a,t:`Mit lát az, aki csak pultos?`,l:[`Akinél a munkakörnél csak a Pultos van bejelölve, az a Beosztást, a Mikor dolgoznál? és a Csere oldalt látja, meg a saját profilját.`,`Keresetet nem kell megadni neki, és a Kereset oldalon sem szerepel. Műszakot sem kell indítania.`,`Ha bejelölöd nála a Pizzaiolo munkakört is, és megadod a bérét, a teljes appot látja.`],o:`csapat`}];\nreturn T.filter(x=>x.w)}"
	]
];
var FRONT_PATCHES_LETSZAM = [
	[
		"var Wn=document.querySelector(`#app`);",
		"function NpLetszamSum(d){let t=[];return d.forEach((e,i)=>{let l=t.at(-1);l&&l.a===e.needPizzaiolo&&l.b===e.needPultos?l.v=i:t.push({a:e.needPizzaiolo,b:e.needPultos,e:i,v:i})}),t.map(e=>`${e.e===0&&e.v===6?`minden nap`:e.e===e.v?et[e.e]:`${et[e.e]}–${et[e.v]}`} ${e.a} pizzaiolo, ${e.b} pultos`).join(`; `)}\nfunction NpLetszam(e){let[t,n]=F(e.days),{busy:r,error:i,run:a}=q(),nyit=e.opening.at(-1)?.days,v=(d,j,k)=>W(`select`,{\"aria-label\":`${$e[d]}: ${j}`,value:String(on(t[d],j)),onChange:x=>n(t.with(d,{...t[d],...sn(j,Number(x.currentTarget.value))})),children:Array.from({length:21},(_,y)=>W(`option`,{value:String(y),selected:y===on(t[d],j),children:y},y))},k);\nreturn W(`details`,{children:[W(`summary`,{children:[`Napi létszám: `,NpLetszamSum(e.days)]}),W(`form`,{onSubmit:x=>{x.preventDefault(),a(async()=>{await H(`/admin/schedule/staffing`,{method:`PUT`,body:{days:t}}),e.onSaved()})},children:[W(`div`,{class:`np-letszam`,children:[W(`div`,{class:`np-letszam-fej`,\"aria-hidden\":`true`,children:[W(`span`,{children:`Hány ember kell?`}),W(`span`,{children:`Pizzaiolo`}),W(`span`,{children:`Pultos`})]}),$e.map((x,d)=>W(`div`,{children:[W(`span`,{children:[x,nyit&&!nyit[d]&&W(`small`,{children:` zárva`})]}),v(d,`pizzaiolo`,`a`),v(d,`pultos`,`b`)]},x))]}),W(`p`,{class:`hint`,children:`Minden hétre ez érvényes, kivéve azokat a napokat, ahol a naptárban külön átírtad. A pénteki délutános pizzaiolo ezen felül van.`}),W(K,{text:i}),W(`button`,{type:`submit`,class:`button primary`,disabled:r,children:`Napi létszám mentése`})]})]})}\nvar Wn=document.querySelector(`#app`);"
	],
	[
		"W(un,{staffing:n.staffing,onSaved:()=>void o()},JSON.stringify(n.staffing))",
		"W(NpLetszam,{days:n.staffingDays,opening:n.opening,onSaved:()=>void o()},JSON.stringify(n.staffingDays))"
	],
	[
		"}];\nreturn T.filter(x=>x.w)}",
		"},\n{c:`Beosztás`,w:a,t:`Hány pultos és pizzaiolo kell egy nap?`,l:[`A Beosztás oldalon nyisd le a „Napi létszám” részt.`,`Hétfőtől vasárnapig minden naphoz válaszd ki, hány pizzaiolo és hány pultos kell, aztán mentsd el.`,`A javaslat ennyi embert oszt be, és a program ehhez képest jelzi, ha hiányzik valaki.`,`Ha csak egyetlen napon kell több vagy kevesebb ember, koppints a naptárban arra a napra, és ott írd át.`],o:`beosztas`}];\nreturn T.filter(x=>x.w)}"
	]
];
var CSS_LETSZAM = ".np-letszam{display:grid;gap:.5rem;max-width:26rem}.np-letszam>div{display:grid;grid-template-columns:1fr 5.5rem 5.5rem;gap:.5rem;align-items:center}.np-letszam>div>span{font-weight:600}.np-letszam>.np-letszam-fej{font-size:.875rem;align-items:end}.np-letszam small{font-weight:400}.np-letszam>div>span::first-letter{text-transform:uppercase}.np-letszam select{min-height:2.75rem;font-weight:700}";
/** Kereset (csak a tulajdonosnál): a pultban szerzett bér külön, mert külön kasszából megy. */
var FRONT_PATCHES_PULTBER = [
	[
		"function qt({pay:e}){",
		"function NpVanPult(p){return(p.pultDays??0)>0||(p.pultPay??0)!==0}\nfunction NpPultBer({pay:p}){if(!NpVanPult(p))return null;let most=p.earned!==p.total,sor=(t,v,e)=>W(`div`,{children:[W(`dt`,{children:t}),W(`dd`,{children:[G(v),most&&W(`small`,{children:`eddig ledolgozva ${G(e)}`})]})]});return W(`section`,{class:`np-pultber`,children:[W(`h3`,{children:`Melyik kasszából jár?`}),W(`dl`,{class:`facts`,children:[sor(`Pultban, ${p.pultDays}\u00a0nap`,p.pultPay,p.pultEarned),sor(`Pizzaiolóként, ${p.longDays+p.shortDays+p.afternoonDays-p.pultDays}\u00a0nap`,p.total-p.pultPay,p.earned-p.pultEarned)]}),p.lines.some(x=>x.kind===null)&&W(`p`,{class:`hint`,children:`A beosztás nélküli napra írt pótlék vagy levonás a pizzaiolós részben van.`})]})}\nfunction qt({pay:e}){"
	],
	["function Kt({line:e}){", "function Kt({line:e,hol:hol}){"],
	["W(`span`,{children:Gt(e)})", "W(`span`,{children:[Gt(e),hol&&e.pult&&` · pultban`]})"],
	["children:W(Kt,{line:e})}),o===e.day&&", "children:W(Kt,{line:e,hol:!0})}),o===e.day&&"],
	["children:[W(qt,{pay:i}),W(NpKifizetes,", "children:[W(qt,{pay:i}),W(NpPultBer,{pay:i}),W(NpKifizetes,"],
	["t.archived&&`, archivált`]}),t.paid>0", "t.archived&&`, archivált`]}),NpVanPult(t.pay)&&W(`span`,{class:`pay-note`,children:[`pultban `,W(`strong`,{class:`np-pult-ossz`,children:G(t.pay.pultPay)}),`, pizzaiolóként ${G(t.pay.total-t.pay.pultPay)}`]}),t.paid>0"],
	["W(`strong`,{children:G(s)})]}),t.people.some(x=>x.paid>0)", "W(`strong`,{children:G(s)})]}),t.people.some(x=>NpVanPult(x.pay))&&W(`p`,{class:`pay-sum`,children:[`Ebből pultban `,W(`strong`,{children:G(t.people.reduce((a,x)=>a+x.pay.pultPay,0))})]}),t.people.some(x=>x.paid>0)"],
	[
		"}];\nreturn T.filter(x=>x.w)}",
		"},\n{c:`Kereset`,w:a,t:`Mennyit keresett valaki a pultban?`,l:[`A Kereset oldalon a név alatt külön látod, mennyi jár a pultban és mennyi pizzaiolóként töltött napokért.`,`Koppints a névre: a „Melyik kasszából jár?” résznél a napok száma is ott van, a napok listájában pedig látszik, melyik nap volt pultban.`,`A bér és a végösszeg ettől nem változik. A napra írt pótlék, levonás és a túlóra ahhoz számít, amit aznap dolgozott.`],o:`kereset`}];\nreturn T.filter(x=>x.w)}"
	]
];
var CSS_PULTBER = ".np-pultber{display:grid;gap:.5rem;margin:.25rem 0 1rem;padding:.875rem;border:1px solid var(--vonal);border-radius:10px;background:#fff}.np-pultber h3{margin:0;font-size:1.0625rem}.np-pultber .facts,.np-pultber p{margin:0}.np-pultber small{display:block;font-weight:400;font-size:.875rem}.np-pult-ossz{white-space:nowrap}";
/** Focis pizzák: kártya az aznap dolgozóknak, havi összesítő a tulajdonosnak. */
var FRONT_PATCHES_FOCIS = [
	["var Wn=document.querySelector(`#app`);", "function NpFocis(){let[t,st]=F(null),[v,sv]=F(``),[ed,sed]=F(!1),{busy:b,error:er,run:run}=q();I(()=>{let g=()=>{document.hidden||H(`/focis`).then(st,()=>void 0)};g();document.addEventListener(`visibilitychange`,g);return()=>document.removeEventListener(`visibilitychange`,g)},[]);if(!t?.works)return null;\nif(t.count!==null&&!ed)return W(`section`,{class:`np-focis np-focis-kesz`,children:[W(`p`,{children:[`Mai focis pizzák: `,W(`strong`,{children:`${t.count} db`}),W(`span`,{class:`hint`,children:` · ${t.by} írta be`})]}),W(`button`,{type:`button`,class:`button quiet`,onClick:()=>{sv(String(t.count));sed(!0)},children:`Javítom`})]});\nreturn W(`form`,{class:`np-focis`,onSubmit:x=>{x.preventDefault();void run(async()=>{if(!/^\\d{1,3}$/.test(v.trim()))throw Error(`Írj be egy számot. Ha nem volt focis pizza, írj 0-t.`);st(await H(`/focis`,{method:`POST`,body:{day:t.day,count:Number(v)}}));sed(!1)})},children:[W(`h2`,{children:`Hány focis pizza volt ma?`}),W(`p`,{class:`hint`,children:`Az egész napi darabszámot írd be. Napközben is beírhatod, zárásig javítható. Ha nem volt, írj 0-t.`}),W(`div`,{class:`np-focis-sor`,children:[W(`input`,{type:`text`,inputMode:`numeric`,maxLength:3,\"aria-label\":`Focis pizzák száma ma`,placeholder:`db`,value:v,onInput:x=>sv(x.currentTarget.value)}),W(`button`,{type:`submit`,class:`button primary`,disabled:b||!v.trim(),children:b?`Mentés…`:`Mentem`}),ed&&W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>sed(!1),children:`Mégse`})]}),W(K,{text:er})]})}\nfunction NpFocisNap({x:x,ment:ment,busy:b}){let[ed,sed]=F(!1),[v,sv]=F(``);return W(`li`,{children:W(`div`,{class:`kezdo-sor`,children:[W(`span`,{children:[`${X(x.day)}, ${Z(x.day)}: `,x.count===null?W(`span`,{class:x.missing?`kezdo-beteg`:`hint`,children:`nincs beírva`}):W(`strong`,{children:`${x.count} db`}),x.by&&W(`span`,{class:`hint`,children:` · ${x.by}`})]}),ed?W(`form`,{class:`np-focis-sor`,onSubmit:e=>{e.preventDefault();void ment(x.day,v).then(ok=>ok&&sed(!1))},children:[W(`input`,{type:`text`,inputMode:`numeric`,maxLength:3,\"aria-label\":`Darabszám`,value:v,onInput:e=>sv(e.currentTarget.value)}),W(`button`,{type:`submit`,class:`button primary`,disabled:b||!v.trim(),children:`Mentem`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>sed(!1),children:`Mégse`})]}):W(`button`,{type:`button`,class:`button quiet`,onClick:()=>{sv(x.count===null?``:String(x.count));sed(!0)},children:x.count===null?`Beírom`:`Javítom`})]})})}\nfunction NpFocisHavi(){let[m,sm]=F(R().slice(0,7)),[t,st]=F(null),[dij,sd]=F(null),{busy:b,error:er,run:run}=q();I(()=>{let el=!0;void run(async()=>{let d=await H(`/admin/focis/${m}`);el&&st(d)});return()=>{el=!1}},[m]);let lep=n=>{let[y,h]=m.split(`-`).map(Number);st(null);sd(null);sm(new Date(Date.UTC(y,h-1+n,1)).toISOString().slice(0,7))},nev=new Intl.DateTimeFormat(`hu-HU`,{year:`numeric`,month:`long`,timeZone:`UTC`}).format(new Date(`${m}-01T00:00:00Z`)),szam=(v,max)=>{let s=String(v).replace(/[\\s.]/g,``);if(!/^\\d{1,6}$/.test(s)||Number(s)>max)throw Error(`Írj be egy egész számot.`);return Number(s)},ment=(day,v)=>{let ok=!1;return run(async()=>{st(await H(`/admin/focis/${m}/days/${day}`,{method:`PUT`,body:{count:szam(v,500)}}));ok=!0}).then(()=>ok)},hiany=t?t.days.filter(x=>x.missing).length:0;\nreturn W(`section`,{class:`np-focis-havi`,children:[W(`h2`,{children:`Focis pizzák`}),W(`div`,{class:`kezdo-sor`,children:[W(`button`,{type:`button`,class:`button quiet`,disabled:b,\"aria-label\":`Előző hónap`,onClick:()=>lep(-1),children:`‹`}),W(`strong`,{children:nev}),W(`button`,{type:`button`,class:`button quiet`,disabled:b||m>=R().slice(0,7),\"aria-label\":`Következő hónap`,onClick:()=>lep(1),children:`›`})]}),W(K,{text:er}),t&&W(y,{children:[W(`p`,{class:`np-focis-ossz`,children:[W(`strong`,{children:`${t.total} db`}),t.amount!==null&&[` · neked jár: `,W(`strong`,{children:G(t.amount)})]]}),hiany>0&&W(`p`,{class:`kezdo-beteg`,children:`${hiany} napnál hiányzik a szám.`}),\ndij===null?W(`p`,{class:`hint`,children:[t.rate===null?`Még nincs megadva, mennyi jár pizzánként. `:`Pizzánként ${G(t.rate)}. `,W(`button`,{type:`button`,class:`np-link`,onClick:()=>sd(t.rate===null?``:String(t.rate)),children:t.rate===null?`Megadom`:`Átírom`})]}):W(`form`,{class:`np-focis-dij`,onSubmit:e=>{e.preventDefault();void run(async()=>{st(await H(`/admin/focis/${m}/rate`,{method:`PUT`,body:{rate:szam(dij,1e5)}}));sd(null)})},children:[W(J,{label:`Pizzánként jár (Ft)`,hint:`Ettől a hónaptól érvényes: ${nev}. A korábbi hónapok nem változnak. Csak te látod.`,children:W(`input`,{type:`text`,inputMode:`numeric`,value:dij,onInput:e=>sd(e.currentTarget.value)})}),W(`div`,{class:`np-focis-sor`,children:[W(`button`,{type:`submit`,class:`button primary`,disabled:b||!dij.trim(),children:`Mentem`}),W(`button`,{type:`button`,class:`button quiet`,disabled:b,onClick:()=>sd(null),children:`Mégse`})]})]}),\nt.days.length===0?W(`p`,{class:`hint`,children:`Ebben a hónapban még nem volt nyitvatartási nap.`}):W(`details`,{class:`np-focis-napok`,children:[W(`summary`,{children:`Napok: beírás és javítás`}),W(`ul`,{class:`kezdo-lista`,children:t.days.map(x=>W(NpFocisNap,{x:x,ment:ment,busy:b},x.day))})]})]})]})}\nvar Wn=document.querySelector(`#app`);"],
	[")})})]},s.id)),mai,gyors,adm&&W(NpHelyBeall,", ")})})]},s.id)),!adm&&W(NpFocis,{}),mai,gyors,adm&&W(NpFocisHavi,{}),adm&&W(NpHelyBeall,"],
	["np&&h===`beosztas`&&W(NpBeugras,{}),", "np&&h===`beosztas`&&W(NpFocis,{}),np&&h===`beosztas`&&W(NpBeugras,{}),"],
	["}];\nreturn T.filter(x=>x.w)}", "},\n{c:`Kezdőlap`,w:!a,t:`Mi az a focis pizza?`,l:[`A sportklub pizzái, amik nincsenek a pénztárgépben. Ha ma dolgozol, a kezdőlapon megjelenik egy kártya, oda írd be, hány volt.`,`Naponta egy szám kell, elég, ha egyikőtök beírja. Ha nem volt, írj 0-t. Aznap még javítható.`],o:`kezdolap`},\n{c:`Kezdőlap`,w:a,t:`Hol látom a focis pizzákat?`,l:[`A kezdőlapon a „Focis pizzák” résznél: havi összesen, és hogy mennyi jár neked utána.`,`A „Napok” lenyitásával látod, ki mennyit írt be, és melyik nap hiányzik. Itt te is beírhatod vagy javíthatod bármelyik napot.`,`A pizzánkénti összeget csak te látod.`],o:`kezdolap`}];\nreturn T.filter(x=>x.w)}"]
];
var CSS_FOCIS = ".np-focis{display:grid;gap:.625rem;padding:1rem;border:2px solid var(--paradicsom);border-radius:14px;background:#fff}.np-focis h2,.np-focis p{margin:0}.np-focis-sor{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}.np-focis-sor input{width:6rem;min-height:3rem;font-size:1.25rem;text-align:center}.np-focis-sor .button{width:auto}.np-focis-kesz{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;border:1px solid var(--vonal);padding:.625rem 1rem}.np-focis-kesz .button{width:auto;min-height:2.5rem}.np-focis-havi{display:grid;gap:.5rem}.np-focis-havi h2,.np-focis-havi p{margin:0}.np-focis-ossz{font-size:1.25rem}.np-focis-dij{display:grid;gap:.5rem}.np-link{background:none;border:0;padding:.5rem 0;font:inherit;color:inherit;text-decoration:underline;cursor:pointer}.np-focis-napok summary{cursor:pointer;padding:.5rem 0;font-weight:600}";
app.get(FRONT_FILE, async (c) => {
	const res = await c.env.ASSETS.fetch(new Request(new URL(FRONT_FILE, c.req.url)));
	if (!res.ok) return res;
	let body = await res.text();
	for (const [from, to] of [...FRONT_PATCHES, ...FRONT_PATCHES_2, ...FRONT_PATCHES_3, ...FRONT_PATCHES_IDO, ...FRONT_PATCHES_4, ...FRONT_PATCHES_PUSH, ...FRONT_PATCHES_PIZZA, ...FRONT_PATCHES_NYITAS, ...FRONT_PATCHES_KEZDO, ...FRONT_PATCHES_MUSZAK, ...FRONT_PATCHES_SZINT, ...FRONT_PATCHES_SZEP, ...FRONT_PATCHES_KIFIZ, ...FRONT_PATCHES_CHAT, ...FRONT_PATCHES_TEENDO, ...FRONT_PATCHES_MEGHIVO, ...FRONT_PATCHES_SUGO, ...FRONT_PATCHES_JATEK, ...FRONT_PATCHES_PULTOS, ...FRONT_PATCHES_LETSZAM, ...FRONT_PATCHES_PULTBER, ...FRONT_PATCHES_FOCIS]) body = body.replace(from, () => to);
	const afternoon = timeLabel(hoursOn(await readOpeningHours(c.env.DB).catch(() => [DEFAULT_HOURS]), today()).delutanos);
	body = body.replaceAll("csak délután (17–21)", () => `csak délután (${afternoon})`);
	const headers = new Headers(res.headers);
	headers.delete("ETag");
	headers.delete("Content-Length");
	headers.set("Cache-Control", "no-cache");
	return new Response(body, { status: 200, headers });
});
app.all("*", async (c) => {
	const res = await c.env.ASSETS.fetch(c.req.raw);
	if (!(res.headers.get("Content-Type") ?? "").startsWith("text/html")) return res;
	// A telepíthető app (kezdőképernyő) és az iPhone-os értesítések ehhez kellenek.
	return new HTMLRewriter().on("head", { element(head) {
		head.append('<link rel="manifest" href="/manifest.webmanifest" /><meta name="apple-mobile-web-app-capable" content="yes" /><meta name="mobile-web-app-capable" content="yes" /><meta name="apple-mobile-web-app-title" content="Napolizza" />', { html: true });
	} }).transform(res);
});
// \0virtual:cloudflare/worker-entry
var worker_entry_default = {
	fetch: app.fetch,
	/** Naponta reggel (cron): emlékeztető a jelölési határidőre. */
	scheduled(event, env, ctx) {
		const when = new Date(event.scheduledTime ?? Date.now());
		if (event.cron && event.cron !== "0 7 * * *") {
			ctx.waitUntil(lateWatch(env.DB, when).catch((error) => console.error(JSON.stringify({ message: "Késés-figyelő hiba", error: String(error?.stack ?? error) }))));
			return;
		}
		ctx.waitUntil(deadlineReminders(env.DB, when).catch((error) => console.error(JSON.stringify({ message: "Emlékeztető hiba", error: String(error?.stack ?? error) }))));
	}
};
export { worker_entry_default as default };
