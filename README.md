# Sirna Dijitaalaa Bulchiinsa Buufata Konkolaataa Mootummaa

Sirna guutuu (web, responsive, mobile-friendly) bulchiinsa buufata konkolaataa mootummaa:
galmee konkolaataa, kaffaltii fi eeyyama ba'umsaa (**APPROVE EXIT** button tokkoon),
sakatta'iinsa dirree fi tasaa, daashboordii yeroo qabatamaa, xiinxala galii, gabaasa,
beeksisa, audit trail fi backup. Afaan ijoon **Afaan Oromoo** (English ni jira).

*A complete government vehicle-station management system. Afaan Oromoo is the primary
UI language; English is available from the language switch.*

---

## Jalqabuu / Quick start

Node.js **22.13+** barbaachisa (SQLite Node keessatti ijaarameera — database server dabalataa hin barbaachisu).

```bash
npm install
```

```bash
npm run seed:demo        # data agarsiisaa guyyoota 90 (dirqama miti / optional)
```

```bash
npm start                # http://localhost:3000
```

Seed malee yoo jalqabde, herregni `sysadmin` ofumaan uumama; jechi icciitii isaa console irratti
maxxanfama (ykn `ADMIN_PASSWORD` environment variable fayyadami) fi seensa jalqabaa irratti jijjiiramuu qaba.

**Herrega agarsiisaa (demo)** — jechi icciitii hundaaf: `Buufata2026`

| Maqaa | Gahee |
|---|---|
| `bulchaa` | Bulchaa Buufataa (Station Administrator) |
| `kaffaltii1` … `kaffaltii4` | Hojjetaa Kaffaltii (Payment Officer) |
| `sakattaa1`, `sakattaa2` | Sakatta'aa Dirree (Field Inspector) |
| `sysadmin` | System Administrator |

> Herregoonni demo kun qormaataaf qofa. Production keessatti `npm run seed:demo` hin fayyadamin.

## Qormaata / Testing

```bash
npm test                 # API, business rules, RBAC, security (67 tests)
```

```bash
npm run test:e2e         # browser end-to-end (Playwright + Chromium) — 19 checks
```

---

## Adeemsa hojii ijoo / Core workflows

### Kaffaltii fi ba'umsa (Payment Officer)
1. Fuula **Kaffaltii & Ba'umsa** bani → lakkoofsa gabatee galchi (sirni haala galmee isaa dursee agarsiisa).
2. **APPROVE EXIT** cuqaasi. Sirni galmaa'uu fi haala konkolaataa mirkaneessa, kaffaltii (route fee) fi
   ba'umsa transaction tokkoon galmeessa, lakkoofsa transaction (`EX-YYYYMMDD-NNNNN`), maqaa hojjetaa fi
   yeroo kuusa, ragaa ba'umsaa (receipt, print) agarsiisa. Hayyama bulchaa ykn hojjetaa biraa hin barbaachisu.
- Konkolaataa hin galmoofne / dhaabbate / tajaajila irraa ba'e → dhorkama, akeekkachiisni bulchaaf ergama.
- Transaction irra deddeebi'amu: idempotency key (cuqaasa lama/retry) fi daqiiqaa dhorkaa (`exit_cooldown_minutes`).
- Online payment hin jiru: kaffaltiin harkaan fudhatama; button sun mirkaneessa hojjetaati.

### Sirreeffama / haqamuu transaction
Transaction xumurame hin haqamu, hin jijjiiramu (database trigger illee ni dhorka). Hojjetaan (kan ofii qofa)
ykn bulchaan gaaffii *void/correct* dhiyeessa → bulchaan **Hayyama** keessatti mirkaneessa ykn dida.
Hangi jalqabaa ni kuufama; `effective_amount` fi `status` qofatu jijjiirama; tarkaanfiin hundi audit trail keessa jira.

### Konkolaataa fi dirqama tajaajilaa
Galmee: gabatee, abbaa, konkolaachisaa, gosa, kallattii. Kallattii jijjiiruu, tajaajila dhaabuu/itti fufuu,
tajaajila irraa baasuu **gaaffii jijjiiramaa + hayyama bulchaa** malee hin danda'amu (trigger ni dhorka).
Konkolaataan hin haqamu (seenaan ni eegama). Jijjiiramni hundi seenaa konkolaataa keessatti kuufama.

### Sakatta'iinsa dirree fi tasaa
Fuula mobile-friendly: gabateen barbaadi → galmee sirnaa fi seenaa kaffaltii/ba'umsaa ilaali → haala argame,
kallattii argame, konkolaachisaa, imaltoota, **GPS**, **suuraa** fi yaada galmeessi. Sirni ofumaan adda baasa:
konkolaataa hin galmoofne, kallattii hayyamameen ala, osoo dhaabbatee hojii irra jiraachuu, tajaajila dhaabuu,
**kaffaltii galmeeffame malee ba'uu**, konkolaachisaa wal hin simne. Bu'aan daashboordii fi akeekkachiisaan bulchaa gaha.
Bulchaan yoo galmeesse "sakatta'iinsa tasaa" jedhamee kuufama.

### Daashboordii, xiinxala, gabaasa
Daashboordiin SSE (Server-Sent Events) fayyadamee yeroo qabatamaatti haaromfama. Lakkoofsi hundi database irraa
herregama. Galiin eegamu = konkolaataa hojii irra jiru × kaffaltii kallattii × imala eegamu guyyaatti; har'aaf
akkaataa seenaa sa'aatii hojii (fedhii imaltootaa) irratti hanga ammaatti eegamutti qoodama.
Xiinxala: guyyaa-guyyaa, eegamu vs dhugaa, kallattii (indeksii fedhii), konkolaataa, hojjetaa kaffaltii,
sa'aatii hojii, guyyaa torbee, tajaajila xiqqaa, tajaajila dhaabe, gadi bu'iinsa hin eegamne, transaction shakkisiisaa.
Gabaasa guyyaa/torbee/ji'aa/waggaa — print fi CSV.

### Beeksisa ofumaan (alerts)
Galii gadi bu'u (sa'aatii walfakkaataa guyyoota 7 wajjin), hojjetaa transaction xiqqaa galmeessu (hiriyoota fi seenaa isaa wajjin),
konkolaataa guyyoota N tajaajila hin kennine, transaction irra deddeebi'amu, gaaffii/mirkaneessa sirreeffamaa,
kallattii ala socho'uu, garaagarummaa sakatta'iinsaa, konkolaataa hin galmoofne. Xiinxalli yeroo yeroon (`analysis_interval_minutes`) ofumaan gaggeeffama.

---

## Gahee fi hayyama (RBAC)

| Gocha | Bulchaa Buufataa | Hojjetaa Kaffaltii | Sakatta'aa Dirree | System Admin |
|---|:-:|:-:|:-:|:-:|
| APPROVE EXIT / seensa galmeessuu | – | ✔ | seensa qofa | – |
| Transaction ilaaluu | hunda | kan ofii | – | – |
| Sirreeffama gaafachuu / murteessuu | ✔ / ✔ | kan ofii / – | – | – |
| Konkolaataa, kallattii, hayyama jijjiiramaa | ✔ | ilaaluu | ilaaluu | – |
| Sakatta'iinsa | tasaa | – | dirree (kan ofii ilaala) | – |
| Daashboordii, xiinxala, gabaasa, akeekkachiisa | ✔ | – | – | – |
| Fayyadamtoota, qindaa'ina, backup | – | – | – | ✔ |
| Audit trail | ✔ | – | – | ✔ |

Hayyamni API endpoint hunda irratti server irratti mirkanaa'a (`src/security.js` → `PERMISSIONS`).

## Nageenya / Security
- Jecha icciitii: scrypt + salt; imaammata jecha icciitii; jecha yeroo seensa jalqabaatti jijjiiruun dirqama.
- Session: token random, database keessatti hash qofa; cookie `HttpOnly`, `SameSite=Strict` (`COOKIE_SECURE=1` → `Secure`); umurii fi idle timeout.
- Herrega cufuu yaalii dogoggoraa booda; login rate-limit; CSRF header; CSP fi security headers.
- Audit trail: append-only, **hash-chained** (jijjiiramni ni beekama — *Audit Trail → mirkaneessi*).
- Database triggers: transaction haquu/jijjiiruu, audit haquu, route/status hayyama malee jijjiiruu ni dhorku.
- Suuraan: gosa (magic bytes) fi hamma ni mirkanaa'a; authenticated route qofaan dhiyaata.
- Backup: `VACUUM INTO` ofumaan (`backup_interval_hours`), `backup_retention` hanga kuufamu; System Admin download gochuu danda'a.

## Qindaa'ina / Configuration

| Variable | Default | |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | |
| `DB_PATH` | `data/station.db` | SQLite file |
| `DATA_DIR` | `data/` | uploads (suuraa) |
| `BACKUP_DIR` | `backups/` | |
| `STATION_TZ` | `Africa/Addis_Ababa` | guyyaa/sa'aatii herreguuf |
| `ADMIN_PASSWORD` | random | jecha jalqabaa `sysadmin` |
| `COOKIE_SECURE` | – | `1` yoo HTTPS duuba jiraate |
| `TRUST_PROXY` | – | reverse proxy duuba (e.g. `1`) |

Qindaa'inni hojii (daqiiqaa dhorkaa ba'umsa lammataa, daangaa akeekkachiisaa, sa'aatii hojii, session, backup)
UI keessaa **Qindaa'ina** (System Admin) irraa jijjiirama.

Production: HTTPS duuba (nginx/Caddy) fiigsi, `COOKIE_SECURE=1`, `TRUST_PROXY=1`, `backups/` bakka biraatti garagalchi.

## Caasaa / Structure

```
src/
  app.js, server.js        Express app, schedulers (analysis, backups)
  db.js                    schema, integrity triggers, default settings
  security.js              auth, sessions, RBAC permission matrix, headers
  audit.js                 hash-chained audit trail
  services/                exits, vehicles, inspections, analytics, alerts, reports, backup
  routes/                  REST API (auth, admin, operations, insights + SSE stream)
public/                    SPA (vanilla JS modules, no build step), Afaan Oromoo + English
scripts/seed-demo.js       demo data · scripts/e2e.js  browser end-to-end test
test/                      node:test API suite
```

Hubachiisa: Sirni kun queue management fi online payment **hin qabu** (akka ulaagaatti).
