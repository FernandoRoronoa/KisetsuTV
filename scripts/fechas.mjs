#!/usr/bin/env node
/**
 * Genera fechas.json: estrenos que AniList todavía no confirma y AnimeSchedule sí.
 *
 * AniList manda siempre. Aquí solo se recogen los huecos: títulos cuya fecha o cuya
 * hora de emisión AniList aún no publica. Si AniList ya tiene fecha y AnimeSchedule
 * dice otra, se descarta: no inventamos discrepancias.
 *
 * Detalle importante del formato de AnimeSchedule:
 *   premier  → la FECHA del estreno, en UTC, con la hora a cero.
 *   jpnTime  → la HORA japonesa de emisión (en UTC); su fecha no significa nada.
 * El instante real es fecha(premier) + hora(jpnTime). Sin esto, todo el anime de
 * madrugada japonesa se iría un día atrás, que es casi todo el anime.
 */

const API_AL = "https://graphql.anilist.co";
const API_AS = "https://animeschedule.net/api/v3/anime";
const TOKEN = (process.env.ANIMESCHEDULE_TOKEN || "").trim();
const SALIDA = process.env.SALIDA || "fechas.json";
const SALIDA_DET = process.env.SALIDA_DET || "detalles.json";
const TEMPORADAS_ENRIQUECIDAS = Number(process.env.TEMPORADAS || 4);   // las lejanas aún no tienen fechas
const ORDEN = ["WINTER", "SPRING", "SUMMER", "FALL"];
const LENTO = 1200;                                                     // ms entre peticiones a AnimeSchedule

const espera = ms => new Promise(r => setTimeout(r, ms));
const norm = s => (s || "").toLowerCase().normalize("NFKD")
  .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "");

/** Temporada en antena: invierno ene-mar, primavera abr-jun, verano jul-sep, otoño oct-dic. */
function temporadaEnEmision() {
  const hoy = new Date(); const m = hoy.getUTCMonth() + 1;
  return {i: m <= 3 ? 0 : (m <= 6 ? 1 : (m <= 9 ? 2 : 3)), y: hoy.getUTCFullYear()};
}

/** Igual que la página: empieza una temporada antes de la que se emite. */
function temporadasObjetivo(n) {
  const a = temporadaEnEmision();
  let j = a.i - 1, y = a.y;
  if (j < 0) { j = 3; y--; }
  const out = [];
  for (let k = 0; k < n; k++) { const t = j + k; out.push({season: ORDEN[t % 4], year: y + Math.floor(t / 4)}); }
  return out;
}

const CAMPOS = `id title{romaji english native} synonyms status startDate{year month day}
  nextAiringEpisode{airingAt episode} airingSchedule(perPage:1){nodes{airingAt episode}}`;

async function anilist(temps, page, perPage) {
  const q = "query{" + temps.map((t, i) =>
    `s${i}: Page(page:${page}, perPage:${perPage}){media(season:${t.season}, seasonYear:${t.year}, type:ANIME, sort:POPULARITY_DESC, isAdult:false){${CAMPOS}}}`
  ).join(" ") + "}";
  const r = await fetch(API_AL, {method:"POST", headers:{"Content-Type":"application/json", "Accept":"application/json"}, body:JSON.stringify({query:q})});
  if (!r.ok) throw new Error("AniList respondió " + r.status);
  const j = await r.json();
  if (!j.data) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || "AniList devolvió una respuesta vacía");
  return j.data;
}

async function animeschedule(slug) {
  const salida = [];
  let page = 1, total = 1;
  while (salida.length < total && page <= 8) {
    const url = `${API_AS}?seasons=${slug}&page=${page}`;
    const cab = {"Accept": "application/json"};
    if (TOKEN) cab.Authorization = "Bearer " + TOKEN;
    let r = await fetch(url, {headers: cab});
    if ((r.status === 401 || r.status === 403) && TOKEN) r = await fetch(url, {headers:{"Accept":"application/json"}});
    if (r.status === 429) { await espera(20000); continue; }
    if (!r.ok) throw new Error(`AnimeSchedule respondió ${r.status} en ${slug} p${page}`);
    const j = await r.json();
    total = j.totalAmount || 0;
    const lote = j.anime || [];
    if (!lote.length) break;
    salida.push(...lote);
    page++;
    await espera(LENTO);
  }
  return salida;
}

/** Instante real del estreno a partir de premier (fecha UTC) + jpnTime (hora japonesa). */
function instante(a) {
  const p = a.premier || "";
  if (!p || p.startsWith("0001")) return null;
  const hora = (a.jpnTime && a.jpnTime.length >= 19) ? a.jpnTime.slice(11, 19) : "00:00:00";
  const ms = Date.parse(p.slice(0, 10) + "T" + hora + "Z");
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
/** Instante de una pista (sub o dub): su fecha propia si la tiene, si no la del estreno. */
function instantePista(a, fechaPista, horaPista) {
  const p = (fechaPista && !fechaPista.startsWith("0001")) ? fechaPista : a.premier;
  if (!p || p.startsWith("0001")) return null;
  const hora = (horaPista && horaPista.length >= 19) ? horaPista.slice(11, 19) : null;
  const ms = Date.parse(p.slice(0, 10) + "T" + (hora || "00:00:00") + "Z");
  if (!Number.isFinite(ms)) return null;
  return {ts: Math.floor(ms / 1000), conHora: !!hora};
}

/** Fecha japonesa (JST = UTC+9) de ese instante: la que usa AniList y la que espera la página. */
function fechaJaponesa(ts) {
  const d = new Date(ts * 1000 + 9 * 3600 * 1000);
  return {y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate()};
}

export async function main() {
  const temps = temporadasObjetivo(8);
  const [a, b, c] = await Promise.all([
    anilist(temps.slice(0, 4), 1, 50),
    anilist(temps.slice(4, 8), 1, 50),
    anilist(temps.slice(0, 3), 6, 10)
  ]);

  const porTemporada = temps.map((t, i) => {
    const base = (i < 4 ? a["s" + i] : b["s" + (i - 4)]) || {};
    const extra = (i < 3 ? c["s" + i] : {}) || {};
    const vistos = new Set();
    const animes = [].concat(base.media || [], extra.media || []).filter(m => !vistos.has(m.id) && vistos.add(m.id));
    return {...t, slug: t.season.toLowerCase() + "-" + t.year, animes};
  });

  const fechas = {};
  const detalles = {};
  let consultadas = 0, parejas = 0, descartadas = 0;

  for (const t of porTemporada.slice(0, TEMPORADAS_ENRIQUECIDAS)) {
    const faltan = t.animes.filter(m => {
      const d = m.startDate || {};
      const conFecha = !!(d.year && d.month && d.day);
      const prog = m.nextAiringEpisode || (m.airingSchedule && m.airingSchedule.nodes && m.airingSchedule.nodes[0]);
      return (m.status === "NOT_YET_RELEASED" || m.status === "RELEASING") && (!conFecha || !prog);
    });
    // La temporada se descarga igual aunque AniList tenga todas las fechas:
    // de aquí salen también las pistas de emisión (sub, doblaje, plataformas).
    let lista;
    try { lista = await animeschedule(t.slug); consultadas++; }
    catch (e) { console.log(`· ${t.slug}: ${e.message} — se omite`); continue; }
    if (!faltan.length) console.log(`· ${t.slug}: AniList ya tiene todas las fechas; solo pistas de emisión`);

    // los detalles se sacan de la misma descarga: no cuesta ni una petición más
    const idxTodos = new Map();
    for (const x of lista) {
      const claves = [x.title, x.preferredTitle, x.names && x.names.native, ...(((x.names || {}).synonyms) || [])];
      for (const k of claves.filter(Boolean)) { const n = norm(k); if (n && !idxTodos.has(n)) idxTodos.set(n, x); }
    }
    for (const m of t.animes) {
      const claves = [m.title.romaji, m.title.english, m.title.native, ...(m.synonyms || [])].filter(Boolean);
      const x = claves.map(k => idxTodos.get(norm(k))).find(Boolean);
      if (!x) continue;
      const sub = x.subExists ? instantePista(x, x.subPremier, x.subTime) : null;
      const dub = x.dubExists ? instantePista(x, x.dubPremier, x.dubTime) : null;
      const jpn = instantePista(x, x.premier, x.jpnTime);
      const plataformas = (((x.websites || {}).streams) || []).map(z => z.platform).filter(Boolean);
      const d = {ruta: x.route, estado: x.status};
      if (jpn) d.jpn = jpn;
      if (x.subExists) d.sub = Object.assign({existe: true}, sub || {});
      if (x.dubExists) d.dub = Object.assign({existe: true}, dub || {});
      if (plataformas.length) d.plataformas = plataformas;
      if (x.episodes) d.episodios = x.episodes;
      if (x.lengthMin) d.duracion = x.lengthMin;
      if (x.delayedTimetable || x.delayedDesc) d.retraso = {desde: x.delayedFrom || null, hasta: x.delayedUntil || null, texto: x.delayedDesc || null};
      detalles[String(m.id)] = d;
    }

    const idx = new Map();
    for (const x of lista) {
      const claves = [x.title, x.preferredTitle, x.names && x.names.native, ...(((x.names || {}).synonyms) || [])];
      for (const k of claves.filter(Boolean)) { const n = norm(k); if (n && !idx.has(n)) idx.set(n, x); }
    }

    for (const m of faltan) {
      const claves = [m.title.romaji, m.title.english, m.title.native, ...(m.synonyms || [])].filter(Boolean);
      const x = claves.map(k => idx.get(norm(k))).find(Boolean);
      if (!x) continue;
      const ts = instante(x);
      if (!ts) continue;
      parejas++;
      const f = fechaJaponesa(ts);
      const d = m.startDate || {};
      if (d.year && d.month && d.day) {
        // AniList ya tiene fecha: solo aportamos la hora, y únicamente si coinciden en el día
        if (d.year !== f.y || d.month !== f.m || d.day !== f.d) { descartadas++; continue; }
      } else if (d.year && d.month && (d.year !== f.y || d.month !== f.m)) {
        descartadas++; continue;                       // ni siquiera coincide el mes: no nos fiamos
      }
      fechas[String(m.id)] = {y: f.y, m: f.m, d: f.d, ts, ruta: x.route, titulo: x.title};
      console.log(`  + ${m.title.romaji.slice(0, 44)} → ${f.y}-${String(f.m).padStart(2,"0")}-${String(f.d).padStart(2,"0")} (${x.route})`);
    }
  }

  const salida = {
    generado: new Date().toISOString(),
    fuente: "AnimeSchedule",
    nota: "Fechas que AniList todavía no confirma. ts = instante UTC; y/m/d = fecha japonesa.",
    fechas
  };
  const det = {
    generado: new Date().toISOString(),
    fuente: "AnimeSchedule",
    nota: "Pistas de emisión por anime de AniList. ts = instante UTC; conHora dice si la hora es fiable.",
    anime: detalles
  };
  const { writeFile } = await import("node:fs/promises");
  await writeFile(SALIDA, JSON.stringify(salida, null, 1) + "\n");
  await writeFile(SALIDA_DET, JSON.stringify(det, null, 1) + "\n");
  console.log(`${Object.keys(detalles).length} fichas de emisión escritas en ${SALIDA_DET}`);
  console.log(`\n${Object.keys(fechas).length} fechas escritas en ${SALIDA} · temporadas consultadas: ${consultadas} · parejas: ${parejas} · descartadas por discrepancia: ${descartadas}`);
  return salida;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error("Falló:", e.message); process.exit(1); });
}
