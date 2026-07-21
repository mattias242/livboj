# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Vad projektet är

Livboj gör en extern disk till en kurerad, krypterad och ärvbar backup för macOS.
Node-skript orkestrerar `restic`, launchd triggar på diskinkoppling, och en
AppleScript-app ger återställning utan Terminal. Inga beroenden utanför Node 20+,
`restic` och macOS systemverktyg (`security`, `osascript`, `launchctl`, `brctl`,
`osacompile`).

## Kommandon

```
npm run init          # engångsguide: disk, lösenfras, arkiv, config, launchd, app
npm run backup        # node scripts/livboj.mjs --force
npm run test-arkivet  # slumpad fil ur senaste snapshot återställs och jämförs
npm run bygg-app      # bygger om /Applications/Livboj.app efter manifeständring
npm run logg          # tail på backup.log
```

Inga tester, ingen linter, inget byggsteg utöver `bygg-app`. Verifiering sker
genom att köra skripten mot en riktig disk.

**Interaktivt vs. launchd.** `livboj.mjs` känner av `process.stdout.isTTY`. I ett
skal strömmas restics framgång live — en progressrad under backupen (`korResticBackup`
läser `--json` rad för rad), och `forget`/`check` skriver rakt till skärmen
(`restic(..., { live: true })`). Under launchd är stdout en fil, så det blir tyst
av sig själv och loggen får bara resultatraderna. `--tyst` tvingar bort
pratsamheten även i skalet. En stor backup (tiotals GB att gå igenom) tar
minuter — progressraden är där för att den inte ska se ut som en hängning.

Loggar: `~/.livboj/backup.log`, `~/.livboj/launchd.log`, `~/.livboj/aterstallning.log`.
Tillstånd: `~/.livboj/status.json` (`senasteLyckade`, `senasteTestaterstallning`, `kvitto`).

## Arkitektur

**Två gitignorerade filer utgör all personlig konfiguration** — repot är
avsiktligt tomt på användardata och kan forkas publikt:

- `livboj.config.mjs` — genereras av init. `volym`, `arkivMapp`, `nyckelring`,
  `restic`, `sparrTimmar`, `aterforsokMinuter`, `projektRotar`, `gallring`,
  `lasKontroll`, `icloud` (`{ frigorDisk, minFrittGb, tidsgransMinuter,
  maxSkalFiler, maxSkalMb }` — alla har defaults, blocket är valfritt).
- `manifest.mjs` — kopieras från `manifest.exempel.mjs`. Lista av
  `{ projekt, sokvagar }`. Tom `sokvagar` = medvetet beslut ("bara kod, GitHub
  räcker") och tystar varningen.

**`scripts/livboj.mjs` är motorn.** Flöde: spärrkontroller → exportörer →
manifest expanderas till sökvägar → **iCloud-materialisering** → `restic backup
--files-from` → `forget` (med `--prune` på söndagar) → `check
--read-data-subset` → status.json + notis. De lokala iCloud-kopiorna tas bort
igen i ett `finally`, oavsett utfall.

Fyra spärrar innan något körs, i tur och ordning: disken måste vara monterad;
`~/.livboj/kor.pid` får inte peka på en levande process; `~/.livboj/kor-nu`
(lagd av appen) fungerar som `--force` och förbrukas direkt; annars hoppas
körningen över om senaste lyckade var för mindre än `sparrTimmar` sedan, eller
senaste *misslyckade* försök för mindre än `aterforsokMinuter` (15) sedan.

**Ingen av spärrarna är en optimering** — launchd `WatchPaths` triggar på
skriptets egna skrivningar till volymen, så varje körning matar sina egna
återtriggningar. Pid-spärren hindrar att två körningar tar var sitt restic-lås
(den som förlorar dör i `forget` med "already locked"). Tidsspärren bryter
loopen efter en lyckad körning, `senasteForsok` efter en misslyckad — utan den
sista upprepas samma fel var tredje minut, eftersom `senasteLyckade` bara
skrivs vid framgång. Pid-filen städas i alla utgångar och betraktas som stal om
den är trasig eller äldre än ett dygn (macOS återanvänder PID-nummer).

**Lösenfrasen finns aldrig i repot eller i en variabel.** All restic-körning
sker via `RESTIC_PASSWORD_COMMAND` som pekar på `security find-generic-password`.
Samma mönster i `scripts/aterstall.sh` och i AppleScript-appen. Behåll det —
lägg aldrig till en kodväg som läser frasen till en sträng eller loggar den.

**Fel eskalerar olika:** en exportör som kastar blir en varning i notisen och
stoppar inte backupen. restic exit-kod 3 (snapshot skapad men filer olästa) är
tillåten och blir en varning om Full skivåtkomst. Allt annat avbryter med
misslyckandenotis och exit 1.

**En notis är en rad — loggen är sanningen.** Notiser får därför aldrig vara den
enda bäraren av ett fel: felnotiser slutar alltid med `Detaljer:
~/.livboj/backup.log`, och appen har menyvalet "Visa loggen". Restics engelska
lock-fel översätts av `tolkaResticFel()` till en svensk mening som säger vad man
ska göra; rådatat loggas oavkortat. Lägger du till en ny felväg — se till att
den lämnar ett spår på disk, inte bara i Notiscenter.

**iCloud-materialisering är hjärtat i löftet.** Med "Optimera Mac-lagring" på
ligger iCloud Drive-filer som *dataless* skal på disken — logisk storlek finns,
men innehållet bor i molnet. Läser restic ett skal arkiveras ett tomt skal, och
hela poängen (en offline, ärvbar iCloud-kopia) tyst uteblir. `materialiseraICloud()`
hämtar därför hem innehållet (`brctl download`) *före* backup, och `finally`
tar bort de lokala kopiorna igen (`brctl evict`) så disken inte fylls — bara
filer vi själva hämtade hem rörs.

Fyra saker att inte gå vilse på:
- **"Är den hemma?" avgörs av allokerade block**, inte av `.icloud`-namn (finns
  inte på nyare macOS) eller Spotlight (`kMDItemIsCloudItem` är opålitligt): en
  fil finns bara i molnet när `block×512 < logisk storlek` och nästan inga block
  finns (`NASTAN_TOMT`). Glesa men lokala filer undantas.
- **`brctl download` är fire-and-forget** — den återvänder före nedladdningen.
  Vi pollar filsystemet tills blocken täcker storleken, med tidsgräns och
  stall-brytare (flatlinjande nedladdning = dött nät).
- **Delta:** första körningen hämtar allt (`status.icloudSeedad` är falskt),
  sedan bara filer ändrade efter `senasteLyckade`. Detta bygger på att restic
  hoppar över oförändrade filer vars lokala kopia tagits bort, och återanvänder
  förra snapshots riktiga innehåll — därför körs backup med
  **`--ignore-ctime --ignore-inode`** (att ta bort/hämta hem rör ctime/inode;
  oförändrat känns igen på mtime+storlek). Rör inte de flaggorna utan att förstå
  den kopplingen.
- **Finns filer kvar bara i molnet efter materialiseringen avbryts backupen** — hellre
  ingen backup än ett arkiv fullt av skal. Det var själva buggen som gömde sig
  bakom en "lyckad" notis.
- **Massnedladdning skalar inte.** Verifierat i skarpt läge: `brctl download` av
  ~141 000 filer på en gång stryps av macOS File Provider till nästan noll (46
  filer på 20 min). Enstaka/få filer går fint. Därför fungerar **delta** (få
  ändrade filer per körning) men **inte den första seedingen** — den kräver att
  användaren tillfälligt stänger av "Optimera Mac-lagring" så macOS eget synk
  hämtar hem allt, varefter en körning ser 0 dataless och seedar arkivet. En
  självständig seeding skulle kräva bunden-samtidighet-materialisering (hämta i
  små omgångar) — ännu inte byggt.
- **Full skivåtkomst krävs och är kontextberoende.** launchd-startad node har
  FDA; ett interaktivt skal kan sakna den (EPERM redan på att lista trädet).
  Kör därför skarpa iCloud-körningar via launchd (`launchctl kickstart
  gui/$(id -u)/livboj.backup-disk`), inte `npm run backup` från ett godtyckligt
  skal. `materialiseraICloud()` vägrar (tydligt fel) om trädet ger EPERM.

**Appen är genererad.** `scripts/bygg-app.mjs` fyller platshållare i
`app/Livboj.applescript.mall` (`{{VOLYM}}`, `{{ARKIV}}`, `{{VAL_LISTA}}`,
`{{INKL_LISTA}}` …) och kompilerar med `osacompile`. Menyns återställningsval
härleds ur manifestet, så **manifeständringar kräver `npm run bygg-app`**.
Redigera mallen — `app/Livboj.applescript` är gitignorerad output.

**Mallar med platshållare** finns även i `docs/LAS-MIG-FORST.mall.md`, som init
skriver till `{VOLYM}/LÄS-MIG-FÖRST.md`. Den filen är projektets faktiska
slutprodukt: en anhörig utan teknisk bakgrund ska kunna återställa ur den.
Ändras återställningsflödet måste den texten följa med.

**Exportörer** (`exportorer/*.mjs`) körs automatiskt först i varje backup.
Kontrakt: `export default async function ({ logg, varna, hem })`. De hämtar
molndata lokalt; mappen måste sedan läggas till i manifestet manuellt.

**launchd:** två agents laddas av init — `livboj.backup-disk` (WatchPaths på
volymen, kör `~/.livboj/kor-backup.sh`) och `livboj.paminnelse`
(`scripts/paminnelse.mjs` dagligen 10:00 + RunAtLoad).

## Konventioner

- **Allt är på svenska**: variabelnamn, funktionsnamn, filnamn, kommentarer,
  utskrifter (`vagar`, `varningar`, `sokvagar`, `lasModul`, `aterstall.sh`).
  Följ det — blanda inte in engelska identifierare.
- Filnamn undviker diacritics (`aterstall`, `paminnelse`, `testaterstallning`),
  men användarvänd text använder korrekt svenska med å/ä/ö.
- Kommentarer förklarar *varför*, inte vad — särskilt kring macOS-egenheter
  (TCC, iCloud-evictions, WatchPaths-loopen). Behåll den tonen.
- Absoluta sökvägar till systembinärer (`/usr/bin/security`, `/bin/launchctl`)
  används genomgående för att fungera i launchd-miljö utan PATH.
- `~` expanderas av en lokal `hem()`-hjälpare, inte av skalet.
