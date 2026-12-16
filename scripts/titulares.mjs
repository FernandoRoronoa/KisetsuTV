#!/usr/bin/env node
/**
 * Genera titulares.json: noticias de prensa por anime, desde el RSS de Google Noticias.
 *
 * Se consulta por título entrecomillado (romaji y, si existe, inglés), de modo que
 * Google sea quien decida la relevancia. Solo se piden las temporadas que la gente
 * mira de verdad, con pausa entre peticiones, y los fallos de un título no tumban
 * la ejecución entera.
 */

const API_AL = "https://graphql.anilist.co";
const SALIDA = process.env.SALIDA_NEWS || "titulares.json";
const IDIOMA = process.env.NEWS_LOCALE || "es-419";     // hl
const PAIS = process.env.NEWS_COUNTRY || "MX";          // gl
const POR_TEMPORADA = Number(process.env.NEWS_POR_TEMPORADA || 40);
const TEMPORADAS = Number(process.env.NEWS_TEMPORADAS || 2);
const MAX_POR_ANIME = 8;
const DIAS_MAX = 150;
const LENTO = 2000;        // Google Noticias corta si se le aprieta
const ESPERA_429 = 20000;

const espera = ms => new Promise(r => setTimeout(r, ms));
const ORDEN = ["WINTER", "SPRING", "SUMMER", "FALL"];

/** Aquí interesan la temporada en antena y las siguientes: lo que acabó ya no da titulares. */
function temporadasObjetivo(n) {
  const hoy = new Date(); const m = hoy.getUTCMonth() + 1;
  const i = m <= 3 ? 0 : (m <= 6 ? 1 : (m <= 9 ? 2 : 3));
  const y = hoy.getUTCFullYear();
  const out = [];
  for (let k = 0; k < n; k++) { const t = i + k; out.push({season: ORDEN[t % 4], year: y + Math.floor(t / 4)}); }
  return out;
}

async function anilist(temps, perPage) {
  const q = "query{" + temps.map((t, i) =>
    `s${i}: Page(page:1, perPage:${perPage}){media(season:${t.season}, seasonYear:${t.year}, type:ANIME, sort:POPULARITY_DESC, isAdult:false){id title{romaji english}}}`
  ).join(" ") + "}";
  const r = await fetch(API_AL, {method:"POST", headers:{"Content-Type":"application/json", "Accept":"application/json"}, body:JSON.stringify({query:q})});
  if (!r.ok) throw new Error("AniList respondió " + r.status);
  const j = await r.json();
  if (!j.data) throw new Error("AniList devolvió una respuesta vacía");
  return j.data;
}

const desescapa = t => t.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();

function campo(bloque, etiqueta) {
  const m = bloque.match(new RegExp(`<${etiqueta}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${etiqueta}>`));
  return m ? desescapa(m[1]) : "";
}

async function noticias(titulos) {
  const frases = titulos.filter(t => t && t.length > 7).slice(0, 2).map(t => `"${t}"`);
  if (!frases.length) return [];
  const q = encodeURIComponent(frases.join(" OR ") + " anime");
  const url = `https://news.google.com/rss/search?q=${q}&hl=${IDIOMA}&gl=${PAIS}&ceid=${PAIS}:${IDIOMA}`;
  let r = await fetch(url, {headers: {"User-Agent": "Mozilla/5.0 (compatible; KisetsuTV/1.0)"}});
  if (r.status === 429) {                       // nos han frenado: esperar y reintentar una vez
    await espera(ESPERA_429);
    r = await fetch(url, {headers: {"User-Agent": "Mozilla/5.0 (compatible; KisetsuTV/1.0)"}});
  }
  if (!r.ok) throw new Error("Google Noticias respondió " + r.status);
  const xml = await r.text();
  const corte = Date.now() - DIAS_MAX * 86400000;
  const out = [];
  for (const bloque of xml.split("<item>").slice(1)) {
    const t = campo(bloque, "title"), u = campo(bloque, "link");
    const fecha = Date.parse(campo(bloque, "pubDate"));
    if (!t || !u || !Number.isFinite(fecha) || fecha < corte) continue;
    out.push({t, u, f: campo(bloque, "source") || null, d: new Date(fecha).toISOString()});
    if (out.length >= MAX_POR_ANIME) break;
  }
  return out;
}

export async function main() {
  const temps = temporadasObjetivo(TEMPORADAS);
  const data = await anilist(temps, POR_TEMPORADA);
  const animes = [];
  const vistos = new Set();
  temps.forEach((t, i) => ((data["s" + i] || {}).media || []).forEach(m => {
    if (vistos.has(m.id)) return;
    vistos.add(m.id); animes.push(m);
  }));
  console.log(`${animes.length} títulos a consultar en Google Noticias (${IDIOMA}/${PAIS})`);

  const salida = {};
  let con = 0, fallos = 0;
  for (const m of animes) {
    try {
      const n = await noticias([m.title.romaji, m.title.english]);
      if (n.length) { salida[String(m.id)] = n; con++; console.log(`  + ${String(n.length).padStart(2)} · ${m.title.romaji.slice(0, 48)}`); }
    } catch (e) {
      fallos++;
      console.log(`  ! ${m.title.romaji.slice(0, 40)}: ${e.message}`);
      if (fallos > 15) { console.log("  demasiados fallos; se corta aquí y se publica lo que haya"); break; }
    }
    await espera(LENTO);
  }

  const doc = {generado: new Date().toISOString(), fuente: "Google Noticias", idioma: `${IDIOMA}/${PAIS}`, anime: salida};
  const { writeFile } = await import("node:fs/promises");
  await writeFile(SALIDA, JSON.stringify(doc, null, 1) + "\n");
  console.log(`\n${con} series con titulares · ${fallos} fallos · escrito en ${SALIDA}`);
  return doc;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error("Falló:", e.message); process.exit(1); });
}
