// Bierkoers op Cloudflare Pages: een bewaarkopie van de sessie in een HttpOnly-cookie, zodat een speler (ook zonder
// account) terugkomt als de browser zijn opslag wist. Safari wist opslag van een website na 7 dagen zonder bezoek
// (niet in de app op het beginscherm); een cookie die de server zet, valt daar niet onder. Zelfde idee als DBDB.
// Verder vult dit bestand de pagina voor zoekmachines en AI-zoekers (zie zoekmachine() hieronder); de rest van de app
// zijn gewone bestanden.
//
// PUT    { refresh_token }  bewaar de vernieuwingssleutel van de huidige sessie in de cookie
// POST                      herstel: vernieuw de sessie bij Supabase met de cookie en geef hem terug
//                           (204 zonder inhoud als er geen cookie is: dat is geen fout, gewoon een nieuwe bezoeker)
// DELETE                    wis de cookie (uitloggen)

// Gelijk aan app/config.js: openbare instellingen, geen geheimen
const SUPABASE_URL = "https://yzaootlrhxzyxtvacrot.supabase.co";
const SUPABASE_KEY = "sb_publishable_Nc0p9wvcJJWZN6rRYiBOyA_2QW3IPKs";
const KOEK = "bk_sessie";
const BEWAAR = 400 * 24 * 3600; // Chrome bewaart een cookie hooguit 400 dagen; bij elk bezoek zetten we hem opnieuw

function koek(waarde, maxAge) {
  return `${KOEK}=${waarde}; Max-Age=${maxAge}; Path=/api/sessie; HttpOnly; Secure; SameSite=Strict`;
}

function antwoord(status, body = null, cookie = null) {
  const headers = { "Cache-Control": "no-store" };
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(body ? JSON.stringify(body) : null, { status, headers });
}

const geldig = (t) => typeof t === "string" && t.length >= 8 && t.length <= 2048 && /^[A-Za-z0-9._-]+$/.test(t);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/sessie") return zoekmachine(request, env, url);
    // Alleen de app zelf: een andere website mag deze cookie niet zetten of uitlezen
    if (request.headers.get("Origin") !== url.origin) return antwoord(403, { fout: "Niet toegestaan" });

    if (request.method === "PUT") {
      const { refresh_token } = await request.json().catch(() => ({}));
      if (!geldig(refresh_token)) return antwoord(400, { fout: "Geen geldige sessie" });
      return antwoord(204, null, koek(refresh_token, BEWAAR));
    }
    if (request.method === "DELETE") return antwoord(204, null, koek("", 0));
    if (request.method !== "POST") return antwoord(405, { fout: "Niet toegestaan" });

    const token = (request.headers.get("Cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(KOEK + "="))?.slice(KOEK.length + 1);
    if (!geldig(token)) return antwoord(204);
    const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: token }),
    });
    // Sleutel verlopen, ingetrokken of al gebruikt: cookie weg. Bij een storing bij Supabase houden we hem.
    if (r.status >= 400 && r.status < 500) return antwoord(401, { fout: "Sessie verlopen" }, koek("", 0));
    if (!r.ok) return antwoord(502, { fout: "Supabase gaf geen antwoord" });
    const sessie = await r.json();
    return antwoord(200, sessie, geldig(sessie.refresh_token) ? koek(sessie.refresh_token, BEWAAR) : null);
  },
};

// ---------------------------------------------------------------------------
// Zoekmachines en AI-zoekers
// ---------------------------------------------------------------------------
// De app bouwt zijn scherm in de browser op, dus een crawler zonder JavaScript zag geen prijs. Voor / en voor het adres
// van elke stad met prijzen (/utrecht) zet deze werker dezelfde stadsprijzen als gewone tekst in de HTML, met titel,
// beschrijving en JSON-LD. Bezoekers zien dezelfde app: die vervangt de tekst zodra hij laadt, en /utrecht opent de
// app ingezoomd op Utrecht. Verder: robots.txt, sitemap.xml en llms.txt. Alles komt uit dezelfde openbare data als de app.

const SITE = "https://bierkoers.nl";
// Paden op gedrukte QR-codes, gelijk aan BRONNEN in app/kaartscan.js. Nieuwe drukwerkversie? Voeg hem in beide toe.
const KAARTJES = ["k"];
const MIN_PRIJZEN = 3; // een stad krijgt een eigen adres en tekst zodra zoveel kroegen een prijs hebben
const AI_BOTS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Google-Extended"];

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const euro = (cent) => `€ ${(cent / 100).toFixed(2).replace(".", ",")}`;
const slug = (naam) => naam.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const datum = (iso) => new Date(iso).toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Amsterdam" });
const mediaan = (lijst) => { const s = [...lijst].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

// De prijs per vaasje zoals de app hem in de Pilsindex telt (zie koersen() in app/app.js): bevestigd, anders van de
// menukaart. Een prijs die nog op een speler wacht of een uitschieter in quarantaine telt niet mee.
const prijsVan = (k) => k.per25_cent ?? (k.open_bron === "menukaart" && !k.open_uitschieter ? k.open_per25_cent : null);

// De steden met genoeg prijzen: Pilsindex (mediaan per vaasje van 25 cl), de kroegen met hun prijs en de buurten.
// Een uur gecachet. Pagineren met offset in het adres, niet met een Range-kop: de cache kijkt alleen naar het adres.
async function laadSteden() {
  const rijen = [];
  const velden = "naam,gemeente,wijk,adres,lat,lon,per25_cent,laatst_gecontroleerd,open_bron,open_per25_cent,open_op,open_uitschieter";
  const filter = "or=(per25_cent.not.is.null,and(open_bron.eq.menukaart,open_per25_cent.not.is.null))";
  try {
    for (let van = 0; van < 10000; van += 1000) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/kroeg_kaart?select=${velden}&open=eq.true&${filter}&order=gemeente,naam&offset=${van}&limit=1000`, {
        headers: { apikey: SUPABASE_KEY },
        cf: { cacheTtl: 3600, cacheEverything: true },
      });
      if (!r.ok) break;
      const deel = await r.json();
      rijen.push(...deel);
      if (deel.length < 1000) break;
    }
  } catch { /* zonder data blijft de pagina gewoon de app */ }
  const perStad = new Map();
  for (const k of rijen) {
    const prijs = prijsVan(k);
    if (prijs == null) continue;
    const kroeg = { naam: k.naam, wijk: k.wijk?.replace(/^Wijk \d+\s+/, "") || null, adres: k.adres, lat: k.lat, lon: k.lon, prijs, op: k.laatst_gecontroleerd ?? k.open_op };
    perStad.set(k.gemeente, [...(perStad.get(k.gemeente) ?? []), kroeg]);
  }
  // Het land per stad: in Belgie heet een glas van 25 cl een pintje, en zo zoeken mensen er ook naar
  const land = new Map();
  const namen = [...perStad].filter(([, l]) => l.length >= MIN_PRIJZEN).map(([naam]) => naam);
  if (namen.length) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/gemeenten?select=naam,land&naam=in.(${namen.map((n) => `"${encodeURIComponent(n.replace(/"/g, ""))}"`).join(",")})`, {
        headers: { apikey: SUPABASE_KEY },
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
      if (r.ok) for (const g of await r.json()) land.set(g.naam, g.land);
    } catch { /* dan gewoon Nederlands */ }
  }
  return [...perStad]
    .filter(([, l]) => l.length >= MIN_PRIJZEN)
    .map(([naam, l]) => {
      const kroegen = l.sort((a, b) => a.prijs - b.prijs || a.naam.localeCompare(b.naam));
      const perWijk = new Map();
      for (const k of kroegen) if (k.wijk) perWijk.set(k.wijk, [...(perWijk.get(k.wijk) ?? []), k.prijs]);
      const be = land.get(naam) === "BE";
      return {
        naam, slug: slug(naam), land: be ? "BE" : "NL", glas: be ? "pintje" : "vaasje", n: kroegen.length, index: mediaan(kroegen.map((k) => k.prijs)),
        laagst: kroegen[0].prijs, hoogst: kroegen[kroegen.length - 1].prijs,
        kroegen, goedkoopst: kroegen.slice(0, 10),
        wijken: [...perWijk].filter(([, p]) => p.length >= MIN_PRIJZEN).map(([wijk, p]) => ({ wijk, index: mediaan(p), n: p.length })).sort((a, b) => a.index - b.index || b.n - a.n),
        bijgewerkt: kroegen.map((k) => k.op).filter(Boolean).sort().pop() ?? null,
      };
    })
    .sort((a, b) => b.n - a.n || a.naam.localeCompare(b.naam));
}

const kroegenTekst = (s, aantal) => s.goedkoopst.slice(0, aantal).map((k) => `${k.naam} ${euro(k.prijs)}`).join(", ");
const wijkTekst = (k) => (k.wijk ? ` (${esc(k.wijk)})` : "");

// De tekst voor zoekmachines en AI-zoekers. De eerste zin beantwoordt de vraag waar mensen op zoeken ("wat kost een
// biertje in Utrecht"), met het bedrag erin, zodat een AI-zoeker hem zo kan overnemen.
function paginaInhoud(steden, stad) {
  const lijst = (kroegen) => `<ul>${kroegen.map((k) => `<li>${esc(k.naam)}${wijkTekst(k)}: ${euro(k.prijs)}</li>`).join("")}</ul>`;
  const anderen = steden.filter((s) => s !== stad).map((s) => `<a href="/${s.slug}">Bierprijs ${esc(s.naam)}</a> (${euro(s.index)})`).join(", ");
  if (stad) {
    const laagste = stad.kroegen.filter((k) => k.prijs === stad.laagst);
    const goedkoopste = laagste.slice(0, 3).map((k) => esc(k.naam)).join(", ") + (laagste.length > 3 ? ` en ${laagste.length - 3} andere` : "");
    return `<div id="seo-inhoud"><h1>Bierprijs ${esc(stad.naam)}: wat kost een biertje?</h1>
<p>Een ${stad.glas} pils (25 cl, van de tap) kost in ${esc(stad.naam)} gemiddeld ${euro(stad.index)}. Dat is de Pilsindex van ${esc(stad.naam)}: de mediaan van de goedkoopste pils in ${stad.n} kroegen${stad.bijgewerkt ? `, bijgewerkt op ${datum(stad.bijgewerkt)}` : ""}. De goedkoopste pils kost ${euro(stad.laagst)} (${goedkoopste}), de duurste ${euro(stad.hoogst)}.</p>
<h2>Goedkoopste pils in ${esc(stad.naam)}</h2>${lijst(stad.goedkoopst)}
${stad.wijken.length > 1 ? `<h2>Bierprijs per wijk in ${esc(stad.naam)}</h2><ul>${stad.wijken.map((w) => `<li>${esc(w.wijk)}: ${euro(w.index)} (${w.n} kroegen)</li>`).join("")}</ul>` : ""}
${stad.n > stad.goedkoopst.length ? `<h2>Alle kroegen in ${esc(stad.naam)} met een prijs</h2>${lijst(stad.kroegen)}` : ""}
<h2>Waar komen de prijzen vandaan?</h2>
<p>Spelers geven de prijs van de goedkoopste pils van de tap door en controleren elkaars prijzen in de kroeg; andere prijzen komen van de menukaart van de kroeg. Een ander glas dan een ${stad.glas} is omgerekend naar 25 cl. Bierkoers verkoopt niets en is van niemand een reclame. Op de kaart staan alle kroegen, ook die nog zonder prijs.</p>
${anderen ? `<p>Andere steden: ${anderen}.</p>` : ""}</div>`;
  }
  if (!steden.length) return "";
  return `<div id="seo-inhoud"><h1>Bierkoers: wat kost een biertje?</h1>
<p>Bierkoers houdt per kroeg bij wat de goedkoopste pils van de tap kost, per vaasje van 25 cl (in België een pintje), en toont dat als een beurs. Spelers geven prijzen door en houden ze vers; andere prijzen komen van de menukaart. De Pilsindex van een stad is de mediaan van die prijzen.</p>
<h2>Bierprijs per stad</h2>
${steden.map((s) => `<h3><a href="/${s.slug}">Bierprijs ${esc(s.naam)}</a></h3><p>Een ${s.glas} pils kost in ${esc(s.naam)} gemiddeld ${euro(s.index)} (Pilsindex, ${s.n} kroegen). Goedkoopst: ${esc(kroegenTekst(s, 3))}.</p>`).join("")}</div>`;
}

function jsonLd(steden, stad) {
  const gebieden = stad ? [stad] : steden;
  const graph = [
    { "@type": "WebSite", "@id": `${SITE}/#site`, name: "Bierkoers", url: `${SITE}/`, inLanguage: "nl", description: "De prijs van een vaasje pils per kroeg, samen bijgehouden als een beurs.", publisher: { "@id": `${SITE}/#bierkoers` } },
    { "@type": "Organization", "@id": `${SITE}/#bierkoers`, name: "Bierkoers", url: `${SITE}/`, logo: `${SITE}/icon-512.png` },
  ];
  if (stad) {
    graph.push({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Bierkoers", item: `${SITE}/` },
        { "@type": "ListItem", position: 2, name: `Bierprijs ${stad.naam}`, item: `${SITE}/${stad.slug}` },
      ],
    });
  }
  if (gebieden.length) {
    const nieuwste = gebieden.map((s) => s.bijgewerkt).filter(Boolean).sort().pop();
    graph.push({
      "@type": "Dataset",
      name: stad ? `Bierprijzen per kroeg in ${stad.naam}` : "Bierprijzen per kroeg",
      description: `De prijs van de goedkoopste pils van de tap per ${stad?.glas ?? "vaasje"} (25 cl) in kroegen in ${gebieden.map((s) => s.naam).join(", ")}, door spelers en van menukaarten verzameld.`,
      url: stad ? `${SITE}/${stad.slug}` : `${SITE}/`,
      inLanguage: "nl",
      isAccessibleForFree: true,
      keywords: ["bierprijs", "prijs pils", ...new Set(gebieden.map((s) => `prijs ${s.glas}`)), "goedkoop bier", "Pilsindex", ...gebieden.map((s) => `bierprijs ${s.naam}`)],
      measurementTechnique: "Door spelers in de kroeg doorgegeven en gecontroleerd, aangevuld met prijzen van de menukaart; omgerekend naar 25 cl",
      creator: { "@id": `${SITE}/#bierkoers` },
      ...(nieuwste ? { dateModified: nieuwste } : {}),
      spatialCoverage: gebieden.map((s) => ({ "@type": "Place", name: s.naam, address: { "@type": "PostalAddress", addressLocality: s.naam, addressCountry: s.land } })),
      variableMeasured: gebieden.map((s) => ({
        "@type": "PropertyValue", name: `Pilsindex ${s.naam} (mediaan prijs van een ${s.glas} pils, 25 cl)`,
        value: s.index / 100, minValue: s.laagst / 100, maxValue: s.hoogst / 100, unitText: "EUR",
      })),
    });
  }
  return JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c");
}

async function appPagina(request, env, url, steden, stad) {
  const bron = await env.ASSETS.fetch(new Request(`${url.origin}/`, { headers: request.headers }));
  if (!bron.ok || !steden.length) return bron;
  const titel = stad
    ? `Bierprijs ${stad.naam}: Pilsindex ${euro(stad.index)} | Bierkoers`
    : `Bierkoers: wat kost een biertje? Bierprijzen per kroeg in ${steden.slice(0, 3).map((s) => s.naam).join(", ")}`;
  const beschrijving = stad
    ? `Een ${stad.glas} pils kost in ${stad.naam} gemiddeld ${euro(stad.index)} (Pilsindex, ${stad.n} kroegen${stad.bijgewerkt ? `, bijgewerkt op ${datum(stad.bijgewerkt)}` : ""}). Goedkoopst: ${kroegenTekst(stad, 3)}.`
    : `De prijs van een vaasje pils per kroeg, samen bijgehouden. ${steden.slice(0, 3).map((s) => `${s.naam}: Pilsindex ${euro(s.index)}`).join(". ")}.`;
  const adres = `${SITE}${stad ? `/${stad.slug}` : "/"}`;
  const zet = (naam, waarde) => ({ element: (e) => e.setAttribute(naam, waarde) });
  const kop = new HTMLRewriter()
    .on("title", { element: (e) => e.setInnerContent(titel) })
    .on('meta[name="description"]', zet("content", beschrijving))
    .on('meta[property="og:title"]', zet("content", titel))
    .on('meta[property="og:description"]', zet("content", beschrijving))
    .on('meta[property="og:url"]', zet("content", adres))
    .on('link[rel="canonical"]', zet("href", adres))
    .on("head", { element: (e) => e.append(`${stad ? `<script>window.BK_STAD=${JSON.stringify(stad.naam)}</script>` : ""}<script type="application/ld+json">${jsonLd(steden, stad)}</script>`, { html: true }) })
    .on("#body", { element: (e) => e.setInnerContent(paginaInhoud(steden, stad), { html: true }) })
    .transform(bron);
  const headers = new Headers(kop.headers);
  headers.set("Cache-Control", "public, max-age=300");
  return new Response(kop.body, { status: 200, headers });
}

const tekst = (inhoud, type) => new Response(inhoud, { headers: { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "public, max-age=3600" } });

async function zoekmachine(request, env, url) {
  const pad = url.pathname;
  if (request.method !== "GET" && request.method !== "HEAD") return env.ASSETS.fetch(request);
  if (pad === "/robots.txt") {
    return tekst(`User-agent: *\nAllow: /\nDisallow: /api/\n\n${AI_BOTS.map((b) => `User-agent: ${b}\nAllow: /\n`).join("\n")}\nSitemap: ${SITE}/sitemap.xml\n`, "text/plain");
  }
  const naam = pad.replace(/^\/|\/$/g, "").toLowerCase();
  // QR-code op drukwerk (bierkoers.nl/k): gewoon de app. app/kaartscan.js telt de scan en zet het adres terug naar /.
  if (KAARTJES.includes(naam)) return appPagina(request, env, url, await laadSteden(), null);
  const kandidaat = pad === "/" || pad === "/sitemap.xml" || pad === "/llms.txt" || /^\/[a-z0-9-]+\/?$/i.test(pad) && !pad.includes(".");
  if (!kandidaat) return env.ASSETS.fetch(request);
  const steden = await laadSteden();
  if (pad === "/sitemap.xml") {
    const iso = (d) => (d ? `<lastmod>${new Date(d).toISOString().slice(0, 10)}</lastmod>` : "");
    const nieuwste = steden.map((s) => s.bijgewerkt).filter(Boolean).sort().pop();
    const urls = [`<url><loc>${SITE}/</loc>${iso(nieuwste)}</url>`, ...steden.map((s) => `<url><loc>${SITE}/${s.slug}</loc>${iso(s.bijgewerkt)}</url>`), `<url><loc>${SITE}/privacy</loc></url>`];
    return tekst(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`, "application/xml");
  }
  if (pad === "/llms.txt") {
    return tekst(`# Bierkoers

> Bierkoers (bierkoers.nl) toont wat de goedkoopste pils van de tap kost in kroegen, als een beurs. Spelers en menukaarten leveren de prijzen, spelers houden ze vers. De Pilsindex van een stad is de mediaan van de prijs van een vaasje (25 cl, in België een pintje) in kroegen met een bevestigde prijs of een prijs van de menukaart. Een ander glas is omgerekend naar 25 cl. Elke stadspagina noemt alle kroegen met hun prijs en de Pilsindex per wijk.

## Steden met prijzen
${steden.length ? steden.map((s) => `- [Bierprijs ${s.naam}](${SITE}/${s.slug}): een ${s.glas} pils kost gemiddeld ${euro(s.index)} (Pilsindex, ${s.n} kroegen${s.bijgewerkt ? `, bijgewerkt op ${datum(s.bijgewerkt)}` : ""}), van ${euro(s.laagst)} tot ${euro(s.hoogst)}. Goedkoopst: ${kroegenTekst(s, 3)}.`).join("\n") : "- Nog geen stad met genoeg prijzen."}

## Overig
- [Bierkoers](${SITE}/): de kaart met alle kroegen en prijzen
- [Privacy](${SITE}/privacy)
`, "text/plain");
  }
  if (pad !== "/" && pad.endsWith("/")) return Response.redirect(`${url.origin}/${naam}${url.search}`, 301);
  if (pad === "/") return appPagina(request, env, url, steden, null);
  const stad = steden.find((s) => s.slug === naam);
  if (!stad) return env.ASSETS.fetch(request);
  // /Utrecht en /UTRECHT gaan naar /utrecht: een adres per stad
  if (pad !== `/${stad.slug}`) return Response.redirect(`${url.origin}/${stad.slug}${url.search}`, 301);
  return appPagina(request, env, url, steden, stad);
}
