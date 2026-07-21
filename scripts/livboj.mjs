// Livboj — motorn. Körs automatiskt när backupdisken kopplas in
// (launchd WatchPaths, sätts upp av init-guiden) eller manuellt:
//
//   npm run backup            (= node scripts/livboj.mjs --force)
//
// Flöde: exportörer → restic-backup av manifestet → gallring →
// integritetskontroll → notis + kvitto.
//
// Målet är inte backup utan ÅTERSTÄLLNING: se LÄS-MIG-FÖRST.md på disken.

import { spawn, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile, stat, statfs, rm } from "node:fs/promises";
import { setTimeout as paus } from "node:timers/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STATUS_MAPP = path.join(homedir(), ".livboj");
const STATUS_FIL = path.join(STATUS_MAPP, "status.json");
const PID_FIL = path.join(STATUS_MAPP, "kor.pid");
const LOGG_HINT = "Detaljer: ~/.livboj/backup.log";

const hem = (p) => p.replace(/^~/, homedir());
const force = process.argv.includes("--force");
// Kör man i ett skal vill man se att något händer — särskilt under den långa
// backup-fasen. launchd omdirigerar stdout till en fil (isTTY = false), så där
// blir det tyst av sig själv. `--tyst` tvingar bort pratsamheten även i skalet.
const interaktiv = Boolean(process.stdout.isTTY) && !process.argv.includes("--tyst");

async function lasModul(namn, hjalp) {
  try {
    return (await import(path.join(ROT, namn))).default;
  } catch {
    console.error(`Hittar inte ${namn} — ${hjalp}`);
    process.exit(1);
  }
}
const konfig = await lasModul("livboj.config.mjs", "kör `npm run init` först.");
const manifest = await lasModul("manifest.mjs", "kör `npm run init`, eller kopiera manifest.exempel.mjs till manifest.mjs.");

const VOLYM = konfig.volym;
const REPO = path.join(VOLYM, konfig.arkivMapp ?? "restic-arkiv");
const RESTIC = konfig.restic ?? "/opt/homebrew/bin/restic";
const SPARR_TIMMAR = konfig.sparrTimmar ?? 6; // WatchPaths triggar på våra egna skrivningar — spärren bryter loopen
const ATERFORSOK_MINUTER = konfig.aterforsokMinuter ?? 15; // hur länge ett misslyckande får vila innan nytt försök
const GALLRING = konfig.gallring ?? { daily: 14, weekly: 12, monthly: 24, yearly: 10 };

function notis(rubrik, text) {
  spawnSync("/usr/bin/osascript", [
    "-e",
    `display notification ${JSON.stringify(text)} with title ${JSON.stringify(rubrik)}`,
  ]);
}

// restics lock-fel är engelskt och säger inte vad man ska göra. Översätt det
// till något en trött människa kan agera på — rådatat loggas fortfarande i sin
// helhet, det är bara notistexten som blir kort och svensk.
function tolkaResticFel(rautext) {
  if (!/already locked/i.test(rautext)) return null;
  const pid = rautext.match(/locked by PID (\d+)/)?.[1];
  const tid = rautext.match(/lock was created at \S+ (\d{2}:\d{2}:\d{2})/)?.[1];
  const vem = pid ? ` (PID ${pid}${tid ? `, låst ${tid}` : ""})` : "";
  return (
    `Arkivet används redan av en annan Livboj-körning${vem}. ` +
    "Vänta tills den är klar — backupen körs om automatiskt nästa gång disken " +
    "skrivs till. Om den processen är död: kör `restic unlock` mot arkivet."
  );
}

const resticMiljo = () => ({
  ...process.env,
  RESTIC_REPOSITORY: REPO,
  RESTIC_PASSWORD_COMMAND: `/usr/bin/security find-generic-password -s ${konfig.nyckelring ?? "livboj-restic"} -w`,
});

// `live` låter restic skriva sin egen framgång rakt till skärmen (forget listar
// vad den slänger, check visar en progressrad). Bara interaktivt — i launchd
// fångas allt i loggfilen som förut.
function restic(args, { tillatnaKoder = [0], live = false } = {}) {
  const strom = live && interaktiv;
  const res = spawnSync(RESTIC, args, {
    env: resticMiljo(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: strom ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  if (!tillatnaKoder.includes(res.status)) {
    const rautext = res.stderr || res.stdout || "";
    const tolkat = tolkaResticFel(rautext);
    const fel = new Error(
      strom
        ? `restic ${args[0]} misslyckades (se utskriften ovan, kod ${res.status})`
        : `restic ${args[0]} misslyckades:\n${rautext}`
    );
    // Notisen visar det tolkade felet, loggen hela rådatat.
    if (tolkat) fel.notistext = tolkat;
    throw fel;
  }
  return { ut: res.stdout, kod: res.status };
}

// Backupen är den fas som tar minuter. spawnSync sväljer allt tills den är klar,
// så interaktivt ser skriptet ut att hänga. Ström i stället: läs restics
// `--json` rad för rad, rita en progressrad, och plocka ut sammanfattningen.
// I loggfilen (icke-interaktivt) skrivs ingen progress — bara resultatraden.
function korResticBackup(args, { tillatnaKoder = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const barn = spawn(RESTIC, args, { env: resticMiljo() });
    let utBuf = "", felBuf = "", rest = "", sammanfattning = null;

    barn.stdout.setEncoding("utf8");
    barn.stdout.on("data", (bit) => {
      utBuf += bit;
      rest += bit;
      let nl;
      while ((nl = rest.indexOf("\n")) >= 0) {
        const rad = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        let obj;
        try { obj = JSON.parse(rad); } catch { continue; }
        if (obj.message_type === "summary") {
          sammanfattning = obj;
        } else if (obj.message_type === "status" && interaktiv) {
          const pct = String(Math.round((obj.percent_done ?? 0) * 100)).padStart(3);
          const gbGjort = ((obj.bytes_done ?? 0) / 1e9).toFixed(1);
          const gbTot = ((obj.total_bytes ?? 0) / 1e9).toFixed(1);
          // Kapa filnamnet — en rad som radbryter förstör \r-överskrivningen.
          const namn = obj.current_files?.[0] ? path.basename(obj.current_files[0]) : "";
          const fil = namn ? ` · ${namn.length > 32 ? namn.slice(0, 31) + "…" : namn}` : "";
          // \r + radrensning håller allt på en rad som uppdaterar sig.
          process.stdout.write(
            `\r\x1b[K  ${pct}% · ${obj.files_done ?? 0}/${obj.total_files ?? 0} filer · ${gbGjort}/${gbTot} GB${fil}`
          );
        }
      }
    });

    barn.stderr.setEncoding("utf8");
    barn.stderr.on("data", (bit) => { felBuf += bit; });

    barn.on("error", reject);
    barn.on("close", (kod) => {
      if (interaktiv) process.stdout.write("\r\x1b[K"); // ta bort progressraden
      if (!tillatnaKoder.includes(kod)) {
        const rautext = felBuf || utBuf || "";
        const tolkat = tolkaResticFel(rautext);
        const fel = new Error(`restic backup misslyckades:\n${rautext}`);
        if (tolkat) fel.notistext = tolkat;
        reject(fel);
        return;
      }
      resolve({ sammanfattning, kod });
    });
  });
}

// ---- iCloud-materialisering ----
// iCloud Drive sparar ofta bara "skal" på disken ("Optimera Mac-lagring"):
// filens logiska storlek finns kvar, men nästan inga block är allokerade —
// innehållet bor i molnet. restic läser då ett tomt skal och arkiverar det som
// om det vore filen. Därför hämtar vi hem innehållet FÖRE backup, verifierar att
// det verkligen ligger lokalt, och tar bort den lokala kopian igen EFTERÅT så
// disken inte fylls. Sanningen om "är den hemma?" kommer från filsystemet, inte från namnet
// (`.icloud`-ändelsen finns inte längre på nyare macOS) och inte från Spotlight
// (kMDItemIsCloudItem är opålitligt) — utan från allokerade block.
const BLOCK = 512;
const NASTAN_TOMT = 4096; // färre allokerade byte än så = i praktiken bara ett skal

const ihopar = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const skalcitat = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

// En fil finns bara i molnet (dataless) när den har innehåll men nästan inga
// block — glesa men lokala filer (mycket allokerat, men < logisk storlek) undantas.
const arDataless = (f) => f.logiskt > 0 && f.fysiskt < NASTAN_TOMT && f.fysiskt < f.logiskt;
// Materialiseringen är klar för en fil när blocken täcker den logiska storleken.
const arKlar = (f) => f.fysiskt >= f.logiskt;

// find + stat i ett svep — iCloud kan ha 100 000+ filer, så ett spawn i stället
// för ett per fil. Rad: "<block> <logisk> <mtid-epok> <sökväg>".
function icloudSkanna(rot) {
  const res = spawnSync("/bin/sh", ["-c",
    `/usr/bin/find ${skalcitat(rot)} -type f -print0 | /usr/bin/xargs -0 /usr/bin/stat -f '%b %z %m %N'`,
  ], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  const filer = [];
  for (const rad of (res.stdout || "").split("\n")) {
    const m = rad.match(/^(\d+) (\d+) (\d+) (.*)$/);
    if (m) filer.push({ sokvag: m[4], fysiskt: Number(m[1]) * BLOCK, logiskt: Number(m[2]), mtid: Number(m[3]) * 1000 });
  }
  return filer;
}

// Tar bort de lokala kopiorna igen (brctl evict) — innehållet finns kvar i
// molnet, det är bara diskutrymmet som frigörs.
function frigorICloud(sokvagar) {
  for (const grupp of ihopar(sokvagar, 400)) {
    spawnSync("/usr/bin/brctl", ["evict", ...grupp], { timeout: 120_000 });
  }
}

// Hämtar hem iCloud-filer som bara finns i molnet och väntar tills de faktiskt
// ligger lokalt. `sedan` = ISO-tid: hämta bara filer ändrade efter den (delta —
// resten har restic redan riktigt innehåll för i förra snapshot). null = hämta
// allt (första gången, innan arkivet innehåller något annat än skal).
// Returnerar { hamtade } vars lokala kopior tas bort efteråt, och { kvar } som
// fortfarande bara finns i molnet.
async function materialiseraICloud(rotter, sedan) {
  // Full skivåtkomst? Utan den ger macOS EPERM redan på att lista trädet — då
  // ser vi 0 filer, hämtar hem ingenting, och backupen skulle tyst arkivera en
  // tom iCloud OCH markera den som "seedad". Vägra hellre, tydligt.
  for (const rot of rotter) {
    try {
      await readdir(rot);
    } catch (fel) {
      if (fel.code === "EPERM" || fel.code === "EACCES") {
        throw new Error(
          `Full skivåtkomst saknas — kan inte läsa iCloud (${rot}). Ge node ` +
          `(${process.execPath}) och restic (${RESTIC}) Full skivåtkomst i ` +
          `Systeminställningar → Integritet och säkerhet → Full skivåtkomst, och kör igen.`
        );
      }
      throw fel;
    }
  }

  const sedanMs = sedan ? Date.parse(sedan) : null;
  const attHamta = rotter.flatMap(icloudSkanna)
    .filter((f) => arDataless(f) && (sedanMs === null || f.mtid > sedanMs));
  if (attHamta.length === 0) return { hamtade: [], kvar: [] };

  // Får det plats? Vägra hellre än att fylla disken eller arkivera skal.
  const behovs = attHamta.reduce((s, f) => s + (f.logiskt - f.fysiskt), 0);
  const marginal = (konfig.icloud?.minFrittGb ?? 5) * 1e9;
  const s = await statfs(homedir());
  const fritt = s.bavail * s.bsize;
  if (behovs + marginal > fritt) {
    throw new Error(
      `iCloud behöver ${(behovs / 1e9).toFixed(1)} GB lokalt men bara ` +
      `${(fritt / 1e9).toFixed(1)} GB är ledigt. Frigör utrymme, eller stäng av ` +
      `"Optimera Mac-lagring" för iCloud Drive.`
    );
  }

  console.log(`Hämtar hem ${attHamta.length} iCloud-filer (${(behovs / 1e9).toFixed(1)} GB) från molnet …`);
  // brctl download är fire-and-forget — begär nedladdning i batchar.
  for (const grupp of ihopar(attHamta.map((f) => f.sokvag), 400)) {
    spawnSync("/usr/bin/brctl", ["download", ...grupp], { timeout: 120_000 });
  }

  // Vänta tills blocken faktiskt är allokerade. brctl säger inte när det är
  // klart; filsystemet gör det. Bryt vid tidsgräns eller om nedladdningen
  // flatlinjar (nätet dött, eller filer som inte går att hämta).
  const onskade = new Set(attHamta.map((f) => f.sokvag));
  const tak = Date.now() + (konfig.icloud?.tidsgransMinuter ?? 240) * 60_000;
  const intervall = attHamta.length > 5000 ? 20_000 : 5_000;
  let forraSaknas = Infinity, stall = 0;
  while (true) {
    const karta = new Map(rotter.flatMap(icloudSkanna).map((f) => [f.sokvag, f]));
    const kvar = [...onskade].map((p) => karta.get(p)).filter((f) => f && !arKlar(f));
    const saknas = kvar.reduce((s, f) => s + (f.logiskt - f.fysiskt), 0);
    if (interaktiv) process.stdout.write(`\r\x1b[K  hämtar … ${kvar.length} filer kvar · ${(saknas / 1e9).toFixed(1)} GB`);
    if (kvar.length === 0) break;
    if (saknas < forraSaknas - 1e6) { forraSaknas = saknas; stall = 0; }
    else if (++stall >= 6) break;          // ~ ingen framgång på sex pollningar
    if (Date.now() > tak) break;
    await paus(intervall);
  }
  if (interaktiv) process.stdout.write("\r\x1b[K");

  // Slutstatus: vad finns fortfarande bara i molnet (nästan inga block)?
  // En fil som fått riktig allokering men är gles räknas som hemma.
  const slut = new Map(rotter.flatMap(icloudSkanna).map((f) => [f.sokvag, f]));
  const kvar = [...onskade].map((p) => slut.get(p)).filter((f) => f && arDataless(f));
  const hamtade = [...onskade].filter((p) => slut.get(p) && !arDataless(slut.get(p)));
  return { hamtade, kvar };
}

async function lasStatus() {
  try {
    return JSON.parse(await readFile(STATUS_FIL, "utf8"));
  } catch {
    return {};
  }
}

// `*` expanderas en nivå, t.ex. ~/Projekt/*/data. Glob-träffar som saknar
// resten av sökvägen hoppas över tyst — det är normalt, inget att varna för.
async function expandera(sokvag) {
  const abs = hem(sokvag);
  if (!abs.includes("*")) return { vagar: [abs], glob: false };
  const [fore, efter] = abs.split("*");
  const bas = fore.replace(/\/$/, "");
  const vagar = [];
  try {
    for (const post of await readdir(bas, { withFileTypes: true })) {
      if (!post.isDirectory()) continue;
      const kandidat = path.join(bas, post.name) + efter;
      try {
        await stat(kandidat);
        vagar.push(kandidat);
      } catch { /* saknas — tyst */ }
    }
  } catch { /* basen saknas — tyst */ }
  return { vagar, glob: true };
}

// ---- 0. Spärrar ----
try {
  await stat(VOLYM);
} catch {
  console.log("Backupdisken är inte inkopplad — hoppar över.");
  process.exit(0);
}

await mkdir(STATUS_MAPP, { recursive: true });

// Två samtidiga körningar tar var sitt lås på arkivet, och den som förlorar
// kapplöpningen dör i `forget` med restics "already locked". WatchPaths triggar
// på backupens egna skrivningar och appens "Kör backup nu" kan landa ovanpå en
// pågående körning — så överlappet är normalfallet, inte undantaget.
try {
  const tidigare = Number((await readFile(PID_FIL, "utf8")).trim());
  // En trasig pid-fil får aldrig blockera backupen — hellre köra än att tiga.
  if (!Number.isInteger(tidigare) || tidigare <= 0) throw { code: "ESRCH" };
  // macOS återanvänder PID-nummer. En dygnsgammal pid-fil pekar i praktiken på
  // någon annans process, inte på en Livboj-körning som hängt sig i ett dygn.
  const alder = Date.now() - (await stat(PID_FIL)).mtimeMs;
  if (alder > 24 * 3.6e6) throw { code: "ESRCH" };
  process.kill(tidigare, 0); // kastar ESRCH om processen är borta
  console.log(`En annan Livboj-körning pågår (PID ${tidigare}) — hoppar över.`);
  process.exit(0);
} catch (fel) {
  // ENOENT = ingen pid-fil, ESRCH = processen är död. Båda betyder: kör på.
  if (fel.code !== "ENOENT" && fel.code !== "ESRCH") throw fel;
}
await writeFile(PID_FIL, String(process.pid));

// Livboj-appen lägger en "kör nu"-flagga och sparkar igång launchd-jobbet —
// flaggan fungerar som --force och förbrukas direkt.
let korNu = false;
try {
  await rm(path.join(STATUS_MAPP, "kor-nu"));
  korNu = true;
} catch { /* ingen flagga */ }

const status = await lasStatus();
if (!force && !korNu && status.senasteLyckade) {
  const timmarSedan = (Date.now() - new Date(status.senasteLyckade)) / 3.6e6;
  if (timmarSedan < SPARR_TIMMAR) {
    console.log(`Senaste backup för ${timmarSedan.toFixed(1)} h sedan — hoppar över (kör med --force för att tvinga).`);
    await rm(PID_FIL, { force: true });
    process.exit(0);
  }
}

// Ett misslyckande uppdaterar inte senasteLyckade, så tidsspärren ovan släpper
// igenom nästa trigger direkt och samma fel upprepas var tredje minut. Den här
// spärren gör tre identiska fel på en kvart till ett enda.
if (!force && !korNu && status.senasteForsok) {
  const minuterSedan = (Date.now() - new Date(status.senasteForsok)) / 6e4;
  if (minuterSedan < ATERFORSOK_MINUTER) {
    console.log(`Senaste försök misslyckades för ${minuterSedan.toFixed(0)} min sedan — väntar innan nytt försök.`);
    await rm(PID_FIL, { force: true });
    process.exit(0);
  }
}

console.log(`\n=== Livboj ${new Date().toLocaleString("sv-SE")} ===`);
const varningar = [];
let icloudHamtade = [];      // iCloud-filer vi hämtade hem — lokala kopior tas bort i finally
let icloudNarvarande = false; // fanns iCloud i manifestet den här körningen?
let felUppstod = false;       // sätts i catch så finally hinner städa före exit(1)

try {
  // ---- 1. Exportörer (valfria, ligger i exportorer/*.mjs) ----
  const exportMapp = path.join(ROT, "exportorer");
  let exportFiler = [];
  try {
    exportFiler = (await readdir(exportMapp)).filter((f) => f.endsWith(".mjs"));
  } catch { /* ingen exportörsmapp */ }
  for (const fil of exportFiler) {
    console.log(`Kör exportören ${fil} …`);
    try {
      const kor = (await import(path.join(exportMapp, fil))).default;
      await kor({
        logg: (t) => console.log(`  ${t}`),
        varna: (t) => varningar.push(`${fil}: ${t}`),
        hem: homedir(),
      });
    } catch (fel) {
      varningar.push(`exportören ${fil} felade: ${fel.message}`);
    }
  }

  // ---- 2. Manifestet → sökvägar ----
  const vagar = [];
  for (const post of manifest) {
    for (const sokvag of post.sokvagar) {
      const { vagar: expanderade, glob } = await expandera(sokvag);
      for (const abs of expanderade) {
        try {
          await stat(abs);
          vagar.push(abs);
        } catch (fel) {
          if (!glob) {
            varningar.push(
              fel.code === "EPERM" || fel.code === "EACCES"
                ? `${post.projekt}: ${abs} är blockerad av macOS — ge node och restic Full skivåtkomst`
                : `${post.projekt}: ${abs} finns inte`
            );
          }
        }
      }
    }
  }
  if (vagar.length === 0) throw new Error("Manifestet gav inga sökvägar att backa upp.");

  // iCloud: hämta hem skalen till riktigt innehåll innan restic läser dem.
  // Första gången hämtas allt (arkivet har bara skal); därefter bara det som
  // ändrats sedan senaste lyckade backup (delta). Finns filer kvar bara i molnet
  // avbryter vi hellre än att arkivera tomma skal — det var ju hela buggen.
  const icloudRotter = vagar.filter((v) => v.includes("Mobile Documents"));
  if (icloudRotter.length) {
    icloudNarvarande = true;
    const { hamtade, kvar } = await materialiseraICloud(
      icloudRotter,
      status.icloudSeedad ? status.senasteLyckade : null
    );
    icloudHamtade = hamtade; // lokala kopior tas bort i finally, oavsett utfall
    if (kvar.length) {
      // Enstaka filer går aldrig att hämta hem (raderade i molnet, konflikter).
      // Att blockera hela backupen för en handfull skal vore fel — men många
      // skal betyder att materialiseringen inte fungerat, och DÅ ska vi stoppa
      // (det var ursprungsbuggen). Tröskeln skiljer de två fallen åt.
      const kvarBytes = kvar.reduce((s, f) => s + (f.logiskt - f.fysiskt), 0);
      const takFiler = konfig.icloud?.maxSkalFiler ?? 200;
      const takBytes = (konfig.icloud?.maxSkalMb ?? 200) * 1e6;
      if (kvar.length > takFiler || kvarBytes > takBytes) {
        throw new Error(
          `${kvar.length} iCloud-filer (${(kvarBytes / 1e9).toFixed(1)} GB) gick inte att ` +
          "hämta hem — backupen avbryts hellre än att arkivera tomma skal. Vid många " +
          "filer stryper macOS massnedladdning via brctl; stäng då av \"Optimera " +
          "Mac-lagring\" för iCloud Drive så laddar macOS hem allt själv, och kör igen."
        );
      }
      varningar.push(
        `${kvar.length} iCloud-filer (${(kvarBytes / 1e6).toFixed(1)} MB) kunde inte hämtas ` +
        "hem och arkiveras som skal — troligen filer som inte längre finns i molnet."
      );
    }
  }

  // Mappar i projektrötterna som manifestet inte känner till?
  const kanda = new Set(manifest.map((p) => p.projekt));
  for (const rot of konfig.projektRotar ?? []) {
    try {
      for (const post of await readdir(hem(rot), { withFileTypes: true })) {
        if (post.isDirectory() && !post.name.startsWith(".") && !kanda.has(post.name)) {
          varningar.push(`${post.name} (i ${rot}) saknas i manifestet — lägg till eller markera som "bara kod"`);
        }
      }
    } catch { /* roten finns inte */ }
  }

  // ---- 3. restic-backup ----
  console.log(`Kör restic-backup av ${vagar.length} sökvägar …`);
  if (interaktiv) {
    for (const v of vagar.slice(0, 12)) console.log(`  • ${v}`);
    if (vagar.length > 12) console.log(`  … och ${vagar.length - 12} till`);
  }
  const listFil = path.join(tmpdir(), `livboj-${process.pid}.txt`);
  await writeFile(listFil, vagar.join("\n") + "\n");
  // Exit-kod 3 = snapshot skapad men vissa filer gick inte att läsa.
  const { sammanfattning, kod: backupKod } = await korResticBackup([
    "backup",
    "--files-from", listFil,
    "--exclude", ".DS_Store",
    "--exclude", "node_modules",
    "--exclude", "*.icloud",
    // iCloud-delta bygger på att restic HOPPAR ÖVER oförändrade filer och
    // återanvänder förra snapshots riktiga innehåll — även när vi tagit bort den
    // lokala kopian igen. Att ta bort/hämta hem rör ctime och inode, så vi låter
    // restic känna igen "oförändrad" på mtime+storlek (verifierat: återställer
    // byte-för-byte identiskt innehåll ur föräldern).
    "--ignore-ctime",
    "--ignore-inode",
    "--tag", "livboj",
    "--json",
  ], { tillatnaKoder: [0, 3] });
  if (backupKod === 3) {
    varningar.push("vissa filer kunde inte läsas — är Full skivåtkomst givet till node och restic?");
  }
  const gb = ((sammanfattning?.total_bytes_processed ?? 0) / 1e9).toFixed(1);
  console.log(
    `  ${gb} GB genomgånget, ${sammanfattning?.files_new ?? "?"} nya filer, ` +
    `${sammanfattning?.files_changed ?? "?"} ändrade, snapshot ${sammanfattning?.snapshot_id?.slice(0, 8) ?? "?"}`
  );

  // ---- 4. Gallring (prunea på söndagar) ----
  console.log("Gallrar gamla snapshots …");
  const gallring = [
    "forget", "--tag", "livboj",
    "--keep-daily", String(GALLRING.daily),
    "--keep-weekly", String(GALLRING.weekly),
    "--keep-monthly", String(GALLRING.monthly),
    "--keep-yearly", String(GALLRING.yearly),
  ];
  if (new Date().getDay() === 0) gallring.push("--prune");
  restic(gallring, { live: true });

  // ---- 5. Integritetskontroll ----
  console.log("Kontrollerar arkivets integritet (restic check) …");
  restic(["check", `--read-data-subset=${konfig.lasKontroll ?? "2%"}`], { live: true });

  // ---- 6. Kvitto ----
  await writeFile(
    STATUS_FIL,
    JSON.stringify(
      {
        ...status,
        senasteForsok: undefined, // lyckades — inget misslyckande att vila på
        // Arkivet innehåller nu riktigt iCloud-innehåll → framtida körningar
        // behöver bara hämta hem det som ändrats (delta).
        icloudSeedad: icloudNarvarande ? true : status.icloudSeedad,
        senasteLyckade: new Date().toISOString(),
        kvitto: {
          sokvagar: vagar.length,
          gbBehandlat: Number(gb),
          nyaFiler: sammanfattning?.files_new ?? null,
          varningar,
        },
      },
      null,
      2
    )
  );

  const varningsText = varningar.length ? ` • ${varningar.length} varning(ar), ${LOGG_HINT}` : "";
  notis("Livboj: backup klar ✓", `${vagar.length} sökvägar, ${gb} GB${varningsText}`);
  if (varningar.length) {
    console.log("VARNINGAR:");
    for (const v of varningar) console.log(`  ⚠ ${v}`);
  }
  console.log("KLART.");
} catch (fel) {
  console.error(`FEL: ${fel.message}`);
  // Markera försöket som misslyckat så nästa trigger inte upprepar felet direkt.
  try {
    await writeFile(
      STATUS_FIL,
      JSON.stringify({ ...(await lasStatus()), senasteForsok: new Date().toISOString() }, null, 2)
    );
  } catch { /* går inte att skriva status — felnotisen är viktigare */ }
  const text = fel.notistext ?? String(fel.message).slice(0, 160);
  notis("Livboj: backup MISSLYCKADES ✗", `${text} • ${LOGG_HINT}`);
  felUppstod = true;
} finally {
  // Ta bort de lokala kopiorna vi hämtade hem — disken tillbaka till skal,
  // oavsett utfall. Bara filer VI hämtade hem rörs; det du själv valt att behålla
  // lokalt lämnas i fred. `icloud.frigorDisk: false` i config låter dem ligga kvar.
  if (icloudHamtade.length && (konfig.icloud?.frigorDisk ?? true)) {
    console.log(`Frigör disken — tar bort ${icloudHamtade.length} lokala iCloud-kopior …`);
    frigorICloud(icloudHamtade);
  }
  await rm(PID_FIL, { force: true });
}

if (felUppstod) process.exit(1);
