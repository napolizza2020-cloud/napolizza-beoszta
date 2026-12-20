# Napolizza beosztás

A Napolizza pizzéria beosztás-programja: https://napolizza.beosztas.workers.dev

Ez a tároló a **2026. december 19-én élesben futó változat** (Cloudflare verzió `d8aafc30`) biztonsági másolata.
A kódot közvetlenül a Cloudflare-en futó programból mentettük ki, és soronként ellenőriztük, hogy egyezik vele.

## Mi van benne

| Hely | Mi ez |
|---|---|
| `worker/index.js` | A szerver oldal (Cloudflare Worker, [Hono](https://hono.dev)): belépés, csapat, ráérés, beosztás, kereset, készlet, teendők, oktatóanyagok. |
| `public/` | A képernyők (amit a böngésző/telefon letölt): `index.html`, ikonok, betűk, és a lefordított felület az `assets/` mappában. |
| `schema.sql` | Az adatbázis (D1, `napolizza-db`) szerkezete. |
| `wrangler.jsonc` | Cloudflare-beállítások: adatbázis, fájltároló (R2, `napolizza-anyagok`), képernyők. |

## Fontos: a felület javításai a szerverben vannak

A felület eredeti forráskódja nincs meg, csak a lefordított változat (`public/assets/index-COghpdJm.js` és `index-DLL1E4Mc.css`).
Ezért a 2026-12-19-i módosításokat (péntek hosszú nap, délutános műszak 17–21, „pénteken csak délután” ráérés, Teendők előrébb a menüben)
a szerver teszi bele a felületbe, amikor a böngésző letölti: lásd `worker/index.js` végén a `FRONT_PATCHES`, `FRONT_PATCHES_2`, `FRONT_PATCHES_3`
és `CSS_EXTRA` részeket. A műszakcsere oldala (Csere menüpont, 2026-12-20) a `FRONT_PATCHES_4`-ben van, a szerver oldala a `src/swaps.ts` résznél. Az értesítések a telefonra (2026-12-20) a `src/push.ts` résznél és a `FRONT_PATCHES_PUSH`-ban vannak; a `/sw.js` és a `/manifest.webmanifest` fájlt a szerver adja, a napi határidő-emlékeztetőt a `triggers.crons` (reggel 7 UTC) indítja. Ezek szövegcserék; ha a `public/assets` fájljait valaha lecseréled egy újrafordított felületre, ezeket is át kell nézni.

**Ne töltsd fel egy régebbi saját forrásból a programot**, mert az eltüntetné ezeket a módosításokat.

## Kipróbálás és élesítés

```sh
npm install
npm run check    # lefordítja és ellenőrzi, de nem tölt fel semmit
npm run dev      # helyi próba
npm run deploy   # ÉLESÍTÉS – csak ha biztos vagy benne
```

Az élesítéshez be kell lépni a Cloudflare-fiókba (`npx wrangler login`).
Visszaállítás: a Cloudflare felületén (Workers → napolizza → Deployments) bármelyik korábbi verzió visszatehető.
