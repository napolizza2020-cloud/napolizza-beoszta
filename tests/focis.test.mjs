// A focis pizzák kártyái bekerülnek a kiszolgált felületbe, és az összeg nincs beleírva. Futtatás: npm test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../worker/index.js";

const path = "/assets/index-COghpdJm.js";
const env = { ASSETS: { fetch: async () => new Response(readFileSync(new URL(`../public${path}`, import.meta.url), "utf8")) }, DB: {} };

test("a focis kártya a dolgozó, az összesítő a tulajdonos kezdőlapjára kerül", async () => {
	const res = await worker.fetch(new Request(`http://localhost${path}`), env, {});
	assert.equal(res.status, 200);
	const body = await res.text();
	for (const part of ["function NpFocis(", "!adm&&W(NpFocis,{})", "adm&&W(NpFocisHavi,{})", "np&&h===`beosztas`&&W(NpFocis,{})", "Mi az a focis pizza?"]) assert.ok(body.includes(part), part);
});
