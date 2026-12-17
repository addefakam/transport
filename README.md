# Sirna Dijitaalaa Bulchiinsa Buufata Konkolaataa Mootummaa

Sirna guutuu (web, responsive, mobile-friendly) bulchiinsa buufata konkolaataa mootummaa:
galmee konkolaataa, kaffaltii fi eeyyama ba'umsaa (**APPROVE EXIT** button tokkoon),
sakatta'iinsa dirree fi tasaa, daashboordii yeroo qabatamaa, xiinxala galii, gabaasa,
beeksisa, audit trail fi backup. **Vercel + Neon PostgreSQL** irratti hojjeta. Afaan ijoon **Afaan Oromoo** (English ni jira).

*A complete government vehicle-station management system. Afaan Oromoo is the primary
UI language; English is available from the language switch.*

---

## Deployment: Vercel + Neon PostgreSQL

Sirni kun **Vercel** (serverless) fi **Neon PostgreSQL** irratti hojjeta. SQLite hin fayyadamu.

| Kutaa | Bakka |
|---|---|
| Frontend (`public/`) | Vercel CDN |
| API (`api/index.js` → Express `src/app.js`) | Vercel Function (`/api/*`) |
| Database | Neon PostgreSQL (`DATABASE_URL`) |
| Xiinxala / qulqulleessuu guyyaa guyyaan | Vercel Cron → `/api/cron/daily` |

**1. Neon:** Project uumi → *Connection string* (**pooled**, `-pooler` jedhu) garagalchi.

**2. Vercel → Project → Settings → Environment Variables:**

| Variable | Barbaachisaa | |
|---|---|---|
| `DATABASE_URL` | ✔ | Neon pooled connection string (`postgres://…-pooler…/neondb?sslmode=require`) |
| `ADMIN_PASSWORD` | ✔ | jecha icciitii jalqabaa `sysadmin` (seensa jalqabaatti jijjiiramuu qaba) |
| `CRON_SECRET` | ✔ | iccitii dheeraa random; Vercel Cron ofumaan `Authorization: Bearer …` erga |
| `STATION_TZ` | – | default `Africa/Addis_Ababa` |
| `PG_POOL_MAX` | – | default `3` Vercel irratti |

Neon integration Vercel keessaa yoo fayyadamte, `DATABASE_URL` ofumaan galma'a.

**3. Deploy:** GitHub repo Vercel irratti walitti hidhi (Framework preset: *Other*). `vercel.json` qindaa'ina hunda qaba:
build yeroo `npm run db:migrate` schema uuma/haaromsa; `public/` CDN irraa; `/api/*` gara function tokkootti.
Schema-n request jalqabaa irrattis ofumaan mirkanaa'a (idempotent, advisory lock).

**4.** `https://<project>.vercel.app` bani → `sysadmin` + `ADMIN_PASSWORD` → jecha haaraa → fayyadamtoota uumi.

### Serverless irratti maaltu jijjiirame
- **Yeroo qabatamaa:** taateewwan (ba'umsa, akeekkachiisa, sakatta'iinsa…) gabatee `live_events` keessatti kuufamu;
  browser-n `/api/live?after=<id>` sekondii 4 4n ilaala (tab dhokatee yoo jiraate 20). Instance hundaa irratti hojjeta.
- **Xiinxala ofumaan:** daashboordiin yoo banamu, `analysis_interval_minutes` keessatti yeroo tokko qofa (claim atomic)
  ni gaggeeffama; Vercel Cron guyyaatti (21:15 UTC = 00:15 Finfinnee) xiinxala, qulqulleessa session fi `live_events` hojjeta.
- **Suuraa sakatta'iinsaa:** disk dhaabbataa waan hin jirreef PostgreSQL (`inspection_photos`, bytea) keessatti kuufama.
- **Backup:** Neon **point-in-time restore** (history) ofumaan; dabalataan System Admin **Backup → Daataa guutuu buusi**
  irraa export guutuu (JSON gzip, snapshot tokko) buusuu danda'a. Export hundi galmaa'a, audit trail keessa jira.

## Misooma naannoo / Local development

PostgreSQL (16+) naannoo ykn Neon branch tokko fayyadami.

```bash
npm install
```

```bash
export DATABASE_URL=postgres://postgres@localhost:5432/postgres
```

```bash
npm run seed:demo        # data agarsiisaa guyyoota 90 (dirqama miti) — `-- --force` database ni haqa!
```

```bash
npm start                # http://localhost:3000 (schema ofumaan uumama)
```

Seed malee yoo jalqabde, herregni `sysadmin` ofumaan uumama; `ADMIN_PASSWORD` yoo hin kennamne jechi icciitii
console irratti maxxanfama, seensa jalqabaa irratti jijjiiramuu qaba.

**Herrega agarsiisaa (demo)** — jechi icciitii hundaaf: `Buufata2026`

| Maqaa | Gahee |
|---|---|
| `bulchaa` | Bulchaa Buufataa (Station Administrator) |
| `kaffaltii1` … `kaffaltii4` | Hojjetaa Kaffaltii (Payment Officer) |
| `sakattaa1`, `sakattaa2` | Sakatta'aa Dirree (Field Inspector) |
| `qorataa1`, `qorataa2` | Qorataa (Surveyor) — qorannoo geejjibaa qofa |
| `sysadmin` | System Administrator |

> Herregoonni demo kun qormaataaf qofa. Database production irratti `npm run seed:demo` hin fayyadamin.

## Qormaata / Testing

Qormaanni PostgreSQL barbaada (`TEST_DATABASE_URL`, default `postgres://postgres@localhost:5432/postgres`).
Qormaata tokko tokkoon schema adda (`t_xxxx`) uumee booda haqa — data jiru hin tuqu.

```bash
npm test                 # API, business rules, RBAC, security, live feed, cron (78 tests)
```

```bash
npm run test:e2e         # browser end-to-end (Playwright + Chromium) — 28 checks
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

### Konkolaataa mirkaneessi (Vehicle check — `#check`)
Sakatta'aan dirree fi bulchaan buufataa lakkoofsa gabatee barreessanii konkolaataan **nagahee qabee sirriin ba'e moo**
ilaalu. Murtii: **SIRRIIN BA'E** (nagahee seera keessaa qaba), **NAGAHEE HIN QABU**, **HIN GALMOOFNE**, **DHAABBATE**,
**TAJAAJILA IRRAA BA'E**. Kana malees: odeeffannoo konkolaataa, nagahee 10 dhumaa, yaalii ba'umsaa dhorkaman,
sakatta'iinsota 5 dhumaa fi seenaa konkolaataa. Mallattoo "Sakatta'iinsa galmeessi" gabatee guutee fuula sakatta'iinsaa banu.
Mirkaneessi hundi audit trail keessatti galmaa'a. Seera nagahee: Qindaa'ina → *Nagaheen sa'aatii meeqaaf hojjeta*
(`receipt_valid_hours`; 0 = nagahee guyyaa har'aa qofa, 1–168 = sa'aatii darban keessaa).

### Daashboordii, xiinxala, gabaasa
Daashboordiin feed taateewwanii (`/api/live`, polling) fayyadamee yeroo qabatamaatti haaromfama. Lakkoofsi hundi database irraa
herregama. Galiin eegamu = konkolaataa hojii irra jiru × kaffaltii kallattii × imala eegamu guyyaatti; har'aaf
akkaataa seenaa sa'aatii hojii (fedhii imaltootaa) irratti hanga ammaatti eegamutti qoodama.
Xiinxala: guyyaa-guyyaa, eegamu vs dhugaa, kallattii (indeksii fedhii), konkolaataa, hojjetaa kaffaltii,
sa'aatii hojii, guyyaa torbee, tajaajila xiqqaa, tajaajila dhaabe, gadi bu'iinsa hin eegamne, transaction shakkisiisaa.
Gabaasa guyyaa/torbee/ji'aa/waggaa — print fi CSV.

### Qorannoo dhiyeessitoota geejjibaa (Transport provider survey)
Appii addaa **Qorannoo Geejjibaa** (`/qorannoo/`) keessatti qofa argama (sirna buufataa guutuu `/` keessa hin jiru):

- **Qorannoo haaraa** — dhiyeessaa geejjibaa magaalaa keessaa hunda (taaksii, baajaajii, motora, awtoobisii,
  ride-hailing, fe'umsa, gaarii…) galmeessuuf unka mobile-friendly: eenyummaa, abbummaa, waldaa, bakka (kutaa magaalaa,
  ganda, **GPS**), konkolaattota (waliigala / hojii irra / teessoo / umurii), hojjettoota (dubartii dabalatee), sa'aatii hojii,
  imala, tarii, imaltoota guyyaatti, hayyama fi inshuraansii, **lakkoofsa gabatee** (buufata irratti galmaa'uun isaanii ofumaan
  ni ilaalama), rakkoolee fi quufinsa (1–5). Barreeffamni hin galmoofne (draft) bilbila irratti ni eegama.
  Galmee walfakkaataa (hayyama, bilbila ykn maqaa + kutaa tokko) ofumaan akeekkachiisa — mirkaneessuu barbaachisa.
- **Galmee qorannoo** — barbaacha, calalii (gosa, kutaa, haala, guyyaa), CSV export; galmee tokkoon tokkoon isaa
  seenaa jijjiiramaa guutuu (eenyu, yoom, maal jijjiire) qaba. Qorataan galmee ofii sa'aatii `survey_edit_hours` (48) keessatti
  sirreessuu danda'a; bulchaan yeroo kamiyyuu. Bulchaan **mirkaneessa** ykn sababaan **archive** godha — galmeen hin haqamu.
- **Xiinxala qorannoo** — dhiyeessitoota, konkolaattota, teessoo, imaltoota fi imala guyyaa; gosaan, kutaa magaalaatiin,
  abbummaan; hayyama/inshuraansii (hayyama irra darbe dabalatee); gabatee buufata irratti galmaa'e %; hojjettoota dubartii;
  konkolaattota tajaajila irra jiran sa'aatiin; rakkoolee; quufinsa; adeemsa qorannoo fi qorataadhaan; kutaalee ammallee
  hin qoratamin (`survey_areas` qindaa'ina keessatti).

Gaheen haaraa **Qorataa (surveyor)** qorannoo qofa hojjeta (kan ofii ilaala). Sakatta'aan dirrees qorannoo galmeessuu danda'a.

### Galmee konkolaattota magaalaa (City vehicle register)
Appii **Qorannoo Geejjibaa** (`/qorannoo/`) keessatti fuulota sadii dabalataa — konkolaataa geejjibaa magaalaa keessaa **hunda**
(buufata kan fayyadamus kan hin fayyadamnes) profaayilii guutuu **tokkoon** galmeessuuf:

- **Konkolaataa galmeessi** — gabatee, koodii naannoo, lakkoofsa shaasii (VIN) fi motoraa; gosa, oomishaa, moodeela, bara,
  halluu, teessoo, fe'umsa, boba'aa, haala; abbaa (maqaa, bilbila, ID, kutaa magaalaa, ganda — galmee qorannoo dhiyeessaa
  wajjin walqabachiisuu ni danda'ama); konkolaachiftoota (hanga 10, hayyama fi guyyaa xumuraa); sanadoota (inshuraansii,
  qorannoo waggaa/boloo, hayyama geejjibaa fi guyyaa xumuraa); bakka/karaa hojii; suuraa fuula duraa fi cinaa.
  Unki bilbila irratti hojjeta, draft ni eegama.
- **Konkolaataan tokko lama hin galmaa'u**: gabatee, shaasii ykn motorri walfakkaatu (qubee guddaa/xiqqaa fi iddoo duwwaa
  osoo hin ilaalin) galmee duraa agarsiisee ni dida. Profaayiliin hin haqamu — archive qofa; jijjiiramni hundi seenaa keessatti hafa.
- Buufata irratti galmaa'uun ofumaan (gabateedhaan) ni mul'ata; galmee qorannoo dhiyeessaa irraa
  "Konkolaataa dhiyeessaa kanaa galmeessi" jedhu cuqaasuun abbaan ofumaan guutama; unka qorannoo irratti gabatee galmee kana keessaa filachuun ni danda'ama.
- **Galmee konkolaattotaa** — barbaacha (gabatee, abbaa, oomishaa, shaasii…), calalii (gosa, kutaa, haala sanadaa, haala), CSV.
- **Xiinxala konkolaattotaa** — gosaan, kutaa magaalaatiin, umuriin, boba'aan, haalaan; haala sanadootaa
  (sirrii / guyyaa 30 keessatti / irra darbe / hin beekamu) fi tarree sanadoota **irra darbanii fi dhiyaatti xumuramanii**
  (hayyama konkolaachisaa dabalatee). Guyyaan hin galmoofne "hin beekamu" malee "irra darbe" hin lakkaa'amu.

API: `/api/city-vehicles` (`POST`, `GET`, `/:id`, `PUT /:id`, `/:id/status`, `/:id/photo/front|side`, `/lookup`, `/alerts`, `/stats`, `/export.csv`, `/meta`).

### Appii dirree: Qorannoo Geejjibaa (`/qorannoo/`) — bilbila irratti buufamuu danda'a
Qorannoo dhiyeessitootaa fi galmee konkolaattotaa qofa kan qabu appii addaa: **`https://<site>/qorannoo/`**.
Herrega, API fi daataan sirna guutuu wajjin tokko. Sirni buufataa guutuun (`/`) fuulota qorannoo fi galmee konkolaattotaa **hin qabu**;
qorataan sirna guutuu seene gara appii kanaatti qajeelfama.

- Bilbila irratti menu gadii (tab bar); fuulonni buufataa (daashboordii, kaffaltii…) hin mul'atan.
- **Buusuu (install):** Android/Chrome irratti "Appii buusi" cuqaasi; iPhone irratti Safari → Share → *Add to Home Screen*.
  Sirni guutuun (`/`) illee akkasuma buufamuu danda'a (mallattoo adda addaa qabu).
- Interneetii malee appiin ni banama (fuulota/skiriptiin kan dhumaa ni eegama); unkaaleen bilbila irratti ni hafu,
  garuu erguun interneetii barbaada. Interneetiin yoo jiraate fooyya'iinsi haaraan battalumatti mul'ata.
- Gaheen hojii kana hin qabne (Hojjetaa Kaffaltii, System Admin) ergaa "appiin kun gahee keetiif miti" fi linkii sirna guutuu argata.
- Domain mataa ofii (fkn. `qorannoo.magaalaa.gov.et`) Vercel → Domains irratti qofa qindaa'a; koodiin hin jijjiiramu.

### Beeksisa ofumaan (alerts)
Galii gadi bu'u (sa'aatii walfakkaataa guyyoota 7 wajjin), hojjetaa transaction xiqqaa galmeessu (hiriyoota fi seenaa isaa wajjin),
konkolaataa guyyoota N tajaajila hin kennine, transaction irra deddeebi'amu, gaaffii/mirkaneessa sirreeffamaa,
kallattii ala socho'uu, garaagarummaa sakatta'iinsaa, konkolaataa hin galmoofne. Xiinxalli yeroo yeroon (`analysis_interval_minutes`, daashboordii/feed irraa) fi guyyaatti Vercel Cron-n ofumaan gaggeeffama.

---

## Gahee fi hayyama (RBAC)

| Gocha | Bulchaa Buufataa | Hojjetaa Kaffaltii | Sakatta'aa Dirree | Qorataa | System Admin |
|---|:-:|:-:|:-:|:-:|:-:|
| APPROVE EXIT / seensa galmeessuu | – | ✔ | seensa qofa | – | – |
| Transaction ilaaluu | hunda | kan ofii | – | – | – |
| Sirreeffama gaafachuu / murteessuu | ✔ / ✔ | kan ofii / – | – | – | – |
| Konkolaataa, kallattii, hayyama jijjiiramaa | ✔ | ilaaluu | ilaaluu | – | – |
| Sakatta'iinsa | tasaa | – | dirree (kan ofii ilaala) | – | – |
| Konkolaataa mirkaneessi (`#check`) | ✔ | – | ✔ | – | – |
| Daashboordii, xiinxala, gabaasa, akeekkachiisa | ✔ | – | – | – | – |
| Qorannoo geejjibaa: galmeessuu | ✔ | – | ✔ | ✔ | – |
| Qorannoo: galmee ilaaluu | hunda | – | kan ofii | kan ofii | – |
| Qorannoo: mirkaneessuu / archive / xiinxala / CSV | ✔ | – | – | – | – |
| Konkolaataa magaalaa: galmeessuu | ✔ | – | ✔ | ✔ | – |
| Konkolaataa magaalaa: galmee ilaaluu | hunda | – | kan ofii | kan ofii | – |
| Konkolaataa magaalaa: mirkaneessuu / archive / xiinxala / CSV | ✔ | – | – | – | – |
| Fayyadamtoota, qindaa'ina, export daataa | – | – | – | – | ✔ |
| Audit trail | ✔ | – | – | – | ✔ |

Hayyamni API endpoint hunda irratti server irratti mirkanaa'a (`src/security.js` → `PERMISSIONS`).

## Nageenya / Security
- Jecha icciitii: scrypt + salt; imaammata jecha icciitii; jecha yeroo seensa jalqabaatti jijjiiruun dirqama.
- Session: token random, database keessatti hash qofa; cookie `HttpOnly`, `SameSite=Strict`, Vercel/HTTPS irratti `Secure`; umurii fi idle timeout.
- Herrega cufuu yaalii dogoggoraa booda; login rate-limit; CSRF header; CSP fi security headers.
- Audit trail: append-only, **hash-chained** (jijjiiramni ni beekama — *Audit Trail → mirkaneessi*).
- PostgreSQL triggers (plpgsql): transaction haquu/jijjiiruu/`TRUNCATE`, audit haquu, route/status hayyama malee jijjiiruu ni dhorku.
- Concurrency: ba'umsi `SELECT … FOR UPDATE` (row lock) fi unique index-n transaction lama akka hin uumamne eega.
- Suuraan: gosa (magic bytes) fi hamma (3 MB) ni mirkanaa'a; authenticated route qofaan dhiyaata.
- Cron endpoint `CRON_SECRET` malee hin banamu. Neon wajjin TLS (`sslmode=require`).
- Backup: Neon point-in-time restore + export JSON guutuu (System Admin).

## Qindaa'ina / Configuration

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | – | **barbaachisaa** — PostgreSQL / Neon connection string |
| `ADMIN_PASSWORD` | random | jecha jalqabaa `sysadmin` |
| `CRON_SECRET` | – | `/api/cron/daily` eeguuf (Vercel Cron) |
| `STATION_TZ` | `Africa/Addis_Ababa` | guyyaa/sa'aatii herreguuf |
| `PG_POOL_MAX` | `3` (Vercel) / `10` | hamma pool connection |
| `PG_SCHEMA` | – | schema biraa (naannoo qofa; Neon pooler hin deeggaru) |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | `npm start` qofaaf |
| `TEST_DATABASE_URL` | localhost | qormaataaf |

Qindaa'inni hojii (daqiiqaa dhorkaa ba'umsa lammataa, daangaa akeekkachiisaa, sa'aatii hojii, session)
UI keessaa **Qindaa'ina** (System Admin) irraa jijjiirama.

Vercel malee (server dhaabbataa): `npm start` HTTPS duuba fiigsi, `COOKIE_SECURE=1`, `TRUST_PROXY=1`.

## Caasaa / Structure

```
api/index.js               Vercel function entry (exports the Express app)
vercel.json                build (migrate), rewrites, cron
src/
  app.js                   Express app factory (lazy migrate + bootstrap)
  server.js                local / self-hosted server (timer-based analysis)
  db.js                    PostgreSQL pool, schema, plpgsql integrity triggers, settings
  live.js                  live event feed (Postgres table, polled by the browser)
  security.js              auth, sessions, RBAC permission matrix, headers
  audit.js                 hash-chained audit trail (advisory-lock serialised)
  services/                exits, vehicles, inspections, analytics, alerts, reports, backup (export), surveys
  routes/                  REST API (auth, admin, operations, insights, live, cron, surveys)
public/                    SPA (vanilla JS modules, no build step), Afaan Oromoo + English
scripts/                   migrate.js · seed-demo.js · e2e.js
test/                      node:test API suite (isolated schema per suite)
```

Hubachiisa: Sirni kun queue management fi online payment **hin qabu** (akka ulaagaatti).
