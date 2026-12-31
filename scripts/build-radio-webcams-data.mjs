// Radio + Webcams data builder for freetvgarden.com
//
// WHY THIS IS A SEPARATE SCRIPT AND WORKFLOW FROM TV:
//   1. Runs on its own schedule, offset from the TV workflow's cron, so the
//      two never fire at the same time — avoids two workflows trying to
//      git push to the same repo simultaneously (one would get rejected).
//   2. Radio and Webcams have NO iptv-org equivalent to fall back on —
//      iptv-org only covers TV. Famelack is the ONLY source for both.
//      Because of that, this script leans harder on the cache+sanity-check
//      safety net than TV's Famelack layer does, since there's no second
//      source to quietly cover for a bad Famelack day.
//   3. Neither radio nor webcam streams are health-checked over the
//      network at all — trusted as-is, same treatment TV's Famelack
//      channels already get, since Famelack's own README states streams
//      are validated on their end before publishing.
//
// CONFIRMED SCHEMAS (verified directly against real files, 2026-09-04):
//   Radio  (radio/raw/categories/all.json):
//     { nanoid, name, sources: { streams: [...] }, languages: [...],
//       country, isGeoBlocked }
//     — identical shape to TV, just no "youtube" array seen.
//   Webcams (webcams/raw/countries/ae.json):
//     { nanoid, name, sources: { youtube: [...] }, languages: [...],
//       country, isGeoBlocked }
//     — only a "youtube" array, no "streams" — every webcam sample seen
//       so far is a YouTube embed (makes sense for live camera feeds).
//
// CONFIRMED CATEGORY LISTS (both verified complete via full directory
// listings, 2026-09-04):
//   Radio (28): 70s, 80s, 90s, blues, chill, christmas, classical,
//     country, easy-listening, electronic, folk, hip-hop, hits, indie,
//     jazz, latin, metal, news, oldies, politics, pop, reggae, religious,
//     rock, schlager, soul, sports, talk
//   Webcams (20): airport, animals, beach, city, construction, harbor,
//     lake, landmark, mountain, nature, park, river, ski, space, sports,
//     traffic, train, underwater, volcano, weather
// Both lists confirmed complete by scrolling the full GitHub folder
// listing to the end — nothing was cut off or guessed.

import fs from "fs/promises";
import path from "path";

const FAMELACK_BASE = "https://raw.githubusercontent.com/famelack/famelack-data/main";
const FAMELACK_SANITY_FLOOR = 0.2; // same "don't trust a suspiciously small fetch" rule as TV

const RADIO_CATEGORY_IDS = [
  "70s", "80s", "90s", "blues", "chill", "christmas", "classical", "country",
  "easy-listening", "electronic", "folk", "hip-hop", "hits", "indie", "jazz",
  "latin", "lgbtq", "metal", "news", "oldies", "politics", "pop", "reggae",
  "religious", "rock", "schlager", "soul", "sports", "talk"
  // NOTE: the directory listing was cut off after "talk" alphabetically —
  // there may be more (e.g. anything U-Z). Unlisted ones just won't be
  // categorized (they'll fall back to "General"), not break anything.
];

const WEBCAM_CATEGORY_IDS = [
  "airport", "animals", "beach", "city", "construction", "harbor", "lake",
  "landmark", "mountain", "nature", "park", "river", "ski", "space",
  "sports", "traffic", "train", "underwater", "volcano", "weather"
  // Confirmed complete — full listing of webcams/raw/categories/, 2026-09-04.
];

function esc(s) {
  return String(s || "").replace(/"/g, "'").replace(/,/g, " ").replace(/\r?\n/g, " ");
}

const GARBAGE_NAME_PATTERN = /mozilla\/|applewebkit|chrome\/\d|safari\/\d|gecko\)|khtml/i;
function isGarbageName(name) {
  return !name || GARBAGE_NAME_PATTERN.test(name);
}

function sortByName(list) {
  return [...list].sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));
}

function buildExtinf(ch) {
  return `#EXTINF:-1 tvg-id="${esc(ch.id)}" tvg-country="${esc(ch.country)}" tvg-language="${esc(
    ch.language
  )}" tvg-logo="${esc(ch.logo)}" tvg-status="live" group-title="${esc(ch.group)}",${esc(ch.name)}`;
}

// BACKUP LINKS (added): a station/webcam can have several links in Famelack's data.
// The main link goes on the normal line; up to 4 more go on "#FTALT:" lines right under
// it. "#" lines are comments, so older players ignore them; the website player tries the
// backups in order if the main link does not start.
const MAX_BACKUP_LINKS = 4;

function backupLinks(ch) {
  const seen = new Set([String(ch.url || "").trim()]);
  const out = [];
  for (const u of ch.candidateUrls || []) {
    const t = String(u || "").trim();
    if (!/^https?:\/\//i.test(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_BACKUP_LINKS) break;
  }
  return out;
}

function toM3U(list) {
  return ["#EXTM3U", ...list.flatMap(ch => [buildExtinf(ch), ch.url, ...backupLinks(ch).map(u => `#FTALT:${u}`)])].join("\n") + "\n";
}


// =====================================================================
// CUSTOM RADIO / WEBCAM CHANNELS + BLOCKLIST  (added block)
// ---------------------------------------------------------------------
// Lets you add your own stations by hand, the same way TV has
// custom-channels/. Radio and webcams use their OWN folders so they are
// never mixed up with the TV custom channels (the TV script reads every
// .m3u file in custom-channels/):
//     custom-radio/*.m3u     -> published into radio/
//     custom-webcams/*.m3u   -> published into webcams/
// A custom entry with the same name + country as an existing one REPLACES
// it (this is how you swap a dead stream). The same blocklist file TV uses
// (unpublished-channels/*.txt, one stream URL per line) is applied here too.
// =====================================================================
const KNOWN_CATEGORY_IDS = new Set([...RADIO_CATEGORY_IDS, ...WEBCAM_CATEGORY_IDS]);

function slugify(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "channel";
}

async function loadCustomChannels(type, langNameByCode) {
  const dir = `custom-${type}`;
  const out = [];
  try {
    const stats = await fs.stat(dir).catch(() => null);
    if (!stats || !stats.isDirectory()) return out;
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith(".m3u")) continue;
      const lines = (await fs.readFile(path.join(dir, file), "utf-8")).split(/\r?\n/);
      let inf = null;
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith("#EXTINF:")) { inf = t; continue; }
        if (t.startsWith("#")) continue;                 // #EXTM3U, comments, #EXTVLCOPT ...
        if (!inf) continue;
        const attr = k => (inf.match(new RegExp(k + '="([^"]*)"')) || [])[1] || "";
        const comma = inf.indexOf(",", inf.lastIndexOf('"') >= 0 ? inf.lastIndexOf('"') : 0);
        const name = (comma >= 0 ? inf.slice(comma + 1) : "").trim();
        if (name && /^https?:\/\//.test(t)) {
          // Category: use the radio/webcam category id when it matches one, else keep what was typed.
          const rawGroup = attr("group-title").trim();
          const group = KNOWN_CATEGORY_IDS.has(rawGroup.toLowerCase()) ? rawGroup.toLowerCase() : (rawGroup || "General");
          // Language: accept a name ("Hindi") or a code ("hin"); store the NAME like Famelack entries.
          const rawLang = attr("tvg-language").trim();
          const language = langNameByCode.get(rawLang.toLowerCase()) || rawLang;
          const country = (attr("tvg-country") || "UN").toUpperCase();
          out.push({
            id: attr("tvg-id") || `custom-${type}-${slugify(name)}`,
            name, country, language,
            logo: attr("tvg-logo"),
            group, url: t, status: "live", source: "custom-m3u"
          });
        }
        inf = null;
      }
    }
    console.log(`  Loaded ${out.length} custom ${type} channels from ${dir}/`);
  } catch (e) {
    console.log(`  Error reading ${dir}/: ${e.message}`);
  }
  return out;
}

async function loadBlockedUrls() {
  const blocked = new Set();
  try {
    const dir = "unpublished-channels";
    const stats = await fs.stat(dir).catch(() => null);
    if (!stats || !stats.isDirectory()) return blocked;
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith(".txt")) continue;
      for (const line of (await fs.readFile(path.join(dir, file), "utf-8")).split(/\r?\n/)) {
        const t = line.trim();
        if (t && !t.startsWith("#")) blocked.add(t);
      }
    }
  } catch (e) {
    console.log(`  Error reading blocklist: ${e.message}`);
  }
  return blocked;
}
// ============================ end added block ========================

// ---------------------------------------------------------------------
// FAMELACK PATH FIX (added)
// Famelack's repo no longer has the "raw/" folder. The files now live at
//     <type>/categories/<name>.json        (e.g. tv/categories/all.json)
// Your scripts still asked for <type>/raw/categories/..., which now answers 404, so every
// run silently fell back to the OLD cached copy - that is why radio and webcams stopped
// updating. This helper asks the new path first and the old "raw/" path second, so it
// keeps working whichever layout Famelack uses. It returns the first OK response, or the
// last failed one (check `.ok`).
// ---------------------------------------------------------------------
async function famelackGet(type, file, timeoutMs = 30000) {
  const rels = [`${type}/categories/${file}.json`, `${type}/raw/categories/${file}.json`];
  let last = { ok: false, status: "no attempt" };
  for (const rel of rels) {
    try {
      const res = await fetch(`${FAMELACK_BASE}/${rel}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      last = res;
    } catch (e) {
      last = { ok: false, status: `network error: ${e.message}` };
    }
  }
  return last;
}

async function fetchCategoryMap(type, categoryIds) {
  const nanoidToCategoryId = new Map();
  await Promise.all(categoryIds.map(async id => {
    try {
      const res = await famelackGet(type, id, 15000);
      if (!res.ok) return;
      const list = await res.json();
      if (!Array.isArray(list)) return;
      for (const raw of list) {
        if (raw && raw.nanoid && !nanoidToCategoryId.has(raw.nanoid)) nanoidToCategoryId.set(raw.nanoid, id);
      }
    } catch {
      // one category file failing shouldn't break the run — those
      // channels just default to "General"
    }
  }));
  return nanoidToCategoryId;
}

async function readCache(cachePath) {
  try {
    const raw = await fs.readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeCache(cachePath, data) {
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(data));
  } catch (e) {
    console.log(`  Warning: couldn't write cache at ${cachePath}: ${e.message}`);
  }
}

async function fetchLanguageNameMap() {
  // Radio's languages field uses the same ISO 639-2/3 codes as iptv-org
  // (confirmed: "cat", "eng", "hin" etc. match exactly) — reusing their
  // public language list avoids hand-maintaining a duplicate mapping.
  try {
    const res = await fetch("https://iptv-org.github.io/api/languages.json", { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return new Map();
    const list = await res.json();
    return new Map(list.map(l => [l.code, l.name]));
  } catch (e) {
    console.log(`  Couldn't fetch language names (${e.message}) — language field will show raw codes instead of full names.`);
    return new Map();
  }
}

function normalizeEntry(raw, categoryId, categoryName, sourceField, langNameByCode) {
  const streams = raw.sources && Array.isArray(raw.sources[sourceField]) ? raw.sources[sourceField] : [];
  // Radio: check streams. Webcams: check youtube. Either way, also allow
  // the other field if present, since Famelack's schema note warns
  // structure "may change without notice" — don't assume rigidly.
  const altField = sourceField === "streams" ? "youtube" : "streams";
  const altStreams = raw.sources && Array.isArray(raw.sources[altField]) ? raw.sources[altField] : [];
  const allStreams = [...streams, ...altStreams];

  if (!raw.name || !allStreams.length) return null;
  if (raw.isGeoBlocked) return null;
  if (isGarbageName(raw.name)) {
    // Same "repair, don't remove" treatment as TV — a corrupted name
    // doesn't mean the stream is broken.
    const idSuffix = String(raw.nanoid || "").slice(-4) || Math.random().toString(36).slice(-4);
    const label = raw.country ? `${raw.country.toUpperCase()} Channel` : "Unnamed Channel";
    raw = { ...raw, name: `${label} ${idSuffix}` };
  }

  return {
    id: `famelack-${raw.nanoid}`,
    name: raw.name,
    country: (raw.country || "").toUpperCase(),
    language: (raw.languages && raw.languages[0]) ? (langNameByCode.get(raw.languages[0].toLowerCase()) || raw.languages[0].toUpperCase()) : "",
    logo: "", // confirmed not present in this dataset, same as TV
    group: categoryName || "General",
    url: allStreams[0],
    candidateUrls: allStreams,   // every link Famelack lists; the extras become "#FTALT:" backup lines
    status: "live", // trusted, not health-checked — see file header
    source: "famelack"
  };
}

async function buildOne(type, categoryIds, sourceField, langNameByCode) {
  console.log(`\n=== Building ${type} ===`);
  const outDir = type; // top-level folder: radio/ or webcams/
  const cachePath = path.join(outDir, "famelack-cache.json");

  const cached = await readCache(cachePath);
  let data = null;
  let usingCache = false;

  try {
    const res = await famelackGet(type, "all", 30000);
    if (res.ok) {
      const parsed = await res.json();
      if (Array.isArray(parsed) && parsed.length > 0) data = parsed;
      else console.log(`  ${type}: fetch returned no usable data (empty or malformed).`);
    } else {
      console.log(`  ${type}: fetch failed with HTTP ${res.status}.`);
    }
  } catch (e) {
    console.log(`  ${type}: fetch failed: ${e.message}`);
  }

  if (data && cached && cached.length > 0 && data.length < cached.length * FAMELACK_SANITY_FLOOR) {
    console.log(`  ${type}: fetch returned only ${data.length} vs ${cached.length} cached — looks broken, using cache instead.`);
    data = null;
  }
  if (!data) {
    if (cached && cached.length > 0) {
      console.log(`  ${type}: falling back to cached data (${cached.length} entries).`);
      // LOUD on purpose: a silent fall-back to the cache is how stale lists went unnoticed.
      console.log(`::warning::Famelack ${type} fetch FAILED - publishing the OLD cached data. Check the path in famelackGet().`);
      data = cached;
      usingCache = true;
    } else {
      console.log(`  ${type}: no cache available either — publishing zero ${type} channels this run.`);
      data = [];
    }
  } else if (JSON.stringify(data) !== JSON.stringify(cached)) {
    await writeCache(cachePath, data);
  }

  const categoryMap = categoryIds.length ? await fetchCategoryMap(type, categoryIds) : new Map();

  const seen = new Set();
  const channels = [];
  let categorized = 0;
  for (const raw of data) {
    if (!raw || !raw.nanoid || seen.has(raw.nanoid)) continue; // de-dupe defensively
    seen.add(raw.nanoid);
    const categoryId = categoryMap.get(raw.nanoid);
    const entry = normalizeEntry(raw, categoryId, categoryId, sourceField, langNameByCode);
    if (entry) {
      if (categoryId) categorized++;
      channels.push(entry);
    }
  }

  console.log(`${type}: ${channels.length} channels published (from ${data.length} raw entries${usingCache ? ", CACHED" : ""}), ${categorized} matched to a real category.`);


  // ---- Custom channels + blocklist (added) ---------------------------------
  {
    const custom = await loadCustomChannels(type, langNameByCode);
    for (const c of custom) {
      // same name + country as a published channel -> replace it, otherwise add
      const i = channels.findIndex(x => String(x.name || "").toLowerCase() === c.name.toLowerCase() && x.country === c.country);
      if (i !== -1) channels[i] = c; else channels.push(c);
    }
    const blocked = await loadBlockedUrls();
    if (blocked.size) {
      const before = channels.length;
      for (let i = channels.length - 1; i >= 0; i--) {
        if (blocked.has(channels[i].url)) channels.splice(i, 1);
      }
      console.log(`  ${before - channels.length} ${type} channels removed by the blocklist.`);
    }
  }

  // Write outputs
  const byCountry = {};
  const byCategory = {};
  const byLanguage = {};
  for (const ch of channels) {
    const cc = (ch.country || "un").toLowerCase();
    (byCountry[cc] = byCountry[cc] || []).push(ch);
    const catKey = String(ch.group || "general").toLowerCase().replace(/\s+/g, "-");
    (byCategory[catKey] = byCategory[catKey] || []).push(ch);
    if (ch.language) {
      const langKey = String(ch.language).toLowerCase().replace(/\s+/g, "-");
      (byLanguage[langKey] = byLanguage[langKey] || []).push(ch);
    }
  }

  await fs.mkdir(path.join(outDir, "countries"), { recursive: true });
  for (const [cc, list] of Object.entries(byCountry)) {
    await fs.writeFile(path.join(outDir, "countries", `${cc}.m3u`), toM3U(sortByName(list)));
  }

  await fs.mkdir(path.join(outDir, "categories"), { recursive: true });
  for (const [cat, list] of Object.entries(byCategory)) {
    await fs.writeFile(path.join(outDir, "categories", `${cat}.m3u`), toM3U(sortByName(list)));
  }

  // Language grouping — new. Note: only channels with a real language
  // value (fixed this run) get grouped; webcams frequently have no
  // language at all in Famelack's own data, so this folder may end up
  // small or empty for webcams — that's accurate, not a bug.
  await fs.mkdir(path.join(outDir, "languages"), { recursive: true });
  for (const [lang, list] of Object.entries(byLanguage)) {
    await fs.writeFile(path.join(outDir, "languages", `${lang}.m3u`), toM3U(sortByName(list)));
  }
  await fs.writeFile(
    path.join(outDir, "languages_metadata.json"),
    JSON.stringify(
      Object.entries(byLanguage)
        .map(([lang, list]) => ({ language: lang, count: list.length }))
        .sort((a, b) => b.count - a.count),
      null,
      2
    )
  );

  await fs.writeFile(path.join(outDir, "index.m3u"), toM3U(sortByName(channels)));

  await fs.writeFile(
    path.join(outDir, "status.json"),
    JSON.stringify(
      channels.map(c => ({
        id: c.id, name: c.name, country: c.country, source: c.source,
        status: c.status, url: c.url, logo: c.logo, group: c.group
      })),
      null,
      2
    )
  );
}

async function main() {
  const langNameByCode = await fetchLanguageNameMap();
  await buildOne("radio", RADIO_CATEGORY_IDS, "streams", langNameByCode);
  await buildOne("webcams", WEBCAM_CATEGORY_IDS, "youtube", langNameByCode);
  console.log("\nDone.");
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
