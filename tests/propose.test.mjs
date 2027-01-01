// A beosztás-javaslat (propose) próbái. Futtatás: npm test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
const part = source.slice(source.indexOf("var LEVEL_TARGET ="), source.indexOf("// src/schedule.ts\n"));
const propose = new Function(`${part}\nreturn propose;`)();

const day = (n, more) => ({ day: `2027-01-${String(n).padStart(2, "0")}`, kind: "short", needPizzaiolo: 1, needPultos: 1, needDelutanos: 0, ...more });
const person = (id, jobs, days, more) => ({
	id,
	isPizzaiolo: jobs.includes("z"),
	isPultos: jobs.includes("p"),
	available: new Set(days.map((d) => d.day)),
	afternoonOnly: new Set(),
	fixed: { long: 0, short: 0 },
	...more
});
const on = (result, d, job) => result.get(d.day).filter((item) => item.job === job).map((item) => item.userId).toSorted();

test("a csak pultos minden bejelölt napján pultba kerül, akkor is, ha már többet dolgozott", () => {
	const days = [1, 2, 3, 4, 5, 6].map((n) => day(n));
	const result = propose(days, [
		person("mindketto1", "zp", days),
		person("mindketto2", "zp", days),
		person("csakpultos", "p", days, { fixed: { long: 0, short: 10 } })
	]);
	for (const d of days) {
		assert.deepEqual(on(result, d, "pultos"), ["csakpultos"]);
		assert.equal(on(result, d, "pizzaiolo").length, 1);
	}
});

test("olyan napon is ő kerül pultba, amikor nem kell pizzaiolo", () => {
	const days = [1, 2, 3].map((n) => day(n, { needPizzaiolo: 0 }));
	const result = propose(days, [person("mindketto", "zp", days, { level: 3 }), person("csakpultos", "p", days)]);
	for (const d of days) assert.deepEqual(result.get(d.day), [{ userId: "csakpultos", job: "pultos" }]);
});

test("ha több csak pultos jelöli ugyanazt a napot, egymás közt egyenletesen osztoznak", () => {
	const days = [1, 2, 3, 4].map((n) => day(n));
	const result = propose(days, [person("mindketto", "zp", days), person("a", "p", days), person("b", "p", days)]);
	const pult = days.flatMap((d) => on(result, d, "pultos"));
	assert.deepEqual(pult.toSorted(), ["a", "a", "b", "b"]);
});

test("amikor a csak pultos nem ér rá, más kerül a pultba", () => {
	const days = [1, 2].map((n) => day(n));
	const result = propose(days, [person("z", "z", days), person("mindketto", "zp", days), person("csakpultos", "p", [days[0]])]);
	assert.deepEqual(on(result, days[0], "pultos"), ["csakpultos"]);
	assert.deepEqual(on(result, days[1], "pultos"), ["mindketto"]);
});
