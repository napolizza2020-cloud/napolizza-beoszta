// A pultban szerzett kereset külön bontása (monthPay). Futtatás: npm test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
const part = source.slice(source.indexOf("// src/lib/pay.ts\n"), source.indexOf("/** Táblázatkezelőben a ="));
const hours = [13, 13, 13, 13, 10, 10, 10].map((from, i) => ({ from: from * 60, to: (i === 6 ? 20 : 21) * 60 }));
const monthPay = new Function("DEFAULT_HOURS", "hoursOn", "spanHours", "timeLabel", "weekday", `${part}\nreturn monthPay;`)(
	{ hours, delutanos: { from: 1020, to: 1260 } },
	(list) => list[0],
	(span) => (span.to - span.from) / 60,
	() => "17–21",
	(day) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7
);

const daily = { payType: "daily", longDayRate: 30000, shortDayRate: 20000, hourlyRate: 0, longHours: 12, shortHours: 8 };
const work = (job, kind = "short") => ({ kind, afternoon: job === "délutános", pult: job === "pultos" });
const change = (more) => ({ absent: false, hours: null, adjustment: 0, note: "", ...more });
const LAST = "2027-01-31";

test("a pultban töltött napok bére külön látszik, az összeg nem változik", () => {
	const pay = monthPay(daily, new Map([["2027-01-06", work("pultos")], ["2027-01-07", work("pizzaiolo")], ["2027-01-09", work("pultos", "long")]]), new Map(), LAST);
	assert.equal(pay.total, 70000);
	assert.equal(pay.pultPay, 50000);
	assert.equal(pay.pultDays, 2);
});

test("a pultos nap pótléka és túlórája a pulthoz számít, a beosztás nélküli nap pótléka nem", () => {
	const pay = monthPay(
		daily,
		new Map([["2027-01-06", work("pultos")]]),
		new Map([["2027-01-06", change({ adjustment: -1000, note: "x" })], ["2027-01-20", change({ adjustment: 5000, note: "y" })]]),
		LAST,
		undefined,
		new Map([["2027-01-06", { overtime: 24, late: 0, early: 0 }]])
	);
	assert.equal(pay.pultPay, 20000 - 1000 + 1000);
	assert.equal(pay.total, 25000);
});

test("ha nem dolgozott a pultos napján, az nem számít bele", () => {
	const pay = monthPay(daily, new Map([["2027-01-06", work("pultos")]]), new Map([["2027-01-06", change({ absent: true })]]), LAST);
	assert.equal(pay.pultPay, 0);
	assert.equal(pay.pultDays, 0);
});

test("az eddig ledolgozott pultos kereset csak a mai napig számol", () => {
	const pay = monthPay(daily, new Map([["2027-01-06", work("pultos")], ["2027-01-13", work("pultos")]]), new Map(), "2027-01-10");
	assert.equal(pay.pultPay, 40000);
	assert.equal(pay.pultEarned, 20000);
});
