// Bierkoers: echte app op Supabase.
// Kaart (MapLibre + OpenFreeMap), inloggen, prijzen melden en bevestigen, foto's, realtime,
// inchecken met een eigen kaart (Mijn kroegen) en een kroegentochtplanner.
// Alles in de stijl van een beurs: lichtkrant, tickercodes, koersverschil en de Pilsindex van de stad.

import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/+esm";
import { SUPABASE_URL, SUPABASE_KEY, GOOGLE_CLIENT_ID, STAD, KAARTSTIJL } from "./config.js";
import { haalOsm } from "./overpass.js";

const maplibregl = window.maplibregl;

// Stad: de gekozen stad (Ik, Stad), bewaard in localStorage als bierkoers-stad. Standaard de pilotstad uit config.js.
// De lijst met steden komt uit stad_voortgang: elke gemeente met kroegen doet mee.
// Een stadsadres (bierkoers.nl/utrecht) wint van de bewaarde stad: de werker zet dan window.BK_STAD (app/_worker.js)
let stadNaam = window.BK_STAD || (() => { try { return localStorage.getItem("bierkoers-stad") || STAD.naam; } catch { return STAD.naam; } })();
// Bij een andere stad dan de pilotstad springt de kaart naar het midden van de kroegen zodra die geladen zijn
let kaartNaarStad = stadNaam !== STAD.naam;

const startKroeg = Number(new URLSearchParams(location.search).get("kroeg")) || null;

// Een fout van een inloglink staat in de adresbalk (#error_code=otp_expired of ?error_code=...).
// Lees die uit voordat Supabase de adresbalk bijwerkt.
const urlFout = (() => {
  const p = new URLSearchParams(location.hash.slice(1) || location.search);
  return p.get("error_code") || p.get("error_description") || p.get("error");
})();

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    // Een oude inloglink komt terug met ?code=; die wisselt supabase-js zelf in
    detectSessionInUrl: true,
    flowType: "pkce",
  },
});

// ---------------------------------------------------------------------------
// Hulpjes
// ---------------------------------------------------------------------------

const $ = (s) => document.querySelector(s);

// Taal: Nederlands of Engels (Ik, Taal). Zonder keuze Nederlands als de browser Nederlands kent, anders Engels.
// In het Engels vertaalt de tekstvervanger hieronder (teksten) elke zichtbare tekst met het woordenboek uit en.js.
const TAAL = (() => {
  try { const t = localStorage.getItem("bierkoers-taal"); if (t === "nl" || t === "en") return t; } catch { /* privévenster */ }
  return (navigator.languages ?? [navigator.language ?? "nl"]).some((l) => /^nl\b/i.test(l)) ? "nl" : "en";
})();
const LOCALE = TAAL === "en" ? "en-GB" : "nl-NL";
const EN = TAAL === "en" ? await import("./en.js").then((m) => m.EN).catch(() => null) : null;
document.documentElement.lang = TAAL;

// Stand: licht, donker of het systeem volgen (Ik, Weergave). Een eigen keuze zet data-theme op de pagina, het systeem
// haalt het weg zodat styles.css de voorkeur van het toestel volgt. index.html zet hem al voor het tekenen.
const systeemDonker = matchMedia("(prefers-color-scheme: dark)");
let stand = (() => {
  try { const s = localStorage.getItem("bierkoers-stand"); if (s === "licht" || s === "donker") return s; } catch { /* privévenster */ }
  return "systeem";
})();
const isDonker = () => (stand === "systeem" ? systeemDonker.matches : stand === "donker");
function pasStandToe() {
  const root = document.documentElement;
  if (stand === "systeem") root.removeAttribute("data-theme"); else root.dataset.theme = stand === "donker" ? "dark" : "light";
  // De kleur van de statusbalk: bij een eigen keuze voor beide voorkeuren gelijk, anders de twee uit index.html
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    m.dataset.standaard ??= m.content;
    m.content = stand === "systeem" ? m.dataset.standaard : isDonker() ? "#0E0E0E" : "#FFF6E0";
  }
}
pasStandToe();
const esc =(v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const euro = (cent) => cent == null ? "" : "€ " + (cent / 100).toFixed(2).replace(".", ",");
const dagen = (iso) => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : null;
const wanneer = (iso) => {
  const d = dagen(iso);
  if (d == null) return "";
  if (d === 0) return "vandaag";
  if (d === 1) return "gisteren";
  if (d < 30) return `${d} dagen geleden`;
  return new Date(iso).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
};
const VERSHEID = { fresh: "Vers", stale: "Wordt oud", old: "Oud, controleer", locked: "Nog geen prijs", wacht: "Wacht op bevestiging" };
// Het spel vergelijkt de goedkoopste pils van de tap in een vaasje (25 cl). Schenkt een kroeg geen vaasje,
// dan meld je het kleinste glas en rekenen we om naar 25 cl.
const GLAZEN = [{ naam: "Vaasje", cl: 25 }, { naam: "Fluitje", cl: 20 }, { naam: "Fluitje", cl: 22 }, { naam: "Glas", cl: 30 }, { naam: "Glas", cl: 33 }];
const VAASJE = 25;
const MERKEN = ["Heineken", "Amstel", "Grolsch", "Brand", "Bavaria", "Hertog Jan", "Jupiler", "Gulpener"];
const WEEKDOEL = 12;
const STAMGAST_MIN = 2; // dagen, gelijk aan de drempel in de view kroeg_stamgast
const INCHECK_M = 75; // gelijk aan de grens in private.inchecken
const TOCHT_STRAAL_M = 2000;
const ICON_PIN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><path d="m9 10 2 2 4-4"/></svg>`;
const ICON_LOCATIE = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.6 3.4 3.9 10.2c-.9.4-.8 1.6.1 1.9l6.6 1.9 1.9 6.6c.3.9 1.5 1 1.9.1l6.8-16.7c.3-.7-.4-1.4-1.1-1.1z"/></svg>`;
const ICON_PLUS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>`;
const ICON_FILTER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>`;
const ICON_ROUTE =`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h8.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H16"/></svg>`;
const ICON_GLAS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4h10v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z"/><path d="M16 8h1.5a2.5 2.5 0 0 1 0 5H16"/><path d="M9 9v8M12.5 9v8"/></svg>`;
const ICON_DEEL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>`;

function toast(msg, pts) {
  const t = $("#toast");
  t.innerHTML = esc(msg) + (pts ? `<span class="pts">${pts > 0 ? "+" : ""}${pts}</span>` : "");
  t.classList.add("show");
  clearTimeout(toast.t);
  // Een lange melding blijft langer staan, zodat je hem kunt uitlezen
  toast.t = setTimeout(() => t.classList.remove("show"), String(msg).length > 70 ? 5200 : 3200);
}

// Fouten uit de database en de functies in gewone taal. De spelregels melden al in het Nederlands;
// technische meldingen van Supabase of het netwerk vertalen we, of we geven een algemene zin.
async function leesFout(fout) {
  let m = String(fout?.message ?? fout ?? "");
  const ctx = fout?.context;
  if (ctx && typeof ctx.clone === "function") {
    try {
      const j = await ctx.clone().json();
      if (j?.fout) return j.fout;
      if (typeof j?.message === "string") m = j.message;
    } catch { /* geen JSON in het antwoord */ }
  }
  if (fout?.code === "23505") return "Dit bestaat al.";
  if (/failed to fetch|networkerror|load failed|network request/i.test(m)) return "Geen verbinding. Controleer je internet en probeer het opnieuw.";
  if (/jwt|token.*expired|not authenticated|invalid claim/i.test(m)) return "Je sessie is verlopen. Ververs de pagina en probeer het opnieuw.";
  if (/permission denied|row-level security/i.test(m)) return "Dat mag je hier niet doen.";
  if (/violates check constraint|invalid input/i.test(m)) return "Deze invoer klopt niet. Kijk hem nog even na.";
  if (/non-2xx|edge function|unexpected|\b(could not|failed|error|the)\b/i.test(m)) return "Er ging iets mis. Probeer het later opnieuw.";
  return m || "Er ging iets mis. Probeer het opnieuw.";
}

// Vraag om bevestiging in een eigen venster (geen confirm() van de browser: die blokkeert en past niet in de PWA).
function vraag(tekst, ja = "Doorgaan", { gevaar = true } = {}) {
  return new Promise((resolve) => {
    const m = $("#modal"), knopJa = $("#modalJa"), knopNee = $("#modalNee");
    $("#modalText").textContent = tekst;
    knopJa.textContent = ja;
    knopJa.className = `btn ${gevaar ? "bad" : "primary"}`;
    m.hidden = false;
    knopNee.focus();
    const klaar = (v) => {
      m.hidden = true;
      knopJa.onclick = knopNee.onclick = m.onkeydown = null;
      resolve(v);
    };
    knopJa.onclick = () => klaar(true);
    knopNee.onclick = () => klaar(false);
    m.onkeydown = (e) => { if (e.key === "Escape") klaar(false); };
  });
}

// Foto van een prijslijst binnen de app tonen; een nieuw tabblad is in een PWA onhandig
function openFoto(url) {
  $("#lightboxImg").src = url;
  $("#lightbox").hidden = false;
  $("#lightboxSluit").focus();
}

// ---------------------------------------------------------------------------
// Teksten: een beheerder kan elke zichtbare tekst in de app herschrijven (tabel app_teksten, functie zet_tekst).
// De sleutel is de standaardtekst met elk getal als #. Een MutationObserver vervangt elke tekst die
// verschijnt; zo hoeft de code van de app niet te veranderen. Bij het invullen wordt # weer het getal.
// ---------------------------------------------------------------------------

const teksten = (() => {
  const eigen = new Map(); // sleutel -> eigen tekst
  const bron = new WeakMap(); // tekstnode of [element, attribuut] -> standaardtekst
  const gezet = new WeakMap(); // wat wij er zelf in zetten, om eigen wijzigingen te herkennen
  const NIET = "script, style, #tekstEditor, #tekstBalk, [data-geen-teksten]";
  const sleutelVan = (t) => t.trim().replace(/\s+/g, " ").replace(/\d+/g, "#");
  const telt = (t) => /\p{L}/u.test(t); // alleen teksten met letters; prijzen en getallen alleen niet
  const vul = (sjabloon, origineel) => {
    const getallen = origineel.match(/\d+/g) ?? [];
    let i = 0;
    return sjabloon.replace(/#/g, () => getallen[i++] ?? "#");
  };
  let bewerken = false, pauze = false;

  // Engels: exacte sleutels, en sleutels met * (tekst die de app invult) als patroon. Wat de * vangt, vertalen we ook.
  const vertaling = EN ? new Map(Object.entries(EN)) : null;
  const patronen = !EN ? [] : Object.entries(EN).filter(([k]) => k.includes("*"))
    .map(([k, en]) => [new RegExp("^" + k.split("*").map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)") + "$"), en, k.replace(/\*/g, "").length])
    .sort((a, b) => b[2] - a[2]);
  function vertaal(sleutel, diepte = 0) {
    if (vertaling.has(sleutel)) return vertaling.get(sleutel);
    for (const [re, en] of patronen) {
      const m = sleutel.match(re);
      if (!m) continue;
      let i = 1;
      return en.replace(/\*/g, () => {
        const deel = m[i++] ?? "", kern = deel.trim();
        const v = diepte < 2 && kern ? vertaal(kern, diepte + 1) : null;
        return v == null ? deel : deel.replace(kern, v);
      });
    }
    return null;
  }
  const doelTekst = (orig) => {
    const sleutel = sleutelVan(orig);
    let nieuw = vertaling ? vertaal(sleutel) : eigen.get(sleutel);
    // Regels als "HAAN · Nijmegen-Oost · Nog geen prijs": elk stuk apart vertalen
    if (nieuw == null && vertaling && sleutel.includes(" · ")) {
      const delen = sleutel.split(" · "), vertaald = delen.map((d) => vertaal(d) ?? d);
      if (vertaald.some((d, i) => d !== delen[i])) nieuw = vertaald.join(" · ");
    }
    return nieuw == null ? null : vul(nieuw, orig);
  };

  function standaard(node) {
    const nu = node.nodeValue;
    if (gezet.get(node) === nu && bron.has(node)) return bron.get(node);
    bron.set(node, nu);
    return nu;
  }
  function tekstNode(node) {
    if (!node.nodeValue || !node.nodeValue.trim() || node.parentElement?.closest(NIET)) return;
    const orig = standaard(node);
    if (!telt(orig)) return;
    const nieuw = doelTekst(orig);
    const doel = nieuw == null ? orig : orig.match(/^\s*/)[0] + nieuw + orig.match(/\s*$/)[0];
    if (node.nodeValue !== doel) { gezet.set(node, doel); node.nodeValue = doel; }
  }
  function placeholder(el) {
    if (el.closest(NIET)) return;
    let orig = el.dataset.standaardPlaceholder;
    if (orig == null || el.getAttribute("placeholder") !== el.dataset.gezetPlaceholder) {
      orig = el.getAttribute("placeholder") ?? "";
      el.dataset.standaardPlaceholder = orig;
    }
    const doel = doelTekst(orig) ?? orig;
    el.dataset.gezetPlaceholder = doel;
    if (el.getAttribute("placeholder") !== doel) el.setAttribute("placeholder", doel);
  }
  function loop(wortel) {
    if (wortel.nodeType === Node.TEXT_NODE) return tekstNode(wortel);
    if (wortel.nodeType !== Node.ELEMENT_NODE) return;
    const w = document.createTreeWalker(wortel, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) tekstNode(w.currentNode);
    if (wortel.matches?.("[placeholder]")) placeholder(wortel);
    wortel.querySelectorAll?.("[placeholder]").forEach(placeholder);
  }
  new MutationObserver((lijst) => {
    if (!eigen.size && !vertaling) return;
    for (const m of lijst) {
      if (m.type === "characterData") tekstNode(m.target);
      else if (m.type === "attributes") placeholder(m.target);
      else m.addedNodes.forEach(loop);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["placeholder"] });

  if (vertaling) loop(document.body);
  async function laad() {
    if (vertaling) return; // eigen teksten van de beheerder zijn Nederlands
    const { data, error } = await sb.from("app_teksten").select("sleutel,tekst");
    if (error) return; // tabel nog niet live: standaardteksten
    eigen.clear();
    for (const r of data ?? []) eigen.set(r.sleutel, r.tekst);
    loop(document.body);
  }

  // Bewerkstand: tik op een tekst en pas hem aan
  let doel = null; // { sleutel, standaard }
  function zetBewerken(aan) {
    bewerken = aan; pauze = false;
    document.documentElement.dataset.teksten = aan ? "bewerken" : "";
    $("#tekstBalk").hidden = !aan;
    $("#tekstPauze").setAttribute("aria-pressed", "false");
    $("#tekstPauze").textContent = "Even bladeren";
    $("#tekstUitleg").textContent = "Tik op een tekst om hem aan te passen";
  }
  // Even bladeren: tikken werkt weer gewoon, zodat je naar een ander scherm kunt
  $("#tekstPauze").addEventListener("click", () => {
    pauze = !pauze;
    document.documentElement.dataset.teksten = pauze ? "pauze" : "bewerken";
    $("#tekstPauze").setAttribute("aria-pressed", String(pauze));
    $("#tekstPauze").textContent = pauze ? "Verder aanpassen" : "Even bladeren";
    $("#tekstUitleg").textContent = pauze ? "Ga naar het scherm met de tekst" : "Tik op een tekst om hem aan te passen";
  });
  function nodeOnder(e) {
    const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const p = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const n = r?.startContainer ?? p?.offsetNode;
    if (n?.nodeType === Node.TEXT_NODE && n.nodeValue.trim()) return n;
    const w = document.createTreeWalker(e.target, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) if (w.currentNode.nodeValue.trim()) return w.currentNode;
    return null;
  }
  document.addEventListener("click", (e) => {
    if (!bewerken || pauze || e.target.closest("#tekstBalk, #tekstEditor")) return;
    e.preventDefault(); e.stopPropagation();
    let orig = null;
    if (e.target.matches("input[placeholder], textarea[placeholder]")) orig = e.target.dataset.standaardPlaceholder ?? e.target.getAttribute("placeholder");
    else {
      const n = nodeOnder(e);
      if (n) orig = bron.get(n) ?? n.nodeValue;
    }
    if (!orig || !telt(orig)) return toast("Hier staat geen tekst om aan te passen");
    doel = { sleutel: sleutelVan(orig), standaard: orig.trim() };
    $("#tekstStandaard").textContent = doel.sleutel;
    $("#tekstNieuw").value = eigen.get(doel.sleutel) ?? doel.sleutel;
    $("#tekstEditor").hidden = false;
    $("#tekstNieuw").focus();
  }, true);
  async function bewaar(tekst) {
    const { error } = await sb.rpc("zet_tekst", { p_sleutel: doel.sleutel, p_tekst: tekst });
    if (error) return toast(await leesFout(error));
    const schoon = tekst.trim();
    if (!schoon || schoon === doel.sleutel) eigen.delete(doel.sleutel); else eigen.set(doel.sleutel, schoon);
    $("#tekstEditor").hidden = true;
    loop(document.body);
    toast(eigen.has(doel.sleutel) ? "Tekst aangepast" : "Standaardtekst staat er weer");
  }
  $("#tekstForm").addEventListener("submit", (e) => { e.preventDefault(); bewaar($("#tekstNieuw").value); });
  $("#tekstStandaardKnop").addEventListener("click", () => bewaar(""));
  $("#tekstAnnuleer").addEventListener("click", () => { $("#tekstEditor").hidden = true; });
  $("#tekstKlaar").addEventListener("click", () => zetBewerken(false));

  return {
    laad, zetBewerken,
    lijst: () => [...eigen.entries()],
    // Een eigen tekst weghalen vanuit het overzicht in Beheer
    async wis(sleutel) { doel = { sleutel, standaard: sleutel }; await bewaar(""); },
  };
})();

// Betrouwbaarheid in woorden: zonder punten ben je nieuw, niet onbetrouwbaar
const betrouwTekst = (r) => !r || (r.altijd ?? 0) === 0 ? "nieuw, nog weinig bevestigd" : `betrouwbaarheid ${Math.round(r.betrouwbaarheid)}%`;

const meters = (d) => d < 1000 ? `${Math.round(d)} m` : `${(d / 1000).toFixed(1).replace(".", ",")} km`;
const keer = (n) => (TAAL === "en" ? (n === 1 ? "once" : `${n} times`) : n === 1 ? "1 keer" : `${n} keer`);
const isVandaag = (iso) => iso && new Date(iso).toDateString() === new Date().toDateString();

function afstand(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// ---------------------------------------------------------------------------
// Staat
// ---------------------------------------------------------------------------

const state = {
  tab: "kaart",
  kroegen: [], // alle open kroegen, van alle steden (de kaart)
  kroegMap: new Map(), // kroeg_id -> kroeg
  stadKroegen: [], // de kroegen van de stad in beeld (stadNaam): lijst, Pilsindex, lichtkrant, Beurs
  grenzen: [], // grenzen van de geladen steden (grensVan), om de stad in beeld te kiezen
  kaders: [], // rechthoek om de kroegen van elke stad (stad_kaders), om alleen de steden in beeld te laden
  stad: null,
  badgeTellers: {}, // tellers voor de badges onder Ik (laadBadges)
  uitgeklapt: new Set(), // namen van open uitklapblokken (data-onthoud), zie uitgeklapt()
  steden: [], // alle steden die meedoen (stad_voortgang), voor de stadskeuze onder Ik
  stadIndex: [], // Pilsindex per stad (view stad_index), voor het landelijke beeld; zie landIndex()
  landTotaal: new Map(), // land -> rij van stad_index zonder gemeente: alle kroegen van het land samen
  landIdx: new Map(), // land -> landIndex(), opnieuw berekend als stad_index binnenkomt
  beursLand: null, // Beurs, Steden: het gekozen land; zonder keuze het land van de stad in beeld
  berichten: [], // je eigen berichten aan de beheerder (Ik, Jouw berichten), zie laadBerichten()
  inbox: null, // alle berichten, alleen voor een beheerder (Beheer, Berichten); undefined als laden mislukte
  inboxFilter: "open", // Beheer, Berichten: "open" of "afgehandeld"
  bericht: null, // id van het geopende gesprek (state.pagina "bericht")
  paginaTerug: null, // waar Terug naartoe gaat vanuit een gesprek: Beheer of Ik
  selected: null,
  form: null,
  filter: "goedkoop",
  filterOpen: false, // de filterchips onder het filtericoon van de lijst
  zoek: "",
  periode: "week",
  sessie: null,
  profiel: null,
  pos: null,
  // Na het versturen van een code: { email, soort, naam }
  inlog: null,
  // Inloggen met een e-mailadres zonder account: dat adres, zodat we een nieuw account kunnen aanbieden
  nieuwAdres: null,
  // Wat in Supabase aanstaat; bijgewerkt door laadAanbieders()
  aanbieders: { google: false, apple: false, anoniem: true },
  // Extra bier per kroeg (aanbod_overzicht), de lijst met soorten en het gekozen filter op soort
  aanbod: [],
  aanbodMap: new Map(), // kroeg_id -> aanbod[]
  biersoorten: [],
  soort: "",
  aanbodForm: null,
  // Openingstijden en open meldingen van de gekozen kroeg (kroeg_info), en het invulscherm voor tijden
  info: null,
  tijdenForm: null,
  mijn: new Map(), // kroeg_id -> { keer, eerste, laatst } uit de view mijn_kroegen (privé)
  modus: "koers", // kaart: "koers" (standaard: prijzen t.o.v. de index), "samen" (versheid) of "mijn" (waar jij hebt ingecheckt, onder je eigen mist)
  tocht: null, // { soort: "nieuw" | "goedkoop", aantal, stops: [kroeg], start: [lon, lat], vanaf: "jij" | "centrum" }
  // Koers: prijsgeschiedenis uit kroeg_tijdlijn, punten per kroeg, de Pilsindex en tickercodes (zie koersen())
  // Lijst: alleen kroegen in beeld, een gekozen wijk (vanuit Beurs) en hoeveel rijen er staan
  pagina: null, // "regels": de spelregels
  spelerId: null,
  spelerFilter: "alles",
  spelerData: null,
  spelerTerug: null,
  kroegLaden: null,
  voorstel: null, // Kroeg ontbreekt (state.pagina "ontbreekt"): { lon, lat, naam, toelichting }, zie beginVoorstel()
  voorstellen: [], // Beheer, Ontbrekende kroegen (laadBeheerVoorstellen)
  wijk: null,
  limiet: 40,
  soortStemmen: new Map(), // kroeg_id -> 'kroeg' | 'restaurant'
  mijnControles: new Map(), // kroeg_id -> true als speler deze week hier meldde of controleerde
  // Kroeg waar je naartoe teruggaat na het inloggen
  terugNaar: null,
  // Anoniem beginnen lukte niet (staat in Supabase uit, of te veel nieuwe accounts): dan het gewone aanmeldscherm
  anoniemMislukt: false,
  koersRuw: [],
  koers: { punten: new Map(), index: null, recent: [] },
  codes: new Map(),
};
const kroegById = (id) => state.kroegMap.get(id);
function indexeerKroegen() {
  state.kroegMap = new Map(state.kroegen.map((k) => [k.id, k]));
}
function indexeerAanbod() {
  const m = new Map();
  for (const a of state.aanbod) {
    let l = m.get(a.kroeg_id);
    if (!l) { l = []; m.set(a.kroeg_id, l); }
    l.push(a);
  }
  state.aanbodMap = m;
}
let speld = null; // maplibregl.Marker van Kroeg ontbreekt: de plek van het voorstel, of het voorstel dat de beheerder bekijkt

// Prijs voor het spel: per vaasje; bij een ander glas omgerekend, met een ≈ ervoor
function spelPrijs(k) {
  if (!k.per25_cent) return "";
  return (k.huidig_volume_cl === VAASJE ? "" : "≈ ") + euro(k.per25_cent);
}

// Wat de kaart en de lijst tonen: de meest recente prijs. Wacht er een melding op bevestiging,
// dan is dat die prijs (met een ? erachter); anders de bevestigde. Het spel (vrijspelen, punten,
// ranglijst, versheid, goedkoopste) draait alleen om de bevestigde prijs.
// Een prijs van een menukaart: eerste stuk geschiedenis, zonder melder; de kroeg blijft op slot
const vanMenukaart = (k) => k.open_bron === "menukaart";
// Een wachtende prijs die flink afwijkt (uitschieter) staat in quarantaine: niet op de kaart of in de lijst, alleen
// bij de kroeg, zodat spelers hem kunnen controleren. Twee bevestigingen en hij telt gewoon.
const inQuarantaine = (k) => !!k.open_uitschieter;
const datumTekst = (d) => new Date(d).toLocaleDateString(LOCALE, { day: "numeric", month: "long", year: "numeric" });
// Alleen de bron zelf ("Drankkaart dekluizenaar.nl"); de datum staat er al naast
const bronKort = (s) => (s ?? "").split(/[,(]/)[0].trim() || "menukaart";

function toonPrijs(k) {
  if (k.open_prijs_cent && !inQuarantaine(k)) return { per25: k.open_per25_cent, volume: k.open_volume_cl, onbevestigd: true };
  if (k.per25_cent) return { per25: k.per25_cent, volume: k.huidig_volume_cl, onbevestigd: false };
  return null;
}
function toonPrijsTekst(k) {
  const t = toonPrijs(k);
  if (!t) return "";
  return (t.volume === VAASJE ? "" : "≈ ") + euro(t.per25) + (t.onbevestigd ? "?" : "");
}
// "Heineken · vaasje (25 cl)" of "Grolsch · 33 cl, omgerekend € 3,00 per vaasje"
function glasTekst(merk, volume, per25) {
  return `${esc(merk)} · ${volume === VAASJE ? "vaasje (25 cl)" : `${volume} cl, omgerekend ${euro(per25)} per vaasje`}`;
}

// Voorlopig is pils het enige spel. Ander bier staat uit, met een uitzondering: Guinness, als extraatje.
// In de Guinness-stand (state.soort = "guinness") kleurt de app groen, staan alleen kroegen met Guinness op
// de kaart en is de Guinnessprijs de prijs die je ziet. Geen punten, net als ander extra bier.
const GUINNESS = "guinness";
const PINT = 50; // Guinness vergelijken we per pint van 50 cl
const guinnessAan = () => state.soort === GUINNESS;
const perPint = (a) => (a?.prijs_cent && a.volume_cl ? Math.round((a.prijs_cent * PINT) / a.volume_cl) : null);
function setGuinness(aan) {
  state.soort = aan ? GUINNESS : "";
  document.documentElement.dataset.bier = aan ? GUINNESS : "pils";
  $("#guinness").setAttribute("aria-pressed", String(aan));
  if (aan && !["alles", "goedkoop", "open"].includes(state.filter)) state.filter = "alles";
  state.limiet = 40;
  // Kleuren van de kaart en de mist lezen de nieuwe tinten opnieuw in
  mist.thema();
  $("#legenda").hidden = state.modus !== "koers" || aan;
  kaartBijwerken(); hud(); lichtkrant(); draw();
  if (aan && !zichtbareKroegen().length) toast("Nog geen kroeg met Guinness gemeld. Weet je er een? Meld het bij de kroeg.");
}
const aanbodVan = (kroegId) => state.aanbodMap.get(kroegId) ?? [];

// Bij een filter op soort: het goedkoopste bier van die soort in deze kroeg (met prijs), anders het eerste
function soortIn(kroegId, soort = state.soort) {
  const lijst = aanbodVan(kroegId).filter((a) => a.soort === soort);
  return lijst.filter((a) => a.prijs_cent).sort((a, b) => a.prijs_cent - b.prijs_cent)[0] ?? lijst[0] ?? null;
}

// De kaart toont alle kroegen (alle steden); de lijst, de lichtkrant, de Pilsindex en de Beurs gaan over de stad in
// beeld (stadNaam, state.stadKroegen)
const zichtbareKroegen = (lijst = state.kroegen) => state.soort ? lijst.filter((k) => soortIn(k.id)) : lijst;

// Onthoud e-mail en spelersnaam op dit apparaat, zodat je ze bij de volgende keer niet opnieuw typt.
const onthouden = {
  lees() { try { return JSON.parse(localStorage.getItem("bpdb-inlog") ?? "{}"); } catch { return {}; } },
  schrijf(v) { try { localStorage.setItem("bpdb-inlog", JSON.stringify(v)); } catch { /* privévenster */ } },
};

// Meldingen van Supabase Auth in gewone taal.
function vertaalAuthFout(fout) {
  const m = String(fout?.message ?? fout ?? "").toLowerCase();
  const sec = m.match(/after (\d+) seconds?/);
  if (sec) return `Wacht nog ${sec[1]} seconden voordat je een nieuwe code vraagt.`;
  if (m.includes("expired") || (m.includes("invalid") && (m.includes("token") || m.includes("otp"))))
    return "Deze code klopt niet of is verlopen. Vraag een nieuwe aan.";
  if (m.includes("rate limit")) return "Er zijn te veel inlogmails verstuurd. Probeer het later opnieuw.";
  if (m.includes("anonymous sign-ins are disabled")) return "Meteen beginnen staat nog niet aan. Probeer het later opnieuw.";
  if (m.includes("provider is not enabled") || m.includes("unsupported provider"))
    return "Deze manier van inloggen staat nog niet aan. Gebruik voorlopig je e-mailadres.";
  if (m.includes("manual linking is disabled")) return "Koppelen met Apple of Google staat nog niet aan. Gebruik voorlopig je e-mailadres.";
  if (m.includes("identity") && m.includes("already")) return "Dit Apple- of Google-account hoort al bij een andere speler.";
  if (m.includes("signups not allowed for otp")) return "Dit e-mailadres hoort nog niet bij een account. Maak er hierboven een account mee.";
  if (m.includes("already been registered") || m.includes("email_exists"))
    return "Dit e-mailadres hoort al bij een account. Log ermee in onder Al een account?; je bijdragen gaan mee.";
  if (m.includes("email") && (m.includes("invalid") || m.includes("validate"))) return "Dit e-mailadres klopt niet.";
  if (m.includes("signups not allowed") || m.includes("signup is disabled")) return "Nieuwe accounts kunnen nu niet worden aangemaakt.";
  if (m.includes("fetch") || m.includes("network")) return "Geen verbinding. Controleer je internet en probeer het opnieuw.";
  return "Inloggen lukte niet. Probeer het nog eens.";
}

// Is de speler iets aan het typen? Dan tekenen we het scherm niet opnieuw, anders verdwijnt de invoer.
function bezigMetTypen() {
  const a = document.activeElement;
  return !!a && body.contains(a) && a.matches("input, select, textarea");
}

// ---------------------------------------------------------------------------
// Koers: de app als beurs. Alleen weergave; het spel en de spelregels blijven zoals ze zijn.
// Een koerspunt is een bekende prijs per vaasje op een datum: een bevestigde melding of een
// menukaart (dezelfde punten als de koersgrafiek). De Pilsindex is de mediaan van de laatst
// bekende prijs per vaasje van alle kroegen in de stad. Menukaarten zijn basisdata die we zelf
// invoeren: ze tellen mee in de koers, maar zijn geen melding (niet in "Laatste meldingen" en
// niet in de activiteit van de lichtkrant).
// ---------------------------------------------------------------------------

const DAG = 86400000;
const KOERS_TAAL = { op: "↗", af: "↘", gelijk: "→" };
const richting = (d) => (d > 0 ? "op" : d < 0 ? "af" : "gelijk");
const bedrag = (cent) => (Math.abs(cent) / 100).toFixed(2).replace(".", ",");
const procent = (x) => (Math.abs(x) * 100).toFixed(1).replace(".", ",") + "%";

// "▼ 0,20" of "▲ 1,4%"; null als er niets te vergelijken is
function deltaHtml(d, { pct = null, pil = false } = {}) {
  if (d == null) return "";
  const r = richting(d);
  const tekst = pct != null ? procent(pct) : bedrag(d);
  const label = r === "op" ? "duurder" : r === "af" ? "goedkoper" : "gelijk";
  return `<span class="delta ${r}${pil ? " pil" : ""}" title="${label}">${KOERS_TAAL[r]} ${tekst}</span>`;
}

// Middelste waarde, afgerond op hele centen; voor coördinaten zonder afronden (heel = false)
function mediaan(lijst, heel = true) {
  if (!lijst.length) return null;
  const s = [...lijst].sort((a, b) => a - b), m = s.length >> 1;
  const v = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  return heel ? Math.round(v) : v;
}

// Tickercode van vier letters per kroeg ("Café De Hemel" wordt HEME), uniek binnen de stad.
const STOPWOORDEN = new Set(["DE", "HET", "T", "CAFE", "EETCAFE", "GRAND", "BAR", "IN", "VAN", "EN", "THE", "OP", "AAN", "BIJ", "PUB", "BRUIN"]);
function maakCodes(kroegen) {
  const codes = new Map(), bezet = new Set();
  for (const k of [...kroegen].sort((a, b) => a.id - b.id)) {
    const woorden = k.naam.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
    const kern = woorden.filter((w) => !STOPWOORDEN.has(w));
    // Te weinig letters zonder stopwoorden ("Bar 2"), dan tellen de stopwoorden mee: BAR2
    const w = kern.join("").length >= 4 ? kern : woorden.length ? woorden : ["KROEG"];
    const alles = w.join("").padEnd(4, "X");
    const kandidaten = (w.length > 1
      ? [w[0].slice(0, 2) + w[1].slice(0, 2), w[0].slice(0, 3) + w[1][0], w[0][0] + w[1].slice(0, 3), w[0].slice(0, 4), alles.slice(0, 4)]
      : [alles.slice(0, 4), alles[0] + alles.slice(2, 5), alles.slice(0, 2) + alles.slice(3, 5)]).filter((c) => c.length === 4);
    let code = kandidaten.find((c) => !bezet.has(c));
    for (let i = 2; !code; i++) { const c = alles.slice(0, 4 - String(i).length) + i; if (!bezet.has(c)) code = c; }
    bezet.add(code); codes.set(k.id, code);
  }
  return codes;
}
const codeVan = (id) => state.codes.get(id) ?? "";
const codeHtml = (id, groot = false) => codeVan(id) ? `<span class="code${groot ? " groot" : ""}">${codeVan(id)}</span>` : "";

// Index op een moment: mediaan van de laatst bekende prijs per kroeg op of voor dat moment
function indexOp(t, punten = state.koers.punten) {
  const vs = [];
  for (const p of punten.values()) {
    let v = null;
    for (const x of p) { if (x.t <= t) v = x.v; else break; }
    if (v != null) vs.push(v);
  }
  return vs.length ? { v: mediaan(vs), n: vs.length } : null;
}

function koersen() {
  const punten = new Map();
  for (const g of state.koersRuw) {
    if (state.kroegMap.size && !state.kroegMap.has(g.kroeg_id)) continue;
    if (!(g.status === "bevestigd" || g.bron === "menukaart") || g.soort === "check" || !g.volume_cl) continue;
    const lijst = punten.get(g.kroeg_id) ?? [];
    lijst.push({ t: new Date(g.op).getTime(), v: Math.round((g.prijs_cent * 25) / g.volume_cl), bron: g.bron });
    punten.set(g.kroeg_id, lijst);
  }
  for (const p of punten.values()) p.sort((a, b) => a.t - b.t);
  state.koers.punten = punten;
  const inStad = new Set(state.stadKroegen.map((k) => k.id));
  state.koers.index = indexVan(new Map([...punten].filter(([id]) => inStad.has(id))));
}

// De index van een reeks prijzen per kroeg: stand nu, vergeleken met twaalf maanden terug, en het verloop
function indexVan(punten) {
  const nu = Date.now(), stand = indexOp(nu, punten);
  let index = null;
  if (stand) {
    // Bierprijzen gaan zelden omhoog, meestal een keer per jaar. Daarom vergelijkt de index met twaalf maanden terug.
    const jaar = indexOp(nu - 365 * DAG, punten);
    // Verloop sinds de eerste bekende prijs (hooguit vijf jaar): een punt per maand, plus nu
    const eerste = Math.min(...[...punten.values()].map((p) => p[0].t));
    const van = Math.max(eerste, nu - 5 * 365 * DAG);
    const reeks = [];
    for (let t = van; t < nu; t += 30 * DAG) { const i = indexOp(t, punten); if (i) reeks.push({ t, v: i.v }); }
    reeks.push({ t: nu, v: stand.v });
    index = { nu: stand.v, n: stand.n, jaar: jaar?.v ?? null, delta: jaar ? stand.v - jaar.v : null, pct: jaar ? (stand.v - jaar.v) / jaar.v : null, reeks };
  }
  return index;
}

// Koers van een kroeg. Een prijs blijft meestal lang gelijk, dus het belangrijkste is sinds wanneer.
// vastSinds: sinds wanneer de prijs dit bedrag is. delta: de laatste stap ten opzichte van het vorige bedrag.
// recent: die stap was in de afgelopen twaalf maanden; een oudere stap tonen we niet als koersverschil.
// De prijs per vaasje die de kaart toont: de koers (ook van de menukaart), anders de bevestigde of een wachtende prijs
const prijsPer25 = (k) => koersVan(k.id)?.nu ?? k.per25_cent ?? (inQuarantaine(k) ? null : k.open_per25_cent) ?? null;

function koersVan(id, punten = state.koers.punten) {
  const p = punten.get(id);
  if (!p?.length) return null;
  const nu = p[p.length - 1].v;
  let i = p.length - 1;
  while (i > 0 && p[i - 1].v === nu) i--;
  const vorig = i > 0 ? p[i - 1].v : null;
  const jaren = (Date.now() - p[0].t) / (365 * DAG);
  return {
    nu, vastSinds: p[i].t, vorig, eerst: p[0],
    delta: vorig != null ? nu - vorig : null, pct: vorig != null ? (nu - vorig) / vorig : null,
    recent: vorig != null && p[i].t > Date.now() - 365 * DAG,
    // Gemiddelde stijging per jaar sinds de eerste bekende prijs, pas na een jaar geschiedenis
    perJaar: jaren >= 1 && p[0].v !== nu ? (nu / p[0].v) ** (1 / jaren) - 1 : jaren >= 1 ? 0 : null,
    stappen: p.filter((x, j) => j > 0 && x.v !== p[j - 1].v).length,
  };
}

const maandJaar = (t) => new Date(t).toLocaleDateString(LOCALE, { month: "short", year: "numeric" }).replace(".", "");
const maandKort = (t) => new Date(t).toLocaleDateString(LOCALE, { month: "short" }).replace(".", "");

// Kroegen met een prijsstap in de afgelopen twaalf maanden, nieuwste eerst
function bewegers(punten) {
  return state.stadKroegen.map((k) => ({ k, c: koersVan(k.id, punten) })).filter((x) => x.c?.recent).sort((a, b) => b.c.vastSinds - a.c.vastSinds);
}

// Kroegen waarvan de prijs het langst gelijk is gebleven
function prijsvast(punten) {
  return state.stadKroegen.map((k) => ({ k, c: koersVan(k.id, punten) })).filter((x) => x.c).sort((a, b) => a.c.vastSinds - b.c.vastSinds);
}

// Klein trapje in een rij: alleen als de kroeg echt een prijsgeschiedenis heeft. Drie jaar breed, voor elke rij gelijk.
function trapjeHtml(id) {
  const p = state.koers.punten.get(id), c = koersVan(id);
  if (!p || !c?.stappen) return "";
  const W = 46, H = 20, nu = Date.now(), van = nu - 3 * 365 * DAG;
  const vs = p.map((x) => x.v), lo = Math.min(...vs), hi = Math.max(...vs);
  const X = (t) => ((Math.max(t, van) - van) / (nu - van)) * W, Y = (v) => 3 + (H - 6) * (1 - (v - lo) / (hi - lo || 1));
  let d = `M${X(p[0].t)},${Y(p[0].v)}`;
  for (const x of p.slice(1)) d += ` H${X(x.t)} V${Y(x.v)}`;
  d += ` H${W}`;
  return `<svg class="trapje ${c.recent ? richting(c.delta) : ""}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><path d="${d}"/></svg>`;
}

// Lichtkrant bovenin: de Pilsindex en wat er net gebeurde. Tik op een koers om de kroeg te openen.
// Lichtkrant in de Guinness-stand: de Guinness-index en de kroegen met Guinness, met de laatste prijsstap
async function guinnessLichtkrant() {
  const punten = await guinnessKoers();
  if (!guinnessAan()) return;
  const idx = indexVan(punten);
  const items = [`<span class="tk idx"><b>GUINNESS</b>${idx ? `${euro(idx.nu)} <span class="zacht">per pint</span>` : `<span class="zacht">nog geen prijs</span>`}</span>`];
  for (const { k, c } of state.stadKroegen.map((k) => ({ k, c: koersVan(k.id, punten) })).filter((x) => x.c).sort((a, b) => b.c.vastSinds - a.c.vastSinds)) {
    const wat = c.recent ? deltaHtml(c.delta) : `<span class="zacht">vast sinds ${maandJaar(c.vastSinds)}</span>`;
    items.push(`<button class="tk" data-kroeg="${k.id}" aria-label="${esc(k.naam)} ${euro(c.nu)}"><b>${codeVan(k.id)}</b>${euro(c.nu)} ${wat}</button>`);
  }
  const totaal = state.stadKroegen.length, met = state.stadKroegen.filter((k) => punten.has(k.id)).length;
  if (totaal) items.push(`<span class="tk"><b>${esc(stadNaam.toUpperCase())}</b>${met}/${totaal} <span class="zacht">met Guinness-prijs</span></span>`);
  zetLichtkrant(items);
}

function zetLichtkrant(items) {
  const een = items.join("");
  const baan = $("#tickerBaan");
  // Twee keer achter elkaar, zodat de lichtkrant naadloos doorloopt; de tweede is alleen decor
  baan.innerHTML = `<div style="display:flex">${een}</div><div style="display:flex" aria-hidden="true" inert>${een}</div>`;
  baan.style.setProperty("--duur", Math.max(25, items.length * 5) + "s");
}

function lichtkrant() {
  if (guinnessAan()) return guinnessLichtkrant();
  const idx = state.koers.index;
  const s = state.stad;
  const items = [
    `<span class="tk idx"><b>PILSINDEX</b>${idx ? `${euro(idx.nu)} ${idx.delta != null ? `${deltaHtml(idx.delta, { pct: idx.pct })} <span class="zacht">12 mnd</span>` : ""}` : `<span class="zacht">nog geen koers</span>`}</span>`,
  ];
  const gezien = new Set();
  for (const g of (state.koers.recent ?? []).filter((g) => g.gemeente === stadNaam).slice(0, 20)) {
    const k = kroegById(g.kroeg_id), c = koersVan(g.kroeg_id);
    if (!k || !c || gezien.has(k.id)) continue;
    gezien.add(k.id);
    const wat = g.soort === "check" ? `<span class="zacht">✓ klopt nog</span>`
      : g.soort === "eerst" ? `<span class="nieuw">NIEUW</span>`
      : c.recent ? deltaHtml(c.delta) : "";
    items.push(`<button class="tk" data-kroeg="${k.id}" aria-label="${esc(k.naam)} ${euro(c.nu)}"><b>${codeVan(k.id)}</b>${euro(c.nu)} ${wat}</button>`);
  }
  // Prijzen die al lang gelijk zijn, verdienen ook een plek
  const vast = prijsvast().filter((x) => Date.now() - x.c.vastSinds > 365 * DAG && !gezien.has(x.k.id)).slice(0, 3);
  for (const { k, c } of vast) items.push(`<button class="tk" data-kroeg="${k.id}"><b>${codeVan(k.id)}</b>${euro(c.nu)} <span class="zacht">vast sinds ${maandJaar(c.vastSinds)}</span></button>`);
  const totaal = state.stadKroegen.length, metPrijs = inKaart();
  if (totaal) items.push(`<span class="tk"><b>${esc(stadNaam.toUpperCase())}</b>${metPrijs}/${totaal} <span class="zacht">in kaart</span></span>`);
  if (totaal - metPrijs > 0) items.push(`<span class="tk"><span class="zacht">${totaal - metPrijs} kroegen zonder prijs</span></span>`);
  if (s?.oud) items.push(`<span class="tk"><span class="zacht">${s.oud} koersen ouder dan 90 dagen · controleer ze</span></span>`);
  zetLichtkrant(items);
}

// ---------------------------------------------------------------------------
// Kaart
// ---------------------------------------------------------------------------

const map = new maplibregl.Map({
  container: "map",
  style: isDonker() ? KAARTSTIJL.donker : KAARTSTIJL.licht,
  center: STAD.centrum,
  zoom: STAD.zoom,
  // Bronnen van de wijken en kroegen (de kaart zelf vermeldt OpenStreetMap)
  attributionControl: { compact: true, customAttribution: "CBS · Stad Gent · Gem. Amsterdam" },
});
let kaartKlaar = false;
function klapBronnenIn() {
  const el = map.getContainer().querySelector(".maplibregl-ctrl-attrib");
  if (!el) return;
  el.classList.add("maplibregl-compact");
  el.removeAttribute("open");
  el.classList.remove("maplibregl-compact-show");
}
klapBronnenIn();

function kleur() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return { fg: v("--fg"), fresh: v("--fresh"), stale: v("--stale"), old: v("--old"), locked: v("--locked"), wacht: v("--wacht"), accent: v("--accent"), accentInk: v("--accent-ink"), surface: v("--surface"), blue: v("--blue"), op: v("--op"), af: v("--af") };
}

// Prijzen pas op de kaart als je op straatniveau kijkt; in de koersstand iets eerder
const prijsZoom = () => (state.modus === "koers" ? 15 : 16);

function geojson() {
  return {
    type: "FeatureCollection",
    features: zichtbareKroegen().map((k) => ({
      type: "Feature",
      id: k.id,
      geometry: { type: "Point", coordinates: [k.lon, k.lat] },
      properties: {
        id: k.id,
        naam: k.naam,
        versheid: kroegVersheid(k),
        label: state.soort ? (soortIn(k.id)?.prijs_cent ? euro(soortIn(k.id).prijs_cent) : "?") : toonPrijsTekst(k),
        bezocht: state.mijn.has(k.id),
        per25: prijsPer25(k) ?? 0,
      },
    })),
  };
}

// Samen: kleur is versheid. Koers: groen onder de Pilsindex, goud rond de index, rood erboven.
// Mijn kaart: goud waar je hebt ingecheckt, de rest grijs onder je eigen mist.
function cirkelStijl() {
  const c = kleur();
  if (guinnessAan()) {
    return { "circle-color": c.accent, "circle-opacity": 1, "circle-stroke-color": "#ffffff" };
  }
  if (state.modus === "koers") {
    const idx = state.koers.index?.nu;
    const prijs = [">", ["get", "per25"], 0];
    return {
      "circle-color": ["case", prijs, idx ? ["interpolate", ["linear"], ["/", ["get", "per25"], idx], 0.85, c.af, 1, c.accent, 1.15, c.op] : c.accent, c.locked],
      "circle-opacity": ["case", prijs, 1, 0.35],
      "circle-stroke-color": "#ffffff",
    };
  }
  if (state.modus === "mijn") {
    return {
      "circle-color": ["case", ["get", "bezocht"], c.accent, c.locked],
      "circle-opacity": ["case", ["get", "bezocht"], 1, 0.4],
      "circle-stroke-color": ["case", ["get", "bezocht"], c.accentInk, c.surface],
    };
  }
  return {
    "circle-color": ["match", ["get", "versheid"], "fresh", c.fresh, "stale", c.stale, "old", c.old, "wacht", c.wacht, c.locked],
    // Kroegen op slot zijn grijs, maar goed zichtbaar: ze laten zien waar de kroegen zijn
    "circle-opacity": ["case", ["==", ["get", "versheid"], "locked"], 0.85, 1],
    "circle-stroke-color": ["case", ["==", ["get", "versheid"], "locked"], c.surface, "#ffffff"],
  };
}

function tochtGeojson() {
  const t = state.tocht;
  const feats = [];
  if (t?.stops.length) {
    feats.push({ type: "Feature", geometry: { type: "LineString", coordinates: [t.start, ...t.stops.map((k) => [k.lon, k.lat])] }, properties: {} });
    feats.push({ type: "Feature", geometry: { type: "Point", coordinates: t.start }, properties: { start: true } });
    t.stops.forEach((k, i) => feats.push({ type: "Feature", geometry: { type: "Point", coordinates: [k.lon, k.lat] }, properties: { nr: String(i + 1) } }));
  }
  return { type: "FeatureCollection", features: feats };
}

// De donkere stijl van OpenFreeMap is bijna zwart: straten, water en namen vallen weg, zeker onder de mist.
// Daarom zetten we hem lichter, naar de donkere stand van Kaarten: grijze straten, blauw water, leesbare namen.
// De grijzen zijn warm, zoals de inkt en het grijs van het visitekaartje. Zo kun je je oriënteren,
// ook als er nog weinig is vrijgespeeld.
const DONKERE_KAART = [
  [/^background$/, { "background-color": "#1b1a17" }],
  [/^(water|waterway)$/, { "fill-color": "#14304a", "line-color": "#14304a" }],
  [/^(landuse_park|landcover_wood)$/, { "fill-color": "#1e2b20" }],
  [/^landuse_residential$/, { "fill-color": "#22201c" }],
  [/^building$/, { "fill-color": "#2b2924", "fill-outline-color": "#34312b" }],
  [/^highway_path$/, { "line-color": "#34312b" }],
  [/^(highway_minor|highway_motorway_subtle)$/, { "line-color": "#403d36" }],
  [/^(highway_major_inner|highway_major_subtle)$/, { "line-color": "#504c44" }],
  [/^highway_motorway_inner$/, { "line-color": "#6b665d" }],
  [/^railway(_transit|_minor)?$/, { "line-color": "#4a4740" }],
  [/^railway.*_dashline$/, { "line-color": "#1b1a17" }],
  [/^highway_name/, { "text-color": "#b3ada3", "text-halo-color": "#1b1a17" }],
  [/^place_/, { "text-color": "#ece4d2", "text-halo-color": "rgba(14,14,14,0.75)" }],
  [/^water_name$/, { "text-color": "#64a0d2", "text-halo-color": "rgba(14,14,14,0.6)" }],
];
// De lichte stijl (Positron) is koel grijs. In de kleuren van het kaartje: crème papier, witte wegen
// met randen in het warm grijs #D9CFBC, namen in inkt. Water en groen blijven herkenbaar.
const LICHTE_KAART = [
  [/^(background|road_area_pier)$/, { "background-color": "#f5edda", "fill-color": "#f5edda" }],
  [/^road_pier$/, { "line-color": "#f5edda" }],
  [/^landuse_residential$/, { "fill-color": "#efe5cf" }],
  [/^building$/, { "fill-color": "#e8dcc3", "fill-outline-color": "#d9cfbc" }],
  [/^park$/, { "fill-color": "#e2e3cd" }],
  [/^landcover_wood$/, { "fill-color": "#d9dcc4" }],
  [/^water$/, { "fill-color": "#c3cdcc" }],
  [/^highway_path$/, { "line-color": "#e9dfc9" }],
  [/^highway_minor$/, { "line-color": "#e4d9c2" }],
  [/^(highway_major_casing|highway_motorway_casing|highway_motorway_bridge_casing|tunnel_motorway_casing)$/, { "line-color": "#d9cfbc" }],
  [/^(railway|railway_transit|railway_service)$/, { "line-color": "#d9cfbc" }],
  [/^highway-name/, { "text-color": "#6a665e", "text-halo-color": "#f5edda" }],
  [/^label_/, { "text-color": "#0e0e0e", "text-halo-color": "#fff6e0" }],
];
function kaartKleuren() {
  const tabel = isDonker() ? DONKERE_KAART : LICHTE_KAART;
  for (const laag of map.getStyle()?.layers ?? []) {
    for (const [patroon, verf] of tabel) {
      if (!patroon.test(laag.id)) continue;
      // Alleen eigenschappen die bij het soort laag horen: fill-color bij een vlak, text-color bij tekst
      const soort = laag.type === "symbol" ? "text" : laag.type;
      for (const [k, v] of Object.entries(verf)) if (k.split("-")[0] === soort) map.setPaintProperty(laag.id, k, v);
    }
  }
}

function kaartLagen() {
  const c = kleur();
  kaartKleuren();
  if (map.getSource("kroegen")) return;
  map.addSource("kroegen", { type: "geojson", data: geojson() });
  map.addSource("tocht", { type: "geojson", data: tochtGeojson() });
  map.addLayer({
    id: "tocht-lijn", type: "line", source: "tocht", filter: ["==", ["geometry-type"], "LineString"],
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": c.blue, "line-width": 4, "line-opacity": 0.8, "line-dasharray": [1, 1.6] },
  });
  map.addLayer({
    id: "kroeg-halo", type: "circle", source: "kroegen",
    filter: ["==", ["get", "id"], -1],
    paint: { "circle-radius": 16, "circle-color": c.accent, "circle-opacity": 0.35 },
  });
  // Een zachte schaduw onder elke kroeg, zoals de punten in Kaarten
  map.addLayer({
    id: "kroeg-schaduw", type: "circle", source: "kroegen",
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 6, 14, 9, 16, 12, 18, 14],
      "circle-color": "#000", "circle-opacity": ["case", ["==", ["get", "versheid"], "locked"], 0, 0.22], "circle-blur": 0.7, "circle-translate": [0, 1],
    },
  });
  map.addLayer({
    id: "kroeg-cirkel", type: "circle", source: "kroegen",
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 4.5, 14, 7, 16, 9.5, 18, 11],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 11, 1.5, 15, 2.5],
      ...cirkelStijl(),
    },
  });
  // Je eigen locatie, zodra je die hebt gedeeld
  map.addSource("ik", { type: "geojson", data: ikGeojson() });
  map.addLayer({
    id: "ik-stip", type: "circle", source: "ik",
    paint: { "circle-radius": 7, "circle-color": c.blue, "circle-stroke-width": 3, "circle-stroke-color": "#ffffff" },
  });
  map.addLayer({
    id: "tocht-start", type: "circle", source: "tocht", filter: ["has", "start"],
    paint: { "circle-radius": 7, "circle-color": c.surface, "circle-stroke-width": 4, "circle-stroke-color": c.blue },
  });
  map.addLayer({
    id: "tocht-nr", type: "circle", source: "tocht", filter: ["has", "nr"],
    paint: { "circle-radius": 11, "circle-color": c.blue, "circle-stroke-width": 2, "circle-stroke-color": c.surface },
  });
  map.addLayer({
    id: "tocht-nr-tekst", type: "symbol", source: "tocht", filter: ["has", "nr"],
    layout: { "text-field": ["get", "nr"], "text-font": ["Noto Sans Bold"], "text-size": 12, "text-allow-overlap": true },
    paint: { "text-color": "#ffffff" },
  });
  map.addLayer({
    id: "kroeg-prijs", type: "symbol", source: "kroegen", minzoom: prijsZoom(),
    filter: ["!=", ["get", "label"], ""],
    layout: {
      "text-field": ["get", "label"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 12,
      "text-offset": [0, -1.4],
      "text-allow-overlap": false,
    },
    paint: { "text-color": c.fg, "text-halo-color": c.surface, "text-halo-width": 1.6 },
  });
  // Onzichtbare, grotere tikplek per kroeg: een stip van 9 px is met een duim lastig te raken
  map.addLayer({
    id: "kroeg-tik", type: "circle", source: "kroegen",
    paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 12, 15, 20, 18, 24], "circle-color": "#000", "circle-opacity": 0.01 },
  });
  // Ver uitgezoomd: elke stad als een stip met haar Pilsindex ernaast, groen onder de index van het land, rood erboven.
  // De naam van de stad staat al op de kaart zelf.
  map.addSource("steden", { type: "geojson", data: stedenGeojson() });
  map.addLayer({
    id: "stad-stip", type: "circle", source: "steden", maxzoom: INBEELD_ZOOM,
    paint: { "circle-radius": 7, "circle-color": stadKleur(c), "circle-stroke-width": 2, "circle-stroke-color": "#ffffff" },
  });
  map.addLayer({
    id: "stad-naam", type: "symbol", source: "steden", maxzoom: INBEELD_ZOOM,
    layout: {
      "text-field": ["get", "prijs"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 13,
      "text-anchor": "left",
      "text-offset": [0.9, 0],
      // Bij overlap wint de stad met de meeste prijzen
      "symbol-sort-key": ["-", ["get", "prijzen"]],
    },
    paint: { "text-color": stadKleur(c), "text-halo-color": c.surface, "text-halo-width": 1.8 },
  });
  map.addLayer({
    id: "stad-tik", type: "circle", source: "steden", maxzoom: INBEELD_ZOOM,
    paint: { "circle-radius": 22, "circle-color": "#000", "circle-opacity": 0.01 },
  });
  stedenBijwerken();
}

const ikGeojson = () => ({ type: "FeatureCollection", features: state.pos ? [{ type: "Feature", geometry: { type: "Point", coordinates: state.pos }, properties: {} }] : [] });

// Tikken: bij overlappende tikplekken de kroeg die het dichtst bij de vinger ligt.
// De handlers horen bij de laag-id en blijven dus werken na een wissel van licht naar donker.
map.on("click", "kroeg-tik", (e) => {
  if (state.pagina === "ontbreekt") return; // dan verplaatst een tik de speld (zie beginVoorstel)
  let beste = null, d = Infinity;
  for (const f of e.features ?? []) {
    const p = map.project(f.geometry.coordinates), dd = (p.x - e.point.x) ** 2 + (p.y - e.point.y) ** 2;
    if (dd < d) { d = dd; beste = f; }
  }
  if (beste) openKroeg(beste.properties.id);
});
const muisTip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14, className: "kroeg-tip", maxWidth: "260px" });
map.on("mouseenter", "kroeg-tik", () => (map.getCanvas().style.cursor = "pointer"));
// Een stad aantikken: de dichtstbijzijnde stip; liggen er twee bijna op elkaar (Utrecht en Houten), dan de stad met de meeste prijzen
map.on("click", "stad-tik", (e) => {
  const kandidaten = (e.features ?? []).map((f) => {
    const p = map.project(f.geometry.coordinates);
    return { naam: f.properties.naam, prijzen: f.properties.prijzen, d: Math.round(Math.hypot(p.x - e.point.x, p.y - e.point.y) / 10) };
  }).sort((a, b) => a.d - b.d || b.prijzen - a.prijzen);
  if (kandidaten[0]) naarStad(kandidaten[0].naam);
});
map.on("mouseenter", "stad-tik", () => (map.getCanvas().style.cursor = "pointer"));
map.on("mouseleave", "stad-tik", () => (map.getCanvas().style.cursor = ""));
map.on("mouseleave", "kroeg-tik", () => { map.getCanvas().style.cursor = ""; muisTip.remove(); });
// Alleen met een muis: naam en prijs als je over een kroeg beweegt
map.on("mousemove", "kroeg-tik", (e) => {
  if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const f = e.features?.[0], k = f && kroegById(f.properties.id);
  if (!k) return;
  const prijs = toonPrijsTekst(k);
  muisTip.setLngLat(f.geometry.coordinates)
    .setHTML(`<b>${codeHtml(k.id)}${esc(k.naam)}</b><span class="muted"> ${prijs ? esc(prijs) : "nog geen prijs"}</span>`).addTo(map);
});

// ---------------------------------------------------------------------------
// Mist: een stippenraster over de kaart, alleen op Mijn kaart, met een open plek rond elke kroeg waar jij hebt ingecheckt.
// De gezamenlijke kaart heeft geen mist: die zou na de eerste spelers voor altijd open zijn.
// Getekend op een eigen canvas boven de kaart, dus de kaart zelf blijft gewoon te bedienen.
// ---------------------------------------------------------------------------

const MIST_M = 110; // straal van een open plek in meters
const mist = (() => {
  const doek = document.createElement("canvas");
  doek.className = "mist";
  doek.setAttribute("aria-hidden", "true");
  map.getCanvasContainer().appendChild(doek);
  const ctx = doek.getContext("2d");
  const groei = new Map(); // kroeg_id -> begin van de animatie
  let kleuren = null, patroon = null;
  const rustig = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function lees() {
    const cs = getComputedStyle(document.documentElement);
    kleuren = { waas: cs.getPropertyValue("--mist").trim(), stip: cs.getPropertyValue("--mist-stip").trim() };
    const dpr = devicePixelRatio || 1, n = Math.round(12 * dpr);
    const tegel = document.createElement("canvas");
    tegel.width = tegel.height = n;
    const t = tegel.getContext("2d");
    t.fillStyle = kleuren.stip;
    t.beginPath(); t.arc(n / 2, n / 2, 1.1 * dpr, 0, Math.PI * 2); t.fill();
    patroon = ctx.createPattern(tegel, "repeat");
  }

  function teken() {
    if (!kleuren) lees();
    const dpr = devicePixelRatio || 1, el = map.getCanvas(), w = el.clientWidth, h = el.clientHeight;
    if (doek.width !== Math.round(w * dpr) || doek.height !== Math.round(h * dpr)) {
      doek.width = Math.round(w * dpr); doek.height = Math.round(h * dpr);
      doek.style.width = w + "px"; doek.style.height = h + "px";
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, doek.width, doek.height);
    if (state.modus !== "mijn" || guinnessAan()) return;
    ctx.fillStyle = kleuren.waas; ctx.fillRect(0, 0, doek.width, doek.height);
    if (kleuren.stip && kleuren.stip !== "transparent") { ctx.fillStyle = patroon; ctx.fillRect(0, 0, doek.width, doek.height); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = "destination-out";
    const lat = map.getCenter().lat * Math.PI / 180;
    const mPerPx = (40075016.686 * Math.cos(lat)) / (512 * 2 ** map.getZoom());
    const R = Math.max(16, MIST_M / mPerPx), nu = performance.now();
    let bezig = false;
    const tekenIds = new Set(state.mijn.keys());
    for (const id of groei.keys()) tekenIds.add(id);
    for (const id of tekenIds) {
      const k = kroegById(id);
      if (!k) continue;
      const p = map.project([k.lon, k.lat]);
      if (p.x < -R || p.y < -R || p.x > w + R || p.y > h + R) continue;
      let f = 1;
      const t0 = groei.get(id);
      if (t0 != null) {
        const x = Math.min(1, Math.max(0, (nu - t0) / 1600));
        f = 1 - (1 - x) ** 3;
        if (x < 1) bezig = true; else groei.delete(id);
      }
      const r = R * f;
      if (r < 1) continue;
      const g = ctx.createRadialGradient(p.x, p.y, r * 0.45, p.x, p.y, r);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
    }
    // Geen open plek rond je eigen locatie: daar sta je bij het inchecken, en dan zou je het wegtrekken niet zien
    if (bezig) map.triggerRepaint();
  }

  map.on("render", teken);
  return {
    thema() { kleuren = null; map.triggerRepaint(); },
    bij: () => map.triggerRepaint(),
    // De mist trekt weg rond deze kroeg: de open plek groeit vanuit het midden
    // na: wacht zo veel ms voordat de plek opengaat (de open plek blijft tot dan dicht)
    vier(id, na = 0) { if (!rustig()) { groei.set(id, performance.now() + na); map.triggerRepaint(); } },
  };
})();

// Een nieuwe kroeg: een gouden kring dijt uit, en op Mijn kaart trekt de mist weg rond de kroeg
function vierVrij(k, metMist = true) {
  if (!k || !kaartKlaar) return;
  if (metMist) mist.vier(k.id);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const p = map.project([k.lon, k.lat]), r = map.getContainer().getBoundingClientRect();
  for (const extra of ["", " twee"]) {
    const kring = document.createElement("div");
    kring.className = "kring" + extra;
    kring.style.left = r.left + p.x + "px";
    kring.style.top = r.top + p.y + "px";
    document.body.appendChild(kring);
    kring.addEventListener("animationend", () => kring.remove());
  }
}

// Snelle koers-tik op het kroegicoon zodra een speler een prijs bevestigt of controleert
function cirkelMaat(z) {
  const stops = [[11, 4.5], [14, 7], [16, 9.5], [18, 11]];
  let r = stops[stops.length - 1][1];
  if (z <= stops[0][0]) r = stops[0][1];
  else for (let i = 0; i < stops.length - 1; i++) {
    const [z0, r0] = stops[i], [z1, r1] = stops[i + 1];
    if (z <= z1) { r = r0 + ((z - z0) / (z1 - z0)) * (r1 - r0); break; }
  }
  const rand = z <= 11 ? 1.5 : z >= 15 ? 2.5 : 1.5 + (z - 11) / 4;
  return Math.round((r + rand) * 2);
}

function vierBevestigd(k) {
  if (!k || !kaartKlaar) return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const el = document.createElement("div");
  el.className = "bevestig-marker";
  el.style.setProperty("--stip", `${cirkelMaat(map.getZoom())}px`);
  el.innerHTML = `<span class="bevestig-puls"></span><span class="bevestig-stip"></span>`;
  const marker = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([k.lon, k.lat]).addTo(map);
  const ruim = () => marker.remove();
  el.querySelector(".bevestig-puls")?.addEventListener("animationend", ruim, { once: true });
  setTimeout(ruim, 1000);
}

map.on("load", () => {
  kaartKlaar = true;
  klapBronnenIn();
  kaartLagen();
});
// De kaart, de mist en de kroegpunten nemen een nieuwe stand over: bij een andere keuze onder Ik, Weergave,
// of als het systeem wisselt terwijl de stand het systeem volgt.
let kaartIsDonker = isDonker();
function kaartStand() {
  pasStandToe();
  if (isDonker() !== kaartIsDonker) {
    kaartIsDonker = isDonker();
    map.setStyle(kaartIsDonker ? KAARTSTIJL.donker : KAARTSTIJL.licht);
    map.once("styledata", () => kaartLagen());
  }
  mist.thema();
}
systeemDonker.addEventListener("change", () => { if (stand === "systeem") kaartStand(); });

function kaartBijwerken({ kroegen = true, tocht = true, ik = true, stijl = true } = {}) {
  if (!kaartKlaar) return;
  if (kroegen) map.getSource("kroegen")?.setData(geojson());
  if (tocht) map.getSource("tocht")?.setData(tochtGeojson());
  if (ik) map.getSource("ik")?.setData(ikGeojson());
  mist.bij();
  if (map.getLayer("kroeg-halo")) map.setFilter("kroeg-halo", ["==", ["get", "id"], state.selected ?? -1]);
  if (stijl) {
    if (map.getLayer("kroeg-cirkel")) for (const [k, v] of Object.entries(cirkelStijl())) map.setPaintProperty("kroeg-cirkel", k, v);
    if (map.getLayer("kroeg-prijs")) map.setLayerZoomRange("kroeg-prijs", prijsZoom(), 24);
    stedenBijwerken();
  }
}

// ---------------------------------------------------------------------------
// Sheet met drie standen
// ---------------------------------------------------------------------------

const sheet = $("#sheet");
const wide = () => matchMedia("(min-width: 900px)").matches;
function setDetent(d) {
  sheet.dataset.detent = d;
  if (wide()) return;
  const h = sheet.getBoundingClientRect().height;
  const y = d === "full" ? 0 : d === "half" ? h - innerHeight * 0.52 : h - 150;
  sheet.style.setProperty("--sy", Math.max(0, y) + "px");
  // Het blad schuift omlaag; geef de inhoud onderaan evenveel ruimte, zodat je alles in beeld kunt scrollen
  $("#body").style.paddingBottom = `calc(env(safe-area-inset-bottom) + 24px + ${Math.max(0, y)}px)`;
}
(function sleep() {
  // Slepen kan aan het streepje en de tabs, en op mobiel ook vanuit de inhoud wanneer je bovenaan zit of het blad nog niet helemaal open is.
  let startY = 0, startT = 0, wacht = false, dragging = false, geenKlik = false;
  const maxSy = () => Math.max(0, sheet.getBoundingClientRect().height - 150);
  const zetSy = (y) => sheet.style.setProperty("--sy", Math.max(0, Math.min(maxSy(), y)) + "px");
  const snap = (dy, d) => {
    const order = ["full", "half", "peek"], i = order.indexOf(d);
    if (dy < -180 && d === "peek") setDetent("full");
    else if (dy > 180 && d === "full") setDetent("peek");
    else if (dy < -45) setDetent(order[Math.max(0, i - 1)]);
    else if (dy > 45) setDetent(order[Math.min(2, i + 1)]);
    else setDetent(d);
  };
  const blokkeerKlik = () => {
    geenKlik = true;
    setTimeout(() => { geenKlik = false; }, 60);
  };

  const grip = (e) => e.target.closest("#grabber, #tabs");
  sheet.addEventListener("pointerdown", (e) => {
    if (wide() || !grip(e)) return;
    wacht = true; dragging = false; startY = e.clientY;
    startT = parseFloat(getComputedStyle(sheet).getPropertyValue("--sy")) || 0;
  });
  sheet.addEventListener("pointermove", (e) => {
    if (!wacht) return;
    if (!dragging) {
      if (Math.abs(e.clientY - startY) < 8) return;
      dragging = true;
      sheet.classList.add("dragging"); sheet.setPointerCapture(e.pointerId);
    }
    zetSy(startT + e.clientY - startY);
  });
  const los = (e) => {
    if (!wacht) return;
    wacht = false;
    if (!dragging) return;
    dragging = false; blokkeerKlik(); sheet.classList.remove("dragging");
    snap(e.clientY - startY, sheet.dataset.detent);
  };
  sheet.addEventListener("pointerup", los);
  sheet.addEventListener("pointercancel", los);

  // Vloeiend overnemen vanuit de inhoud van het blad (touch), zoals in Apple en Google Maps
  const inhoud = $("#body");
  let tStartX = 0, tStartY = 0, tDragStartY = 0, tStartSy = 0, tStand = null;
  inhoud.addEventListener("touchstart", (e) => {
    if (wide() || e.touches.length !== 1) return;
    if (e.target.closest("input, select, textarea, .kaartfotos")) { tStand = "scroll"; return; }
    const t = e.touches[0];
    tStartX = t.clientX; tStartY = t.clientY; tDragStartY = t.clientY;
    tStartSy = parseFloat(getComputedStyle(sheet).getPropertyValue("--sy")) || 0;
    tStand = null;
  }, { passive: true });
  inhoud.addEventListener("touchmove", (e) => {
    if (wide() || e.touches.length !== 1 || tStand === "scroll") return;
    const t = e.touches[0];
    if (tStand === null) {
      const dx = t.clientX - tStartX, dy = t.clientY - tStartY;
      if (Math.hypot(dx, dy) < 7) return;
      if (Math.abs(dx) > Math.abs(dy)) { tStand = "scroll"; return; }
      const d = sheet.dataset.detent;
      const omhoog = dy < 0 && d !== "full";
      const omlaag = dy > 0 && inhoud.scrollTop <= 1 && d !== "peek";
      if (!omhoog && !omlaag) { tStand = "scroll"; return; }
      tStand = "sheet";
      tDragStartY = t.clientY;
      sheet.classList.add("dragging");
    }
    e.preventDefault();
    zetSy(tStartSy + t.clientY - tDragStartY);
  }, { passive: false });
  const touchLos = (e) => {
    if (tStand !== "sheet") { tStand = null; return; }
    tStand = null;
    sheet.classList.remove("dragging");
    const dy = (e.changedTouches[0]?.clientY ?? tDragStartY) - tDragStartY;
    if (Math.abs(dy) >= 6) blokkeerKlik();
    snap(dy, sheet.dataset.detent);
  };
  inhoud.addEventListener("touchend", touchLos);
  inhoud.addEventListener("touchcancel", touchLos);

  // Na slepen telt het loslaten niet als tik op een tabblad of knop
  sheet.addEventListener("click", (e) => {
    if (geenKlik) { geenKlik = false; e.stopPropagation(); e.preventDefault(); }
  }, true);
  $("#grabber").addEventListener("click", () => setDetent(sheet.dataset.detent === "full" ? "half" : "full"));
  addEventListener("resize", () => setDetent(sheet.dataset.detent));
})();

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

// Laden per stad: alleen de steden in beeld en de gekozen stad, zodat de app met honderden steden even snel blijft.
// Per stad komen de kroegen, de koersen, de laatste activiteit, Guinness en de grens in een keer binnen en worden ze
// samengevoegd met wat er al is. Een stad die al geladen is, wordt alleen opnieuw geladen bij vernieuw().
const geladen = new Set(), geladenGrenzen = new Set(), bezigMet = new Set();
// De database geeft hoogstens 1000 rijen per verzoek (Amsterdam heeft meer kroegen): haal ze in delen op.
// maak() bouwt steeds een nieuwe query; de volgorde moet vastliggen, anders vallen er rijen tussen de delen.
async function alleRijen(maak) {
  const rijen = [];
  for (let van = 0; ; van += 1000) {
    const { data, error } = await maak().range(van, van + 999);
    if (error) return { data: null, error };
    rijen.push(...data);
    if (data.length < 1000) return { data: rijen, error: null };
  }
}

async function laadSteden(namen, opnieuw = false) {
  namen = [...new Set(namen)].filter((n) => n && !bezigMet.has(n) && (opnieuw || !geladen.has(n)));
  if (!namen.length) return;
  namen.forEach((n) => bezigMet.add(n));
  const grenzenNodig = namen.filter((n) => !geladenGrenzen.has(n));
  const [kroegen, koers, recent, aanbod, grenzen] = await Promise.all([
    alleRijen(() => sb.from("kroeg_kaart").select("*").in("gemeente", namen).eq("open", true).order("naam").order("id")),
    // Een menukaart die achterhaald bleek, was op die datum wel de prijs; die telt dus mee
    alleRijen(() => sb.from("kroeg_tijdlijn").select("kroeg_id,gemeente,soort,status,prijs_cent,volume_cl,op,bron").in("gemeente", namen)
      .neq("soort", "check").or("status.eq.bevestigd,bron.eq.menukaart").order("op", { ascending: true }).order("id")),
    // De laatste activiteit van spelers voor de lichtkrant: controles komen veel vaker voor dan prijswijzigingen
    sb.from("kroeg_tijdlijn").select("kroeg_id,gemeente,soort,status,op").in("gemeente", namen).eq("status", "bevestigd").eq("bron", "speler")
      .order("op", { ascending: false }).limit(40 * namen.length),
    sb.from("aanbod_overzicht").select("*").in("gemeente", namen),
    grenzenNodig.length
      ? sb.from("stad_grenzen").select("gemeente,vlak").in("gemeente", grenzenNodig)
      : Promise.resolve({ data: [], error: null }),
  ]);
  namen.forEach((n) => bezigMet.delete(n));
  if (kroegen.error) { console.error(kroegen.error); toast("Kroegen laden mislukt"); return; }
  namen.forEach((n) => { geladen.add(n); guinnessCache.delete(n); });
  const nieuw = new Set(namen), buiten = (x) => !nieuw.has(x.gemeente);
  state.kroegen = [...state.kroegen.filter(buiten), ...kroegen.data].sort((a, b) => a.naam.localeCompare(b.naam, "nl"));
  indexeerKroegen();
  // Tickercodes per stad, zodat ze niet veranderen als er een stad bij komt
  for (const n of namen) for (const [id, code] of maakCodes(kroegen.data.filter((k) => k.gemeente === n))) state.codes.set(id, code);
  if (!koers.error) state.koersRuw = [...state.koersRuw.filter(buiten), ...(koers.data ?? [])];
  if (!recent.error) state.koers.recent = [...(state.koers.recent ?? []).filter(buiten), ...(recent.data ?? [])].sort((a, b) => (a.op < b.op ? 1 : -1));
  // Voorlopig alleen Guinness; ander extra bier blijft in de database maar staat niet in de app
  if (!aanbod.error) {
    state.aanbod = [...state.aanbod.filter(buiten), ...(aanbod.data ?? []).filter((a) => a.soort === GUINNESS)];
    indexeerAanbod();
  }
  if (!grenzen.error && grenzenNodig.length) {
    grenzenNodig.forEach((n) => geladenGrenzen.add(n));
    const nieuwGrens = new Set(grenzenNodig);
    state.grenzen = [...state.grenzen.filter((x) => !nieuwGrens.has(x.gemeente)), ...(grenzen.data ?? []).filter((g) => g.vlak?.coordinates).map(grensVan)];
  }
  zetStadKroegen();
  koersen();
  kaartBijwerken({ tocht: false, ik: false });
  lichtkrant();
  hud(); // de bovenbalk rekent met de kroegen (stand, jouw index), dus ook bijwerken als die binnenkomen
  stadVolgen(true);
}

// De gekozen stad (en bij het openen de sprong ernaartoe), daarna wat er verder in beeld is
async function laadKroegen(opnieuw = false) {
  await laadSteden([stadNaam], opnieuw);
  if (kaartNaarStad && state.stadKroegen.length) { kaartNaarStad = false; map.jumpTo({ center: stadCentrum(), zoom: STAD.zoom }); }
  laadInBeeld();
}

// De steden waarvan het kader het zichtbare deel van de kaart raakt (met een rand eromheen, zodat de buurstad er al
// is voor je erheen schuift). Ver uitgezoomd laden we niets bij: dan zou de halve kaart binnenkomen.
const INBEELD_ZOOM = 9;
function laadInBeeld() {
  if (!kaartKlaar || !state.kaders.length || map.getZoom() < INBEELD_ZOOM) return;
  const b = map.getBounds(), dx = (b.getEast() - b.getWest()) / 2, dy = (b.getNorth() - b.getSouth()) / 2;
  const [w, z, o, n] = [b.getWest() - dx, b.getSouth() - dy, b.getEast() + dx, b.getNorth() + dy];
  laadSteden(state.kaders.filter((k) => k.west <= o && k.oost >= w && k.zuid <= n && k.noord >= z).map((k) => k.gemeente));
}

// Midden van de stad: de mediaan van de kroegen, zodat losse kroegen in de dorpen eromheen het niet verschuiven
function stadCentrum() {
  if (stadNaam === STAD.naam || !state.stadKroegen.length) return STAD.centrum;
  return [mediaan(state.stadKroegen.map((k) => k.lon), false), mediaan(state.stadKroegen.map((k) => k.lat), false)];
}

const zetStadKroegen = () => { state.stadKroegen = state.kroegen.filter((k) => k.gemeente === stadNaam); };

// Grens van een stad (view stad_grenzen), om de stad te kiezen die het meest van het scherm vult
function grensVan(g) {
  const polygonen = g.vlak.type === "Polygon" ? [g.vlak.coordinates] : g.vlak.coordinates;
  const xs = polygonen.flatMap((p) => p[0].map((c) => c[0])), ys = polygonen.flatMap((p) => p[0].map((c) => c[1]));
  return { gemeente: g.gemeente, polygonen, kader: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
}

function inRing([x, y], ring) {
  let binnen = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) binnen = !binnen;
  }
  return binnen;
}
const inGrens = (p, g) => p[0] >= g.kader[0] && p[0] <= g.kader[2] && p[1] >= g.kader[1] && p[1] <= g.kader[3]
  && g.polygonen.some(([buiten, ...gaten]) => inRing(p, buiten) && !gaten.some((r) => inRing(p, r)));

// De stad die het meest van het zichtbare deel van de kaart vult (niet achter het blad): een raster van 12 bij 12
// punten, elk punt telt voor de stad waarin het ligt. Ligt er geen grens in beeld, dan telt het aantal kroegen in
// beeld. Bij gelijke stand blijft de huidige stad, zodat de index niet heen en weer springt.
function stadInBeeld() {
  if (!kaartKlaar || !state.steden?.length) return null;
  const kaart = map.getContainer().getBoundingClientRect(), blad = sheet.getBoundingClientRect();
  let x0 = 0, x1 = kaart.width, y0 = 0, y1 = kaart.height;
  if (wide()) x0 = Math.max(0, blad.right - kaart.left);
  else y1 = Math.min(y1, blad.top - kaart.top);
  if (x1 - x0 < 40 || y1 - y0 < 40) return null;
  const score = new Map(), N = 12;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const p = map.unproject([x0 + ((i + 0.5) * (x1 - x0)) / N, y0 + ((j + 0.5) * (y1 - y0)) / N]);
    const g = (state.grenzen ?? []).find((x) => inGrens([p.lng, p.lat], x));
    if (g) score.set(g.gemeente, (score.get(g.gemeente) ?? 0) + 1);
  }
  if (!score.size) {
    for (const k of state.kroegen) {
      const q = map.project([k.lon, k.lat]);
      if (q.x >= x0 && q.x <= x1 && q.y >= y0 && q.y <= y1) score.set(k.gemeente, (score.get(k.gemeente) ?? 0) + 1);
    }
  }
  let beste = stadNaam, max = score.get(stadNaam) ?? 0;
  for (const [naam, n] of score) if (n > max && state.steden.some((s) => s.gemeente === naam)) { beste = naam; max = n; }
  return beste;
}

// Tijdens het schuiven hoogstens vier keer per seconde kijken welke stad in beeld is, en aan het eind nog een keer
let volgTijd = 0;
function stadVolgen(nu = false) {
  // Eerst naar de bewaarde stad springen (laadKroegen); de kaart begint op de pilotstad
  if (kaartNaarStad || (!nu && performance.now() - volgTijd < 250)) return;
  volgTijd = performance.now();
  laadInBeeld();
  const naam = stadInBeeld();
  if (naam && naam !== stadNaam) wisselStad(naam);
}
map.on("move", () => stadVolgen());
map.on("moveend", () => { stadVolgen(true); hud(); });

// Een andere stad in beeld: index, lichtkrant, lijst en Beurs gaan erover, zonder te laden en zonder dat de kaart
// verspringt (alle kroegen en koersen zijn er al)
function wisselStad(naam) {
  stadNaam = naam;
  try { localStorage.setItem("bierkoers-stad", naam); } catch { /* privévenster */ }
  state.stad = state.steden?.find((s) => s.gemeente === naam) ?? null;
  state.wijk = null;
  state.limiet = 40;
  zetStadKroegen();
  koersen();
  hud();
  lichtkrant();
  if (state.selected == null && !state.pagina && !state.tocht && !bezigMetTypen()) draw();
}

// ---------------------------------------------------------------------------
// Landelijk beeld: ver uitgezoomd (onder INBEELD_ZOOM) staat elke stad als een stip met haar Pilsindex op de kaart,
// en toont het beursbord de Pilsindex van het land. Elk land heeft een eigen index: de mediaan van de stadsindexen
// van de steden met genoeg prijzen, zodat elke stad even zwaar telt (anders bepaalt de stad met de meeste prijzen
// alles). De cijfers komen uit de view stad_index; de Beurs heeft de stedenlijst (stedenHtml()).
// ---------------------------------------------------------------------------

const MIN_STAD_PRIJZEN = 10; // zo veel prijzen heeft een stad nodig om mee te tellen in de index van haar land
const LANDEN = { NL: "Nederland", BE: "België" };

function zetStadIndex(rijen) {
  state.stadIndex = rijen.filter((r) => r.gemeente);
  state.landTotaal = new Map(rijen.filter((r) => !r.gemeente).map((r) => [r.land, r]));
  state.landIdx = new Map([...state.landTotaal.keys()].map((l) => [l, landIndex(l)]));
  stedenBijwerken();
}

function landIndex(land) {
  const steden = state.stadIndex.filter((s) => s.land === land);
  const tellen = steden.filter((s) => s.prijzen >= MIN_STAD_PRIJZEN && s.index_cent != null);
  const nu = mediaan(tellen.map((s) => s.index_cent));
  // Twaalf maanden terug alleen als elke stad die meetelt toen al een koers had; anders vergelijk je andere steden
  const jaar = nu != null && tellen.every((s) => s.index_jaar_cent != null) ? mediaan(tellen.map((s) => s.index_jaar_cent)) : null;
  return {
    land, naam: LANDEN[land] ?? land, nu, n: tellen.length, jaar,
    delta: jaar != null ? nu - jaar : null, pct: jaar ? (nu - jaar) / jaar : null,
    kroegen: steden.reduce((t, s) => t + s.kroegen, 0), inKaart: steden.reduce((t, s) => t + s.in_kaart, 0),
    alle: state.landTotaal.get(land) ?? null, // alle kroegen van het land samen, ter informatie op de Beurs
  };
}

const landVan = (naam) => state.stadIndex.find((s) => s.gemeente === naam)?.land ?? "NL";
// De steden staan op de kaart in de Samen- en Koers-stand; Mijn kaart en de Guinness-stand gaan over iets anders
const stedenAan = () => state.stadIndex.length > 0 && state.modus !== "mijn" && !guinnessAan();
const landelijk = () => kaartKlaar && stedenAan() && map.getZoom() < INBEELD_ZOOM;

// Het land met de meeste steden in beeld; bij gelijke stand het land van de stad in beeld
function landInBeeld() {
  const b = map.getBounds(), tel = new Map();
  for (const s of state.stadIndex) if (s.lon != null && b.contains([s.lon, s.lat])) tel.set(s.land, (tel.get(s.land) ?? 0) + 1);
  let beste = landVan(stadNaam), max = tel.get(beste) ?? 0;
  for (const [l, n] of tel) if (n > max) { beste = l; max = n; }
  return beste;
}

// Waar een stad staat ten opzichte van de index van haar land: onder (groen), op (goud) of boven (rood),
// of "weinig" als ze nog niet genoeg prijzen heeft om mee te tellen (grijs)
function stadStand(s) {
  const idx = state.landIdx.get(s.land)?.nu;
  if (s.prijzen < MIN_STAD_PRIJZEN || s.index_cent == null || idx == null) return "weinig";
  return s.index_cent < idx ? "onder" : s.index_cent > idx ? "boven" : "op";
}

function stedenGeojson() {
  return {
    type: "FeatureCollection",
    features: state.stadIndex.filter((s) => s.lon != null).map((s) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      properties: { naam: s.gemeente, prijs: stadStand(s) === "weinig" ? "" : euro(s.index_cent), stand: stadStand(s), prijzen: s.prijzen },
    })),
  };
}
const stadKleur = (c) => ["match", ["get", "stand"], "onder", c.af, "boven", c.op, "op", c.accent, c.locked];

// Steden op de kaart aan of uit (Samen en Koers wel, Mijn kaart en Guinness niet). Staan ze aan, dan verdwijnen
// de kroegen ver uitgezoomd: anders ligt elke stad als een vlek stippen onder haar eigen stip.
function stedenBijwerken() {
  if (!kaartKlaar || !map.getSource("steden")) return;
  map.getSource("steden").setData(stedenGeojson());
  const aan = stedenAan();
  for (const id of ["stad-stip", "stad-naam", "stad-tik"]) map.setLayoutProperty(id, "visibility", aan ? "visible" : "none");
  for (const id of ["kroeg-halo", "kroeg-schaduw", "kroeg-cirkel", "kroeg-tik"]) map.setLayerZoomRange(id, aan ? INBEELD_ZOOM : 0, 24);
}

// Naar een stad, vanaf de kaart of de stedenlijst op de Beurs: de stad wordt meteen de stad in beeld en de kaart
// vliegt naar haar midden; haar kroegen laden onderweg
function naarStad(naam) {
  const s = state.stadIndex.find((x) => x.gemeente === naam);
  if (s?.lon == null) return kiesStad(naam);
  if (naam !== stadNaam) {
    state.selected = null;
    state.tocht = null;
    wisselStad(naam);
    laadSteden([naam]);
  }
  map.flyTo({ center: [s.lon, s.lat], zoom: STAD.zoom, duration: 900 });
}

// Beurs: de steden van een land van goedkoop naar duur, met het verschil met de index van het land
function stedenHtml() {
  const landen = [...state.landIdx.keys()].sort((a, b) => (a === "NL" ? -1 : b === "NL" ? 1 : a.localeCompare(b)));
  const land = landen.includes(state.beursLand) ? state.beursLand : landVan(stadNaam);
  const L = state.landIdx.get(land);
  if (!L) return "";
  const steden = state.stadIndex.filter((s) => s.land === land);
  const tellen = steden.filter((s) => stadStand(s) !== "weinig").sort((a, b) => a.index_cent - b.index_cent || b.prijzen - a.prijzen);
  const weinig = steden.filter((s) => stadStand(s) === "weinig" && s.prijzen > 0).sort((a, b) => b.prijzen - a.prijzen || a.gemeente.localeCompare(b.gemeente));
  const rij = (s) => `<button type="button" class="sector${s.gemeente === stadNaam ? " hier" : ""}" data-naar-stad="${esc(s.gemeente)}" aria-label="${esc(s.gemeente)} op de kaart tonen">
      <div class="t"><b data-geen-teksten>${esc(s.gemeente)}</b><span class="price">${euro(s.index_cent)}</span></div>
      <div class="t small muted"><span>${s.prijzen} prijzen</span><span>${s.index_cent === L.nu ? "op de index" : deltaHtml(s.index_cent - L.nu) + " t.o.v. index"}</span></div></button>`;
  return `<h3>Steden${landen.length > 1 ? "" : ` <span class="muted">${esc(L.naam)}</span>`}</h3>
    ${landen.length > 1 ? `<div class="chips">${landen.map((l) => `<button class="chip" data-beurs-land="${l}" aria-pressed="${l === land}">${esc(LANDEN[l] ?? l)}</button>`).join("")}</div>` : ""}
    <div class="card" style="padding:4px 14px">
      <div class="sector landregel"><div class="t"><b>Pilsindex ${esc(L.naam)}</b><span>${L.nu != null ? `<span class="price">${euro(L.nu)}</span>` : `<span class="small muted">geen koers</span>`}</span></div>
        <div class="t small muted"><span>${L.nu != null ? `De middelste van ${L.n} ${L.n === 1 ? "stad" : "steden"} met minstens ${MIN_STAD_PRIJZEN} prijzen. Elke stad telt even zwaar.` : `Een stad telt mee vanaf ${MIN_STAD_PRIJZEN} prijzen.`}</span>
        <span>${L.delta != null ? deltaHtml(L.delta, { pct: L.pct }) : ""}</span></div></div>
      ${tellen.map(rij).join("")}
    </div>
    ${weinig.length ? `<div class="small muted">Nog te weinig prijzen: ${weinig.map((s) => `${esc(s.gemeente)} (${s.prijzen})`).join(", ")}</div>` : ""}
    ${L.alle?.prijzen ? `<div class="small muted">Alle ${L.alle.prijzen} kroegen met een prijs in ${esc(L.naam)} samen: ${euro(L.alle.index_cent)}</div>` : ""}`;
}

async function laadStad() {
  const [{ data }, { data: kaders }, { data: index }] = await Promise.all([
    sb.from("stad_voortgang").select("*").order("gemeente"),
    sb.from("stad_kaders").select("*"),
    sb.from("stad_index").select("*"),
  ]);
  state.steden = data ?? [];
  state.kaders = kaders ?? state.kaders;
  if (index) zetStadIndex(index);
  state.stad = state.steden.find((s) => s.gemeente === stadNaam) ?? null;
  // De bewaarde stad doet niet (meer) mee: terug naar de pilotstad
  if (!state.stad && data?.length && stadNaam !== STAD.naam) return kiesStad(STAD.naam);
  hud();
  lichtkrant();
  stadVolgen(true);
}

async function laadProfiel() {
  const uid = state.sessie?.user?.id;
  if (!uid) { state.profiel = null; return; }
  const [{ data }, { data: p }, { data: beheerder }] = await Promise.all([
    sb.from("ranglijst").select("*").eq("id", uid).maybeSingle(),
    sb.from("profielen").select("naam_vast").eq("id", uid).maybeSingle(),
    sb.rpc("ben_ik_beheerder"),
  ]);
  state.profiel = data ? { ...data, is_beheerder: beheerder === true, naam_vast: p?.naam_vast !== false } : null;
}

async function laadMijn() {
  if (!state.sessie) { state.mijn = new Map(); return; }
  const { data, error } = await sb.from("mijn_kroegen").select("*");
  if (error) { console.error(error); return; }
  state.mijn = new Map(data.map((r) => [r.kroeg_id, r]));
  kaartBijwerken({ tocht: false, ik: false, stijl: false });
  hud();
}

// Beursbord linksboven: de Pilsindex met het verschil met twaalf maanden terug, en hoeveel kroegen een prijs hebben.
// Op Mijn kaart: jouw index (mediaan van de kroegen waar je was) en hoeveel kroegen je hebt bezocht.
function hud() {
  const idx = state.koers.index;
  if (guinnessAan()) {
    const met = state.stadKroegen.filter((k) => soortIn(k.id));
    const pint = mediaan(met.map((k) => perPint(soortIn(k.id))).filter(Boolean));
    zetRing(state.stadKroegen.length ? Math.round((met.length / state.stadKroegen.length) * 100) : 0,
      `${met.length} ${met.length === 1 ? "kroeg schenkt" : "kroegen schenken"} Guinness`, "Guinness, pint", pint, null);
    return;
  }
  if (state.modus === "mijn") {
    const totaal = state.stadKroegen.length, mijn = state.stadKroegen.filter((k) => state.mijn.has(k.id));
    // De bekende prijs van elke kroeg waar je was, ook als hij nog op bevestiging wacht: je ziet je bijdrage meteen
    const eigen = mediaan(mijn.map((k) => prijsPer25(k)).filter(Boolean));
    zetRing(totaal ? Math.round((mijn.length / totaal) * 100) : 0, `${mijn.length} van ${totaal} kroegen bezocht`,
      "Jouw index", eigen, eigen && idx ? eigen - idx.nu : null);
    return;
  }
  // Ver uitgezoomd: de Pilsindex van het land in beeld (landIndex())
  const land = landelijk() ? state.landIdx.get(landInBeeld()) : null;
  if (land) {
    zetRing(land.kroegen ? Math.round((land.inKaart / land.kroegen) * 100) : 0, `${land.naam} in kaart`, "Pilsindex", land.nu, land.delta, land.pct);
    return;
  }
  const pct = state.stadKroegen.length ? Math.round((inKaart() / state.stadKroegen.length) * 100) : 0;
  zetRing(pct, `${stadNaam} in kaart`, "Pilsindex", idx?.nu, idx?.delta, idx?.pct);
}

function zetRing(pct, sub, label, koers, delta, deltaPct) {
  const C = 2 * Math.PI * 15;
  const ring = $("#hudRing");
  ring.style.strokeDasharray = C;
  ring.style.strokeDashoffset = C * (1 - pct / 100);
  $("#hudPct").textContent = pct + "%";
  $("#hudSub").textContent = sub;
  $("#hudLabel").textContent = label;
  $("#hudKoers").textContent = koers ? euro(koers) : "geen koers";
  $("#hudDelta").outerHTML = `<span id="hudDelta">${delta != null && delta !== 0 ? deltaHtml(delta, deltaPct != null ? { pct: deltaPct } : {}) : ""}</span>`;
}

function setModus(m) {
  state.modus = m;
  document.querySelectorAll("#modus button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.modus === m)));
  // De legenda (onder of boven de Pilsindex) hoort niet bij de Guinness-stand: daar zijn alle stippen groen
  $("#legenda").hidden = m !== "koers" || guinnessAan();
  // In de koersstand staat de lijst op Goedkoopst; terug naar Samen zet Goedkoopst weer op Alles
  if (m === "koers" && state.filter !== "goedkoop") { state.filter = "goedkoop"; if (state.tab === "kaart" && state.selected == null && !state.tocht && !bezigMetTypen()) draw(); }
  else if (m === "samen" && state.filter === "goedkoop") { state.filter = "alles"; if (state.tab === "kaart" && state.selected == null && !state.tocht && !bezigMetTypen()) draw(); }
  kaartBijwerken({ kroegen: false, tocht: false, ik: false });
  hud();
  if (m === "mijn" && !state.sessie) toast("Check in bij een kroeg en hij komt op jouw kaart");
}

let vernieuwTimer;
function vernieuw() {
  badgesGeladen = 0;
  clearTimeout(vernieuwTimer);
  vernieuwTimer = setTimeout(async () => {
    await Promise.all([laadSteden([...geladen, stadNaam], true), laadStad(), laadProfiel().then(laadBerichten), laadMijn()]);
    if (!bezigMetTypen()) draw();
  }, 400);
}

// ---------------------------------------------------------------------------
// Weergaven
// ---------------------------------------------------------------------------

const body = $("#body");

function draw() {
  let html = "";
  if (state.selected != null) html = state.form ? formView() : state.aanbodForm ? aanbodFormView() : state.tijdenForm ? tijdenFormView() : detailView();
  else if (state.pagina === "regels") html = regelsView();
  else if (state.pagina === "over") html = overView();
  else if (state.pagina === "bericht") html = berichtView();
  else if (state.pagina === "speler") html = spelerView();
  else if (state.pagina === "ontbreekt") html = ontbreektView();
  else if (state.pagina === "beheer") html = state.profiel?.is_beheerder ? beheerView() : ikView();
  else if (state.tocht) html = tochtView();
  else if (state.tab === "kaart") html = lijstView();
  else if (state.tab === "beurs") html = '<div class="empty">Laden…</div>';
  else if (state.tab === "rang") html = '<div class="empty">Laden…</div>';
  else if (state.tab === "ik") html = ikView();
  body.innerHTML = html;
  // De speld van Kroeg ontbreekt hoort bij die pagina, en bij Beheer (een voorstel bekijken)
  if (speld && state.pagina !== "ontbreekt" && state.pagina !== "beheer") { speld.remove(); speld = null; }
  if (state.selected == null && state.pagina === "bericht") laadGesprek(state.bericht);
  if (state.selected != null && !state.form && !state.aanbodForm && !state.tijdenForm) { laadTijdlijn(state.selected); laadKroegInfo(state.selected); laadKaartFotos(state.selected); laadGuinness(state.selected); laadSoortStem(state.selected); }
  else if (state.selected == null && !state.pagina && state.tab === "beurs") beursView();
  else if (state.selected == null && !state.pagina && state.tab === "rang") rangView();
  else if (state.selected == null && state.pagina === "beheer" && state.profiel?.is_beheerder) { laadBeheerMeldingen(); laadBeheerVoorstellen(); laadBeheerSteden(); }
  if (state.selected == null && !state.pagina && state.tab === "ik" && state.sessie) laadBadges();
  if (GOOGLE_CLIENT_ID && state.aanbieders.google && body.querySelector("#googleKnop")) laadGoogleKnop();
  tabStip();
}

// Een prijs die nog op bevestiging wacht (van een speler of van de menukaart) is blauw. Grijs is alleen
// een kroeg waar nog niemand de prijs van weet; elke andere kroeg is "in kaart" (inKaart()).
function kroegVersheid(k) {
  if (k.open_melding_id && !k.huidig_prijs_cent) return "wacht";
  return k.versheid;
}

// Hoeveel kroegen in kaart zijn: alle kroegen met een prijs in de app, bevestigd, van de menukaart of nog te bevestigen
const inKaart = (lijst = state.stadKroegen) => lijst.filter((k) => prijsPer25(k) != null).length;

function rowHtml(k) {
  const v = kroegVersheid(k);
  const d = state.pos ? Math.round(afstand(state.pos, [k.lon, k.lat])) : null;
  // Zoals in Aandelen: naam vet, daaronder de tickercode en de rest in grijs
  const sub = [codeVan(k.id), k.wijk, d != null ? meters(d) : null, v === "wacht" && !state.soort ? null : VERSHEID[v], state.mijn.has(k.id) ? "bezocht" : null].filter(Boolean).join(" · ");
  return `<li><button class="row" data-kroeg="${k.id}">
    <span class="dot ${v}"></span>
    <span class="row-main"><span class="row-title">${esc(k.naam)}</span><span class="row-sub">${esc(sub)}</span></span>
    ${state.soort ? "" : trapjeHtml(k.id)}${prijsKolom(k)}
  </button></li>`;
}

function prijsKolom(k) {
  if (state.soort) {
    const a = soortIn(k.id);
    return a?.prijs_cent ? `<span class="price">${euro(a.prijs_cent)}<small>${a.volume_cl === PINT ? "pint" : `${a.volume_cl} cl`}</small></span>` : `<span class="small muted">prijs?</span>`;
  }
  const t = toonPrijs(k);
  if (!t) return "";
  // Onder een bevestigde prijs: de stap van het afgelopen jaar, of sinds wanneer de prijs al gelijk is
  const c = !t.onbevestigd ? koersVan(k.id) : null;
  const onder = c?.recent
    ? `<small class="delta ${richting(c.delta)}">${KOERS_TAAL[richting(c.delta)]} ${bedrag(c.delta)} · ${maandKort(c.vastSinds)}</small>`
    : c && Date.now() - c.vastSinds > 365 * DAG ? `<small>vast sinds ${new Date(c.vastSinds).getFullYear()}</small>`
    : `<small>${vanMenukaart(k) ? "menukaart" : t.onbevestigd ? "nog niet bevestigd" : "per vaasje"}</small>`;
  return `<span class="price">${toonPrijsTekst(k)}${onder}</span>`;
}

const lijstFilters = () => [
  { id: "alles", naam: "Alles", f: () => true },
  { id: "open", naam: "Nu open", f: (k) => isNuOpen(k.openingstijden).open === true },
  { id: "goedkoop", naam: "Goedkoopst", f: (k) => prijsPer25(k) != null },
  { id: "slot", naam: "Nog geen prijs", f: (k) => prijsPer25(k) == null },
  // De klussen waarmee je punten verdient: een melding van een ander bevestigen of een oude prijs controleren
  { id: "controleren", naam: "Te controleren", f: (k) => (k.open_melding_id && !vanMenukaart(k)) || k.versheid === "old" },
  ...(state.sessie ? [{ id: "nieuw", naam: "Nog niet bezocht", f: (k) => !state.mijn.has(k.id) }] : []),
];

function lijstResultaatHtml() {
  const F = lijstFilters();
  const f = F.find((x) => x.id === state.filter) ?? F[0];
  const q = state.zoek.trim().toLowerCase();
  // Met een soort gekozen: "Goedkoopst" sorteert op de prijs van die soort; kroegen zonder prijs ervan achteraan
  const prijsVoor = (k) => state.soort ? (perPint(soortIn(k.id)) ?? Infinity) : prijsPer25(k);
  let rows = zichtbareKroegen(state.stadKroegen)
    .filter((k) => state.soort && state.filter === "goedkoop" ? true : f.f(k))
    .filter((k) => !state.wijk || k.wijk === state.wijk)
    .filter((k) => !q || [k.naam, k.wijk, k.adres].some((x) => (x ?? "").toLowerCase().includes(q)));
  if (state.filter === "goedkoop" || (guinnessAan() && !state.pos)) rows.sort((a, b) => prijsVoor(a) - prijsVoor(b));
  else if (state.pos) rows.sort((a, b) => afstand(state.pos, [a.lon, a.lat]) - afstand(state.pos, [b.lon, b.lat]));
  // Zonder locatie: eerst de kroegen met een prijs (de lijst is anders vooral "Nog geen prijs"), daarna op naam
  else rows.sort((a, b) => (prijsPer25(a) == null) - (prijsPer25(b) == null));
  const heeftTijden = state.filter === "open" && state.stadKroegen.some((k) => isNuOpen(k.openingstijden).open !== null);
  const leeg = state.stadKroegen.length === 0
    ? `<div class="empty">Nog geen kroegen geladen.<br><span class="small">Een beheerder importeert ze via het tabblad Ik.</span></div>`
    : state.soort ? `<div class="empty">Nog geen kroeg met Guinness gemeld.<br><span class="small">Weet je er een? Meld het bij de kroeg onder "Guinness".</span></div>`
    : state.filter === "open" && !q ? (heeftTijden
      ? `<div class="empty">Geen kroegen nu open gevonden.<br><span class="small">Alleen kroegen met bekende openingstijden staan in dit filter.</span></div>`
      : `<div class="empty">Nog geen openingstijden bekend in ${esc(stadNaam)}.<br><span class="small">Alleen voor steden met bekende openingstijden werkt dit filter.</span></div>`)
    : state.filter === "controleren" && !q ? `<div class="empty">Niets te controleren.<br><span class="small">Geen meldingen die wachten en geen prijzen van 90 dagen of ouder.</span></div>`
    : `<div class="empty">Niets gevonden.<br><span class="small">Probeer een andere zoekterm of een ander filter.</span></div>`;
  const hint = !state.pos && state.filter !== "goedkoop"
    ? `<p class="small muted hint">Kroegen met een prijs eerst, daarna op naam.</p>` : "";
  const meer = rows.length - state.limiet;
  // Onderaan, ook als de zoekterm niets vindt: een kroeg die er niet tussen staat
  const ontbreekt = state.soort || !kanBijdragen() || !state.stadKroegen.length ? ""
    : `<button class="row tocht-link ontbreekt-link" data-ontbreekt><span class="ic-sm">${ICON_PLUS}</span><span class="row-main"><span class="row-title">Kroeg ontbreekt?</span><span class="row-sub">Zet hem op de kaart</span></span><span class="muted">›</span></button>`;
  return `${hint}
    ${rows.length ? `<div class="small muted telling">${rows.length === 1 ? "1 kroeg" : `${rows.length} kroegen`}</div><ul class="list">${rows.slice(0, state.limiet).map(rowHtml).join("")}</ul>
      ${meer > 0 ? `<div class="btns"><button type="button" class="btn" data-meer>Toon er nog ${Math.min(40, meer)} van ${meer}</button></div>` : ""}` : leeg}
    ${ontbreekt}`;
}

function lijstView() {
  const F = lijstFilters();
  const f = F.find((x) => x.id === state.filter) ?? F[0];
  // Zit je in een kroeg, dan is dit de eerste stap: met je locatie staat hij bovenaan
  const bijJou = state.pos ? "" : `<button class="row tocht-link" data-locatie-lijst><span class="ic-sm">${ICON_LOCATIE}</span><span class="row-main"><span class="row-title">Kroegen bij jou</span><span class="row-sub">Zit je in een kroeg? Zet hem bovenaan</span></span><span class="muted">›</span></button>`;
  const filterKnop = `<button type="button" class="filterknop${f.id !== "alles" ? " actief" : ""}" data-filter-toggle aria-expanded="${state.filterOpen}" aria-label="Filters">${ICON_FILTER}</button>`;
  return `<div class="zoekrij"><input class="search" type="search" placeholder="Zoek een kroeg, wijk of straat" value="${esc(state.zoek)}" data-zoek>${filterKnop}</div>
    ${bijJou}
    <button class="row tocht-link" data-tocht-open><span class="ic-sm">${ICON_ROUTE}</span><span class="row-main"><span class="row-title">Plan een kroegentocht</span><span class="row-sub">Langs de goedkoopste kroegen of waar je nog niet was</span></span><span class="muted">›</span></button>
    ${state.wijk || state.filterOpen ? `<div class="chips">${state.wijk ? `<button class="chip" data-wis-wijk aria-pressed="true" aria-label="Filter ${esc(state.wijk)} wissen">${esc(state.wijk)} ✕</button>` : ""}${state.filterOpen ? F.map((x) => `<button class="chip" data-filter="${x.id}" aria-pressed="${x.id === f.id}">${x.naam}</button>`).join("") : ""}</div>` : ""}
    ${guinnessAan() ? `<p class="small guinness-uitleg">Guinness-stand: alleen kroegen met Guinness, goedkoopste pint eerst. <button type="button" class="linkbtn" data-guinness-uit>Terug naar pils</button></p>` : ""}
    <div id="lijstResultaat">${lijstResultaatHtml()}</div>
    ${voetRegel()}`;
}

// Vanuit Beurs een wijk aantikken: de lijst toont alleen die wijk en de kaart zoomt erop in
function kiesWijk(naam) {
  state.wijk = naam; state.filter = "alles"; state.limiet = 40;
  setTab("kaart");
  const ks = state.stadKroegen.filter((k) => k.wijk === naam);
  if (ks.length && kaartKlaar) {
    const b = ks.reduce((bb, k) => bb.extend([k.lon, k.lat]), new maplibregl.LngLatBounds([ks[0].lon, ks[0].lat], [ks[0].lon, ks[0].lat]));
    map.fitBounds(b, { padding: wide() ? { left: 440, top: 80, bottom: 40, right: 40 } : { top: 140, bottom: innerHeight * 0.5, left: 30, right: 30 }, maxZoom: 15.5, duration: 700 });
  }
}

function spelerKnop(id, naam, { vet = false, klein = false, inline = false } = {}) {
  const tekst = `<span data-geen-teksten>${esc(naam ?? "Onbekend")}</span>`;
  const inhoud = vet ? `<b>${tekst}</b>` : tekst;
  if (!id) return inhoud;
  const cls = `linkbtn spelerlink${klein ? " small" : ""}`;
  if (inline) {
    return `<span role="button" tabindex="0" class="${cls}" data-speler="${esc(id)}" data-speler-naam="${esc(naam ?? "")}">${inhoud}</span>`;
  }
  return `<button type="button" class="${cls}" data-speler="${esc(id)}" data-speler-naam="${esc(naam ?? "")}">${inhoud}</button>`;
}

function detailView() {
  const k = kroegById(state.selected);
  if (!k && state.kroegLaden === state.selected) return `<button class="back" data-back>‹ Terug</button><div class="empty">Laden…</div>`;
  if (!k) return `<button class="back" data-back>‹ Terug</button><div class="empty">Kroeg niet gevonden.</div>`;
  const v = kroegVersheid(k);
  const openNu = isNuOpen(k.openingstijden);
  const kanSnelKlopt = magControleren() && !guinnessAan() && !!k.huidig_prijs_cent && !k.open_melding_id && !state.mijnControles.has(k.id);
  const kloptPunten = (dagen(k.laatst_gecontroleerd) ?? 0) >= 90 ? 15 : 5;
  let actie = "";
  if (!kanBijdragen()) {
    // Alleen als anoniem meespelen in Supabase uit staat: een weg naar een account. Daarna kom je hier terug.
    actie = `<div class="btns"><button class="btn primary" data-doe-mee>${k.versheid === "locked" ? "Doe mee en geef de eerste prijs door" : "Doe mee en houd de prijs bij"}</button></div>
      <div class="small muted" style="margin-top:8px">Je begint meteen, zonder wachtwoord. Daarna kom je terug bij deze kroeg.</div>`;
  } else {
    // Inchecken en de prijs doorgeven zijn een handeling: je zit in de kroeg, je hebt je pils en je checkt in met de prijs
    const vandaag = isVandaag(state.mijn.get(k.id)?.laatst);
    const d = state.pos ? afstand(state.pos, [k.lon, k.lat]) : null;
    const uitleg = vandaag ? "Je bent hier vandaag ingecheckt."
      : d != null && d > INCHECK_M ? `Je bent ${meters(d)} hiervandaan; inchecken kan binnen ${INCHECK_M} m.`
      : guinnessAan() ? "Check in met de prijs van je Guinness." : "Check in met de prijs van je pils.";
    actie = `${k.open_melding_id && !vanMenukaart(k) && !guinnessAan() ? `<div class="card" id="openMelding"><div class="muted small">Melding laden…</div></div>` : ""}
      <div class="btns"><button class="btn primary" data-form="hier">${vandaag ? "Prijs doorgeven" : "Inchecken"}</button>${kanSnelKlopt ? `<button type="button" class="btn good" data-snel-klopt>Klopt nog (+${kloptPunten})</button>` : ""}</div>
      <div class="small muted" style="margin-top:8px">${uitleg}${vandaag ? "" : ` <button type="button" class="linkbtn" data-form="afstand">Niet in de kroeg?</button>`}</div>
      <div class="small" style="margin-top:8px"><button type="button" class="linkbtn" data-kaartfoto>Foto van de kaart toevoegen</button>
        <input type="file" id="kaartFotoInvoer" accept="image/*" hidden></div>`;
  }
  return `<div class="kroeg-detail"><div class="detail-top"><button class="back" data-back>‹ Terug</button><button type="button" class="mini detail-deel" data-deel aria-label="Deel deze kroeg">${ICON_DEEL}<span>Deel</span></button></div>
    <div class="koerskop">${codeHtml(k.id, true)}${guinnessAan() ? "" : `<span class="badge ${v}">${VERSHEID[v]}</span>`}</div>
    <h2>${esc(k.naam)}</h2>
    <div class="muted small">${esc([k.adres, k.wijk].filter(Boolean).join(" · "))}</div>
    ${openNu.tekst ? `<div class="open-status ${openNu.open ? "open" : "dicht"}"><span class="open-stip" aria-hidden="true"></span><span>${esc(openNu.tekst)}</span></div>` : ""}
    <div class="card">
      ${guinnessAan() ? guinnessPrijsHtml(k)
      : k.open_prijs_cent && vanMenukaart(k) ? `
        <div class="big-price">${euro(k.open_prijs_cent)}<span class="onbevestigd">?</span></div>
        <div class="muted">${glasTekst(k.open_merk, k.open_volume_cl, k.open_per25_cent)}</div>
        <div class="muted small">Van de menukaart</div>`
      : k.open_prijs_cent && inQuarantaine(k) ? `${k.huidig_prijs_cent ? `<div class="big-price">${euro(k.huidig_prijs_cent)}</div>
        <div class="muted">${glasTekst(k.huidig_merk, k.huidig_volume_cl, k.per25_cent)}</div>` : `<div class="big-price muted">€ ?</div>`}
        <div class="vorige"><span class="badge wacht">Afwijkende prijs wacht op controle</span>
          <div style="margin-top:6px"><b>${euro(k.open_prijs_cent)}</b> <span class="muted">${glasTekst(k.open_merk, k.open_volume_cl, k.open_per25_cent)}</span></div>
          <div class="muted small">Gemeld ${wanneer(k.open_op)}. Deze prijs wijkt flink af; hij telt pas als twee spelers hem bevestigen.</div></div>`
      : k.open_prijs_cent ? `${v === "wacht" ? "" : `<span class="badge wacht">Nieuwe prijs wacht op bevestiging</span>`}
        <div class="big-price"${v === "wacht" ? "" : ` style="margin-top:10px"`}>${euro(k.open_prijs_cent)}<span class="onbevestigd">?</span></div>
        <div class="muted">${glasTekst(k.open_merk, k.open_volume_cl, k.open_per25_cent)}</div>
        <div class="muted small">Gemeld ${wanneer(k.open_op)}, nog niet bevestigd</div>
        ${k.huidig_prijs_cent ? `<div class="vorige"><span class="muted small">Vorige bevestigde prijs</span>
          <div><b>${euro(k.huidig_prijs_cent)}</b> <span class="muted">${glasTekst(k.huidig_merk, k.huidig_volume_cl, k.per25_cent)}</span></div>
          <div class="muted small">Laatst gecontroleerd ${wanneer(k.laatst_gecontroleerd)}</div></div>` : ""}`
      : k.huidig_prijs_cent ? `<div class="koersregel" style="margin-top:0"><div class="big-price">${euro(k.huidig_prijs_cent)}</div>${koersDelta(k)}</div>
        <div class="muted">${glasTekst(k.huidig_merk, k.huidig_volume_cl, k.per25_cent)}</div>
        <div class="muted small">Laatst gecontroleerd ${wanneer(k.laatst_gecontroleerd)}</div>
        ${positieHtml(k)}`
      : `<div class="big-price muted">€ ?</div><div class="muted" style="margin-top:6px">Nog geen koers. Check in en geef als eerste de prijs van een vaasje door.</div>`}
      ${k.ontdekker ? `<div class="small" style="margin-top:8px">Ontdekt door ${spelerKnop(k.ontdekker_id, k.ontdekker, { vet: true })} ${wanneer(k.ontdekt_op)}</div>` : ""}
      ${actie}
    </div>
    ${twijfelBlok(k)}
    ${incheckHtml(k)}
    <div id="kaartfotos"></div>
    <div id="tijden"></div>
    ${aanbodBlok(k)}
    <h3>Koersverloop <span class="muted">${guinnessAan() ? "Guinness per pint" : "per vaasje"}</span></h3>
    <div id="spark"></div>
    <h3>Geschiedenis</h3>
    ${guinnessAan() ? `<ul class="timeline" id="guinnessGeschiedenis"><li class="check"><div class="t-meta">Laden…</div></li></ul>` : ""}
    <div id="stamgast"${guinnessAan() ? " hidden" : ""}></div>
    <div id="tijdlijn"${guinnessAan() ? " hidden" : ""}><div class="muted small">Laden…</div></div>
    <div id="sluiting"></div></div>`;
}

// ---------------------------------------------------------------------------
// Openingstijden en sluitingen (kroeg_info, meld_kroeg, beoordeel_kroegmelding). Geen punten.
// ---------------------------------------------------------------------------

const DAGEN = ["maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag", "zondag"];
const vandaagDag = () => DAGEN[(new Date().getDay() + 6) % 7];
const tijdenTekst = (lijst) => (lijst.length ? lijst.join(", ") : "Gesloten").replaceAll("00:00-24:00", "Hele dag").replaceAll("-", "–");
const naarMinuten = (t) => {
  const [u, m] = t.split(":").map(Number);
  return u * 60 + m;
};

// Geeft { open: true | false | null, tekst } terug uit openingstijden JSONB (houdt rekening met doorlopen na middernacht)
function isNuOpen(openingstijden, nu = new Date()) {
  if (!openingstijden || typeof openingstijden !== "object") return { open: null, tekst: "" };
  if (!DAGEN.some((d) => Array.isArray(openingstijden[d]))) return { open: null, tekst: "" };
  const dagIdx = (nu.getDay() + 6) % 7;
  const gisteren = DAGEN[(dagIdx + 6) % 7];
  const vandaag = DAGEN[dagIdx];
  const nuMin = nu.getHours() * 60 + nu.getMinutes();

  for (const blok of openingstijden[gisteren] ?? []) {
    const delen = String(blok).split("-");
    if (delen.length !== 2) continue;
    const start = naarMinuten(delen[0]), eind = naarMinuten(delen[1]);
    if (eind <= start && eind > 0 && nuMin < eind) {
      return { open: true, tekst: `Nu open · sluit om ${delen[1]}` };
    }
  }

  const vandaagLijst = Array.isArray(openingstijden[vandaag]) ? openingstijden[vandaag] : [];
  const intervals = vandaagLijst.map((blok) => {
    const delen = String(blok).split("-");
    if (delen.length !== 2) return null;
    return { startTekst: delen[0], eindTekst: delen[1], start: naarMinuten(delen[0]), eind: naarMinuten(delen[1]) };
  }).filter(Boolean).sort((a, b) => a.start - b.start);

  for (const iv of intervals) {
    if (iv.start === 0 && iv.eind === 1440) return { open: true, tekst: "Nu open · hele dag open" };
    if (iv.eind <= iv.start ? nuMin >= iv.start : nuMin >= iv.start && nuMin < iv.eind) {
      return { open: true, tekst: `Nu open · sluit om ${iv.eindTekst}` };
    }
  }

  const volgende = intervals.find((iv) => iv.start > nuMin);
  if (volgende) return { open: false, tekst: `Gesloten · opent om ${volgende.startTekst}` };
  if (vandaagLijst.length === 0) return { open: false, tekst: "Vandaag gesloten" };
  return { open: false, tekst: "Gesloten" };
}

async function laadKroegInfo(id) {
  const { data, error } = await sb.from("kroeg_info").select("*").eq("kroeg_id", id).maybeSingle();
  // Bestaat het overzicht nog niet (migratie nog niet uitgevoerd), dan blijft de app gewoon werken
  if (state.selected !== id || error) return;
  state.info = data;
  const t = $("#tijden"), sl = $("#sluiting");
  if (t) t.innerHTML = tijdenBlok(data);
  if (sl) sl.innerHTML = sluitingBlok(data);
}

// Knoppen bij een open melding: de melder kan intrekken, anderen met e-mailadres oordelen
function meldingKnoppen(m) {
  const uid = state.sessie?.user?.id;
  if (!state.sessie) return "";
  if (m.door_id === uid) return `<button class="mini" data-melding="${m.id}" data-oordeel-melding="klopt_niet">Intrekken</button>`;
  if (anoniem()) return "";
  return `<button class="mini" data-melding="${m.id}" data-oordeel-melding="klopt">Klopt</button><button class="mini" data-melding="${m.id}" data-oordeel-melding="klopt_niet">Klopt niet</button>`;
}

function tijdenBlok(info) {
  const tijden = info?.openingstijden;
  const melding = (info?.open_meldingen ?? []).find((m) => m.soort === "openingstijden");
  const vandaag = vandaagDag();
  const bron = !tijden ? "" : melding
    ? `Aangepast door ${spelerKnop(melding.door_id, melding.door ?? "Onbekend", { vet: true })} ${wanneer(melding.op)}${melding.klopt_niet ? " · 1 keer klopt niet" : ""}`
    : info.openingstijden_bron === "spelers" ? `Door spelers bijgewerkt ${wanneer(info.openingstijden_op)}` : "";
  return `<h3>Openingstijden</h3>
    ${tijden ? `<ul class="tijden">${DAGEN.map((d) => `<li class="${d === vandaag ? "vandaag" : ""}"><span>${d[0].toUpperCase() + d.slice(1)}</span><span>${tijdenTekst(tijden[d] ?? [])}</span></li>`).join("")}</ul>
      ${bron ? `<div class="small muted">${bron}</div>` : ""}
      ${melding ? `<div class="btns">${meldingKnoppen(melding)}</div>` : ""}`
    : `<div class="small muted">Nog geen openingstijden bekend.</div>`}
    ${melding ? "" : `<div class="btns"><button class="btn" data-tijdenform ${kanBijdragen() ? "" : "disabled"}>${tijden ? "Tijden kloppen niet" : "Tijden invullen"}</button></div>`}`;
}

// Klopt deze kroeg niet? Open meldingen bovenaan; daaronder een klein formulier voor een nieuwe melding.
const KROEGMELDING = {
  gesloten: { knop: "Definitief gesloten", wat: "meldt dat deze kroeg definitief gesloten is.", gevolg: "Na een bevestiging door een andere speler verdwijnt de kroeg van de kaart." },
  verkeerde_plek: { knop: "Staat op de verkeerde plek", wat: "meldt dat deze kroeg op de verkeerde plek op de kaart staat.", gevolg: "Na een bevestiging verplaatst een beheerder hem." },
  dubbel: { knop: "Staat er dubbel op", wat: "meldt dat deze kroeg dubbel op de kaart staat.", gevolg: "Na een bevestiging door een andere speler verdwijnt deze van de kaart. De andere blijft staan." },
};
function sluitingBlok(info) {
  const open = (info?.open_meldingen ?? []).filter((m) => KROEGMELDING[m.soort]);
  const kaarten = open.map((m) => `<div class="card">
      <div>${spelerKnop(m.door_id, m.door ?? "Iemand", { vet: true })} ${KROEGMELDING[m.soort].wat}</div>
      ${m.toelichting ? `<div class="toelichting">"${esc(m.toelichting)}"</div>` : ""}
      <div class="small muted">Gemeld ${wanneer(m.op)}${m.klopt_niet ? ", 1 keer klopt niet" : ""}. ${KROEGMELDING[m.soort].gevolg}</div>
      <div class="btns">${meldingKnoppen(m)}</div></div>`).join("");
  const vrij = Object.keys(KROEGMELDING).filter((soort) => !open.some((m) => m.soort === soort));
  const formulier = !kanBijdragen() || !vrij.length ? "" : `<details class="klopt-niet">
      <summary>Klopt deze kroeg niet?</summary>
      <form class="form" id="kroegmeldingForm">
        <div class="seg">${vrij.map((soort, i) => `<label class="keuze"><input type="radio" name="soort" value="${soort}" ${i ? "" : "checked"}> ${KROEGMELDING[soort].knop}</label>`).join("")}</div>
        <label for="kmToelichting">Toelichting (optioneel)</label>
        <input id="kmToelichting" name="toelichting" maxlength="280" placeholder="Bijvoorbeeld: zit aan de overkant, of: zelfde als Café De Fuik">
        <div class="btns"><button class="btn" type="submit">Melden</button></div>
        <p class="small muted">Geen punten. Een andere speler met e-mailadres bevestigt het. De prijs zelf pas je hierboven aan.</p>
      </form></details>`;
  return kaarten + formulier;
}

function tijdenFormView() {
  const k = kroegById(state.selected);
  if (!k) return "";
  const nu = state.info?.openingstijden ?? {};
  return `<button class="back" data-cancel>‹ Annuleer</button>
    <h2>Openingstijden</h2>
    <div class="muted small">${esc(k.naam)}</div>
    <form class="form" id="tijdenForm">
      ${DAGEN.map((d) => `<label for="t-${d}">${d[0].toUpperCase() + d.slice(1)}</label>
        <input id="t-${d}" name="${d}" value="${esc((nu[d] ?? []).join(", "))}" placeholder="Gesloten" inputmode="numeric" autocomplete="off">`).join("")}
      <p class="small muted">Schrijf tijden als 16:00-02:00. Twee keer open op een dag: 12:00-15:00, 17:00-01:00. Laat een dag leeg als de kroeg dan dicht is.</p>
      <div class="btns"><button class="btn primary" type="submit">Opslaan</button></div>
      <p class="small muted">Je wijziging geldt meteen. Andere spelers kunnen hem bevestigen of afkeuren. Dit levert geen punten op.</p>
    </form>`;
}

// "16.00 - 2.00, 17:00-01:00" wordt ["16:00-02:00", "17:00-01:00"]; null bij iets onleesbaars
function leesTijden(tekst) {
  const t = tekst.trim().toLowerCase();
  if (!t || t === "gesloten" || t === "dicht") return [];
  const uit = [];
  for (const deel of t.split(/[,;]|\ben\b/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*[-–]\s*(\d{1,2})(?:[:.](\d{2}))?$/.exec(deel);
    if (!m) return null;
    const [u1, m1, u2, m2] = [Number(m[1]), Number(m[2] ?? 0), Number(m[3]), Number(m[4] ?? 0)];
    if (u1 > 23 || u2 > 24 || m1 > 59 || m2 > 59 || (u2 === 24 && m2 > 0)) return null;
    const twee = (n) => String(n).padStart(2, "0");
    uit.push(`${twee(u1)}:${twee(m1)}-${twee(u2)}:${twee(m2)}`);
  }
  return uit.length <= 4 ? uit : null;
}

async function verstuurTijden(form) {
  const k = kroegById(state.selected);
  if (!k) return;
  const fd = new FormData(form);
  const tijden = {};
  for (const d of DAGEN) {
    const lijst = leesTijden(String(fd.get(d) ?? ""));
    if (!lijst) return toast(`Kan de tijden van ${d} niet lezen; schrijf bijvoorbeeld 16:00-02:00`);
    tijden[d] = lijst;
  }
  const knop = form.querySelector("button[type=submit]"); knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { error } = await sb.rpc("meld_kroeg", { p_kroeg_id: k.id, p_soort: "openingstijden", p_openingstijden: tijden });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  state.tijdenForm = null;
  toast("Openingstijden bijgewerkt, bedankt");
  vernieuw();
  draw();
  if (!wide() && state.selected != null) setDetent("half");
}

async function verstuurKroegmelding(form) {
  const k = kroegById(state.selected);
  if (!k) return;
  const fd = new FormData(form);
  const soort = String(fd.get("soort")), toelichting = String(fd.get("toelichting") ?? "").trim();
  if (toelichting && toelichting.length < 2) return toast("Maak de toelichting iets langer, of laat hem leeg");
  if (soort !== "verkeerde_plek" && !(await vraag(`${KROEGMELDING[soort].knop}: ${k.naam}? ${KROEGMELDING[soort].gevolg}`, "Melden"))) return;
  const knop = form.querySelector("button[type=submit]"); knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { error } = await sb.rpc("meld_kroeg", { p_kroeg_id: k.id, p_soort: soort, p_toelichting: toelichting || null });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  toast("Gemeld; een andere speler moet het bevestigen");
  draw();
}

async function beoordeelMelding(id, oordeel) {
  const { data, error } = await sb.rpc("beoordeel_kroegmelding", { p_melding_id: id, p_oordeel: oordeel });
  if (error) return toast(await leesFout(error));
  toast(data === "bevestigd" ? "Bevestigd, bedankt" : data === "weerlegd" ? "Weggehaald" : "Genoteerd; nog een keer klopt niet en het wordt teruggedraaid");
  // Een bevestigde sluiting of dubbele kroeg haalt de kroeg van de kaart
  if (data === "bevestigd" && (state.info?.open_meldingen ?? []).some((m) => m.id === id && (m.soort === "gesloten" || m.soort === "dubbel"))) {
    await laadSteden([...geladen], true);
    return sluitKroeg();
  }
  vernieuw();
  draw();
}

// Mijn kroegen: persoonlijk, los van de gezamenlijke mist. Inchecken zelf zit in de knop Inchecken van de kroeg.
function incheckHtml(k) {
  const m = state.mijn.get(k.id);
  if (!m) return "";
  return `<div class="card incheck bezocht">
    <span class="ic">${ICON_PIN}</span>
    <div><div class="t">Mijn kroegen</div><div>Je was hier ${keer(m.keer)}, ${isVandaag(m.laatst) ? "vandaag nog" : `laatst ${wanneer(m.laatst)}`}.</div></div>
  </div>`;
}

// Guinness bij een kroeg: het enige extra bier in de app. Geen punten, wel bevestigen ("klopt") of afkeuren ("klopt niet").
function aanbodBlok(k) {
  const a = aanbodVan(k.id).find((x) => x.soort === GUINNESS);
  const uid = state.sessie?.user?.id;
  // Is de prijs gestegen, dan klopte de oude destijds wel: "Nieuwe prijs" vervangt hem zonder "klopt niet"
  const nieuw = a?.prijs_cent && kanBijdragen() ? `<button class="mini" data-aanbodform="nieuw" data-glas="${a.volume_cl}">Nieuwe prijs</button>` : "";
  const knoppen = nieuw + (!a || !state.sessie ? ""
    : a.door_id === uid ? `<button class="mini" data-aanbod="${a.id}" data-oordeel-aanbod="klopt_niet">Intrekken</button>`
    : anoniem() ? ""
    : `<button class="mini" data-aanbod="${a.id}" data-oordeel-aanbod="klopt">Klopt</button><button class="mini" data-aanbod="${a.id}" data-oordeel-aanbod="klopt_niet">Klopt niet</button>`);
  return `<h3>Guinness</h3>
    ${a ? `<div class="aanbod">
      <div class="aanbod-main"><b>Guinness van de tap</b>${a.volume_cl ? ` <span class="muted">${a.volume_cl === PINT ? "pint" : `${a.volume_cl} cl`}</span>` : ""}
        <div class="small muted">${a.door_id ? spelerKnop(a.door_id, a.door ?? "Onbekend", { klein: true }) : "Van de menukaart"}, ${wanneer(a.gecontroleerd_op ?? a.op)}${a.klopt_niet ? " · 1 keer klopt niet" : ""}</div></div>
      ${a.prijs_cent ? `<span class="price">${euro(a.prijs_cent)}</span>` : `<span class="small muted">prijs?</span>`}
      <div class="aanbod-knoppen">${knoppen}</div>
    </div>
    ${a.prijs_cent ? "" : `<div class="btns"><button class="btn" data-aanbodform ${kanBijdragen() ? "" : "disabled"}>Prijs van een pint melden</button></div>`}
    ${guinnessAan() ? "" : `<ul class="timeline" id="guinnessGeschiedenis"></ul>`}`
    : `<div class="small muted">Nog niet bekend of ze hier Guinness tappen.</div>
    ${kanBijdragen() ? `<div class="btns"><button class="btn" data-aanbodform>Ze hebben hier Guinness</button></div>` : ""}`}`;
}

// In de Guinness-stand staat bovenaan de kroegkaart de prijs van een pint Guinness, niet de pils
function guinnessPrijsHtml(k) {
  const g = soortIn(k.id, GUINNESS), pint = perPint(g);
  if (!pint) return `<div class="big-price muted">€ ?</div><div class="muted" style="margin-top:6px">Nog geen prijs voor een pint Guinness.</div>`;
  return `<div class="big-price">${euro(pint)}</div>
    <div class="muted">Guinness van de tap · pint${g.volume_cl !== PINT ? ` (omgerekend van ${g.volume_cl} cl)` : ""}</div>
    <div class="muted small">Gemeld door ${spelerKnop(g.door_id, g.door ?? "onbekend", { klein: true })} ${wanneer(g.gecontroleerd_op ?? g.op)}</div>`;
}

// Geschiedenis van Guinness bij een kroeg: een nieuwe prijs vervangt de oude (status vervangen), dus elke rij in
// kroeg_aanbod is een stap. Onder het Guinness-blok, en in de Guinness-stand ook als koersverloop (per pint).
async function laadGuinness(id) {
  if (!aanbodVan(id).some((x) => x.soort === GUINNESS) && !guinnessAan()) return;
  const { data } = await sb.from("kroeg_aanbod").select("id,volume_cl,prijs_cent,op,status,door_id,door:profielen(naam)")
    .eq("kroeg_id", id).eq("soort", GUINNESS).order("op");
  if (state.selected !== id || state.form || state.aanbodForm || state.tijdenForm) return;
  const rijen = data ?? [];
  const metPrijs = rijen.filter((a) => a.prijs_cent && a.volume_cl && a.status !== "weg");
  const el = $("#guinnessGeschiedenis");
  if (el) {
    let vorig = null;
    const items = rijen.map((a) => {
      const wat = !a.prijs_cent ? "Gemeld: ze tappen Guinness"
        : vorig != null && vorig !== a.prijs_cent ? `Gewijzigd: ${euro(vorig)} → ${euro(a.prijs_cent)}` : `Gemeld: ${euro(a.prijs_cent)}`;
      if (a.prijs_cent && a.status !== "weg") vorig = a.prijs_cent;
      // Een vervangen prijs spreekt voor zich: de regel erboven toont de wijziging
      const status = a.status === "weg" ? " (afgekeurd)" : "";
      return `<li class="${a.status === "actief" ? "" : a.status === "weg" ? "weerlegd" : "vervangen"}"><div class="t-what">${wat}${status ? `<span>${status}</span>` : ""}</div>
        <div class="t-meta">${wanneer(a.op)} ${a.door_id ? `door ${spelerKnop(a.door_id, a.door?.naam ?? "onbekend")}` : "van de menukaart"}${a.volume_cl ? ` · ${a.volume_cl} cl` : ""}</div></li>`;
    });
    // Alleen tonen als er iets te volgen is: meer dan de ene melding die er al boven staat
    // In de Guinness-stand is dit de Geschiedenis; anders staat ze onder het Guinness-blok, alleen als er iets te volgen is
    el.innerHTML = guinnessAan() ? (items.reverse().join("") || `<li class="check"><div class="t-meta">Nog geen Guinness gemeld.</div></li>`)
      : rijen.length > 1 ? items.reverse().join("") : "";
  }
  if (guinnessAan() && $("#spark")) {
    if (!metPrijs.length) { $("#spark").innerHTML = `<div class="muted small">Nog geen Guinness-prijs.</div>`; return; }
    const pts = metPrijs.map((a) => ({ t: new Date(a.op).getTime(), v: Math.round((a.prijs_cent * PINT) / a.volume_cl) }));
    pts.push({ t: Date.now(), v: pts[pts.length - 1].v });
    $("#spark").innerHTML = grafiekSvg(pts, { id: "gg" });
  }
}

function aanbodFormView() {
  const k = kroegById(state.selected);
  if (!k) return "";
  const f = state.aanbodForm;
  const GLAS = [[PINT, "Pint", "50 cl"], [25, "Halve pint", "25 cl"], [0, "Ander glas", "zelf invullen"]];
  return `<button class="back" data-cancel>‹ Annuleer</button>
    <h2>Guinness</h2>
    <div class="muted small">${esc(k.naam)}</div>
    ${f.nieuw ? `<p class="small muted">Is de prijs gewijzigd? Jouw prijs vervangt de oude. Dat telt niet als "klopt niet" voor wie de oude prijs meldde.</p>` : ""}
    <form class="form" id="aanbodForm">
      <input type="hidden" name="soort" value="${GUINNESS}">
      <label>Glas</label>
      <div class="seg">${GLAS.map(([cl, naam, sub]) => `<button type="button" data-glas-guinness="${cl || "anders"}" aria-pressed="${(f.cl ?? 0) === cl}">${naam}<br><span class="small muted">${sub}</span></button>`).join("")}</div>
      <input name="cl" inputmode="numeric" placeholder="Inhoud in cl, bijvoorbeeld 57" style="margin-top:6px" value="${f.cl ? "" : esc(f.clTekst ?? "")}" ${f.cl ? "hidden" : ""}>
      <label>${f.nieuw ? "Nieuwe prijs in euro" : "Prijs in euro (optioneel)"}</label>
      <input name="prijs" inputmode="decimal" placeholder="6,50" ${f.nieuw ? "required" : ""}>
      ${state.profiel?.is_beheerder ? `<label>Datum van de prijs (beheerder)</label>
      <input name="datum" type="date" max="${vandaagDatum()}">
      <p class="small muted">Leeg laten betekent vandaag. Met een datum geef je de prijs door zonder in te checken.</p>` : ""}
      <div class="btns"><button class="btn primary" type="submit">Opslaan</button></div>
      ${f.nieuw ? "" : `<p class="small muted">Weet je de prijs niet, meld dan toch dat ze Guinness hebben: dan staat de kroeg in de Guinness-stand.</p>`}
    </form>`;
}

async function verstuurAanbod(form) {
  const k = kroegById(state.selected);
  if (!k) return;
  const fd = new FormData(form);
  const merk = String(fd.get("merk") ?? "").trim();
  const clTekst = state.aanbodForm?.cl ? String(state.aanbodForm.cl) : String(fd.get("cl") ?? "").trim();
  const prijsTekst = String(fd.get("prijs") ?? "").trim();
  const cl = clTekst ? Math.round(Number(clTekst.replace(",", "."))) : null;
  const prijs = prijsTekst ? Math.round(parseFloat(prijsTekst.replace(",", ".")) * 100) : null;
  if (merk && merk.length < 2) return toast("Vul een merk van minstens 2 tekens in, of laat het leeg");
  if (cl != null && (!Number.isFinite(cl) || cl < 15 || cl > 100)) return toast("Vul een glas tussen 15 en 100 cl in");
  if (prijs != null && (!Number.isFinite(prijs) || prijs < 50 || prijs > 2500)) return toast("Vul een prijs tussen €0,50 en €25 in");
  if (prijs != null && cl == null) return toast("Vul bij een prijs ook het glas in");
  const datum = state.profiel?.is_beheerder ? String(fd.get("datum") || "") || null : null;
  const knop = form.querySelector("button[type=submit]"); knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { error } = await sb.rpc("meld_aanbod", { p_kroeg_id: k.id, p_soort: String(fd.get("soort")), p_merk: merk || null, p_volume_cl: cl, p_prijs_cent: prijs, ...(datum ? { p_datum: datum } : {}) });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  state.aanbodForm = null;
  toast("Opgeslagen, bedankt");
  await laadAanbod();
  draw();
  if (!wide() && state.selected != null) setDetent("half");
}

async function beoordeelAanbod(id, oordeel) {
  const k = kroegById(state.selected);
  const { data, error } = await sb.rpc("beoordeel_aanbod", { p_aanbod_id: id, p_oordeel: oordeel });
  if (error) return toast(await leesFout(error));
  toast(data === "weg" ? "Weggehaald" : oordeel === "klopt" ? "Bedankt voor het controleren" : "Genoteerd; nog een keer klopt niet en het verdwijnt");
  if (oordeel === "klopt" && k) vierBevestigd(k);
  await laadAanbod();
  draw();
}

// Guinness van de geladen steden opnieuw ophalen (na een eigen melding of oordeel)
async function laadAanbod() {
  const { data, error } = await sb.from("aanbod_overzicht").select("*").in("gemeente", [...geladen]);
  if (error) return;
  // Voorlopig alleen Guinness; ander extra bier blijft in de database maar staat niet in de app
  state.aanbod = (data ?? []).filter((a) => a.soort === GUINNESS);
  indexeerAanbod();
  guinnessCache.clear();
  kaartBijwerken({ tocht: false, ik: false, stijl: false });
}

async function laadBiersoorten() {
  const { data } = await sb.from("biersoorten").select("*").order("volgorde");
  state.biersoorten = data ?? [];
}

async function laadTijdlijn(id) {
  const uid = state.sessie?.user?.id;
  let bijdragersQuery = sb.from("kroeg_bijdragers").select("gebruiker_id,naam,bijdragen,plek").eq("kroeg_id", id);
  bijdragersQuery = uid ? bijdragersQuery.or(`plek.eq.1,gebruiker_id.eq.${uid}`) : bijdragersQuery.eq("plek", 1);
  const [{ data, error }, { data: bijdragers, error: bijdragersFout }] = await Promise.all([
    sb.from("kroeg_tijdlijn").select("*").eq("kroeg_id", id).order("op", { ascending: false }).limit(60),
    bijdragersQuery,
  ]);
  // Intussen een formulier geopend: dan staat de tijdlijn niet in beeld
  if (state.selected !== id || !$("#tijdlijn")) return;
  if (error) { $("#tijdlijn").innerHTML = `<div class="muted small">Laden mislukt.</div>`; return; }
  const ikNaam = state.profiel?.naam;
  const dezeWeek = (data ?? []).some((g) => {
    const d = dagen(g.op);
    if (d == null || d >= 7 || g.status === "weerlegd") return false;
    return (uid && g.door_id === uid) || (ikNaam && (g.bevestigd_door ?? []).includes(ikNaam));
  });
  if (dezeWeek) {
    state.mijnControles.set(id, true);
    const snelKnop = body.querySelector("[data-snel-klopt]");
    if (snelKnop) {
      snelKnop.disabled = true;
      snelKnop.textContent = "Deze week al gecontroleerd";
    }
  }
  $("#stamgast").innerHTML = data.length && !bijdragersFout ? stamgastHtml(bijdragers ?? [], uid) : "";
  const open = data.find((g) => g.status === "wacht");
  const el = $("#openMelding");
  if (el && open) {
    const eigen = open.door_id === uid;
    // Ter plaatse (vandaag ingecheckt of binnen bereik) geef je de nieuwe prijs door met inchecken, anders van afstand
    const kr = kroegById(id);
    const dichtbij = isVandaag(state.mijn.get(id)?.laatst) || (!!kr && !!state.pos && afstand(state.pos, [kr.lon, kr.lat]) <= INCHECK_M);
    const al = state.profiel && [...open.bevestigd_door, ...open.weerlegd_door].includes(state.profiel.naam);
    el.innerHTML = `<div>${spelerKnop(open.door_id, open.door, { vet: true })} meldt ${euro(open.prijs_cent)} voor ${esc(open.merk)} ${open.volume_cl} cl</div>
      <div class="muted small">${wanneer(open.op)}${open.ter_plaatse ? " · ter plaatse" : ""}${open.uitschieter ? " · wijkt sterk af, twee bevestigingen nodig" : ""}</div>
      ${open.foto_pad ? `<button type="button" class="melding-foto" data-foto="${esc(fotoUrl(open.foto_pad))}" aria-label="Foto van de prijslijst vergroten"><img src="${esc(fotoUrl(open.foto_pad))}" alt="Foto van de prijslijst" loading="lazy"><span class="small muted">Foto van de prijslijst · tik om te vergroten</span></button>` : ""}
      ${eigen ? `<div class="small muted" style="margin-top:8px">Wacht op bevestiging door andere spelers.</div>
           <div class="small" style="margin-top:8px"><button type="button" class="linkbtn" data-form="${dichtbij ? "hier" : "afstand"}" data-soort="pils" data-anders>Klopt je melding niet? Pas hem aan</button></div>`
        : al ? `<div class="small muted" style="margin-top:8px">Je hebt deze melding al beoordeeld.</div>`
        : !magControleren() ? ""
        : `<div class="btns"><button class="btn good" data-oordeel="klopt" data-g="${open.id}">Klopt</button>
             <button class="btn bad" data-oordeel="klopt_niet" data-g="${open.id}">Klopt niet</button></div>
           <div class="small" style="margin-top:8px"><button type="button" class="linkbtn" data-form="${dichtbij ? "hier" : "afstand"}" data-soort="pils" data-anders>Is de prijs gewijzigd? Geef de nieuwe prijs door</button></div>`}`;
  }
  $("#tijdlijn").innerHTML = data.length ? `<ul class="timeline">${data.map(tijdlijnItem).join("")}</ul>` : `<div class="muted small">Nog niets gebeurd.</div>`;
  // In de Guinness-stand tekent laadGuinness() het koersverloop
  if (!guinnessAan()) $("#spark").innerHTML = spark(data);
}

// Stamgast: wie hier op de meeste dagen de prijs heeft bijgewerkt of bevestigd (zie view kroeg_stamgast).
// Per dag telt hoogstens een bijdrage, zodat een bezoek nooit genoeg is.
function stamgastHtml(bijdragers, uid) {
  const eerste = bijdragers.find((b) => b.plek === 1);
  const stam = eerste && eerste.bijdragen >= STAMGAST_MIN ? eerste : null;
  const mijn = uid ? bijdragers.find((b) => b.gebruiker_id === uid)?.bijdragen ?? 0 : 0;
  const bijdr = (n) => (TAAL === "en" ? (n === 1 ? "1 day" : `${n} days`) : n === 1 ? "1 dag" : `${n} dagen`);
  let sub = "";
  if (stam && stam.gebruiker_id === uid) sub = "Dit is jouw stamkroeg. Blijf de prijs bijhouden om dat zo te houden.";
  else if (stam && uid) sub = `Jij: ${bijdr(mijn)}. Nog <b>${bijdr(stam.bijdragen - mijn + 1)}</b> om stamgast te worden.`;
  else if (!stam && uid) sub = `Nog <b>${bijdr(Math.max(1, STAMGAST_MIN - mijn))}</b> en jouw naam staat hier.`;
  else if (!stam) sub = `Wie hier op minstens ${STAMGAST_MIN} dagen de prijs bijwerkt of bevestigt, wordt stamgast.`;
  return `<div class="card stamgast ${stam ? "" : "vrij"}">
    <span class="ic">${ICON_GLAS}</span>
    <div>${stam
      ? `<div class="t">Stamgast</div>${spelerKnop(stam.gebruiker_id, stam.naam, { vet: true })}<div class="t">Op ${stam.bijdragen} dagen bijgewerkt of bevestigd</div>`
      : `<div class="t">Stamgast</div><b>Nog niemand</b>`}</div>
    ${sub ? `<div class="sub">${sub}</div>` : ""}
  </div>`;
}

function tijdlijnItem(g) {
  if (g.bron === "menukaart") {
    const st = g.status === "wacht" ? " (nog door niemand bevestigd)" : g.status === "bevestigd" ? " (klopte nog)" : " (achterhaald)";
    return `<li class="menukaart"><div class="t-what">Menukaart: ${euro(g.prijs_cent)}${st}</div>
      <div class="t-meta">${datumTekst(g.op)} · ${esc(bronKort(g.bron_omschrijving))} · ${esc(g.merk)} ${g.volume_cl} cl</div></li>`;
  }
  const wat = g.soort === "eerst" ? `Eerst gemeld: ${euro(g.prijs_cent)}`
    : g.soort === "wijziging" ? `Gewijzigd: ${euro(g.vorige_prijs_cent)} → ${euro(g.prijs_cent)}`
    : `Gecontroleerd: klopt nog`;
  const status = g.status === "wacht" ? " (wacht op bevestiging)" : g.status === "weerlegd" ? " (weerlegd)" : "";
  const meta = [`${wanneer(g.op)} door ${spelerKnop(g.door_id, g.door ?? "onbekend")}`];
  if (g.soort !== "check") meta.push(`${esc(g.merk)} ${g.volume_cl} cl`);
  if (g.bevestigd_door.length) meta.push(`bevestigd door ${g.bevestigd_door.map(esc).join(", ")}`);
  if (g.weerlegd_door.length) meta.push(`weerlegd door ${g.weerlegd_door.map(esc).join(", ")}`);
  if (g.ter_plaatse) meta.push("ter plaatse");
  return `<li class="${g.soort === "check" ? "check" : g.status}"><div class="t-what">${wat}${status}</div>
    <div class="t-meta">${meta.join(" · ")}</div>
    ${g.foto_pad ? `<div class="t-meta"><button type="button" class="linkbtn" data-foto="${esc(fotoUrl(g.foto_pad))}">Foto van de prijslijst</button></div>` : ""}</li>`;
}

// Koersgrafiek: trapjes per prijs, met een vlak eronder en de Pilsindex als stippellijn.
// pts: [{ t, v }] oplopend in tijd; het laatste punt is nu.
function grafiekSvg(pts, { id = "g", lijn = null, kleur = "var(--accent)", tekst = "var(--fg)", as = "var(--muted)", lijnLabel = "index" } = {}) {
  const W = 320, H = 96, R = 56, nu = Date.now(), van = pts[0].t;
  const vals = pts.map((p) => p.v).concat(lijn ? lijn.map((p) => p.v) : []);
  const lo = Math.min(...vals) * 0.95, hi = Math.max(...vals) * 1.05;
  const X = (t) => 2 + ((Math.max(t, van) - van) / (nu - van || 1)) * (W - R);
  const Y = (v) => 6 + (H - 26) * (1 - (v - lo) / (hi - lo || 1));
  let d = `M${X(pts[0].t)},${Y(pts[0].v)}`;
  for (let i = 1; i < pts.length; i++) d += ` H${X(pts[i].t)} V${Y(pts[i].v)}`;
  d += ` H${X(nu)}`;
  const vlak = `${d} V${H - 20} H${X(pts[0].t)} Z`;
  const laatst = pts[pts.length - 1].v;
  const maand = (t) => new Date(t).toLocaleDateString(LOCALE, { month: "short", year: "2-digit" }).replace(".", "");
  const lijnPad = lijn?.length > 1 ? lijn.map((p, i) => `${i ? "L" : "M"}${X(p.t)},${Y(p.v)}`).join(" ") : "";
  return `<svg class="grafiek" viewBox="0 0 ${W} ${H}" role="img" aria-label="Koersverloop, nu ${euro(laatst)}">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${kleur}" stop-opacity=".38"/><stop offset="1" stop-color="${kleur}" stop-opacity="0"/></linearGradient></defs>
    <line x1="2" x2="${W - R}" y1="${H - 20}" y2="${H - 20}" stroke="${as}" stroke-opacity=".4"/>
    <path d="${vlak}" fill="url(#${id})"/>
    ${lijnPad ? `<path d="${lijnPad}" fill="none" stroke="${as}" stroke-width="1.2" stroke-dasharray="3 3"/>${lijnLabel ? `<text x="4" y="${Y(lijn[0].v) - 4}" font-size="9.5" fill="${as}">${lijnLabel}</text>` : ""}` : ""}
    <path d="${d}" fill="none" stroke="${kleur}" stroke-width="2.5" stroke-linejoin="round"/>
    <circle cx="${X(nu)}" cy="${Y(laatst)}" r="3.5" fill="${kleur}"/>
    <text x="${W - R + 8}" y="${Y(laatst) + 4}" font-size="12" font-weight="700" fill="${tekst}">${euro(laatst)}</text>
    <text x="2" y="${H - 6}" font-size="9.5" fill="${as}">${maand(van)}</text>
    <text x="${W - R}" y="${H - 6}" font-size="9.5" fill="${as}" text-anchor="end">nu</text>
  </svg>`;
}

function spark(events) {
  // Prijzen veranderen zelden; laat daarom de hele bekende geschiedenis zien (minstens een jaar, hooguit vijf)
  const oudste = events.length ? new Date(events[events.length - 1].op).getTime() : Date.now();
  const van = Math.max(Date.now() - 5 * 365 * DAG, Math.min(Date.now() - 365 * DAG, oudste));
  // Bevestigde prijzen, plus prijzen van menukaarten: die laten zien wat het op die datum kostte
  const alle = events.filter((g) => (g.status === "bevestigd" || g.bron === "menukaart") && g.soort !== "check")
    .map((g) => ({ t: new Date(g.op).getTime(), v: (g.prijs_cent * 25) / g.volume_cl })).reverse();
  const binnen = alle.filter((p) => p.t > van);
  const voor = alle.filter((p) => p.t <= van).pop();
  const pts = [...(voor ? [{ t: van, v: voor.v }] : []), ...binnen];
  if (!pts.length) return `<div class="muted small">Nog geen koers.</div>`;
  pts.push({ t: Date.now(), v: pts[pts.length - 1].v });
  const lijn = (state.koers.index?.reeks ?? []).filter((p) => p.t >= pts[0].t);
  return grafiekSvg(pts, { id: "gk", lijn, lijnLabel: `index ${state.koers.index ? euro(state.koers.index.nu) : ""}` });
}

// Waar staat deze kroeg in de stad en in de wijk? Verschil met de Pilsindex, wijkmediaan, plek en jaarbereik.
function positieHtml(k) {
  const c = koersVan(k.id), idx = state.koers.index;
  if (!c || !idx) return "";
  const alle = [...state.koers.punten.keys()].map((id) => koersVan(id).nu);
  const lo = Math.min(...alle), hi = Math.max(...alle);
  const pos = (v) => (hi > lo ? ((v - lo) / (hi - lo)) * 100 : 50);
  const verschil = c.nu - idx.nu;
  const plek = alle.filter((v) => v < c.nu).length + 1;
  const tekst = verschil === 0 ? "Precies op de Pilsindex" : `${euro(Math.abs(verschil))} ${verschil < 0 ? "onder" : "boven"} de Pilsindex`;
  let wijkTekst = "";
  if (k.wijk) {
    const wijkPrijzen = state.stadKroegen.filter((x) => x.wijk === k.wijk).map((x) => koersVan(x.id)?.nu).filter((v) => v != null);
    if (wijkPrijzen.length >= 3) {
      const wm = mediaan(wijkPrijzen);
      const wDiff = c.nu - wm;
      wijkTekst = wDiff === 0
        ? `Precies op het gemiddelde van ${esc(k.wijk)}`
        : `${euro(Math.abs(wDiff))} ${wDiff < 0 ? "onder" : "boven"} gemiddelde ${esc(k.wijk)}`;
    }
  }
  return `<div class="positie">
    <div class="t"><b>${tekst}</b><span class="muted">${plek === 1 ? "goedkoopste" : `${plek}e goedkoopste`} van ${alle.length}</span></div>
    ${wijkTekst ? `<div class="small muted wijk-vergelijk">${wijkTekst}</div>` : ""}
    ${hi > lo ? `<div class="schaal" role="img" aria-label="${euro(c.nu)} op een schaal van ${euro(lo)} tot ${euro(hi)}, index ${euro(idx.nu)}">
      <span class="idx" style="left:${pos(idx.nu)}%"></span><span class="hier" style="left:${pos(c.nu)}%"></span></div>
    <div class="schaal-as"><span>${euro(lo)}</span><span>index ${euro(idx.nu)}</span><span>${euro(hi)}</span></div>` : ""}
    <div class="kv"><div>Vast sinds<b>${maandJaar(c.vastSinds)}</b></div><div>Vorige prijs<b>${c.vorig != null ? euro(c.vorig) : "onbekend"}</b></div>
      <div>Per jaar<b>${c.perJaar == null ? "te kort" : c.perJaar === 0 ? "gelijk" : `${c.perJaar > 0 ? "+" : "−"}${procent(c.perJaar)}`}</b></div></div>
  </div>`;
}

// Naast de grote prijs: de stap van het afgelopen jaar, of hoe lang de prijs al gelijk is
function koersDelta(k) {
  const c = koersVan(k.id);
  if (!c) return "";
  if (c.recent) return `<div style="text-align:right">${deltaHtml(c.delta, { pil: true })}
    <div class="small muted" style="margin-top:4px">${c.delta > 0 ? "+" : "−"}${procent(c.pct)} in ${maandJaar(c.vastSinds)}</div></div>`;
  const maanden = Math.floor((Date.now() - c.vastSinds) / (30.4 * DAG));
  return maanden >= 2 ? `<div style="text-align:right"><span class="delta pil gelijk">→ vast</span>
    <div class="small muted" style="margin-top:4px">al ${maanden >= 24 ? `${Math.floor(maanden / 12)} jaar` : `${maanden} maanden`}</div></div>` : "";
}

// De prijs die er nu staat: een openstaande melding of menukaartprijs gaat voor de bevestigde prijs
function bekendePrijs(k) {
  if (k.open_prijs_cent) return { merk: k.open_merk, cl: k.open_volume_cl, prijs: k.open_prijs_cent, per25: k.open_per25_cent, soort: vanMenukaart(k) ? "menukaart" : "melding" };
  if (k.huidig_prijs_cent) return { merk: k.huidig_merk, cl: k.huidig_volume_cl, prijs: k.huidig_prijs_cent, per25: k.per25_cent, soort: "huidig" };
  return null;
}
// Kan de speler met een tik zeggen dat de bekende prijs klopt? Van afstand alleen met een account, en nooit voor de menukaart.
const snelKlopt = (b, hier) => !!b && (hier || (b.soort !== "menukaart" && magControleren()));

// De glazen om uit te kiezen: bij pils de gewone glazen, bij Guinness de pint en de halve pint
const glazenVoor = (soort) => soort === GUINNESS ? [{ naam: "Pint", cl: PINT }, { naam: "Halve pint", cl: 25 }] : GLAZEN;

// Het begin van het prijsformulier voor pils of Guinness; het glas begint bij wat er al bekend is
function prijsFormulier(k, hier, soort) {
  const cl = soort === GUINNESS ? (soortIn(k.id, GUINNESS)?.volume_cl ?? PINT) : (k.huidig_volume_cl ?? k.open_volume_cl ?? VAASJE);
  return { hier, soort, anders: false, merk: k.huidig_merk ?? k.open_merk ?? "Heineken", cl, clAnders: !glazenVoor(soort).some((g) => g.cl === cl), prijs: "" };
}

// Wie een speciaalbiertje drinkt, kan toch de prijs van een vaasje doorgeven: dat zeggen we in het formulier, op het
// welkomstscherm (app/index.html) en in de spelregels
const geenVaasjeTip = `<p class="tip"><b>Je hoeft zelf geen pils te bestellen.</b> Kijk op de drankkaart of vraag aan de bar wat een vaasje kost.</p>`;

function formView() {
  const k = kroegById(state.selected);
  if (!k) return "";
  const f = state.form;
  const guinness = f.soort === GUINNESS;
  const b = guinness ? null : bekendePrijs(k);
  const a = guinness ? soortIn(k.id, GUINNESS) : null;
  const vandaag = isVandaag(state.mijn.get(k.id)?.laatst);
  const titel = f.hier ? (vandaag ? "Prijs doorgeven" : "Inchecken") : "Prijs doorgeven";
  const zonder = f.hier && !vandaag ? `<p class="small"><button type="button" class="linkbtn" data-incheck="zonder">Inchecken zonder prijs</button></p>` : "";
  const locatieTekst = f.hier ? `<p class="small muted">We kijken of je binnen ${INCHECK_M} m van de kroeg bent en bewaren alleen die afstand.${guinness ? "" : " Ter plaatse tellen je punten 1,5 keer."}</p>` : "";
  const keuze = `<div class="seg" role="group" aria-label="Welk bier?" style="margin:12px 0 4px">${[["pils", "Pils"], [GUINNESS, "Guinness"]].map(([s, n]) => `<button type="button" data-soort-form="${s}" aria-pressed="${f.soort === s}">${n}</button>`).join("")}</div>`;
  // Met een tik "klopt" zeggen kan als er al een prijs bekend is. Bij Guinness nooit op je eigen melding.
  const snel = guinness ? !!a?.prijs_cent && (f.hier || (a.door_id !== state.sessie?.user?.id && magControleren())) : snelKlopt(b, f.hier);
  if (snel && !f.anders) {
    return `<button class="back" data-cancel>‹ Annuleer</button>
    <h2>${titel}</h2>
    <div class="muted small">${esc(k.naam)}</div>
    ${keuze}
    <p>${f.hier ? (guinness ? "Wat kost je Guinness hier?" : "Wat kost een pils hier?") : "Klopt deze prijs nog?"}</p>
    ${guinness ? "" : geenVaasjeTip}
    <form class="form" id="prijsForm">
      <div class="big-price">${euro(guinness ? a.prijs_cent : b.prijs)}</div>
      <div class="muted">${guinness ? `Guinness · ${a.volume_cl === PINT ? "pint" : `${a.volume_cl} cl`}` : glasTekst(b.merk, b.cl, b.per25)}</div>
      <div class="btns"><button type="button" class="btn primary" data-incheck="klopt">Klopt</button>
        <button type="button" class="btn" data-andere-prijs>Andere prijs</button></div>
      ${zonder}
      ${locatieTekst}
    </form>`;
  }
  if (guinness) {
    return `<button class="back" data-cancel>‹ Annuleer</button>
    <h2>${titel}</h2>
    <div class="muted small">${esc(k.naam)}</div>
    ${keuze}
    <form class="form" id="prijsForm">
      <label>Wat kost je Guinness? In euro</label>
      <input name="prijs" inputmode="decimal" placeholder="6,50" required value="${esc(f.prijs ?? "")}">
      <label>Glas</label>
      <div class="seg">${glazenVoor(GUINNESS).map((g) => `<button type="button" data-cl="${g.cl}" aria-pressed="${!f.clAnders && g.cl === f.cl}">${g.naam}<br><span class="small muted">${g.cl} cl</span></button>`).join("")}
        <button type="button" data-cl="anders" aria-pressed="${!!f.clAnders}">Ander glas<br><span class="small muted">zelf invullen</span></button></div>
      <input name="clAnders" type="number" min="15" max="100" inputmode="numeric" placeholder="Inhoud in cl, bijvoorbeeld 57" style="margin-top:6px" ${f.clAnders ? "" : "hidden"} value="${f.clAnders ? esc(f.cl) : ""}">
      ${state.profiel?.is_beheerder ? `<label>Datum van de prijs (beheerder)</label>
      <input name="datum" type="date" max="${vandaagDatum()}">
      <p class="small muted">Leeg laten betekent vandaag. Met een datum geef je de prijs door zonder in te checken.</p>` : ""}
      <div class="btns"><button class="btn primary" type="submit" id="verstuur">${f.hier && !vandaag ? "Inchecken" : "Versturen"}</button></div>
      ${zonder}
      ${locatieTekst}
    </form>`;
  }
  return `<button class="back" data-cancel>‹ Annuleer</button>
    <h2>${titel}</h2>
    <div class="muted small">${esc(k.naam)}</div>
    ${keuze}
    ${geenVaasjeTip}
    <form class="form" id="prijsForm">
      <label>Wat kost een pils hier? In euro</label>
      <input name="prijs" inputmode="decimal" placeholder="3,50" required value="${esc(f.prijs ?? "")}">
      <p class="small muted" id="prijsVoorbeeld" aria-live="polite">Vul de prijs in. Je ziet meteen wat dat per vaasje is.</p>
      <label>Glas</label>
      <div class="seg">${GLAZEN.map((g) => `<button type="button" data-cl="${g.cl}" aria-pressed="${!f.clAnders && g.cl === f.cl}">${g.naam}<br><span class="small muted">${g.cl} cl</span></button>`).join("")}
        <button type="button" data-cl="anders" aria-pressed="${!!f.clAnders}">Ander glas<br><span class="small muted">zelf invullen</span></button></div>
      <input name="clAnders" type="number" min="15" max="100" inputmode="numeric" placeholder="Inhoud in cl, bijvoorbeeld 28" style="margin-top:6px" ${f.clAnders ? "" : "hidden"} value="${f.clAnders ? esc(f.cl) : ""}">
      <p class="small muted">Geen vaasje? Kies het kleinste glas, we rekenen om naar een vaasje.</p>
      <label>Merk pils</label>
      <select name="merk">${MERKEN.map((m) => `<option ${m === f.merk ? "selected" : ""}>${m}</option>`).join("")}<option value="_anders" ${MERKEN.includes(f.merk) ? "" : "selected"}>Anders…</option></select>
      <input name="merkAnders" placeholder="Ander merk" style="margin-top:6px;${MERKEN.includes(f.merk) ? "display:none" : ""}" value="${MERKEN.includes(f.merk) ? "" : esc(f.merk)}">
      ${state.profiel?.is_beheerder ? `<label>Datum van de prijs (beheerder)</label>
      <input name="datum" type="date" max="${vandaagDatum()}" value="${esc(f.datum ?? "")}">
      <p class="small muted">Leeg laten betekent vandaag. Met een datum geef je de prijs door zonder in te checken.</p>` : ""}
      <label>Foto van de prijslijst (optioneel, +5)</label>
      <label class="btn fotoknop"><input name="foto" type="file" accept="image/*" capture="environment"><span id="fotoNaam">Foto maken of kiezen</span></label>
      <img class="foto-voorbeeld" id="fotoVoorbeeld" alt="Voorbeeld van je foto" hidden>
      <div class="btns"><button class="btn primary" type="submit" id="verstuur">${f.hier && !vandaag ? "Inchecken" : "Versturen"}</button></div>
      ${zonder}
      ${locatieTekst}
      <p class="small muted">Je krijgt de punten meteen. Wordt je melding weerlegd, dan gaan ze er weer af.</p>
    </form>`;
}

// Het gekozen glas in cl; bij "Ander glas" wat de speler invult (15 tot 100 cl, net als de database)
function gekozenCl() {
  if (!state.form) return null;
  if (!state.form.clAnders) return state.form.cl;
  const n = Math.round(Number(body.querySelector("[name=clAnders]")?.value));
  return n >= 15 && n <= 100 ? n : null;
}

// Onder de prijs: wat het per vaasje is, naast de Pilsindex, en of het een uitschieter wordt
function prijsVoorbeeld() {
  const el = $("#prijsVoorbeeld"), form = $("#prijsForm");
  if (!el || !form) return;
  const prijs = Math.round(parseFloat(String(new FormData(form).get("prijs") ?? "").replace(",", ".")) * 100);
  const cl = gekozenCl();
  if (!Number.isFinite(prijs) || prijs <= 0 || !cl) {
    el.className = "small muted";
    el.textContent = cl ? "Vul de prijs in. Je ziet meteen wat dat per vaasje is." : "Vul de inhoud van het glas in, tussen 15 en 100 cl.";
    return;
  }
  const per25 = Math.round((prijs * 25) / cl), idx = state.koers.index;
  // Zelfde regels als de database (private.is_uitschieter): meer dan 40% van de mediaan van de stad (bevestigde en
  // menukaartprijzen, vanaf 3), of meer dan 25% duurder of 10% goedkoper dan de vorige prijs van de kroeg
  const k = kroegById(state.selected);
  const vorig = k?.per25_cent ?? (k && vanMenukaart(k) ? k.open_per25_cent : null);
  const vanStad = idx?.nu && idx.n >= 3 && Math.abs(per25 - idx.nu) > idx.nu * 0.4;
  const vanVorig = vorig && (per25 > vorig * 1.25 || per25 < vorig * 0.9);
  el.className = vanStad || vanVorig ? "small waarschuwing" : "small muted";
  // Elke zin in een eigen span, zodat de vertaling (app/en.js) hem per zin vindt
  const zinnen = [cl === VAASJE ? `${euro(prijs)} voor een vaasje.` : `${euro(prijs)} voor ${cl} cl is ${euro(per25)} per vaasje.`];
  if (idx?.nu) zinnen.push(`De Pilsindex is ${euro(idx.nu)}.`);
  if (vanStad || vanVorig) zinnen.push(`Dit wijkt flink af van ${vanVorig ? "de vorige prijs" : "de stad"}: twee andere spelers moeten het bevestigen en je punten krijg je daarna.`, "Heb je een foto van de kaart? Die helpt hen.");
  el.innerHTML = zinnen.map((z) => `<span>${esc(z)}</span>`).join(" ");
}

// Een foto van de telefoon is vaak 4 tot 12 MB. Verklein hem naar hoogstens 1600 px als JPEG: sneller en zuiniger.
// HEIC (de standaard van veel telefoons) laat Chrome op Android niet zien. Kan de browser het niet zelf lezen, dan
// zetten we het om naar JPEG met heic2any (MIT, 1,3 MB, vastgepind met een controlesom). Alleen dan wordt het geladen.
const HEIC2ANY = { url: "https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js", sri: "sha384-OTofQ0MEeiSgh62havBcemCIK0gqj809wX6UA0uPISNMRnR6NZyCdGzX3SbLrgwL" };
let heicLader = null;
function laadHeic2any() {
  heicLader ??= new Promise((resolve, reject) => {
    if (window.heic2any) return resolve(window.heic2any);
    const el = document.createElement("script");
    el.src = HEIC2ANY.url; el.integrity = HEIC2ANY.sri; el.crossOrigin = "anonymous";
    el.onload = () => (window.heic2any ? resolve(window.heic2any) : reject(new Error("heic2any ontbreekt")));
    el.onerror = () => { heicLader = null; reject(new Error("heic2any laden mislukt")); };
    document.head.append(el);
  });
  return heicLader;
}
const isHeic = (f) => /heic|heif/i.test(f?.type ?? "") || /\.(heic|heif)$/i.test(f?.name ?? "");

// Verklein een foto naar hoogstens 1600 px als JPEG. Een HEIC-foto wordt altijd JPEG, zodat iedereen hem kan zien.
// Altijd opnieuw coderen, ook als dat niet kleiner wordt: zo gaan de EXIF-gegevens (zoals de plek van de foto)
// nooit mee naar de openbare opslag.
async function verkleinFoto(file) {
  if (!file?.type?.startsWith("image/") && !isHeic(file)) return file;
  let bron = file;
  if (isHeic(file)) {
    const leesbaar = await createImageBitmap(file).then((b) => (b.close?.(), true), () => false);
    if (!leesbaar) {
      try {
        const uit = await (await laadHeic2any())({ blob: file, toType: "image/jpeg", quality: 0.85 });
        bron = new File([Array.isArray(uit) ? uit[0] : uit], "prijslijst.jpg", { type: "image/jpeg" });
      } catch {
        throw new Error("Deze HEIC-foto kan niet worden omgezet. Kies een JPEG-foto of zet je camera op JPEG.");
      }
    }
  }
  try {
    const bmp = await createImageBitmap(bron);
    const schaal = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * schaal));
    c.height = Math.max(1, Math.round(bmp.height * schaal));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.82));
    return blob ? new File([blob], "prijslijst.jpg", { type: "image/jpeg" }) : bron;
  } catch {
    return bron;
  }
}

// Guinness-koers: de prijzen van een pint per kroeg uit kroeg_aanbod. Een nieuwe prijs vervangt de oude (status
// vervangen), dus de oude rijen zijn de geschiedenis. Omgerekend naar een pint van 50 cl.
const guinnessCache = new Map(), guinnessBezig = new Map();
async function guinnessKoers(stad = stadNaam) {
  if (guinnessCache.has(stad)) return guinnessCache.get(stad);
  if (guinnessBezig.has(stad)) return guinnessBezig.get(stad);
  const belofte = (async () => {
    const { data, error } = await sb.from("kroeg_aanbod").select("kroeg_id,volume_cl,prijs_cent,op,kroegen!inner(gemeente)")
      .eq("soort", GUINNESS).in("status", ["actief", "vervangen"]).not("prijs_cent", "is", null).eq("kroegen.gemeente", stad);
    const punten = new Map();
    for (const a of data ?? []) {
      if (!state.kroegMap.has(a.kroeg_id) || !a.volume_cl) continue;
      const lijst = punten.get(a.kroeg_id) ?? [];
      lijst.push({ t: new Date(a.op).getTime(), v: Math.round((a.prijs_cent * PINT) / a.volume_cl) });
      punten.set(a.kroeg_id, lijst);
    }
    for (const p of punten.values()) p.sort((a, b) => a.t - b.t);
    if (!error) guinnessCache.set(stad, punten);
    return punten;
  })().finally(() => { guinnessBezig.delete(stad); });
  guinnessBezig.set(stad, belofte);
  return belofte;
}

async function beursView() {
  // In de Guinness-stand gaat de hele Beurs over Guinness: index, prijsbewegingen, in kaart, buurten en meldingen
  const guinness = guinnessAan();
  // Laatste meldingen: van de stad in beeld, of van alle steden (state.meldingenAlle)
  const voorStad = (q, kolom) => state.meldingenAlle ? q : q.eq(kolom, stadNaam);
  const [{ data: wijken }, { data: recent }, gPunten] = await Promise.all([
    sb.from("wijk_voortgang").select("*").eq("gemeente", stadNaam).order("naam"),
    guinness
      ? voorStad(sb.from("kroeg_aanbod").select("id,kroeg_id,volume_cl,prijs_cent,op,status,door_id,door:profielen(naam),kroegen!inner(naam,gemeente)")
        .eq("soort", GUINNESS).not("door_id", "is", null), "kroegen.gemeente").order("op", { ascending: false }).limit(15)
      : voorStad(sb.from("kroeg_tijdlijn").select("id,kroeg_id,kroeg,gemeente,soort,status,door,door_id,op,prijs_cent,vorige_prijs_cent,volume_cl").eq("bron", "speler"), "gemeente").order("op", { ascending: false }).limit(15),
    guinness ? guinnessKoers() : null,
  ]);
  if (state.tab !== "beurs" || state.selected != null || state.pagina) return;
  const punten = gPunten ?? state.koers.punten;
  const s = state.stad ?? { vers: 0, oud: 0, bijdragen_week: 0, spelers_week: 0 };
  // Dezelfde telling als op de kaart en in de lichtkrant: elke kroeg met een prijs (in de Guinness-stand: met een Guinness-prijs)
  const metPrijsIn = (lijst) => guinness ? lijst.filter((k) => punten.has(k.id)).length : inKaart(lijst);
  const totaal = state.stadKroegen.length, metPrijs = metPrijsIn(state.stadKroegen);
  const pct = totaal ? Math.round((metPrijs / totaal) * 100) : 0;
  const MS = [25, 50, 75, 100], next = MS.find((m) => m > pct), nodig = next ? Math.ceil((next / 100) * totaal) - metPrijs : 0;
  const C = 2 * Math.PI * 42;
  const versPct = metPrijs ? Math.round((s.vers / metPrijs) * 100) : 0;
  const idx = guinness ? indexVan(punten) : state.koers.index;

  // Bierprijzen dalen bijna nooit en stijgen hooguit een keer per jaar. Daarom geen stijgers en dalers,
  // maar wie dit jaar verhoogde en wie het langst prijsvast is. Goedkoper worden is zeldzaam en krijgt een eigen plek.
  const jaar = bewegers(punten);
  const verhoogd = jaar.filter((x) => x.c.delta > 0).slice(0, 3);
  const goedkoper = jaar.filter((x) => x.c.delta < 0);
  const vast = prijsvast(punten).slice(0, 3);
  const metKoers = state.stadKroegen.map((k) => ({ k, c: koersVan(k.id, punten) })).filter((x) => x.c).sort((a, b) => a.c.nu - b.c.nu);
  const mover = ({ k, c }, onder, rechts = "") => `<button class="mover" data-kroeg="${k.id}">
      <span class="n">${esc(k.naam)}</span><span class="p">${euro(c.nu)}</span>
      <span class="w">${codeVan(k.id)}${onder ? ` · ${onder}` : ""}</span>${rechts}</button>`;
  const kolom = (kop, soort, rijen, leeg) => `<div class="card"><div class="kop ${soort}">${kop}</div>
      ${rijen.length ? rijen.join("") : `<div class="small muted" style="padding:8px 0">${leeg}</div>`}</div>`;
  const duo = metKoers.length
    ? `<h3>Prijsbewegingen <span class="muted">12 maanden</span></h3>
      <div class="duo">${kolom("→ Langst vast", "gelijk", vast.map((x) => mover(x, `sinds ${maandJaar(x.c.vastSinds)}`)), "")}${kolom("↗ Verhoogd", "op", verhoogd.map((x) => mover(x, maandKort(x.c.vastSinds), deltaHtml(x.c.delta))), "Dit jaar nog niemand")}</div>
      ${goedkoper.length ? `<div class="card goedkoper"><div class="kop af">↘ Goedkoper geworden</div><div class="small muted">Dat gebeurt bijna nooit. Proost op deze kroegen.</div>
        ${goedkoper.map((x) => mover(x, maandKort(x.c.vastSinds), deltaHtml(x.c.delta))).join("")}</div>` : ""}`
    : "";

  // Wijken als sectoren: de mediaan per wijk naast de index (in de Guinness-stand de Guinness-prijzen)
  const sector = (w) => {
    const inWijk = state.stadKroegen.filter((k) => k.wijk === w.naam);
    const m = mediaan(inWijk.map((k) => koersVan(k.id, punten)?.nu).filter(Boolean));
    const wi = metPrijsIn(inWijk);
    return `<button type="button" class="sector" data-wijk="${esc(w.naam)}" aria-label="${esc(w.naam)} op de kaart tonen">
      <div class="t"><b>${esc(w.naam)}</b><span>${m ? `<span class="price">${euro(m)}</span>` : `<span class="small muted">geen koers</span>`}</span></div>
      <div class="t small muted"><span>${wi} van ${w.kroegen} in kaart</span><span>${m && idx ? deltaHtml(m - idx.nu) + " t.o.v. index" : ""}</span></div>
      <div class="bar"><span style="width:${w.kroegen ? (wi / w.kroegen) * 100 : 0}%"></span></div></button>`;
  };

  const melding = (g) => {
    const per25 = g.volume_cl ? Math.round((g.prijs_cent * 25) / g.volume_cl) : null;
    const verschil = g.soort === "wijziging" && g.vorige_prijs_cent != null ? g.prijs_cent - g.vorige_prijs_cent : null;
    const wie = spelerKnop(g.door_id, g.door ?? "Iemand", { inline: true });
    return `<li><button class="row" data-kroeg="${g.kroeg_id}">
      <span class="row-main"><span class="row-title">${codeHtml(g.kroeg_id)}${wie} ${g.soort === "eerst" ? "ontdekte" : g.soort === "wijziging" ? "wijzigde" : "controleerde"} ${esc(g.kroeg)}</span>
      <span class="row-sub">${wanneer(g.op)}${state.meldingenAlle && g.gemeente ? ` · ${esc(g.gemeente)}` : ""}${g.status === "wacht" ? " · wacht op bevestiging" : g.status === "weerlegd" ? " · weerlegd" : ""}</span></span>
      ${g.soort !== "check" && per25 ? `<span class="price">${euro(g.prijs_cent)}${verschil ? `<small class="delta ${richting(verschil)}">${KOERS_TAAL[richting(verschil)]} ${bedrag(verschil)}</small>` : `<small>${g.volume_cl} cl</small>`}</span>` : ""}</button></li>`;
  };

  // Een Guinness-melding: een nieuwe prijs vervangt de oude (status vervangen), "weg" is afgekeurd
  const guinnessMelding = (a) => {
    const wie = spelerKnop(a.door_id, a.door?.naam ?? "Iemand", { inline: true });
    return `<li><button class="row" data-kroeg="${a.kroeg_id}">
      <span class="row-main"><span class="row-title">${codeHtml(a.kroeg_id)}${wie} meldde Guinness bij ${esc(a.kroegen?.naam ?? "")}</span>
      <span class="row-sub">${wanneer(a.op)}${state.meldingenAlle && a.kroegen?.gemeente ? ` · ${esc(a.kroegen.gemeente)}` : ""}${a.status === "weg" ? " · afgekeurd" : ""}</span></span>
      ${a.prijs_cent ? `<span class="price">${euro(a.prijs_cent)}<small>${a.volume_cl} cl</small></span>` : ""}</button></li>`;
  };

  body.innerHTML = `
    <div class="indexkaart">
      <div class="kop">${guinness ? "Guinness" : "Pilsindex"} ${esc(stadNaam)}<span>${idx ? `${idx.n} ${idx.n === 1 ? "kroeg" : "kroegen"}` : ""}</span></div>
      ${idx ? `<div class="stand"><span class="big-price">${euro(idx.nu)}</span>${idx.delta != null ? `${deltaHtml(idx.delta, { pct: idx.pct, pil: true })}<span class="uitleg">in 12 maanden</span>` : ""}</div>
        ${guinness ? `<div class="uitleg">Wat een pint Guinness in ${esc(stadNaam)} kost: de middelste van de laatst bekende prijzen, vergeleken met een jaar terug.</div>`
          : `<div class="uitleg">Wat een vaasje pils in ${esc(stadNaam)} kost: de middelste van de laatst bekende prijzen. Bierprijzen gaan meestal een keer per jaar omhoog, daarom vergelijken we met een jaar terug.</div>`}
        ${!guinness && metPrijs > idx.n ? `<div class="uitleg">Van de ${metPrijs} kroegen met een prijs tellen er ${idx.n} mee. Een nieuwe melding telt mee zodra een andere speler hem bevestigt.</div>` : ""}
        ${idx.reeks.length > 1 ? `<div class="grafiek">${grafiekSvg(idx.reeks, { id: "gi", lijnLabel: "", kleur: idx.delta > 0 ? "var(--op)" : idx.delta < 0 ? "var(--af)" : "var(--accent)" })}</div>` : ""}`
      : `<div class="stand"><span class="big-price">€ ?</span></div>
        <div class="uitleg">${guinness ? "Nog geen Guinness-prijs. Geef de eerste door." : "Nog geen koers. Geef de eerste prijs door en zet de Pilsindex op het bord."}</div>`}
    </div>
    <div class="small muted">↗ duurder · ↘ goedkoper · → vast. Rood en groen zoals jij het als klant voelt.</div>
    ${duo}
    <h3>Samen in kaart <span class="muted">${metPrijs}/${totaal}</span></h3>
    <div class="card ring-big">
      <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="42" class="ring-bg"/><circle cx="50" cy="50" r="42" class="ring-fg" style="stroke-dasharray:${C};stroke-dashoffset:${C * (1 - pct / 100)}"/></svg>
      <div><div class="pct">${pct}%</div><div>van ${esc(stadNaam)} heeft een ${guinness ? "Guinness-prijs" : "prijs"}</div>
      <div class="small muted">${metPrijs} van ${totaal} kroegen${next ? ` · nog ${nodig} tot ${next}%` : " · alles in kaart!"}</div></div>
    </div>
    <div class="milestones">${MS.map((m) => `<span class="${pct >= m ? "done" : ""}">${m}%</span>`).join("")}</div>
    ${guinness ? "" : `<h3>Deze week, met z'n allen</h3>
    <div class="card">
      <div><b class="num">${s.bijdragen_week}</b> van ${WEEKDOEL} bijdragen <span class="muted small">· ${s.spelers_week} spelers</span></div>
      <div class="bar"><span style="width:${Math.min(100, (s.bijdragen_week / WEEKDOEL) * 100)}%"></span></div>
      ${s.oud ? `<div style="margin-top:12px"><b class="num">${s.oud}</b> oude koersen (90+ dagen) om te controleren <span class="muted small">· +15 per controle</span></div>` : ""}
      <div style="margin-top:12px"><b class="num">${versPct}%</b> van de prijzen is vers</div>
      <div class="bar fresh"><span style="width:${versPct}%"></span></div>
    </div>`}
    <h3>Sectoren <span class="muted">tik voor de kaart</span></h3>
    ${(wijken ?? []).length ? `<div class="card" style="padding:4px 14px">${(wijken ?? []).map(sector).join("")}</div>` : `<div class="muted small">Nog geen wijken geladen.</div>`}
    ${guinness ? "" : stedenHtml()}
    <h3>Laatste meldingen</h3>
    <div class="chips">${[[false, "Deze stad"], [true, "Alle steden"]].map(([alle, n]) => `<button class="chip" data-meldingen="${alle}" aria-pressed="${!!state.meldingenAlle === alle}">${n}</button>`).join("")}</div>
    ${(recent ?? []).length ? `<ul class="list">${recent.map(guinness ? guinnessMelding : melding).join("")}</ul>` : `<div class="muted small">${state.meldingenAlle ? "Nog geen activiteit." : `Nog geen activiteit in ${esc(stadNaam)}. Kies Alle steden voor de laatste meldingen van het hele land.`}</div>`}
    ${voetRegel()}`;
}

async function rangView() {
  const kolom = state.periode;
  const { data } = await sb.from("ranglijst").select("*").gt(kolom, 0).order(kolom, { ascending: false }).limit(50);
  if (state.tab !== "rang" || state.selected != null || state.pagina) return;
  const uid = state.sessie?.user?.id;
  const P = [["week", "Week"], ["maand", "Maand"], ["altijd", "Altijd"]];
  body.innerHTML = `<h2>Koersmakers</h2><p class="muted small" style="margin-top:0">Wie de koers het best bijhoudt. Punten voor melden en controleren, nooit voor drinken. <button type="button" class="linkbtn" data-regels>Hoe punten werken</button></p>
    <div class="chips">${P.map(([id, n]) => `<button class="chip" data-periode="${id}" aria-pressed="${id === kolom}">${n}</button>`).join("")}</div>
    ${(data ?? []).length ? `<ul class="list ranglijst">${data.map((r, i) => `<li><button type="button" class="row ${r.id === uid ? "me" : ""}" data-speler="${esc(r.id)}" data-speler-naam="${esc(r.naam)}">
      <span class="rank">${i + 1}</span>
      <span class="row-main"><span class="row-title" data-geen-teksten>${esc(r.naam)}</span><span class="row-sub">${r.ontdekt} ontdekt · ${esc(betrouwTekst(r))}</span></span>
      <span class="price">${r[kolom]}<small>punten</small></span></button></li>`).join("")}</ul>` : `<div class="empty">Nog niemand heeft punten in deze periode.</div>`}
    ${voetRegel()}`;
}

function openSpeler(id, naam = "") {
  if (!id) return;
  if (state.pagina !== "speler") {
    state.spelerTerug = { selected: state.selected, pagina: state.pagina };
  }
  state.selected = null;
  state.form = null;
  state.aanbodForm = null;
  state.tijdenForm = null;
  state.info = null;
  state.tocht = null;
  state.pagina = "speler";
  state.spelerId = id;
  state.spelerFilter = "alles";
  state.spelerData = { id, naam, laden: true };
  kaartBijwerken({ kroegen: false, ik: false, stijl: false });
  draw();
  body.scrollTop = 0;
  if (!wide()) setDetent("full");
  laadSpeler(id);
}

async function laadSpeler(id) {
  const tel = (q) => q.then(({ count, error }) => (error ? 0 : count ?? 0));
  const meldQ = () => sb.from("gebeurtenissen").select("id", { count: "exact", head: true }).eq("door_id", id);

  const [
    rangRes,
    profielRes,
    tijdlijnRes,
    bevestigingenRes,
    fotosRes,
    guinnessRes,
    stamRes,
    nPrijzen,
    nControles,
    nBevestigd,
    nGegeven,
    nOntvangen,
    nMeldFotos,
    badgeTellersRes,
  ] = await Promise.all([
    sb.from("ranglijst").select("*").eq("id", id).maybeSingle(),
    sb.from("profielen").select("id,naam,betrouwbaarheid,aangemaakt").eq("id", id).maybeSingle(),
    sb.from("kroeg_tijdlijn")
      .select("id,kroeg_id,kroeg,gemeente,soort,status,merk,volume_cl,prijs_cent,vorige_prijs_cent,op,ter_plaatse,foto_pad")
      .eq("door_id", id)
      .eq("bron", "speler")
      .order("op", { ascending: false })
      .limit(60),
    sb.from("bevestigingen")
      .select("id,oordeel,op,gebeurtenissen!inner(id,kroeg_id,soort,merk,volume_cl,prijs_cent,door_id,kroegen!inner(naam,gemeente))")
      .eq("door_id", id)
      .order("op", { ascending: false })
      .limit(40),
    sb.from("kroeg_fotos")
      .select("id,kroeg_id,pad,op,kroegen!inner(naam,gemeente)", { count: "exact" })
      .eq("door_id", id)
      .order("op", { ascending: false })
      .limit(40),
    sb.from("kroeg_aanbod")
      .select("id,kroeg_id,merk,volume_cl,prijs_cent,op,status,kroegen!inner(naam,gemeente)", { count: "exact" })
      .eq("door_id", id)
      .eq("soort", GUINNESS)
      .order("op", { ascending: false })
      .limit(40),
    sb.from("kroeg_stamgast")
      .select("kroeg_id,bijdragen,eerste,laatst")
      .eq("gebruiker_id", id)
      .order("bijdragen", { ascending: false })
      .limit(20),
    tel(meldQ().in("soort", ["eerst", "wijziging"]).neq("status", "weerlegd")),
    tel(meldQ().eq("soort", "check").neq("status", "weerlegd")),
    tel(sb.from("bevestigingen").select("id", { count: "exact", head: true }).eq("door_id", id)),
    tel(sb.from("bevestigingen").select("id", { count: "exact", head: true }).eq("door_id", id).eq("oordeel", "klopt")),
    tel(sb.from("bevestigingen").select("id, gebeurtenissen!inner(door_id)", { count: "exact", head: true })
      .eq("gebeurtenissen.door_id", id).eq("oordeel", "klopt").neq("door_id", id)),
    tel(meldQ().not("foto_pad", "is", null)),
    sb.rpc("speler_badge_tellers", { p_uid: id }),
  ]);

  if (state.pagina !== "speler" || state.spelerId !== id) return;

  const basis = rangRes.data ?? profielRes.data;
  if (!basis && (rangRes.error || profielRes.error)) {
    state.spelerData = { id, laden: false, fout: true };
    return draw();
  }
  if (!basis) {
    state.spelerData = { id, laden: false, nietGevonden: true };
    return draw();
  }

  const stam = stamRes.data ?? [];
  const kroegMap = new Map(state.kroegMap);
  const missend = stam.map((s) => s.kroeg_id).filter((kid) => !kroegMap.has(kid));
  if (missend.length) {
    const { data: extra } = await sb.from("kroeg_kaart").select("id,naam,gemeente,wijk").in("id", missend);
    for (const k of extra ?? []) kroegMap.set(k.id, k);
    if (state.pagina !== "speler" || state.spelerId !== id) return;
  }

  const profiel = {
    id,
    naam: basis.naam,
    betrouwbaarheid: basis.betrouwbaarheid ?? 50,
    altijd: rangRes.data?.altijd ?? 0,
    maand: rangRes.data?.maand ?? 0,
    week: rangRes.data?.week ?? 0,
    ontdekt: rangRes.data?.ontdekt ?? 0,
    aangemaakt: profielRes.data?.aangemaakt ?? null,
  };

  const bevestigingen = (bevestigingenRes.data ?? []).filter((b) => b.gebeurtenissen?.door_id !== id);
  const nKaartFotos = fotosRes.error ? 0 : fotosRes.count ?? 0;
  const nGuinness = guinnessRes.error ? 0 : guinnessRes.count ?? 0;

  state.spelerData = {
    id,
    laden: false,
    profiel,
    stamkroegen: stam,
    kroegMap,
    meldingen: tijdlijnRes.data ?? [],
    bevestigingen,
    fotos: fotosRes.data ?? [],
    guinness: guinnessRes.data ?? [],
    badgeTellers: !badgeTellersRes.error && badgeTellersRes.data ? badgeTellersRes.data : null,
    tellingen: {
      prijzen: nPrijzen,
      controles: nControles,
      bevestigd: nBevestigd,
      gegeven: nGegeven,
      ontvangen: nOntvangen,
      fotos: nMeldFotos + nKaartFotos,
      guinness: nGuinness,
    },
  };
  draw();
}

function spelerView() {
  const d = state.spelerData;
  const terug = `<button type="button" class="back" data-sluit-pagina>‹ Terug</button>`;
  if (!d || d.laden) {
    return `${terug}${d?.naam ? `<h2 data-geen-teksten>${esc(d.naam)}</h2>` : ""}<div class="empty">Laden…</div>`;
  }
  if (d.fout) return `${terug}<div class="empty">Laden mislukt.</div>`;
  if (d.nietGevonden) return `${terug}<div class="empty">Speler niet gevonden.</div>`;

  const p = d.profiel;
  const t = d.tellingen;
  const items = [];

  for (const g of d.meldingen) {
    const cat = g.soort === "check" ? "controles" : "prijzen";
    const wat = g.soort === "eerst" ? `Eerst gemeld: ${euro(g.prijs_cent)}`
      : g.soort === "wijziging" ? `Gewijzigd: ${euro(g.vorige_prijs_cent)} → ${euro(g.prijs_cent)}`
      : "Gecontroleerd: klopt nog";
    const verschil = g.soort === "wijziging" && g.vorige_prijs_cent != null ? g.prijs_cent - g.vorige_prijs_cent : null;
    const dot = g.status === "weerlegd" ? "old" : g.status === "wacht" ? "wacht" : "fresh";
    const rechts = g.soort !== "check" && g.prijs_cent
      ? `<span class="price">${euro(g.prijs_cent)}${verschil ? `<small class="delta ${richting(verschil)}">${KOERS_TAAL[richting(verschil)]} ${bedrag(verschil)}</small>` : `<small>${g.volume_cl} cl</small>`}</span>`
      : "";
    items.push({
      t: new Date(g.op).getTime(),
      cats: g.foto_pad ? [cat, "fotos"] : [cat],
      kroegId: g.kroeg_id,
      kroeg: g.kroeg,
      dot,
      sub: [wat, wanneer(g.op), g.gemeente, g.ter_plaatse ? "ter plaatse" : null, g.status === "wacht" ? "wacht op bevestiging" : g.status === "weerlegd" ? "weerlegd" : null].filter(Boolean),
      rechts,
      foto: g.foto_pad ? fotoUrl(g.foto_pad) : null,
    });
  }

  for (const b of d.bevestigingen) {
    const g = b.gebeurtenissen;
    const kr = g?.kroegen;
    if (!g || !kr) continue;
    const klopt = b.oordeel === "klopt";
    items.push({
      t: new Date(b.op).getTime(),
      cats: ["controles"],
      kroegId: g.kroeg_id,
      kroeg: kr.naam,
      dot: klopt ? "fresh" : "old",
      sub: [klopt ? "Melding bevestigd" : "Klopt niet gemeld", wanneer(b.op), kr.gemeente, g.prijs_cent ? `${euro(g.prijs_cent)} (${g.volume_cl} cl)` : null].filter(Boolean),
      rechts: `<span class="price"><small class="speler-oordeel ${klopt ? "ok" : "fout"}">${klopt ? "Klopt" : "Klopt niet"}</small></span>`,
      foto: null,
    });
  }

  for (const f of d.fotos) {
    const kr = f.kroegen;
    if (!kr) continue;
    items.push({
      t: new Date(f.op).getTime(),
      cats: ["fotos"],
      kroegId: f.kroeg_id,
      kroeg: kr.naam,
      dot: "fresh",
      sub: ["Foto van de kaart", wanneer(f.op), kr.gemeente].filter(Boolean),
      rechts: "",
      foto: fotoUrl(f.pad),
    });
  }

  for (const a of d.guinness) {
    const kr = a.kroegen;
    if (!kr) continue;
    items.push({
      t: new Date(a.op).getTime(),
      cats: ["guinness"],
      kroegId: a.kroeg_id,
      kroeg: kr.naam,
      dot: a.status === "weg" ? "old" : "fresh",
      sub: [a.prijs_cent ? `Guinness gemeld: ${euro(a.prijs_cent)}` : "Ze tappen Guinness", wanneer(a.op), kr.gemeente, a.status === "weg" ? "afgekeurd" : null].filter(Boolean),
      rechts: a.prijs_cent ? `<span class="price">${euro(a.prijs_cent)}<small>${a.volume_cl === PINT ? "pint" : `${a.volume_cl} cl`}</small></span>` : "",
      foto: null,
    });
  }

  items.sort((a, b) => b.t - a.t);
  const f = state.spelerFilter;
  const gefilterd = f === "alles" ? items : items.filter((x) => x.cats.includes(f));
  const FILTERS = [["alles", "Alles"], ["prijzen", "Prijzen"], ["controles", "Controles"], ["fotos", "Foto's"]];
  if (d.guinness.length) FILTERS.push(["guinness", "Guinness"]);

  const rij = (x) => `<li><button type="button" class="row" data-kroeg="${x.kroegId}">
      <span class="dot ${x.dot}"></span>
      <span class="row-main"><span class="row-title" data-geen-teksten>${esc(x.kroeg)}</span><span class="row-sub">${x.sub.map((s) => esc(s)).join(" · ")}</span></span>
      ${x.rechts}
    </button>${x.foto ? `<button type="button" class="speler-foto" data-foto="${esc(x.foto)}" aria-label="Foto van de prijslijst"><img src="${esc(x.foto)}" alt="Foto van de kaart" loading="lazy"></button>` : ""}</li>`;

  const PUBLIEKE_BADGES = BADGES.filter((b) => b.tel !== "checkins" && b.tel !== "kroegen");
  const spelerTellers = {
    prijzen: t.prijzen,
    ontdekt: p.ontdekt ?? 0,
    controles: t.controles,
    gegeven: t.gegeven ?? 0,
    ontvangen: t.ontvangen ?? 0,
    fotos: t.fotos,
    guinness: t.guinness,
    ...(d.badgeTellers ?? {}),
  };
  const behaaldeBadges = PUBLIEKE_BADGES.filter((b) => (spelerTellers[b.tel] ?? 0) >= b.doel);
  const badgesBlok = behaaldeBadges.length ? `<h3>Badges <span class="muted">${behaaldeBadges.length} van ${PUBLIEKE_BADGES.length}</span></h3>
    <div class="card speler-awards"><div class="awards">${behaaldeBadges.map((b) => `<div class="award behaald">
      <span class="ic"><svg viewBox="0 0 24 24" aria-hidden="true">${b.icoon}</svg></span>
      <b>${b.naam}</b><span>${b.uitleg}</span>${b.punten ? `<span class="award-pt">+${b.punten} punten</span>` : ""}</div>`).join("")}</div></div>` : "";

  return `${terug}
    <h2 data-geen-teksten>${esc(p.naam)}</h2>
    <div class="muted small">${p.aangemaakt ? `Lid sinds ${maandJaar(p.aangemaakt)}` : "Speler"}</div>
    <div class="card saldo">
      <div class="kop">Puntensaldo</div>
      <div class="big-price">${(p.altijd ?? 0).toLocaleString(LOCALE)}</div>
      <div class="kv">
        <div>Deze week<b class="${p.week ? "plus" : ""}">${p.week ? `↗ +${p.week}` : "0"}</b></div>
        <div>Deze maand<b class="${p.maand ? "plus" : ""}">${p.maand ? `+${p.maand}` : "0"}</b></div>
        <div>Betrouwbaar<b>${(p.altijd ?? 0) === 0 ? "nieuw" : `${Math.round(p.betrouwbaarheid ?? 50)}%`}</b></div>
      </div>
      <div class="small muted" style="margin-top:10px">${p.ontdekt ?? 0} ${(p.ontdekt ?? 0) === 1 ? "kroeg" : "kroegen"} ontdekt.</div>
    </div>
    <div class="statgrid">
      <div class="card stat"><b>${t.prijzen}</b><span>Prijzen gemeld</span></div>
      <div class="card stat"><b>${t.controles}</b><span>Controles</span></div>
      <div class="card stat"><b>${t.bevestigd}</b><span>Bevestigingen</span></div>
      <div class="card stat"><b>${t.fotos}</b><span>Foto's</span></div>
    </div>
    ${badgesBlok}
    ${d.stamkroegen.length ? `<h3>Stamkroegen <span class="muted">${d.stamkroegen.length}</span></h3>
      <ul class="list">${d.stamkroegen.map((s) => {
        const kr = d.kroegMap.get(s.kroeg_id);
        return `<li><button type="button" class="row" data-kroeg="${s.kroeg_id}">
          <span class="ic-stam">${ICON_GLAS}</span>
          <span class="row-main"><span class="row-title" data-geen-teksten>${esc(kr?.naam ?? `Kroeg #${s.kroeg_id}`)}</span>
          <span class="row-sub">${[kr?.gemeente, `Op ${s.bijdragen} dagen bijgewerkt of bevestigd`].filter(Boolean).map((v) => esc(v)).join(" · ")}</span></span>
        </button></li>`;
      }).join("")}</ul>` : ""}
    <h3>Bijdragen <span class="muted">${gefilterd.length}</span></h3>
    <div class="chips">${FILTERS.map(([fid, fnaam]) => `<button type="button" class="chip" data-speler-filter="${fid}" aria-pressed="${f === fid}">${fnaam}</button>`).join("")}</div>
    ${gefilterd.length ? `<ul class="list speler-lijst">${gefilterd.map(rij).join("")}</ul>`
      : `<div class="empty">${items.length ? "Geen bijdragen in deze categorie." : "Nog geen bijdragen."}</div>`}`;
}

const LOGO = {
  // GitHub en LinkedIn: de knoppen onder Over Bierkoers
  github: `<svg class="logo" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57l-.02-2.04c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.08-.74.09-.73.09-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.8 1.3 3.49 1 .11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.3-.54-1.52.12-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.66 1.66.24 2.88.12 3.18.77.84 1.23 1.91 1.23 3.22 0 4.61-2.81 5.62-5.48 5.92.43.37.82 1.1.82 2.22l-.02 3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .3"/></svg>`,
  linkedin: `<svg class="logo" viewBox="0 0 24 24" fill="#0A66C2" aria-hidden="true"><path d="M20.45 20.45h-3.56v-5.57c0-1.33-.02-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.42v1.56h.05c.47-.9 1.63-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28ZM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13Zm1.78 13.02H3.56V9h3.56v11.45ZM22.22 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0Z"/></svg>`,
  apple: `<svg class="logo" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.37 12.6c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.78-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-3-.79-1.54.02-2.96.9-3.76 2.28-1.6 2.78-.41 6.9 1.15 9.16.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.77.74 2.98.72 1.23-.02 2.01-1.12 2.76-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.4-.92-2.42-3.66zM14.1 5.86c.63-.77 1.06-1.83.94-2.89-.91.04-2.01.61-2.66 1.37-.58.67-1.09 1.75-.96 2.79 1.02.08 2.05-.52 2.68-1.27z"/></svg>`,
  google: `<svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.27c0-.82-.07-1.6-.2-2.36H12v4.47h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.56-5.17 3.56-8.73z"/><path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.94-2.9l-3.88-3c-1.08.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.28v3.1A12 12 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.29 14.3a7.2 7.2 0 0 1 0-4.6V6.6H1.28a12 12 0 0 0 0 10.8l4.01-3.1z"/><path fill="#EA4335" d="M12 4.75c1.76 0 3.34.6 4.58 1.8l3.44-3.44A11.5 11.5 0 0 0 12 0 12 12 0 0 0 1.28 6.6l4.01 3.1C6.23 6.86 8.88 4.75 12 4.75z"/></svg>`,
};

// Knoppen voor Google en Apple: "Doorgaan met", voor inloggen en account maken tegelijk. Staat een aanbieder in
// Supabase uit, dan staat de knop op slot (zie docs/inloggen-met-apple-en-google.md).
const SLOT = `<svg class="slot" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
function aanbiederKnoppen() {
  const knoppen = [["google", "Google"], ["apple", "Apple"]].map(([id, naam]) => {
    const knop = state.aanbieders[id]
      ? `<button class="btn aanbieder" data-aanbieder="${id}">${LOGO[id]}<span class="naam">Doorgaan met ${naam}</span></button>`
      : `<button class="btn aanbieder" disabled aria-label="Doorgaan met ${naam} (nog niet beschikbaar)">${LOGO[id]}<span class="naam">Doorgaan met ${naam}</span>${SLOT}</button>`;
    return id === "google" && state.aanbieders.google && GOOGLE_CLIENT_ID
      ? `<div class="google-slot" id="googleKnop">${knop}</div>`
      : knop;
  });
  return `<div class="sociaal">${knoppen.join("")}</div>`;
}

// Direct inloggen met Google op bierkoers.nl via Google Identity Services + signInWithIdToken, zodat het
// Supabase-adres niet in het Google-scherm staat. Lukt laden of crypto.subtle niet, dan blijft de knop
// werken via signInWithOAuth.
let googleScriptBel = null;
let googleNonce = null;
let googleInitHash = null;

async function maakNonce() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  const raw = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hashed = Array.from(new Uint8Array(h), (x) => x.toString(16).padStart(2, "0")).join("");
  return { raw, hashed };
}

function laadGoogleScript() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (googleScriptBel) return googleScriptBel;
  googleScriptBel = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => (window.google?.accounts?.id ? resolve(window.google.accounts.id) : reject(new Error("gsi")));
    s.onerror = () => { googleScriptBel = null; reject(new Error("gsi")); };
    document.head.appendChild(s);
  });
  return googleScriptBel;
}

async function verwerkGoogleToken(antwoord) {
  const credential = antwoord?.credential;
  const nonce = googleNonce?.raw;
  googleNonce = null;
  googleInitHash = null;
  if (!credential) return;
  onthoudAnoniem();
  const { error } = await sb.auth.signInWithIdToken({ provider: "google", token: credential, nonce });
  if (error) {
    try { localStorage.removeItem(SAMEN); } catch { /* privévenster */ }
    toast(vertaalAuthFout(error));
    if (body.querySelector("#googleKnop")) laadGoogleKnop();
  }
}

async function laadGoogleKnop() {
  if (!GOOGLE_CLIENT_ID || !crypto?.subtle) return;
  const slot = body.querySelector("#googleKnop");
  if (!slot) return;
  try {
    const id = await laadGoogleScript();
    if (!googleNonce) googleNonce = await maakNonce();
    if (!slot.isConnected) return;
    if (googleInitHash !== googleNonce.hashed) {
      id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: verwerkGoogleToken,
        nonce: googleNonce.hashed,
        ux_mode: "popup",
        use_fedcm_for_prompt: true,
      });
      googleInitHash = googleNonce.hashed;
    }
    const breedte = Math.max(200, Math.min(400, Math.round(slot.getBoundingClientRect().width) || 320));
    const houder = document.createElement("div");
    id.renderButton(houder, {
      type: "standard",
      theme: isDonker() ? "filled_black" : "outline",
      size: "large",
      text: "continue_with",
      shape: "rectangular",
      logo_alignment: "left",
      locale: TAAL,
      width: breedte,
    });
    if (houder.childElementCount) slot.replaceChildren(houder);
  } catch { /* terugvalknop met signInWithOAuth blijft staan */ }
}

// Altijd gewoon inloggen bij Apple of Google: hoort er al een account bij, dan is dat het; zo niet, dan maakt
// Supabase er een. Een anonieme speler (ook een die met de bewaarcookie terugkwam) gaat daarbij niet verloren:
// onthoudAnoniem() bewaart zijn token en samenvoegen() zet zijn bijdragen daarna over naar het account.
// (Koppelen met linkIdentity weigert juist als het Google-account al bij een speler hoort.)
async function inloggenMet(aanbieder, knop) {
  onthoudAnoniem();
  knop.disabled = true;
  const terug = location.origin + location.pathname;
  // De pagina gaat naar Apple of Google en komt terug met ?code=; supabase-js wisselt die zelf in
  const { error } = await sb.auth.signInWithOAuth({ provider: aanbieder, options: { redirectTo: terug } });
  if (error) { knop.disabled = false; toast(vertaalAuthFout(error)); }
}

// Welke manieren van inloggen staan in Supabase aan? Openbare instellingen, zonder geheimen.
async function laadAanbieders() {
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_KEY } });
    if (!r.ok) return;
    const { external } = await r.json();
    if (!external) return;
    state.aanbieders = { google: external.google === true, apple: external.apple === true, anoniem: external.anonymous_users === true };
  } catch { /* geen verbinding: alles blijft zoals het was */ }
}

// Bewaarkopie van de sessie in een HttpOnly-cookie (app/_worker.js op Cloudflare Pages). Wist de browser zijn
// opslag (Safari na 7 dagen zonder bezoek, of de speler zelf), dan haalt de app de sessie daarmee terug. Ook een
// anonieme speler komt zo terug. Lokaal (zonder Cloudflare) mislukt dit stil.
const bewaar = {
  zet(sessie) {
    fetch("/api/sessie", sessie
      ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: sessie.refresh_token }), keepalive: true }
      : { method: "DELETE", keepalive: true }).catch(() => {});
  },
  async herstel() {
    try {
      const r = await fetch("/api/sessie", { method: "POST" });
      if (r.status !== 200) return null; // 204: geen bewaarde sessie
      const s = await r.json();
      if (!s?.access_token || !s.refresh_token) return null;
      const { data, error } = await sb.auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token });
      return error ? null : data.session;
    } catch { return null; }
  },
};

// Speelt de speler zonder e-mailadres (anoniem account van Supabase)?
function anoniem() {
  return !!state.sessie?.user?.is_anonymous;
}
// Kan deze bezoeker bijdragen? Met een sessie, of zonder: dan maakt de eerste bijdrage een anoniem account.
const kanAnoniem = () => state.aanbieders.anoniem && !state.anoniemMislukt;
const kanBijdragen = () => !!state.sessie || kanAnoniem();
// Het werk van anderen controleren kan alleen met een account (private.vereis_email())
const magControleren = () => !!state.sessie && !anoniem();

// Inloggen met een ander, bestaand account vanuit een anonieme speler: zijn bijdragen gaan mee. Vlak voor het
// inloggen bewaren we het toegangstoken van de anonieme speler; na het inloggen zet de Edge Function samenvoegen
// alles over naar het account (private.voeg_samen) en verwijdert ze de anonieme speler.
const SAMEN = "bierkoers-samenvoegen";
function onthoudAnoniem() {
  if (!anoniem()) return;
  try { localStorage.setItem(SAMEN, JSON.stringify({ id: state.sessie.user.id, token: state.sessie.access_token })); } catch { /* privévenster */ }
}
async function samenvoegen(id) {
  let van = null;
  try { van = JSON.parse(localStorage.getItem(SAMEN) ?? "null"); } catch { return; }
  const wis = () => { try { localStorage.removeItem(SAMEN); } catch { /* privévenster */ } };
  if (!van?.token || van.id === id) { wis(); return; }
  const { data, error } = await sb.functions.invoke("samenvoegen", { body: { anoniem_token: van.token } });
  if (error) {
    const status = error?.context?.status;
    if (status >= 400 && status < 500) wis();
    return toast(await leesFout(error));
  }
  wis();
  if (data?.samengevoegd && (data.meldingen || data.punten || data.checkins)) {
    toast("Je bijdragen zonder account staan nu onder je account");
    vernieuw();
  }
}

function codeFormulier(knop) {
  return `<p class="muted small">We hebben een code gemaild naar <strong>${esc(state.inlog.email)}</strong>. Typ hem hieronder in. Zie je niets, kijk dan ook bij spam.</p>
    <form class="form" id="codeForm">
      <label>Code uit de mail</label>
      <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6,10}" maxlength="10" required autofocus>
      <div class="btns"><button class="btn primary" type="submit">${knop}</button></div>
    </form>
    <div class="btns"><button class="btn" data-nieuwecode>Nieuwe code sturen</button><button class="btn" data-anderadres>Ander e-mailadres</button></div>`;
}

// Account maken en inloggen. Een anonieme speler (of iemand zonder bijdragen) maakt een account: hetzelfde
// account krijgt een e-mailadres of Google, dus punten en check-ins blijven staan. Daarna kiest hij een eigen naam.
// Een scheiding "of" alleen als er iets achter staat
const metOf = (html, woord) => html ? `<div class="of">${woord}</div>${html}` : "";

function accountBlok(p) {
  if (state.inlog) return codeFormulier(state.inlog.soort === "koppelen" ? "Account maken" : "Inloggen");
  const email = onthouden.lees().email ?? "";
  return `<h3>Inloggen of account maken</h3>
    <div class="card">
      ${p ? `<div class="small">Je speelt nu als <b>${esc(p.naam)}</b>.</div><div class="small">Je punten en check-ins gaan mee, en met een account kun je prijzen van anderen bevestigen.</div>` : ""}
      <form class="form" id="loginForm">
        <label>E-mailadres</label><input name="email" type="email" autocomplete="email" value="${esc(email)}" required>
        <div class="btns"><button class="btn primary" type="submit">Ga verder</button></div>
      </form>
      <div class="small muted" style="margin-top:8px">Je krijgt een code per mail, geen wachtwoord. Hoort er nog geen account bij je e-mailadres, dan maken we er een.</div>
      ${metOf(aanbiederKnoppen(), "of")}
    </div>`;
}

function ikView() {
  if (!state.sessie && state.inlog) {
    return `<h2>Vul je code in</h2>${codeFormulier("Inloggen")}`;
  }
  // Inloggen met een onbekend e-mailadres: bied meteen een account aan in plaats van een weigering. Dat wordt
  // het anonieme account (nieuw, of het bestaande met punten), gekoppeld aan dit e-mailadres.
  if (state.nieuwAdres && (!state.sessie || anoniem())) {
    return `<h2>Nieuw account</h2>
      <p class="muted">Bij <strong>${esc(state.nieuwAdres)}</strong> hoort nog geen account. Maak er een: je krijgt een code per mail en kiest daarna je eigen spelersnaam.${state.sessie ? " Je punten en check-ins gaan mee." : ""}</p>
      <form class="form" id="nieuwForm">
        <div class="btns"><button class="btn primary" type="submit">Maak account en stuur code</button></div>
      </form>
      <div class="btns"><button class="btn" data-anderadres>Ander e-mailadres</button></div>`;
  }
  // Nog niets bijgedragen: nog geen account. Je speelt mee vanaf je eerste bijdrage, of je maakt hier meteen een account.
  if (!state.sessie && kanAnoniem()) {
    const terug = !!onthouden.lees().email;
    return `<h2>${terug ? "Welkom terug" : "Ik"}</h2>
      <p class="muted">${terug ? "Log in en je punten en badges staan er weer." : "Je speelt mee zodra je een prijs meldt of incheckt. Met een account bewaar je je punten."}</p>
      ${accountBlok(null)}
      <div class="btns"><button class="btn" data-uitleg>Hoe werkt het?</button><button class="btn" data-regels>Spelregels</button></div>
      ${bugBlok()}
      ${stadKeuzeBlok()}
      ${stadBlok()}
      ${standBlok()}
      ${taalBlok()}
      ${voetRegel()}`;
  }
  if (!state.sessie) {
    // Alleen als anoniem meespelen niet kan: anonieme accounts staan in Supabase uit, of aanmaken lukte niet
    const vorig = onthouden.lees();
    const beginnen = `<p class="muted">Kies een spelersnaam en vul je e-mailadres in. Je krijgt een code per mail, geen wachtwoord nodig.</p>
      <form class="form" id="aanmeldForm">
        <label>E-mailadres</label><input name="email" type="email" autocomplete="email" required>
        <label>Spelersnaam</label><input name="naam" minlength="2" maxlength="24" placeholder="Zichtbaar op de ranglijst" value="${esc(vorig.naam ?? "")}" required>
        <div class="btns"><button class="btn primary" type="submit">Stuur code</button></div>
      </form>`;
    const inloggen = `${aanbiederKnoppen()}
      <div class="of">of met je e-mailadres</div>
      <form class="form" id="loginForm">
        <label>E-mailadres</label><input name="email" type="email" autocomplete="email" value="${esc(vorig.email ?? "")}" required>
        <div class="btns"><button class="btn ${vorig.email ? "primary" : ""}" type="submit">Stuur inlogcode</button></div>
      </form>`;
    // Heb je op dit apparaat al eens met e-mail ingelogd, dan eerst inloggen; een nieuw account met een
    // nieuwe naam is dan bijna nooit wat je wilt.
    if (vorig.email) {
      return `<h2>Welkom terug</h2><p class="muted">Log in met je account. Je naam en punten staan erin.</p>
      ${inloggen}
      <h3>Nieuw hier?</h3>${beginnen}
      <p class="small muted">We belonen bijdragen, nooit drinken.</p>
      ${voetRegel()}`;
    }
    const terug = state.terugNaar != null ? kroegById(state.terugNaar) : null;
    return `<h2>Account maken</h2>${terug ? `<p class="small">Daarna ga je terug naar <b>${esc(terug.naam)}</b>.</p>` : ""}${beginnen}
      <p class="small muted">We belonen bijdragen, nooit drinken.</p>
      <div class="btns"><button class="btn" data-uitleg>Hoe werkt het?</button><button class="btn" data-regels>Spelregels</button></div>
      <h3>Al een account?</h3>
      ${inloggen}
      ${voetRegel()}`;
  }
  const p = state.profiel;
  const koppelen = anoniem() ? accountBlok(p) : "";
  return `<h2>${esc(p?.naam ?? "")}</h2>
    <div class="card saldo">
      <div class="kop">Puntensaldo</div>
      <div class="big-price">${(p?.altijd ?? 0).toLocaleString(LOCALE)}</div>
      <div class="kv">
        <div>Deze week<b class="${p?.week ? "plus" : ""}">${p?.week ? `↗ +${p.week}` : "0"}</b></div>
        <div>Deze maand<b class="${p?.maand ? "plus" : ""}">${p?.maand ? `+${p.maand}` : "0"}</b></div>
        <div>Betrouwbaar<b>${(p?.altijd ?? 0) === 0 ? "nieuw" : `${Math.round(p?.betrouwbaarheid ?? 50)}%`}</b></div>
      </div>
      <div class="small muted" style="margin-top:10px">${p?.ontdekt ?? 0} ${(p?.ontdekt ?? 0) === 1 ? "kroeg" : "kroegen"} ontdekt. Punten krijg je voor melden en controleren, nooit voor drinken.</div>
    </div>
    ${p?.is_beheerder ? `<ul class="list"><li><button class="row" data-pagina="beheer"><span class="row-main"><span class="row-title">Beheer</span>
      <span class="row-sub">Berichten, meldingen, steden en teksten</span></span><span class="nieuw-label" id="beheerTeller">${inboxTeller()}</span><span class="muted">›</span></button></li></ul>` : ""}
    ${p && !p.naam_vast && !anoniem() ? `<form class="form" id="naamForm"><label>Kies je spelersnaam</label><input name="naam" minlength="2" maxlength="24" placeholder="Zichtbaar op de ranglijst" required>
      <div class="small muted">Je speelt nu als ${esc(p.naam)}. Je kiest je naam een keer; daarna staat hij vast.</div>
      <div class="btns"><button class="btn primary" type="submit">Naam opslaan</button></div></form>` : ""}
    <div id="badges">${badgesHtml()}</div>
    ${mijnKroegenHtml()}
    ${koppelen}
    <div class="btns"><button class="btn" data-uitleg>Hoe werkt het?</button><button class="btn" data-regels>Spelregels</button></div>
    ${bugBlok()}
    <div id="mijnBerichten">${mijnBerichtenHtml()}</div>
    ${stadKeuzeBlok()}
    ${stadBlok()}
    ${standBlok()}
    ${taalBlok()}
    <details class="uitklap" data-onthoud="gegevens"${uitgeklapt("gegevens")}><summary><span class="uitklap-kop">Jouw gegevens</span></summary>
    <p class="small muted">${anoniem() ? "Je speelt zonder e-mailadres. We bewaren alleen je spelersnaam." : "We bewaren je e-mailadres en je spelersnaam. Andere spelers zien alleen je spelersnaam."}
      Je locatie gaat alleen mee als je dat zelf aangeeft, en dan bewaren we alleen de afstand tot de kroeg. Foto's van prijslijsten zijn openbaar, zodat anderen de prijs kunnen nakijken.</p>
      <p class="gegevens-acties">${state.mijn.size ? `<button type="button" class="linkbtn" data-wis-mijn>Mijn check-ins wissen</button>` : ""}<button type="button" class="linkbtn gevaar" data-verwijder>Account verwijderen</button></p></details>
    ${anoniem() ? "" : `<div class="btns"><button class="btn" data-logout>Uitloggen</button></div>`}
    ${voetRegel()}`;
}

// Onderaan elk tabblad (Kaart, Beurs, Ranglijst en Ik): de privacyverklaring, een losse pagina (app/privacy.html) zodat Google en anderen er ook naar kunnen
// linken, en de pagina Over Bierkoers met de credits (overView()).
function voetRegel() {
  return `<p class="small muted voet-regel"><a href="privacy.html" target="_blank" rel="noopener">Privacyverklaring</a> · <button type="button" class="linkbtn" data-over>Over Bierkoers</button></p>`;
}

// Stad kiezen: alleen als er meer dan een stad meedoet
function stadKeuzeBlok() {
  const steden = state.steden ?? [];
  if (steden.length < 2) return "";
  return `<h3>Stad</h3>
    <div class="form"><select id="stadKeuze" aria-label="Stad" data-geen-teksten>${steden.map((s) =>
      `<option value="${esc(s.gemeente)}"${s.gemeente === stadNaam ? " selected" : ""}>${esc(s.gemeente)} (${s.kroegen})</option>`).join("")}</select></div>`;
}

// Tik op het beursbord: een lijst met steden om snel te wisselen, met onderaan de weg naar de Beurs
function stadMenu() {
  const m = $("#stadMenu");
  if (!m.hidden) { m.hidden = true; return; }
  const steden = [...(state.steden ?? [])].sort((a, b) => b.kroegen - a.kroegen || a.gemeente.localeCompare(b.gemeente));
  m.innerHTML = steden.map((s) => `<button type="button" role="menuitem" data-stad="${esc(s.gemeente)}"${s.gemeente === stadNaam ? ' aria-current="true"' : ""} data-geen-teksten>${esc(s.gemeente)}<span>${s.kroegen}</span></button>`).join("")
    + `<button type="button" role="menuitem" class="beurs" data-beurs>Naar de Beurs</button>`;
  m.hidden = false;
}
$("#stadMenu").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  $("#stadMenu").hidden = true;
  if (b.dataset.beurs != null) { setTab("beurs"); if (!wide() && sheet.dataset.detent === "peek") setDetent("half"); return; }
  kiesStad(b.dataset.stad);
});
document.addEventListener("click", (e) => { if (!e.target.closest("#stadMenu, #hud")) $("#stadMenu").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("#stadMenu").hidden = true; });

// Stad kiezen onder Ik: de kaart vliegt erheen
function kiesStad(naam) {
  if (naam === stadNaam) return;
  state.selected = null;
  state.tocht = null;
  wisselStad(naam);
  if (state.stadKroegen.length) map.flyTo({ center: stadCentrum(), zoom: STAD.zoom, duration: 900 });
  else { kaartNaarStad = true; laadKroegen(); }
}

// Weergave kiezen: licht, donker of het systeem volgen. Staat boven de taalkeuze.
function standBlok() {
  const knop = (s, naam) => `<button type="button" data-stand="${s}" aria-pressed="${stand === s}">${naam}</button>`;
  return `<h3>Weergave</h3>
    <div class="seg" role="group" aria-label="Weergave">${knop("licht", "Licht")}${knop("donker", "Donker")}${knop("systeem", "Systeem")}</div>`;
}

function kiesStand(nieuw) {
  if (nieuw === stand) return;
  stand = nieuw;
  try {
    if (stand === "systeem") localStorage.removeItem("bierkoers-stand"); else localStorage.setItem("bierkoers-stand", stand);
  } catch { /* privévenster: alleen voor nu */ }
  kaartStand();
  draw();
}

// Taal kiezen. De namen van de talen zelf worden niet vertaald.
function taalBlok() {
  return `<h3 data-geen-teksten>Taal / Language</h3>
    <div class="seg" role="group" aria-label="Taal / Language" data-geen-teksten>
      <button type="button" data-taal="nl" aria-pressed="${TAAL === "nl"}">Nederlands</button>
      <button type="button" data-taal="en" aria-pressed="${TAAL === "en"}">English</button></div>`;
}

// Een bericht aan de beheerder: een vraag, suggestie, probleem of opmerking. De app stuurt de schermgrootte en de
// browser mee (functie meld_bug; tabel en functie heten nog naar de oude knop Bug melden). Elk bericht wordt een
// gesprek: de beheerder antwoordt in de app en de speler leest en reageert onder Jouw berichten (zie Berichten als
// gesprekken hieronder). Met een e-mailadres krijgt de speler het antwoord ook per mail.
function bugBlok() {
  if (!kanBijdragen()) return "";
  return `<details class="klopt-niet bug">
    <summary>Vraag, idee of probleem</summary>
    <form class="form" id="bugForm">
      <label for="bugTekst">Je bericht</label>
      <textarea id="bugTekst" name="tekst" rows="4" minlength="5" maxlength="2000" placeholder="Een vraag, een suggestie, iets wat niet werkt of een opmerking" required></textarea>
      <div class="small muted">${state.sessie && !anoniem() ? "Je krijgt antwoord hier onder Jouw berichten en per mail. We sturen je browser en schermgrootte mee." : "Je krijgt antwoord hier onder Jouw berichten. We sturen je browser en schermgrootte mee."}</div>
      <div class="btns"><button class="btn primary" type="submit">Versturen</button></div>
    </form>
  </details>`;
}

// Stuurt de mail bij een nieuw bericht, een stadsaanvraag of een antwoord (Edge Function melding-mail). Stil:
// mislukt het, dan staat alles toch in de app. Geeft { verstuurd } terug als de mail weg is.
async function mailMelding(soort, id) {
  if (!id) return {};
  try { return (await sb.functions.invoke("melding-mail", { body: { soort, id } })).data ?? {}; } catch { return {}; }
}

async function verstuurBug(form) {
  const tekst = String(new FormData(form).get("tekst") ?? "").trim();
  if (tekst.length < 5) return toast("Schrijf je bericht in een paar woorden");
  const knop = form.querySelector("[type=submit]");
  knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { data, error } = await sb.rpc("meld_bug", { p_tekst: tekst, p_scherm: `${innerWidth}x${innerHeight}`, p_apparaat: navigator.userAgent });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  mailMelding("bug", data);
  form.reset();
  form.closest("details").open = false;
  state.uitgeklapt.add("berichten");
  toast("Bedankt voor je bericht!");
  await laadBerichten();
  vulBerichten();
}

// Berichten als gesprekken (migratie 20261122200000_inbox). Een speler ziet zijn eigen berichten onder Ik, Jouw
// berichten, en reageert daar; een beheerder ziet alle berichten onder Beheer, Berichten (open of afgehandeld) en
// antwoordt in het gesprek (beantwoord_bericht). Nieuw is een gesprek waarvan het laatste bericht van de ander
// komt en dat je sinds dat bericht niet opende (lees_bericht). Een stip op het tabblad Ik wijst erop.
const BERICHT_VELDEN = "id,door_id,tekst,scherm,apparaat,op,status,afhandel_wijze,laatste_op,laatste_van_beheer,beheer_gelezen_op,speler_gelezen_op";
const later = (a, b) => !b || Date.parse(a) > Date.parse(b);
const nieuwVoorSpeler = (b) => b.laatste_van_beheer && later(b.laatste_op, b.speler_gelezen_op);
const nieuwVoorBeheer = (b) => !b.laatste_van_beheer && later(b.laatste_op, b.beheer_gelezen_op);

async function laadBerichten() {
  const uid = state.sessie?.user?.id;
  if (!uid) { state.berichten = []; state.inbox = null; return; }
  const [eigen, alles] = await Promise.all([
    sb.from("bugmeldingen").select(BERICHT_VELDEN).eq("door_id", uid).order("laatste_op", { ascending: false }).limit(50),
    state.profiel?.is_beheerder
      ? sb.from("bugmeldingen").select(`${BERICHT_VELDEN},profielen(naam),bericht_antwoorden(count)`).order("laatste_op", { ascending: false }).limit(200)
      : null,
  ]);
  if (!eigen.error) state.berichten = eigen.data;
  state.inbox = !alles ? null : alles.error ? undefined : alles.data;
}

// Tekent de berichten opnieuw zonder het hele scherm, zodat een half getypt bericht blijft staan
function vulBerichten() {
  tabStip();
  const mijn = $("#mijnBerichten");
  if (mijn) mijn.innerHTML = mijnBerichtenHtml();
  const inbox = $("#beheerBugs");
  if (inbox) inbox.innerHTML = inboxHtml();
  for (const id of ["#inboxTeller", "#beheerTeller"]) { const el = $(id); if (el) el.textContent = inboxTeller(); }
}

function tabStip() {
  const n = state.berichten.filter(nieuwVoorSpeler).length + (state.inbox ?? []).filter(nieuwVoorBeheer).length;
  $("#tabIk").classList.toggle("stip", n > 0);
}

let berichtenTimer;
function berichtenGewijzigd() {
  clearTimeout(berichtenTimer);
  berichtenTimer = setTimeout(async () => {
    await laadBerichten();
    vulBerichten();
    if (state.pagina === "bericht" && state.bericht != null) laadGesprek(state.bericht);
  }, 300);
}

function afhandelLabel(b) {
  if (b.afhandel_wijze === "mail") return "Per mail beantwoord";
  if (b.afhandel_wijze === "app") return "In app beantwoord";
  if (b.afhandel_wijze === "zonder") return "Afgehandeld";
  return b.status === "afgehandeld" ? "Afgehandeld" : b.laatste_van_beheer ? "In app beantwoord" : "";
}

// Een gesprek in een lijst. Een beheerder ziet wie het stuurde en kan open berichten meteen afhandelen (per mail of zonder antwoord).
function berichtRij(b, beheer) {
  const nieuw = beheer ? nieuwVoorBeheer(b) : nieuwVoorSpeler(b);
  const n = b.bericht_antwoorden?.[0]?.count ?? 0;
  // De spelersnaam apart, zodat de vertaling de rest van de regel per stuk vertaalt
  const naam = beheer && b.profielen?.naam ? `<span data-geen-teksten>${esc(b.profielen.naam)}</span> · ` : "";
  const sub = beheer
    ? [wanneer(b.laatste_op), n ? `${n} ${n === 1 ? "antwoord" : "antwoorden"}` : "", afhandelLabel(b)]
    : [nieuw ? "Nieuw antwoord" : b.afhandel_wijze === "mail" ? "Per mail beantwoord" : b.laatste_van_beheer ? "Beantwoord" : b.status === "afgehandeld" ? "Afgehandeld" : "Wacht op antwoord", wanneer(b.laatste_op)];
  const snel = beheer && b.status === "open"
    ? `<div class="bericht-snel"><button type="button" class="mini" data-bericht-status="afgehandeld" data-bericht-wijze="mail" data-bericht-id="${b.id}">Per mail beantwoord</button><button type="button" class="mini" data-bericht-status="afgehandeld" data-bericht-wijze="zonder" data-bericht-id="${b.id}">Afhandelen</button></div>`
    : "";
  return `<li><button class="row bericht-rij${nieuw ? " nieuw" : ""}" data-bericht="${b.id}"><span class="dot${nieuw ? " wacht" : ""}"></span><span class="row-main">
    <span class="row-title" data-geen-teksten>${esc(b.tekst)}</span>
    <span class="row-sub">${naam}<span>${sub.filter(Boolean).join(" · ")}</span></span></span></button>${snel}</li>`;
}

function mijnBerichtenHtml() {
  const lijst = state.berichten;
  if (!lijst.length) return "";
  const nieuw = lijst.filter(nieuwVoorSpeler).length;
  return `<details class="uitklap" data-onthoud="berichten"${nieuw ? " open" : uitgeklapt("berichten")}><summary><span class="uitklap-kop">Jouw berichten</span>${nieuw ? `<span class="nieuw-label">${nieuw} nieuw</span>` : ""}</summary>
    <ul class="list inbox">${lijst.map((b) => berichtRij(b, false)).join("")}</ul></details>`;
}

const inboxTeller = () => {
  const n = (state.inbox ?? []).filter(nieuwVoorBeheer).length;
  return n ? `${n} nieuw` : "";
};

function inboxHtml() {
  const lijst = state.inbox;
  if (lijst === undefined) return `<div class="small muted">Berichten laden lukte niet.</div>`;
  if (!lijst) return `<div class="small muted">Berichten laden…</div>`;
  const open = lijst.filter((b) => b.status === "open");
  const klaar = lijst.filter((b) => b.status !== "open");
  const afgehandeld = state.inboxFilter === "afgehandeld";
  const toon = afgehandeld ? klaar : open;
  return `<div class="seg" role="group" aria-label="Berichten">
      <button type="button" data-inbox="open" aria-pressed="${!afgehandeld}">Open (${open.length})</button>
      <button type="button" data-inbox="afgehandeld" aria-pressed="${afgehandeld}">Afgehandeld (${klaar.length})</button></div>
    ${toon.length ? `<ul class="list inbox">${toon.map((b) => berichtRij(b, true)).join("")}</ul>`
      : `<div class="small muted" style="margin-top:12px">${afgehandeld ? "Nog niets afgehandeld." : "Geen open berichten."}</div>`}`;
}

// Het gesprek: het bericht met alle antwoorden, en daaronder het antwoordformulier. Het gesprek zelf laadt
// laadGesprek() in #gesprek; het formulier staat er los van, zodat nieuwe antwoorden het typen niet storen.
function berichtView() {
  const beheer = !!state.profiel?.is_beheerder;
  return `<button class="back" data-sluit-pagina>‹ Terug</button>
    <h2>Bericht</h2>
    <div id="gesprek"><div class="empty">Laden…</div></div>
    <form class="form" id="antwoordForm">
      <label for="antwoordTekst">${beheer ? "Je antwoord" : "Reageer"}</label>
      <textarea id="antwoordTekst" name="tekst" rows="4" maxlength="2000" required></textarea>
      <div class="small muted" id="antwoordUitleg"></div>
      <div class="btns"><button class="btn primary" type="submit">Versturen</button></div>
    </form>
    <div id="gesprekActies"></div>`;
}

const tijdstip = (iso) => new Date(iso).toLocaleString(LOCALE, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

async function laadGesprek(id) {
  const [{ data: b, error }, { data: antwoorden }] = await Promise.all([
    sb.from("bugmeldingen").select(`${BERICHT_VELDEN},profielen(naam)`).eq("id", id).maybeSingle(),
    sb.from("bericht_antwoorden").select("id,van_beheer,tekst,op").eq("bericht_id", id).order("op"),
  ]);
  const el = $("#gesprek");
  if (!el || state.pagina !== "bericht" || state.bericht !== id) return;
  if (error || !b) {
    el.innerHTML = `<div class="empty">Dit bericht is er niet meer.</div>`;
    $("#antwoordForm")?.remove();
    return;
  }
  const eigen = b.door_id === state.sessie?.user?.id;
  const beheer = !!state.profiel?.is_beheerder && !eigen;
  // Namen: de speler ziet "Jij" en "Bierkoers"; de beheerder ziet de spelersnaam en "Bierkoers"
  const speler = eigen ? "Jij" : b.profielen?.naam ? `<span data-geen-teksten>${esc(b.profielen.naam)}</span>` : "Verwijderde speler";
  const stuk = (wie, tekst, op, vanMij) => `<li class="${vanMij ? "van-mij" : ""}"><div class="wie">${wie}</div>
    <div class="tekst" data-geen-teksten>${esc(tekst)}</div><div class="wanneer" data-geen-teksten>${tijdstip(op)}</div></li>`;
  const infoStukken = [
    b.scherm ? `<span data-geen-teksten>${esc(b.scherm)}</span>` : "",
    b.apparaat ? `<span data-geen-teksten>${esc(b.apparaat)}</span>` : "",
    b.status === "afgehandeld" ? esc(afhandelLabel(b)) : "",
  ].filter(Boolean);
  el.innerHTML = `${beheer && infoStukken.length ? `<p class="small muted gesprek-info">${infoStukken.join(" · ")}</p>` : ""}
    <ul class="gesprek">${stuk(speler, b.tekst, b.op, eigen)}${(antwoorden ?? []).map((a) => stuk(a.van_beheer ? "Bierkoers" : speler, a.tekst, a.op, a.van_beheer ? beheer : eigen)).join("")}</ul>`;
  const uitleg = $("#antwoordUitleg");
  if (uitleg) uitleg.textContent = beheer ? "De speler ziet je antwoord onder Ik, Jouw berichten, en krijgt het per mail als die een e-mailadres heeft. Na versturen gaat het bericht naar Afgehandeld." : "Bierkoers ziet je reactie in de app en krijgt een mail.";
  const acties = $("#gesprekActies");
  if (acties) acties.innerHTML = beheer
    ? `<div class="btns">${b.status === "open"
      ? `<button class="btn" data-bericht-status="afgehandeld" data-bericht-wijze="mail">Per mail beantwoord</button><button class="btn" data-bericht-status="afgehandeld" data-bericht-wijze="zonder">Afhandelen</button>`
      : `<button class="btn" data-bericht-status="open">Weer openen</button>`}</div>`
    : "";
  // Geopend is gelezen
  if ((beheer && nieuwVoorBeheer(b)) || (eigen && nieuwVoorSpeler(b))) {
    const { error: leesMislukt } = await sb.rpc("lees_bericht", { p_bericht: id });
    if (!leesMislukt) { await laadBerichten(); vulBerichten(); }
  }
}

async function verstuurAntwoord(form) {
  const tekst = String(new FormData(form).get("tekst") ?? "").trim();
  if (!tekst) return toast("Schrijf eerst je antwoord");
  const knop = form.querySelector("[type=submit]");
  knop.disabled = true;
  const id = state.bericht;
  const { data, error } = await sb.rpc("beantwoord_bericht", { p_bericht: id, p_tekst: tekst });
  if (error) { knop.disabled = false; return toast(await leesFout(error)); }
  form.reset();
  document.activeElement?.blur();
  const eigen = state.berichten.some((b) => b.id === id);
  const mail = mailMelding("antwoord", data);
  await laadGesprek(id);
  laadBerichten().then(vulBerichten);
  // Een antwoord van de beheerder: zeggen of de speler ook een mail kreeg
  if (state.profiel?.is_beheerder && !eigen) {
    const { verstuurd } = await mail;
    toast(verstuurd ? "Verstuurd en afgehandeld, ook per mail" : "Verstuurd en afgehandeld");
  } else toast("Verstuurd");
  knop.disabled = false;
}

async function zetBerichtStatus(knop, status, wijze = null, id = state.bericht) {
  knop.disabled = true;
  const { error } = await sb.rpc("zet_bericht_status", { p_bericht: id, p_status: status, p_wijze: wijze });
  if (error) { knop.disabled = false; return toast(await leesFout(error)); }
  await laadBerichten();
  const klaarTekst = wijze === "mail" ? "Gemarkeerd als per mail beantwoord" : "Afgehandeld";
  if (state.pagina !== "bericht" || id !== state.bericht) {
    toast(status === "afgehandeld" ? klaarTekst : "Weer open");
    return vulBerichten();
  }
  if (status === "afgehandeld") {
    toast(klaarTekst);
    return sluitPagina();
  }
  toast("Weer open");
  vulBerichten();
  laadGesprek(id);
}

// Nieuwe stad aanvragen: elke speler kiest een gemeente uit de lijst (tabel gemeenten, Nederland en België);
// een beheerder keurt goed en de import vindt de gemeente aan de hand van de code (functie vraag_stad_aan)
function stadBlok() {
  if (!kanBijdragen()) return "";
  return `<details class="klopt-niet bug">
    <summary>Nieuwe stad aanvragen</summary>
    <form class="form" id="stadForm">
      <label for="stadNaam">Welke stad wil je vrijspelen?</label>
      <input id="stadNaam" name="stad" maxlength="80" placeholder="Bijvoorbeeld Gent" autocomplete="off" data-gemeente-zoek required>
      <input type="hidden" name="code">
      <ul class="list gemeente-keuze" id="gemeenteKeuze" data-geen-teksten></ul>
      <div class="small muted">Kies je gemeente uit de lijst. Als genoeg spelers een stad willen, laden we de kroegen in.</div>
      <div class="btns"><button class="btn primary" type="submit">Aanvragen</button></div>
    </form>
  </details>`;
}

// De gemeentelijst wordt pas geladen als iemand een stad zoekt (ruim 900 gemeenten)
let gemeentenLaden = null;
function gemeenten() {
  gemeentenLaden ??= sb.from("gemeenten").select("code,naam,provincie,ook_bekend_als").order("naam")
    .then(({ data, error }) => { if (error) { gemeentenLaden = null; return []; } return data; });
  return gemeentenLaden;
}
const zoekVorm = (t) => String(t ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const gemeenteLabel = (g) => `${g.naam}, ${g.provincie}`;

// Beste treffers eerst: precies de naam, dan begint de naam ermee, dan een woord in de naam, dan de andere naam, dan ergens erin
function zoekGemeenten(lijst, tekst) {
  const q = zoekVorm(tekst.split(",")[0]);
  if (q.length < 2) return [];
  const score = (g) => {
    const n = zoekVorm(g.naam), o = zoekVorm(g.ook_bekend_als);
    if (n === q || o === q) return -1;
    if (n.startsWith(q)) return 0;
    if (n.split(/[\s'-]+/).some((w) => w.startsWith(q))) return 1;
    if (o && o.startsWith(q)) return 2;
    return n.includes(q) || (o && o.includes(q)) ? 3 : 9;
  };
  return lijst.map((g) => [score(g), g]).filter(([sc]) => sc < 9).sort((a, b) => a[0] - b[0]).slice(0, 6).map(([, g]) => g);
}

async function toonGemeenten(invoer) {
  const form = invoer.form;
  form.code.value = "";
  const lijst = await gemeenten();
  if (form.stad.value !== invoer.value) return; // er is intussen verder getypt
  const el = form.querySelector("#gemeenteKeuze");
  el.innerHTML = zoekGemeenten(lijst, invoer.value).map((g) => `<li><button type="button" class="row" data-gemeente="${esc(g.code)}">
    <span class="row-main"><span class="row-title">${esc(g.naam)}</span>
    <span class="row-sub">${esc(g.provincie)}${g.ook_bekend_als && g.ook_bekend_als !== g.provincie ? ` · ${esc(g.ook_bekend_als)}` : ""}</span></span></button></li>`).join("");
}

async function kiesGemeente(code) {
  const g = (await gemeenten()).find((x) => x.code === code);
  const form = $("#stadForm");
  if (!g || !form) return;
  form.stad.value = gemeenteLabel(g);
  form.code.value = g.code;
  form.querySelector("#gemeenteKeuze").innerHTML = "";
}

async function verstuurStad(form) {
  let code = form.code.value;
  // Precies de naam van een gemeente getypt en niets gekozen: dan is het die gemeente (namen zijn uniek)
  if (!code) {
    const q = zoekVorm(form.stad.value.split(",")[0]);
    code = (await gemeenten()).find((g) => zoekVorm(g.naam) === q)?.code ?? "";
  }
  if (!code) return toast("Kies een gemeente uit de lijst");
  const knop = form.querySelector("[type=submit]");
  knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { data, error } = await sb.rpc("vraag_stad_aan", { p_code: code });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  mailMelding("stad", data);
  form.reset();
  form.querySelector("#gemeenteKeuze").innerHTML = "";
  form.closest("details").open = false;
  toast("Bedankt! We kijken of we deze stad kunnen openen");
}

// Open stadsaanvragen voor de beheerder, per stad geteld
async function laadBeheerSteden() {
  const { data, error } = await sb.from("stadsaanvragen").select("stad,gemeente_code,gemeenten(provincie)").eq("status", "open").order("op");
  const el = $("#beheerSteden");
  if (!el) return;
  if (error) { el.textContent = "Aanvragen laden lukte niet."; return; }
  const perStad = new Map();
  for (const r of data) {
    const s = perStad.get(r.gemeente_code) ?? { code: r.gemeente_code, naam: r.stad, provincie: r.gemeenten?.provincie, n: 0 };
    s.n++;
    perStad.set(r.gemeente_code, s);
  }
  if (!perStad.size) { el.textContent = "Geen open aanvragen."; return; }
  el.innerHTML = `<ul class="list" data-geen-teksten>${[...perStad.values()].sort((a, b) => b.n - a.n).map((s) => `<li class="row"><span class="row-main">
    <span class="row-title">${esc(s.naam)}${s.provincie ? `, ${esc(s.provincie)}` : ""}</span>
    <span class="row-sub">${s.n} ${s.n === 1 ? "speler" : "spelers"}</span></span>
    <button type="button" class="mini" data-stad-ok="${esc(s.code)}" data-stad-naam="${esc(s.naam)}">Goedkeuren</button>
    <button type="button" class="mini" data-stad-nee="${esc(s.naam)}">Afwijzen</button></li>`).join("")}</ul>`;
}

// Goedkeuren: eerst de kroegen en wijken laden (op gemeentecode), daarna de aanvraag afhandelen
async function keurStad(knop, code, stad) {
  knop.disabled = true;
  const data = await importeerStad({ gemeentecode: code }, knop);
  if (data) {
    const { error } = await sb.rpc("zet_stadsaanvraag", { p_stad: stad, p_status: "goedgekeurd" });
    if (error) toast(await leesFout(error));
    else toast(importTekst(data));
    laadStad();
  }
  laadBeheerSteden();
}

// Kroegen en wijken van een gemeente laden, met { gemeentecode } of { gemeente } (de naam). De browser haalt de
// gegevens bij OpenStreetMap (overpass.js: vanuit Supabase lukt dat niet betrouwbaar), de Edge Function osm-import
// verwerkt en bewaart ze. De knop laat zien waar het is.
async function importeerStad(welke, knop) {
  const zoek = zoekVorm(welke.gemeente);
  const g = (await gemeenten()).find((x) => welke.gemeentecode ? x.code === welke.gemeentecode : zoekVorm(x.naam) === zoek);
  if (!g) { toast("Deze gemeente staat niet in de gemeentelijst"); return null; }
  knop.textContent = "Kroegen ophalen…";
  let elementen;
  try { elementen = await haalOsm(g); } catch (e) { toast("Import mislukt: " + e.message); return null; }
  knop.textContent = "Opslaan…";
  const { data, error } = await sb.functions.invoke("osm-import", { body: { gemeentecode: g.code, elementen } });
  if (!error) return data;
  // De functie geeft de echte reden in het antwoord ({ fout }); supabase-js zegt alleen "non-2xx status code".
  const reden = await error.context?.json?.().then((b) => b?.fout).catch(() => null);
  toast("Import mislukt: " + (reden ?? "de importfunctie gaf geen antwoord"));
  return null;
}

const importTekst = (d) => d.cafes
  ? `${d.gemeente}: ${d.kroegen} kroegen (waarvan ${d.cafes} cafés) en ${d.wijken} wijken geïmporteerd`
  : d.uitRegister
  ? `${d.gemeente}: ${d.kroegen} kroegen (waarvan ${d.uitRegister} uit het horecaregister) en ${d.wijken} wijken geïmporteerd`
  : `${d.gemeente}: ${d.kroegen} kroegen en ${d.wijken} wijken geïmporteerd`;

async function wijsStadAf(knop, stad) {
  knop.disabled = true;
  const { error } = await sb.rpc("zet_stadsaanvraag", { p_stad: stad, p_status: "afgewezen" });
  if (error) toast(await leesFout(error));
  laadBeheerSteden();
}

// Spelregels in het kort; de uitwerking staat in supabase/README.md
function regelsView() {
  return `<button class="back" data-sluit-pagina>‹ Terug</button>
    <h2>Spelregels</h2>
    <p>Per kroeg houden we de <b>goedkoopste pils van de tap</b> bij, in een vaasje (25 cl). Schenkt een kroeg geen vaasje, dan meld je het kleinste glas en rekenen we om.</p>
    <p class="tip"><b>Je hoeft geen vaasje te bestellen.</b> Drink je een speciaalbiertje? Kijk op de drankkaart of vraag aan de bar wat een vaasje pils kost, en geef dat door.</p>
    <h3>Punten</h3>
    <div class="card regels">
      <div><span>Eerste prijs van een kroeg</span><b>+50</b></div>
      <div><span>Nieuwe prijs melden</span><b>+30</b></div>
      <div><span>Melding van een ander bevestigen</span><b>+5</b></div>
      <div><span>Klopt nog</span><b>+5</b></div>
      <div><span>Prijs van 90 dagen of ouder controleren</span><b>+15</b></div>
      <div><span>Foto van de prijslijst</span><b>+5</b></div>
      <div><span>Foto van de kaart bij een kroeg (de eerste per kroeg)</span><b>+5</b></div>
      <div><span>Binnen ${INCHECK_M} m van de kroeg</span><b>×1,5</b></div>
      <div><span>Badge verdiend (eenmalig per bijdrage-badge)</span><b>+10 tot +75</b></div>
      <div><span>Je melding wordt weerlegd</span><b>−20</b></div>
    </div>
    <p class="small muted">Punten krijg je meteen, ook voor bevestigen. Check-ins en Guinness leveren geen punten op.</p>
    <p class="small muted">Wijkt een prijs flink af van de stad of van de vorige prijs van de kroeg, dan moeten twee spelers hem bevestigen. Tot die tijd staat hij niet op de kaart en krijg je de punten pas daarna.</p>
    <p class="small muted">Een prijs komt pas vast op de kaart als andere spelers hem bevestigen, meestal twee. Zo voorkomen we koersmanipulatie.</p>
    <p class="small muted">Zeggen twee spelers "klopt niet", dan is de melding weerlegd en gaan de punten eraf. Gebruik dat voor een prijs die overduidelijk fout is.</p>
    <p class="small muted">Is de prijs gewijzigd? Geef dan de nieuwe prijs door. Die vervangt een melding die nog op bevestiging wacht, zonder straf voor de melder. Dat kan met een e-mailadres, hoogstens vijf keer per dag.</p>`;
}

// Over Bierkoers: korte credits voor de voorbeelden. Bereikbaar via de link onderaan elk tabblad.
function overView() {
  const bron = (url, naam, tekst) => `<li><a class="row" href="${url}" target="_blank" rel="noopener"><span class="row-main">
    <span class="row-title">${naam}</span><span class="row-sub">${tekst}</span></span></a></li>`;
  return `<button class="back" data-sluit-pagina>‹ Terug</button>
    <h2>Over Bierkoers</h2>
    <p>Bierkoers is een kaart met bierprijzen per kroeg, bijgehouden door spelers. Begonnen in Nijmegen.</p>
    <h3>Met dank aan</h3>
    <ul class="list over">
      ${bron("https://guindex.ie", "Guindex", "Houdt de prijs van een pint Guinness in Ierland bij, met prijzen van bezoekers. Het voorbeeld voor Bierkoers.")}
      ${bron("https://divebardb.com", "Divebar Database", "Een kaart van echte kroegen, door en voor liefhebbers. Van hen komt het idee om meteen mee te doen, zonder account.")}
    </ul>
    <h3>Contact</h3>
    <p><a class="mail" href="mailto:proost@bierkoers.nl">proost@bierkoers.nl</a></p>
    <h3>Bijdragen aan Bierkoers?</h3>
    <div class="btns"><a class="btn logoknop" href="https://github.com/Hoogveldt-dev/bierkoers" target="_blank" rel="noopener" aria-label="Bierkoers op GitHub">${LOGO.github}</a></div>
    <h3>Mede mogelijk gemaakt door</h3>
    <div class="btns"><a class="btn logoknop" href="https://www.linkedin.com/in/kjellhoogveldt" target="_blank" rel="noopener" aria-label="Kjell Hoogveldt op LinkedIn">${LOGO.linkedin}</a></div>`;
}

// Beheer: een eigen pagina, bereikbaar via de regel Beheer onder Ik. Bovenaan wat aandacht vraagt (berichten,
// meldingen over kroegen, stadsaanvragen), daaronder het gereedschap (kroegen importeren, teksten aanpassen).
// De aangepaste teksten staan ingeklapt: aanpassen en terugzetten gaat in de bewerkstand zelf; de lijst is
// voor een overzicht en voor teksten die niet meer in de app staan.
function beheerView() {
  const eigen = teksten.lijst();
  return `<button class="back" data-sluit-pagina>‹ Terug</button>
    <h2>Beheer</h2>
    <h3>Berichten<span class="muted" id="inboxTeller">${inboxTeller()}</span></h3><div class="card"><div id="beheerBugs">${inboxHtml()}</div></div>
    <h3>Meldingen over kroegen</h3><div class="card"><div id="beheerMeldingen" class="small muted">Meldingen laden…</div></div>
    <h3>Ontbrekende kroegen</h3><div class="card"><div id="beheerVoorstellen" class="small muted">Voorstellen laden…</div></div>
    <h3>Stadsaanvragen</h3><div class="card"><div id="beheerSteden" class="small muted">Aanvragen laden…</div></div>
    <h3>Kroegen importeren</h3><div class="card"><div class="small muted">Haalt kroegen uit OpenStreetMap en wijken van het CBS (in België de eigen wijkindeling van de stad of de deelgemeenten) voor ${esc(stadNaam)}.</div>
      <div class="btns"><button class="btn" data-import>Kroegen en wijken importeren</button></div></div>
    <h3>Teksten</h3><div class="card"><div class="small muted">Zet de bewerkstand aan en tik op een tekst; de wijziging geldt meteen voor iedereen. In de bewerkstand zet je een tekst ook terug.</div>
      <div class="btns"><button class="btn" data-teksten-bewerken>Teksten aanpassen</button></div>
      ${eigen.length ? `<details class="klopt-niet" data-onthoud="eigen-teksten"${uitgeklapt("eigen-teksten")}><summary>Aangepaste teksten (${eigen.length})</summary>
        <ul class="list eigen-teksten" data-geen-teksten>${eigen.map(([sleutel, tekst]) => `<li class="row"><span class="row-main"><span class="row-sub">${esc(sleutel)}</span><span class="row-title">${esc(tekst)}</span></span>
        <button type="button" class="mini" data-tekst-wis="${esc(sleutel)}">Standaard</button></li>`).join("")}</ul></details>` : ""}</div>`;
}

// Meldingen over kroegen die niet kloppen, voor de beheerder: verkeerde plek, dubbel en gesloten. Bovenaan wat nog
// wacht; afgehandelde meldingen (bevestigd of weerlegd) staan ingeklapt onder Geschiedenis. De naam komt uit de
// database, want een gesloten kroeg staat niet meer in state.kroegen.
async function laadBeheerMeldingen() {
  const { data, error } = await sb.from("kroeg_meldingen").select("id,kroeg_id,soort,status,toelichting,op,kroegen(naam,open)")
    .in("soort", ["verkeerde_plek", "dubbel", "gesloten"]).order("op", { ascending: false }).limit(50);
  const el = $("#beheerMeldingen");
  if (!el) return;
  if (error) { el.textContent = "Meldingen laden lukte niet."; return; }
  const rij = (m) => {
    const k = kroegById(m.kroeg_id);
    const naam = m.kroegen?.naam ?? k?.naam ?? `Kroeg ${m.kroeg_id}`;
    return `<li><button class="row" ${k ? `data-kroeg="${k.id}"` : "disabled"}><span class="row-main">
      <span class="row-title" data-geen-teksten>${esc(naam)}</span>
      <span class="row-sub">${esc(KROEGMELDING[m.soort].knop)} · ${m.status}${m.kroegen && !m.kroegen.open ? " · van de kaart" : ""} · ${wanneer(m.op)}${m.toelichting ? ` · "${esc(m.toelichting)}"` : ""}</span></span></button></li>`;
  };
  const open = data.filter((m) => m.status === "wacht");
  const klaar = data.filter((m) => m.status !== "wacht");
  el.innerHTML = (open.length ? `<ul class="list">${open.map(rij).join("")}</ul>` : `<div>Geen open meldingen over kroegen.</div>`)
    + (klaar.length ? `<details class="klopt-niet" data-onthoud="meldingen-geschiedenis"${uitgeklapt("meldingen-geschiedenis")}>
      <summary>Geschiedenis (${klaar.length})</summary><ul class="list">${klaar.map(rij).join("")}</ul></details>` : "");
}

// ---------------------------------------------------------------------------
// Kroeg ontbreekt: een speler zet een speld op de kaart en geeft de naam (stel_kroeg_voor). De beheerder keurt goed
// onder Beheer, Ontbrekende kroegen (zet_kroegvoorstel); dan komt de kroeg op de kaart, zonder prijs. Geen punten
// voor het voorstel; de kroeg in kaart brengen levert de gewone punten op. Migratie 20261125150000_kroeg_voorstellen.
// ---------------------------------------------------------------------------

const VOORSTEL_BUREN_M = 75;

function zetSpeld(lngLat, slepen) {
  if (!speld) {
    speld = new maplibregl.Marker({ color: "#F5B82E", draggable: slepen }).setLngLat(lngLat).addTo(map);
    speld.on("dragend", () => verplaatsSpeld(speld.getLngLat()));
  } else speld.setLngLat(lngLat).setDraggable(slepen);
}

function verplaatsSpeld(lngLat) {
  if (state.pagina !== "ontbreekt" || !state.voorstel) return;
  state.voorstel.lon = lngLat.lng; state.voorstel.lat = lngLat.lat;
  speld?.setLngLat(lngLat);
  const el = $("#voorstelBuren");
  if (el) el.innerHTML = burenHtml();
}
map.on("click", (e) => verplaatsSpeld(e.lngLat));

// Het midden van het deel van de kaart dat je ziet (niet onder het blad)
function middenInBeeld() {
  const c = map.getContainer(), w = c.clientWidth, h = c.clientHeight;
  return wide() ? map.unproject([(400 + w) / 2, h / 2]) : map.unproject([w / 2, (innerHeight * 0.52) / 2 + 40]);
}

// De speld begint bij de speler als die in een stad is die meedoet, anders midden in beeld
function beginVoorstel() {
  const dichtbij = state.pos && state.kroegen.some((k) => afstand(state.pos, [k.lon, k.lat]) < 3000);
  const p = dichtbij ? { lng: state.pos[0], lat: state.pos[1] } : middenInBeeld();
  state.voorstel = { lon: p.lng, lat: p.lat, naam: "", toelichting: "" };
  state.pagina = "ontbreekt";
  state.selected = null; state.tocht = null;
  zetSpeld(p, true);
  if (dichtbij || map.getZoom() < 15) {
    map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 17), duration: 600, padding: wide() ? { left: 400 } : { bottom: innerHeight * 0.48 } });
  }
  draw();
  if (!wide()) setDetent("half");
  body.scrollTop = 0;
}

// Kroegen die al vlakbij de speld staan: misschien bedoel je een van deze
function burenHtml() {
  const v = state.voorstel;
  if (!v) return "";
  const buren = state.kroegen.map((k) => ({ k, d: afstand([v.lon, v.lat], [k.lon, k.lat]) }))
    .filter((x) => x.d <= VOORSTEL_BUREN_M).sort((a, b) => a.d - b.d).slice(0, 4);
  if (!buren.length) return "";
  return `<div class="small muted">Staat hij er al? Vlakbij de speld:</div>
    <ul class="list">${buren.map(({ k, d }) => `<li><button type="button" class="row" data-kroeg="${k.id}"><span class="row-main">
      <span class="row-title" data-geen-teksten>${esc(k.naam)}</span><span class="row-sub">${meters(d)}</span></span><span class="muted">›</span></button></li>`).join("")}</ul>`;
}

function ontbreektView() {
  const v = state.voorstel ?? {};
  return `<button class="back" data-sluit-pagina>‹ Terug</button>
    <h2>Kroeg ontbreekt</h2>
    <p class="small muted">Sleep de speld naar de kroeg, of tik op de kaart.</p>
    <form class="form" id="voorstelForm">
      <label for="voorstelNaam">Naam van de kroeg</label>
      <input id="voorstelNaam" name="naam" maxlength="80" autocomplete="off" value="${esc(v.naam ?? "")}" required>
      <label for="voorstelToelichting">Toelichting (mag leeg)</label>
      <input id="voorstelToelichting" name="toelichting" maxlength="280" autocomplete="off" placeholder="Bijvoorbeeld: ingang in de steeg" value="${esc(v.toelichting ?? "")}">
      <div id="voorstelBuren">${burenHtml()}</div>
      <div class="small muted">Een beheerder kijkt je voorstel na. Daarna staat de kroeg op de kaart en kun je hem in kaart brengen.</div>
      <div class="btns"><button class="btn primary" type="submit">Voorstellen</button></div>
    </form>`;
}

async function verstuurVoorstel(form) {
  const v = state.voorstel;
  const naam = form.naam.value.trim(), toelichting = form.toelichting.value.trim();
  if (naam.length < 2) return toast("Vul de naam van de kroeg in");
  if (toelichting && toelichting.length < 2) return toast("Maak de toelichting iets langer, of laat hem leeg");
  const knop = form.querySelector("[type=submit]");
  knop.disabled = true;
  if (!(await zorgVoorSpeler())) { knop.disabled = false; return; }
  const { data, error } = await sb.rpc("stel_kroeg_voor", { p_naam: naam, p_lat: v.lat, p_lon: v.lon, p_toelichting: toelichting || null });
  knop.disabled = false;
  if (error) return toast(await leesFout(error));
  mailMelding("kroeg", data);
  state.voorstel = null;
  sluitPagina();
  toast("Bedankt! Een beheerder kijkt je voorstel na");
}

// Beheer, Ontbrekende kroegen: bovenaan wat wacht, afgehandelde voorstellen ingeklapt onder Geschiedenis
async function laadBeheerVoorstellen() {
  const { data, error } = await sb.from("kroeg_voorstellen").select("id,naam,toelichting,lat,lon,gemeente,status,op,profielen(naam)")
    .order("op", { ascending: false }).limit(50);
  const el = $("#beheerVoorstellen");
  if (!el) return;
  if (error) { el.textContent = "Voorstellen laden lukte niet."; return; }
  state.voorstellen = data;
  const rij = (v, knoppen) => `<li class="row voorstel"><span class="row-main">
      <span class="row-title" data-geen-teksten>${esc(v.naam)}</span>
      <span class="row-sub">${[esc(v.gemeente), esc(v.profielen?.naam ?? "speler"), wanneer(v.op), knoppen ? "" : v.status].filter(Boolean).join(" · ")}${v.toelichting ? ` · "${esc(v.toelichting)}"` : ""}</span>
      <span class="btns">${knoppen ? `<button type="button" class="mini" data-voorstel-kaart="${v.id}">Op de kaart</button>
        <button type="button" class="mini" data-voorstel-ok="${v.id}">Goedkeuren</button>
        <button type="button" class="mini" data-voorstel-nee="${v.id}">Afwijzen</button>`
        : `<button type="button" class="mini" data-voorstel-kaart="${v.id}">Op de kaart</button>`}</span></span></li>`;
  const open = data.filter((v) => v.status === "open"), klaar = data.filter((v) => v.status !== "open");
  el.innerHTML = (open.length ? `<ul class="list">${open.map((v) => rij(v, true)).join("")}</ul>` : `<div>Geen kroegen voorgesteld.</div>`)
    + (klaar.length ? `<details class="klopt-niet" data-onthoud="voorstellen-geschiedenis"${uitgeklapt("voorstellen-geschiedenis")}>
      <summary>Geschiedenis (${klaar.length})</summary><ul class="list">${klaar.map((v) => rij(v, false)).join("")}</ul></details>` : "");
}

function toonVoorstel(id) {
  const v = state.voorstellen?.find((x) => x.id === id);
  if (!v) return;
  zetSpeld({ lng: v.lon, lat: v.lat }, false);
  map.easeTo({ center: [v.lon, v.lat], zoom: 17.5, duration: 600, padding: wide() ? { left: 400 } : { bottom: innerHeight * 0.48 } });
  if (!wide()) setDetent("half");
}

async function zetVoorstel(knop, id, status) {
  const v = state.voorstellen?.find((x) => x.id === id);
  if (status === "afgewezen" && !(await vraag(`${v?.naam ?? "Dit voorstel"} afwijzen?`, "Afwijzen"))) return;
  knop.disabled = true;
  const { error } = await sb.rpc("zet_kroegvoorstel", { p_id: id, p_status: status });
  if (error) { knop.disabled = false; return toast(await leesFout(error)); }
  if (status === "goedgekeurd") {
    toast(`${v?.naam ?? "De kroeg"} staat op de kaart`);
    if (v) laadSteden([v.gemeente], true);
  }
  laadBeheerVoorstellen();
}

// Account verwijderen via de Edge Function account-verwijderen. Prijzen en meldingen blijven, zonder naam.
async function verwijderAccount(knop) {
  if (!(await vraag("Je account verwijderen? Je naam, punten en check-ins zijn dan weg. Prijzen die je hebt gemeld blijven staan, zonder naam. Dit kun je niet terugdraaien.", "Verwijderen"))) return;
  knop.disabled = true;
  const { error } = await sb.functions.invoke("account-verwijderen", { method: "POST" });
  if (error) { knop.disabled = false; return toast(await leesFout(error)); }
  onthouden.schrijf({});
  await sb.auth.signOut({ scope: "local" });
  toast("Je account is verwijderd");
}

// Uitleg bij het eerste bezoek. Onthouden of je hem al zag, mag mislukken (privévenster).
const INTRO = "bierkoers-uitleg-v1";
function toonUitleg() {
  $("#intro").hidden = false;
  $("#introOk").focus();
}
$("#introOk").addEventListener("click", () => {
  $("#intro").hidden = true;
  try { localStorage.setItem(INTRO, "gezien"); } catch { /* geen opslag */ }
});
$("#lightboxSluit").addEventListener("click", () => { $("#lightbox").hidden = true; $("#lightboxImg").removeAttribute("src"); });
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#lightbox").hidden) $("#lightboxSluit").click();
  else if (!$("#intro").hidden) $("#introOk").click();
});

// Mijn kroegen: persoonlijk overzicht van waar je hebt ingecheckt, los van het gezamenlijke spel.
// Badges onder Ik: berekend uit wat de speler deed. Bijdrage-badges leveren eenmalig punten op (in de database);
// check-in-badges en Guinness leveren geen punten op. Elke badge heeft een eigen icoon (24 x 24, lijnen).
const BADGES = [
  { naam: "Eerste check-in", tel: "checkins", doel: 1, punten: 0, uitleg: "1 check-in", icoon: '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/>' },
  { naam: "Kroegloper", tel: "checkins", doel: 10, punten: 0, uitleg: "10 check-ins", icoon: '<path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>' },
  { naam: "Kroegveteraan", tel: "checkins", doel: 50, punten: 0, uitleg: "50 check-ins", icoon: '<path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/>' },
  { naam: "Wereldburger", tel: "kroegen", doel: 10, punten: 0, uitleg: "10 verschillende kroegen", icoon: '<path d="M3.5 6.5L9 4l6 2.5L20.5 4v13.5L15 20l-6-2.5-5.5 2.5z"/><path d="M9 4v13.5M15 6.5V20"/>' },
  { naam: "Eerste koers", tel: "prijzen", doel: 1, punten: 10, uitleg: "1 prijs doorgegeven", icoon: '<path d="M3.5 12.5v-8a1 1 0 0 1 1-1h8l8 8-9 9z"/><circle cx="8" cy="8" r="1.5"/>' },
  { naam: "Koersmaker", tel: "prijzen", doel: 25, punten: 50, uitleg: "25 prijzen doorgegeven", icoon: '<path d="M4 20h16"/><path d="M5 16l4-5 4 3 6-8"/>' },
  { naam: "Ontdekker", tel: "ontdekt", doel: 1, punten: 15, uitleg: "Eerste prijs van een kroeg", icoon: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>' },
  { naam: "Pionier", tel: "ontdekt", doel: 10, punten: 75, uitleg: "Eerste prijs van 10 kroegen", icoon: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>' },
  { naam: "Controleur", tel: "controles", doel: 10, punten: 25, uitleg: "10 keer klopt nog", icoon: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.5l2.7 2.7L16 9.5"/>' },
  { naam: "Stofblazer", tel: "oude_controles", doel: 5, punten: 30, uitleg: "5 oude prijzen (90+ dagen) gecontroleerd", icoon: '<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v4h4"/><path d="M12 8v4l2.5 1.5"/>' },
  { naam: "Bevestiger", tel: "gegeven", doel: 10, punten: 25, uitleg: "10 meldingen bevestigd", icoon: '<path d="M2.5 13l4 4 7-8"/><path d="M10.5 16l1 1 9-10"/>' },
  { naam: "Twee paar ogen", tel: "gegeven", doel: 50, punten: 50, uitleg: "50 meldingen bevestigd", icoon: '<circle cx="7.5" cy="12" r="3.5"/><circle cx="16.5" cy="12" r="3.5"/><path d="M11 12h2"/>' },
  { naam: "Betrouwbaar", tel: "ontvangen", doel: 10, punten: 50, uitleg: "10 keer bevestigd door anderen", icoon: '<path d="M12 3l7.5 3v5.5c0 4.5-3.2 8.2-7.5 9.5-4.3-1.3-7.5-5-7.5-9.5V6z"/><path d="M8.8 12l2.2 2.2 4.2-4.4"/>' },
  { naam: "Fotograaf", tel: "fotos", doel: 5, punten: 25, uitleg: "5 foto's van prijslijsten", icoon: '<path d="M4 8h3.5L9 5.5h6L16.5 8H20v11H4z"/><circle cx="12" cy="13.2" r="3.3"/>' },
  { naam: "Paparazzi", tel: "fotos", doel: 25, punten: 60, uitleg: "25 foto's van prijslijsten", icoon: '<path d="M4 9h3.5L9 6.5h6L16.5 9H20v10H4z"/><circle cx="12" cy="14" r="3"/><path d="M12 3v1.5M18 5l-1 1M6 5l1 1"/>' },
  { naam: "Stille getuige", tel: "kaartfotos", doel: 3, punten: 20, uitleg: "3 losse foto's van een kaart", icoon: '<path d="M6 4h9l3 3v13H6z"/><path d="M9 11h6M9 15h4"/>' },
  { naam: "Ter plaatse", tel: "ter_plaatse", doel: 10, punten: 30, uitleg: "10 bijdragen binnen 75 m van de kroeg", icoon: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>' },
  { naam: "Buurtverkenner", tel: "wijken", doel: 5, punten: 30, uitleg: "Bijgedragen in 5 verschillende wijken", icoon: '<path d="M12 3l8 4.5-8 4.5-8-4.5z"/><path d="M4 12l8 4.5 8-4.5"/><path d="M4 16.5l8 4.5 8-4.5"/>' },
  { naam: "Intercity", tel: "steden", doel: 3, punten: 40, uitleg: "Bijgedragen in 3 verschillende steden", icoon: '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8 18h5a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h5"/>' },
  { naam: "Burgemeester", tel: "burgemeesters", doel: 1, punten: 50, uitleg: "Een stad aangevraagd die meedoet", icoon: '<path d="M3 20h18"/><path d="M5 20V10l4-2v12"/><path d="M9 20V6l6-3v17"/><path d="M15 20V9l4 2v9"/>' },
  { naam: "Kaartenmaker", tel: "kaartenmakers", doel: 1, punten: 25, uitleg: "Een ontbrekende kroeg toegevoegd", icoon: '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><path d="M12 7.5v5M9.5 10h5"/>' },
  { naam: "Opruimdienst", tel: "kroegmeldingen", doel: 3, punten: 20, uitleg: "3 kroegmeldingen bevestigd", icoon: '<path d="M4 19h16"/><path d="M15 4l5 5-9 9H6v-5z"/>' },
  { naam: "Liefdeswerk", tel: "maanden", doel: 3, punten: 40, uitleg: "In 3 verschillende maanden bijgedragen", icoon: '<path d="M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z"/>' },
  { naam: "Nachtwacht", tel: "nacht", doel: 5, punten: 15, uitleg: "5 bijdragen tussen 00:00 en 06:00", icoon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>' },
  { naam: "Tegen de stroom in", tel: "dalingen", doel: 1, punten: 25, uitleg: "Een bevestigde prijsdaling doorgegeven", icoon: '<path d="M4 6l6 6 4-4 6 6"/><path d="M15 14h5v-5"/>' },
  { naam: "De aanhouder wint", tel: "aanhouder", doel: 1, punten: 20, uitleg: "Na een weerlegde melding toch 10 bevestigd", icoon: '<path d="M12 4l2.5 5 5.5.8-4 3.9.9 5.5L12 16.6 7.1 19.2 8 13.7 4 9.8l5.5-.8z"/><path d="M8 21h8"/>' },
  { naam: "Guinnesskenner", tel: "guinness", doel: 1, punten: 0, uitleg: "Een Guinnessprijs doorgegeven", icoon: '<path d="M7 4h10l-1.5 16h-7z"/><path d="M7.4 8.5h9.2"/>' },
];

// Tellers voor de badges. Check-ins en ontdekte kroegen heeft de app al; de rest komt uit laadBadges().
function badgeTellers() {
  let checkins = 0;
  for (const m of state.mijn.values()) checkins += m.keer;
  return { checkins, kroegen: state.mijn.size, ontdekt: state.profiel?.ontdekt ?? 0, ...state.badgeTellers };
}

// Ingeklapt een strook met je behaalde badges; uitgeklapt alle badges met je voortgang
function badgesHtml() {
  const t = badgeTellers();
  const lijst = BADGES.map((b) => ({ ...b, n: t[b.tel] ?? 0 })).map((b) => ({ ...b, behaald: b.n >= b.doel }));
  const behaald = lijst.filter((b) => b.behaald);
  const icoon = (b) => `<span class="ic"><svg viewBox="0 0 24 24" aria-hidden="true">${b.icoon}</svg></span>`;
  return `<details class="uitklap awards-blok" data-onthoud="badges"${uitgeklapt("badges")}>
    <summary><span class="uitklap-kop">Badges · ${behaald.length} van ${lijst.length}</span>
      <span class="awards-strook" aria-hidden="true">${behaald.map((b) => `<span class="award behaald klein" title="${esc(b.naam)}">${icoon(b)}</span>`).join("")}</span></summary>
    <div class="awards">${lijst.map((b) => `<div class="award${b.behaald ? " behaald" : ""}">
      ${icoon(b)}
      <b>${b.naam}</b><span>${b.uitleg}</span>${b.punten ? `<span class="award-pt">+${b.punten} punten</span>` : ""}${!b.behaald && b.doel > 1 ? `<span class="vg">${b.n}/${b.doel}</span>` : ""}</div>`).join("")}</div>
  </details>`;
}

// Uitklapblokken met data-onthoud blijven open als het scherm opnieuw wordt getekend (bijvoorbeeld door realtime)
const uitgeklapt = (naam) => (state.uitgeklapt.has(naam) ? " open" : "");

// Tellers die de app nog niet heeft, in een keer via speler_badge_tellers. Hooguit eens per 15 seconden.
let badgesGeladen = 0;
async function laadBadges() {
  const uid = state.sessie?.user?.id;
  if (!uid || Date.now() - badgesGeladen < 15000) return;
  badgesGeladen = Date.now();
  const { data, error } = await sb.rpc("speler_badge_tellers", { p_uid: uid });
  if (error || !data) return;
  state.badgeTellers = data;
  const el = $("#badges");
  if (el) { const html = badgesHtml(); if (el.innerHTML !== html) el.innerHTML = html; }
}

function mijnKroegenHtml() {
  const alle = state.stadKroegen;
  const mijn = alle.filter((k) => state.mijn.has(k.id)).map((k) => ({ ...k, ...state.mijn.get(k.id) }));
  const pct = alle.length ? Math.round((mijn.length / alle.length) * 100) : 0;
  const kop = `<h2 style="margin-top:22px">Mijn kroegen</h2>
    <div class="muted small">Waar jij hebt ingecheckt. Alleen jij ziet dit.</div>`;
  if (!mijn.length) {
    return `${kop}<div class="card"><b>Nog nergens ingecheckt</b>
      <div class="muted small" style="margin-top:4px">Open een kroeg als je er bent en tik op Inchecken (binnen ${INCHECK_M} m), het liefst met de prijs van je pils. Zo speel je de kroeg vrij op jouw eigen kaart.</div>
      <div class="btns"><button class="btn" data-tocht-open="nieuw">Plan een tocht langs nieuwe kroegen</button></div></div>`;
  }

  // Wijken: hoeveel kroegen per wijk je hebt bezocht.
  const perWijk = new Map();
  for (const k of alle) {
    if (!k.wijk) continue;
    const w = perWijk.get(k.wijk) ?? { naam: k.wijk, kroegen: 0, bezocht: 0 };
    w.kroegen++; if (state.mijn.has(k.id)) w.bezocht++;
    perWijk.set(k.wijk, w);
  }
  const wijken = [...perWijk.values()].sort((a, b) => b.bezocht - a.bezocht || b.kroegen - a.kroegen);
  const wijkenBezocht = wijken.filter((w) => w.bezocht).length;

  const checkins = mijn.reduce((n, k) => n + k.keer, 0);
  const vaste = [...mijn].sort((a, b) => b.keer - a.keer || new Date(b.laatst) - new Date(a.laatst))[0];
  const metPrijs = mijn.filter((k) => k.per25_cent);
  const goedkoopst = [...metPrijs].sort((a, b) => a.per25_cent - b.per25_cent)[0];
  // Jouw index: de mediaan van de kroegen waar je was, naast de Pilsindex van de stad
  const eigenIndex = mediaan(mijn.map((k) => prijsPer25(k)).filter(Boolean));
  const pilsindex = state.koers.index?.nu;
  const eerste = mijn.reduce((a, k) => (!a || k.eerste < a ? k.eerste : a), null);
  const laatst = mijn.reduce((a, k) => (!a || k.laatst > a ? k.laatst : a), null);
  const sindsDagen = dagen(laatst);
  const nieuwInBuurt = state.pos
    ? alle.filter((k) => !state.mijn.has(k.id)).map((k) => ({ k, d: afstand(state.pos, [k.lon, k.lat]) })).sort((a, b) => a.d - b.d).slice(0, 3)
    : [];

  return `${kop}
    <div class="statgrid" style="margin-top:12px">
      <div class="card stat"><b class="goud">${mijn.length}</b><span>${mijn.length === 1 ? "kroeg" : "kroegen"}, ${pct}% van ${esc(stadNaam)}</span></div>
      <div class="card stat"><b>${checkins}</b><span>check-ins</span></div>
      ${eigenIndex ? `<div class="card stat"><b>${euro(eigenIndex)}</b><span>jouw index${pilsindex ? `, ${deltaHtml(eigenIndex - pilsindex)} t.o.v. de stad` : ""}</span></div>` : ""}
      <div class="card stat"><b>${eerste ? new Date(eerste).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" }) : ""}</b><span>eerste check-in</span></div>
    </div>
    <div class="btns"><button class="btn" data-mijn-kaart>Toon op mijn kaart</button></div>
    ${wijken.length ? `<details class="uitklap" data-onthoud="wijken"${uitgeklapt("wijken")}>
      <summary><span class="uitklap-kop">Wijken bezocht · ${wijkenBezocht} van ${wijken.length}</span></summary>
      <div class="card" style="padding:4px 14px">${wijken.map((w) => `<div class="wijkrij ${w.bezocht ? "" : "leeg"}">
      <div style="display:flex;justify-content:space-between"><span>${esc(w.naam)}</span><span class="small muted">${w.bezocht}/${w.kroegen}</span></div>
      <div class="bar"><span style="width:${(w.bezocht / w.kroegen) * 100}%"></span></div></div>`).join("")}</div>
    </details>` : ""}
    ${vaste && vaste.keer > 1 ? `<button class="row" data-kroeg="${vaste.id}"><span class="row-main"><span class="row-sub">Vaste stek</span><span class="row-title">${esc(vaste.naam)}</span></span><span class="price">${vaste.keer}<small>keer</small></span></button>` : ""}
    ${goedkoopst ? `<button class="row" data-kroeg="${goedkoopst.id}"><span class="row-main"><span class="row-sub">Goedkoopste waar je was</span><span class="row-title">${esc(goedkoopst.naam)}</span></span><span class="price">${spelPrijs(goedkoopst)}<small>per vaasje</small></span></button>` : ""}

    <h3>Volgende kroegentocht</h3>
    <div class="card nacht-kaart">
      <div>Laatste check-in ${sindsDagen === 0 ? "vandaag" : sindsDagen === 1 ? "gisteren" : `${sindsDagen} dagen geleden`}</div>
      <div class="small">Nog ${alle.length - mijn.length} kroegen in ${esc(stadNaam)} waar je niet bent geweest.</div>
      <div class="btns"><button class="btn primary" data-tocht-open="nieuw">Plan een tocht langs nieuwe kroegen</button></div>
    </div>
    ${nieuwInBuurt.length ? `<div class="muted small" style="margin-top:4px">Dichtbij en nog niet bezocht</div>
      <ul class="list">${nieuwInBuurt.map(({ k, d }) => `<li><button class="row" data-kroeg="${k.id}"><span class="dot ${kroegVersheid(k)}"></span>
        <span class="row-main"><span class="row-title">${esc(k.naam)}</span><span class="row-sub">${meters(d)}${k.wijk ? ` · ${esc(k.wijk)}` : ""}</span></span>
        ${k.per25_cent ? `<span class="price">${spelPrijs(k)}<small>per vaasje</small></span>` : ""}</button></li>`).join("")}</ul>` : ""}`;
}

// Kroegentocht: een route langs de goedkoopste kroegen of langs kroegen waar je nog niet was.
function planTocht(soort = state.tocht?.soort ?? "goedkoop", aantal = state.tocht?.aantal ?? 4) {
  if (soort === "nieuw" && !state.sessie) soort = "goedkoop";
  const start = state.pos ?? stadCentrum();
  let kandidaten = state.kroegen.filter((k) => afstand(start, [k.lon, k.lat]) <= TOCHT_STRAAL_M);
  if (soort === "goedkoop") kandidaten = kandidaten.filter((k) => k.per25_cent).sort((a, b) => a.per25_cent - b.per25_cent).slice(0, aantal);
  else kandidaten = kandidaten.filter((k) => !state.mijn.has(k.id));
  // Volgorde: steeds de dichtstbijzijnde volgende kroeg (hemelsbreed).
  const stops = [];
  let hier = start;
  while (stops.length < aantal && kandidaten.length) {
    let best = 0;
    kandidaten.forEach((k, i) => { if (afstand(hier, [k.lon, k.lat]) < afstand(hier, [kandidaten[best].lon, kandidaten[best].lat])) best = i; });
    const k = kandidaten.splice(best, 1)[0];
    stops.push(k); hier = [k.lon, k.lat];
  }
  state.tocht = { soort, aantal, stops, start, vanaf: state.pos ? "jij" : "centrum" };
  kaartBijwerken({ kroegen: false, ik: false, stijl: false });
}

function tochtView() {
  const t = state.tocht;
  const S = [["goedkoop", "Goedkoopst"], ...(state.sessie ? [["nieuw", "Nog niet bezocht"]] : [])];
  let vorige = t.start, totaal = 0;
  const rijen = t.stops.map((k, i) => {
    const d = afstand(vorige, [k.lon, k.lat]); totaal += d; vorige = [k.lon, k.lat];
    return `<li><button class="row" data-kroeg="${k.id}"><span class="nr">${i + 1}</span>
      <span class="row-main"><span class="row-title">${codeHtml(k.id)}${esc(k.naam)}</span><span class="row-sub">${meters(d)}${k.wijk ? ` · ${esc(k.wijk)}` : ""}${state.mijn.has(k.id) ? " · bezocht" : state.sessie ? " · nieuw voor jou" : ""}</span></span>
      ${k.per25_cent ? `<span class="price">${spelPrijs(k)}<small>per vaasje</small></span>` : ""}</button></li>`;
  }).join("");
  return `<button class="back" data-tocht-sluit>‹ Terug</button>
    <h2>Kroegentocht</h2>
    <div class="muted small">${t.vanaf === "jij" ? "Vanaf jouw locatie" : `Vanaf het centrum van ${esc(stadNaam)}`}, kroegen binnen ${meters(TOCHT_STRAAL_M)}.
      ${t.vanaf === "jij" ? "" : `<button class="linkbtn" data-tocht-locatie>Gebruik mijn locatie</button>`}</div>
    ${S.length > 1 ? `<label class="veld">Langs</label>
    <div class="seg">${S.map(([id, n]) => `<button type="button" data-tocht-soort="${id}" aria-pressed="${id === t.soort}">${n}</button>`).join("")}</div>` : ""}
    <label class="veld">Aantal kroegen</label>
    <div class="seg">${[3, 4, 5, 6].map((n) => `<button type="button" data-tocht-aantal="${n}" aria-pressed="${n === t.aantal}">${n}</button>`).join("")}</div>
    ${t.stops.length ? `<ul class="list" style="margin-top:12px">${rijen}</ul>
      <div class="small muted" style="margin-top:8px">Ongeveer ${meters(totaal)} lopen (hemelsbreed).</div>
      <div class="btns"><button class="btn primary" data-tocht-kaart>Toon op de kaart</button></div>`
    : `<div class="empty">${t.soort === "nieuw" ? "Je bent overal in de buurt al geweest. Knap!" : "Nog geen prijzen in de buurt."}</div>`}
    <p class="small muted">Check bij elke kroeg in en speel hem vrij op jouw kaart. Geniet, maar drink met mate: inchecken kan ook met een fris.</p>`;
}

// ---------------------------------------------------------------------------
// Acties
// ---------------------------------------------------------------------------

function fotoUrl(pad) {
  return sb.storage.from("prijslijsten").getPublicUrl(pad).data.publicUrl;
}

function locatie(timeout = 8000) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => { state.pos = [p.coords.longitude, p.coords.latitude]; map.getSource("ik")?.setData(ikGeojson()); mist.bij(); resolve(state.pos); },
      () => resolve(null),
      { enableHighAccuracy: true, timeout, maximumAge: 30000 });
  });
}

async function openKroeg(id) {
  const numId = Number(id);
  state.selected = numId;
  state.form = null; state.aanbodForm = null; state.tijdenForm = null; state.info = null;
  let k = kroegById(numId);
  if (!k) {
    state.kroegLaden = numId;
    draw();
    if (!wide()) setDetent("half");
    body.scrollTop = 0;
    const { data } = await sb.from("kroeg_kaart").select("gemeente").eq("id", numId).maybeSingle();
    if (data?.gemeente && state.selected === numId) {
      await laadSteden([data.gemeente]);
      k = kroegById(numId);
    }
    if (state.kroegLaden === numId) state.kroegLaden = null;
    if (state.selected !== numId) return;
  }
  if (k) map.easeTo({ center: [k.lon, k.lat], zoom: Math.max(map.getZoom(), 15.5), duration: 600, padding: wide() ? { left: 400 } : { bottom: innerHeight * 0.5 } });
  kaartBijwerken({ kroegen: false, tocht: false, ik: false, stijl: false });
  draw();
  if (!wide()) setDetent("half");
  body.scrollTop = 0;
}

function sluitKroeg() {
  state.selected = null; state.kroegLaden = null; state.form = null; state.aanbodForm = null; state.tijdenForm = null; state.info = null;
  kaartBijwerken({ kroegen: false, tocht: false, ik: false, stijl: false }); draw();
  if (!wide()) setDetent(state.tab === "kaart" ? "half" : "full");
}

async function deelKroeg() {
  const k = kroegById(state.selected);
  if (!k) return;
  let prijs;
  if (guinnessAan()) {
    const pint = perPint(soortIn(k.id, GUINNESS));
    prijs = pint ? `Guinness ${euro(pint)} per pint` : (TAAL === "en" ? "No Guinness price yet" : "Nog geen Guinness-prijs");
  } else if (k.open_prijs_cent && vanMenukaart(k)) {
    prijs = `${euro(k.open_prijs_cent)} (${k.open_volume_cl} cl, ${TAAL === "en" ? "menu" : "menukaart"})`;
  } else if (k.open_prijs_cent && !inQuarantaine(k)) {
    prijs = `${euro(k.open_prijs_cent)} (${k.open_volume_cl} cl, ${TAAL === "en" ? "not confirmed yet" : "nog niet bevestigd"})`;
  } else if (k.huidig_prijs_cent) {
    prijs = `${euro(k.huidig_prijs_cent)} (${k.huidig_volume_cl} cl${k.huidig_merk ? `, ${k.huidig_merk}` : ""})`;
  } else {
    prijs = TAAL === "en" ? "No beer price yet" : "Nog geen bierprijs bekend";
  }
  const plek = [k.adres, k.wijk, k.gemeente].filter(Boolean).join(", ") || `${k.lat.toFixed(5)}, ${k.lon.toFixed(5)}`;
  const url = `${location.origin}/?kroeg=${k.id}`;
  const text = `${k.naam} (${plek}): ${prijs}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: k.naam, text, url });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(`${text}\n${url}`);
    toast("Deellink gekopieerd");
  } catch {
    toast("Delen is in deze browser niet beschikbaar");
  }
}

// Terug van een losse pagina (regels, over, beheer, een gesprek, een speler). Uit een gesprek of speler ga je terug naar waar je het opende.
function sluitPagina() {
  if (state.pagina === "speler") {
    const terug = state.spelerTerug;
    state.pagina = terug?.pagina ?? null;
    state.selected = terug?.selected ?? null;
    state.spelerTerug = null;
    state.spelerId = null;
    state.spelerData = null;
    kaartBijwerken({ kroegen: false, tocht: false, ik: false, stijl: false });
    draw();
    if (!wide()) setDetent(state.selected != null || (!state.pagina && state.tab === "kaart") ? "half" : "full");
    return;
  }
  state.pagina = state.pagina === "bericht" ? state.paginaTerug : null;
  state.paginaTerug = null; state.bericht = null;
  draw();
  if (!wide()) setDetent(!state.pagina && state.tab === "kaart" ? "half" : "full");
}

function setTab(t) {
  if (t !== "ik") state.terugNaar = null;
  state.pagina = null; state.paginaTerug = null; state.spelerId = null; state.spelerData = null; state.spelerTerug = null;
  state.tab = t; state.selected = null; state.kroegLaden = null; state.form = null; state.aanbodForm = null; state.tijdenForm = null; state.info = null; state.tocht = null;
  document.querySelectorAll("#tabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tab === t)));
  kaartBijwerken({ kroegen: false, ik: false, stijl: false }); draw(); body.scrollTop = 0;
  if (t === "ik") laadBerichten().then(vulBerichten);
  // Alleen Kaart deelt het scherm met de kaart; Beurs, Ranglijst en Ik openen meteen helemaal
  if (!wide()) setDetent(t === "kaart" ? "half" : "full");
}

// Punten voor een melding krijg je meteen (trigger punten_bij_melding); ze gaan eraf als de melding wordt weerlegd
const meldPunten = (g) => Math.round((g.soort === "eerst" ? 50 : 30) * (g.ter_plaatse ? 1.5 : 1)) + (g.foto_pad ? 5 : 0);

// Leest het prijsformulier; bij een fout een melding en null
function leesPrijs(form) {
  const fd = new FormData(form);
  const guinness = state.form?.soort === GUINNESS;
  const merk = guinness ? "Guinness" : fd.get("merk") === "_anders" ? String(fd.get("merkAnders") ?? "").trim() : String(fd.get("merk"));
  const prijs = Math.round(parseFloat(String(fd.get("prijs")).replace(",", ".")) * 100);
  const cl = gekozenCl();
  if (!merk || merk.length < 2) return toast("Vul een merk in"), null;
  if (!cl) return toast("Vul de inhoud van het glas in, tussen 15 en 100 cl"), null;
  if (!Number.isFinite(prijs) || prijs < 50 || prijs > 2500) return toast("Vul een prijs tussen €0,50 en €25 in"), null;
  return { merk, cl, prijs, foto: guinness ? null : fd.get("foto"), datum: state.profiel?.is_beheerder ? String(fd.get("datum") || "") || null : null };
}

// Een foto van de kaart naar de opslag, in de eigen map van de speler; geeft het pad terug
async function uploadFoto(k, bestand) {
  const file = await verkleinFoto(bestand);
  if (file.size > 5 * 1024 * 1024) throw new Error("De foto is groter dan 5 MB. Kies een kleinere.");
  const ext = file.type === "image/jpeg" ? "jpg" : (file.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
  const pad = `${state.sessie.user.id}/${k.id}-${Date.now()}.${ext}`;
  const { error } = await sb.storage.from("prijslijsten").upload(pad, file, { contentType: file.type, upsert: false });
  if (error) throw error;
  return pad;
}

// Los van een prijs een foto van de kaart bij de kroeg zetten (meld_foto, geen punten)
async function verstuurKaartFoto(invoer) {
  const k = kroegById(state.selected);
  const bestand = invoer.files?.[0];
  invoer.value = "";
  if (!k || !bestand) return;
  if (!bestand.type.startsWith("image/")) return toast("Kies een foto");
  const knop = body.querySelector("[data-kaartfoto]");
  if (knop) { knop.disabled = true; knop.textContent = "Foto uploaden…"; }
  let pad = null;
  try {
    if (!(await zorgVoorSpeler())) return;
    pad = await uploadFoto(k, bestand);
    const { data, error } = await sb.rpc("meld_foto", { p_kroeg_id: k.id, p_pad: pad });
    if (error) throw error;
    pad = null;
    toast("Foto toegevoegd, bedankt", data?.punten || null);
    badgesGeladen = 0;
    laadProfiel(); // het saldo onder Ik (inclusief eventuele badgepunten) klopt dan meteen
  } catch (e) {
    if (pad) sb.storage.from("prijslijsten").remove([pad]); // niet vastgelegd: de upload weer opruimen
    toast(await leesFout(e));
  } finally {
    if (state.selected === k.id && !state.form && !state.aanbodForm && !state.tijdenForm) draw();
  }
}

// De foto's van de kaart bij een kroeg, nieuwste eerst
async function laadKaartFotos(id) {
  const { data, error } = await sb.from("kroeg_foto_overzicht").select("id,pad,op,door,door_id").eq("kroeg_id", id).order("op", { ascending: false }).limit(12);
  const el = $("#kaartfotos");
  // Bestaat het overzicht nog niet (migratie nog niet uitgevoerd), dan blijft de app gewoon werken
  if (state.selected !== id || !el || error) return;
  if (!data?.length) { el.innerHTML = ""; return; }
  const uid = state.sessie?.user?.id;
  el.innerHTML = `<h3>Foto's van de kaart</h3><div class="kaartfotos">${data.map((f) => `<div class="kaartfoto"><button type="button" data-foto="${esc(fotoUrl(f.pad))}">
    <img src="${esc(fotoUrl(f.pad))}" alt="Foto van de kaart" loading="lazy"></button><span class="small muted">${spelerKnop(f.door_id, f.door ?? "Onbekend", { klein: true })}, ${wanneer(f.op)}</span>
    ${uid && f.door_id === uid ? `<button type="button" class="linkbtn small" data-foto-weg="${f.id}">Verwijderen</button>` : ""}</div>`).join("")}</div>`;
}

// Je eigen foto van de kaart verwijderen (verwijder_foto); de punten ervoor gaan eraf, het bestand gaat uit de opslag
async function verwijderKaartFoto(id) {
  if (!(await vraag("Deze foto verwijderen? Kreeg je er punten voor, dan gaan die eraf.", "Verwijderen"))) return;
  const { data: pad, error } = await sb.rpc("verwijder_foto", { p_id: id });
  if (error) return toast(await leesFout(error));
  if (pad) sb.storage.from("prijslijsten").remove([pad]); // niet wachten: het bestand opruimen mag mislukken
  toast("Foto verwijderd");
  badgesGeladen = 0;
  await Promise.all([laadKaartFotos(state.selected), laadProfiel()]);
}

// Vandaag als jjjj-mm-dd in de lokale tijd, voor het datumveld
const vandaagDatum = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

async function meldPrijs(k, w, pos) {
  let foto_pad = null;
  if (w.foto && w.foto.size) foto_pad = await uploadFoto(k, w.foto);
  const { data, error } = await sb.rpc("meld_prijs", {
    p_kroeg_id: k.id, p_merk: w.merk, p_volume_cl: w.cl, p_prijs_cent: w.prijs,
    p_lat: pos?.[1] ?? null, p_lon: pos?.[0] ?? null, p_foto_pad: foto_pad, ...(w.datum ? { p_datum: w.datum } : {}),
  });
  if (error) throw error;
  return data;
}

// Inchecken met de prijs van je pils ("klopt", een andere prijs of zonder prijs), of van afstand een prijs doorgeven.
// Ter plaatse is een melding of "klopt nog" in de database vanzelf ook een check-in; anders checken we hier apart in.
async function verstuurIncheck(keuze, form, knop) {
  const k = kroegById(state.selected);
  if (!k) return;
  const guinness = state.form.soort === GUINNESS;
  const w = keuze === "prijs" ? leesPrijs(form) : null;
  if (keuze === "prijs" && !w) return;
  // Een beheerder die een datum kiest, geeft de prijs van afstand door: geen locatie en geen check-in
  const hier = state.form.hier && !w?.datum, b = guinness ? null : bekendePrijs(k);
  const tekst = knop.textContent;
  form.querySelectorAll("button").forEach((x) => (x.disabled = true));
  const klaar = (msg) => { form.querySelectorAll("button").forEach((x) => (x.disabled = false)); knop.textContent = tekst; if (msg) toast(msg); };
  let pos = null;
  if (hier) {
    knop.textContent = "Locatie zoeken…";
    pos = await locatie(10000);
    if (!pos) return klaar("Zet je locatie aan om in te checken");
    const d = afstand(pos, [k.lon, k.lat]);
    if (d > INCHECK_M) {
      klaar();
      const tekst = `Je bent ${meters(d)} van deze kroeg. Inchecken kan binnen ${INCHECK_M} m.`;
      if (keuze === "zonder") return toast(tekst);
      // GPS zit er vaak tientallen meters naast. Geef de prijs dan van afstand door, zonder punten voor ter plaatse.
      if (!(await vraag(`${tekst} Wil je de prijs doorgeven zonder in te checken?`, "Prijs doorgeven", { gevaar: false }))) return;
      state.form.hier = false;
      return verstuurIncheck(keuze, form, knop);
    }
  }
  knop.textContent = "Bezig…";
  if (!(await zorgVoorSpeler())) return klaar();
  const was = state.mijn.get(k.id), alIn = isVandaag(was?.laatst);
  const delen = [];
  let pts = null, vrij = false, bevestigd = false;
  try {
    if (guinness) {
      // Guinness levert geen punten op (meld_aanbod, beoordeel_aanbod); een nieuwe prijs vervangt de oude
      const a = soortIn(k.id, GUINNESS);
      if (keuze === "prijs") {
        const { error } = await sb.rpc("meld_aanbod", { p_kroeg_id: k.id, p_soort: GUINNESS, p_merk: null, p_volume_cl: w.cl, p_prijs_cent: w.prijs, ...(w.datum ? { p_datum: w.datum } : {}) });
        if (error) throw error;
        delen.push("Guinness-prijs gemeld");
      } else if (keuze === "klopt" && a?.prijs_cent && a.door_id !== state.sessie?.user?.id && magControleren()) {
        const { error } = await sb.rpc("beoordeel_aanbod", { p_aanbod_id: a.id, p_oordeel: "klopt" });
        if (error && !hier) throw error;
        if (!error) { delen.push("Bedankt voor het controleren"); bevestigd = true; }
      }
    } else if (keuze === "prijs") {
      const data = await meldPrijs(k, w, pos);
      vrij = data.soort === "eerst";
      delen.push(vrij ? `Eerste prijs van ${k.naam}!` : b?.soort === "melding" ? "Prijs gemeld, de vorige melding is vervangen" : "Prijs gemeld");
      pts = meldPunten(data);
      state.mijnControles.set(k.id, true);
      badgesGeladen = 0;
    } else if (keuze === "klopt" && b.soort === "menukaart") {
      const data = await meldPrijs(k, { merk: b.merk, cl: b.cl, prijs: b.prijs }, pos);
      delen.push("Je bent de indiener; nu nog een bevestiging van een andere speler");
      pts = meldPunten(data);
      vrij = true;
      state.mijnControles.set(k.id, true);
      badgesGeladen = 0;
    } else if (keuze === "klopt" && magControleren()) {
      const { data, error } = b.soort === "melding"
        ? await sb.rpc("beoordeel", { p_gebeurtenis: k.open_melding_id, p_oordeel: "klopt" })
        : await sb.rpc("klopt_nog", { p_kroeg_id: k.id, p_lat: pos?.[1] ?? null, p_lon: pos?.[0] ?? null });
      // Ter plaatse telt de check-in; is controleren nu niet mogelijk (eigen melding, al gecontroleerd deze week), dan niet erg
      if (error && !hier) throw error;
      if (!error) {
        delen.push(b.soort === "melding" ? (data === "bevestigd" ? "Bevestigd, de prijs staat erop" : "Oordeel opgeslagen") : "Bedankt voor het controleren");
        pts = b.soort === "melding" ? 5 : dagen(k.laatst_gecontroleerd) >= 90 ? 15 : 5;
        bevestigd = true;
        state.mijnControles.set(k.id, true);
        badgesGeladen = 0;
      }
    }
  } catch (e) {
    if (!hier) return klaar(await leesFout(e));
    delen.push(`Je prijs is niet doorgegeven: ${await leesFout(e)}`);
  }
  if (hier && !alIn) {
    await laadMijn();
    if (!isVandaag(state.mijn.get(k.id)?.laatst)) {
      const { error } = await sb.rpc("inchecken", { p_kroeg_id: k.id, p_lat: pos[1], p_lon: pos[0] });
      if (error) { await laadMijn(); return klaar(await leesFout(error)); }
    }
    delen.unshift(was ? `Ingecheckt bij ${k.naam}` : `Ingecheckt! ${k.naam} staat nu op jouw kaart`);
  }
  state.form = null;
  toast(delen.join(". ") || "Bedankt", pts);
  // Na een nieuwe check-in meteen naar Mijn kaart: daar trekt de mist rond de kroeg weg. Herladen gebeurt daarna.
  if (hier && !alIn) {
    const nu = new Date().toISOString();
    state.mijn.set(k.id, { kroeg_id: k.id, keer: (was?.keer ?? 0) + 1, eerste: was?.eerste ?? nu, laatst: nu });
    draw();
    toonOpMijnKaart(k, !was, bevestigd);
  } else {
    if (!wide() && state.selected != null) setDetent("half");
    if (vrij) vierVrij(k);
    else if (bevestigd) vierBevestigd(k);
  }
  await Promise.all([laadSteden([...geladen, stadNaam], true), laadStad(), laadMijn(), laadProfiel()]);
  if (!bezigMetTypen()) draw();
}

function toonOpMijnKaart(k, vier, bevestigd = false) {
  setModus("mijn");
  if (!wide()) setDetent("peek");
  if (!kaartKlaar) return;
  // De mist blijft dicht tot de kaart bij de kroeg is; dan trekt hij weg en dijt de kring uit
  if (vier) { mist.vier(k.id, 650); map.once("moveend", () => vierVrij(k, false)); }
  else if (bevestigd) map.once("moveend", () => vierBevestigd(k));
  map.easeTo({ center: [k.lon, k.lat], zoom: Math.max(map.getZoom(), 15), duration: 600, padding: wide() ? { left: 400 } : { bottom: innerHeight * 0.2 } });
}

async function wisMijn() {
  if (!(await vraag("Al je check-ins wissen? Je eigen kaart begint dan weer leeg. Je punten en meldingen blijven.", "Wissen"))) return;
  const { error } = await sb.from("incheckingen").delete().eq("gebruiker_id", state.sessie.user.id);
  if (error) return toast(await leesFout(error));
  toast("Je check-ins zijn gewist");
  await laadMijn();
  draw();
}

function toonTochtOpKaart() {
  const t = state.tocht;
  const pts = [t.start, ...t.stops.map((k) => [k.lon, k.lat])];
  const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
  if (!wide()) setDetent("peek");
  map.fitBounds(b, { padding: wide() ? { left: 420, top: 60, right: 60, bottom: 60 } : { top: 120, left: 40, right: 40, bottom: 190 }, maxZoom: 16.5, duration: 700 });
}

async function beoordeel(g, oordeel) {
  if (oordeel === "klopt_niet" && !(await vraag("Is deze prijs overduidelijk fout? Wordt de melding weerlegd, dan verliest de melder 20 punten. Is de prijs gewijzigd? Kies dan Andere prijs: die vervangt de melding zonder straf.", "Klopt niet"))) return;
  const k = kroegById(state.selected);
  const { data, error } = await sb.rpc("beoordeel", { p_gebeurtenis: g, p_oordeel: oordeel });
  if (error) return toast(await leesFout(error));
  toast(data === "bevestigd" ? "Bevestigd, de prijs staat erop" : data === "weerlegd" ? "Weerlegd" : "Oordeel opgeslagen", data === "wacht" ? null : 5);
  if (oordeel === "klopt" && k) {
    state.mijnControles.set(k.id, true);
    vierBevestigd(k);
  }
  badgesGeladen = 0;
  vernieuw();
}

// 1-tik "Klopt nog" direct op de kroegkaart, zonder omweg via het formulier of 8s GPS-wacht
async function snelKloptNog(knop) {
  const k = kroegById(state.selected);
  if (!k || !magControleren()) return;
  knop.disabled = true;
  const oud = (dagen(k.laatst_gecontroleerd) ?? 0) >= 90;
  const punten = oud ? 15 : 5;
  const pos = state.pos;
  const { error } = await sb.rpc("klopt_nog", { p_kroeg_id: k.id, p_lat: pos?.[1] ?? null, p_lon: pos?.[0] ?? null });
  if (error) {
    const msg = await leesFout(error);
    if (/deze week al/.test(msg)) {
      state.mijnControles.set(k.id, true);
      knop.textContent = "Deze week al gecontroleerd";
    } else {
      knop.disabled = false;
    }
    return toast(msg);
  }
  state.mijnControles.set(k.id, true);
  badgesGeladen = 0;
  vierBevestigd(k);
  toast("Bedankt voor het controleren", punten);
  await Promise.all([laadSteden([...geladen, stadNaam], true), laadStad(), laadProfiel()]);
  if (state.selected === k.id && !bezigMetTypen()) draw();
}

function twijfelBlok(k) {
  if (k.restaurant_oordeel !== "twijfel" || guinnessAan() || !kanBijdragen()) return "";
  const mijnStem = state.soortStemmen.get(k.id);
  if (mijnStem) {
    return `<div class="card twijfel-kaart" id="twijfelKaart">
      <div class="t">Kun je hier gewoon binnenlopen voor alleen een biertje?</div>
      <div class="small muted" style="margin-top:4px">${mijnStem === "kroeg" ? "Jouw stem: ook kroeg" : "Jouw stem: alleen restaurant"}</div>
    </div>`;
  }
  return `<div class="card twijfel-kaart" id="twijfelKaart">
    <div class="t">Kun je hier gewoon binnenlopen voor alleen een biertje?</div>
    <div class="small muted" style="margin-top:4px">Sommige zaken zijn vooral restaurant. Met twee stemmen van spelers blijft hij op de kaart of gaat hij eraf.</div>
    <div class="btns">
      <button type="button" class="btn" data-soort-stem="kroeg">Ja, ook kroeg</button>
      <button type="button" class="btn bad" data-soort-stem="restaurant">Alleen restaurant</button>
    </div>
  </div>`;
}

async function laadSoortStem(id) {
  const k = kroegById(id);
  const uid = state.sessie?.user?.id;
  if (!k || k.restaurant_oordeel !== "twijfel" || !uid || guinnessAan()) return;
  if (state.soortStemmen.has(id)) return;
  const { data, error } = await sb.from("kroeg_soort_stemmen").select("oordeel").eq("kroeg_id", id).eq("door_id", uid).maybeSingle();
  if (state.selected !== id || error || !data?.oordeel) return;
  state.soortStemmen.set(id, data.oordeel);
  const kaart = $("#twijfelKaart");
  if (kaart) kaart.outerHTML = twijfelBlok(k);
}

async function stemKroegSoort(knop, oordeel) {
  const k = kroegById(state.selected);
  if (!k) return;
  const knoppen = body.querySelectorAll("[data-soort-stem]");
  knoppen.forEach((b) => (b.disabled = true));
  if (!(await zorgVoorSpeler())) { knoppen.forEach((b) => (b.disabled = false)); return; }
  const { data, error } = await sb.rpc("stem_kroeg_soort", { p_kroeg_id: k.id, p_oordeel: oordeel });
  if (error) {
    knoppen.forEach((b) => (b.disabled = false));
    const msg = await leesFout(error);
    if (/al over gestemd/.test(msg)) {
      state.soortStemmen.delete(k.id);
      await laadSoortStem(k.id);
    }
    return toast(msg);
  }
  state.soortStemmen.set(k.id, oordeel);
  const nieuw = data?.nieuw_oordeel;
  if (nieuw === "restaurant") {
    toast("Bedankt, deze zaak is als restaurant van de kaart gehaald");
    await laadSteden([...geladen, stadNaam], true);
    return sluitKroeg();
  }
  if (nieuw === "kroeg") {
    k.restaurant_oordeel = "kroeg";
    toast("Bedankt, deze kroeg blijft op de kaart staan");
    await laadSteden([...geladen, stadNaam], true);
    if (state.selected === k.id && !bezigMetTypen()) draw();
    return;
  }
  toast("Bedankt voor je stem");
  const kaart = $("#twijfelKaart");
  if (kaart) kaart.outerHTML = twijfelBlok(k);
}

// Eventdelegatie
body.addEventListener("click", (e) => {
  const t = e.target.closest("[data-speler], button, a");
  if (!t) return;
  if (t.dataset.speler) return openSpeler(t.dataset.speler, t.dataset.spelerNaam);
  if (t.dataset.kroeg) return openKroeg(t.dataset.kroeg);
  if (t.dataset.snelKlopt !== undefined) return snelKloptNog(t);
  if (t.dataset.soortStem) return stemKroegSoort(t, t.dataset.soortStem);
  if (t.dataset.spelerFilter) { state.spelerFilter = t.dataset.spelerFilter; return draw(); }
  if (t.dataset.back !== undefined) return sluitKroeg();
  if (t.dataset.deel !== undefined) return deelKroeg();
  if (t.dataset.cancel !== undefined) { state.form = null; state.aanbodForm = null; state.tijdenForm = null; if (!wide() && state.selected != null) setDetent("half"); return draw(); }
  if (t.dataset.tijdenform !== undefined) { state.tijdenForm = {}; if (!wide()) setDetent("full"); return draw(); }
  if (t.dataset.doeMee !== undefined) { state.terugNaar = state.selected; return setTab("ik"); }
  if (t.dataset.oordeelMelding) return beoordeelMelding(Number(t.dataset.melding), t.dataset.oordeelMelding);
  if (t.dataset.aanbodform !== undefined) {
    // "Nieuwe prijs" begint bij het glas van de oude prijs; een ander glas dan pint of halve pint staat in het cl-veld
    const nieuw = t.dataset.aanbodform === "nieuw", cl = Number(t.dataset.glas) || PINT, gewoon = [PINT, 25].includes(cl);
    state.aanbodForm = { soort: GUINNESS, cl: gewoon ? cl : null, clTekst: gewoon ? "" : String(cl), nieuw };
    if (!wide()) setDetent("full");
    return draw();
  }
  if (t.dataset.guinnessUit !== undefined) return setGuinness(false);
  if (t.dataset.glasGuinness && state.aanbodForm) {
    state.aanbodForm.cl = Number(t.dataset.glasGuinness) || null;
    t.closest(".seg").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === t)));
    const veld = body.querySelector("[name=cl]");
    veld.hidden = !!state.aanbodForm.cl;
    if (!state.aanbodForm.cl) veld.focus();
    return;
  }
  if (t.dataset.oordeelAanbod) return beoordeelAanbod(Number(t.dataset.aanbod), t.dataset.oordeelAanbod);
  if (t.dataset.filterToggle !== undefined) { state.filterOpen = !state.filterOpen; return draw(); }
  if (t.dataset.filter) { state.filter = t.dataset.filter; state.limiet = 40; state.filterOpen = false; return draw(); }
  if (t.dataset.wisWijk !== undefined) { state.wijk = null; state.limiet = 40; return draw(); }
  if (t.dataset.wijk) return kiesWijk(t.dataset.wijk);
  if (t.dataset.meer !== undefined) { state.limiet += 40; return draw(); }
  if (t.dataset.locatieLijst !== undefined) return locatie().then((pos) => { if (!pos) toast("Locatie niet beschikbaar. Sta hem toe in de instellingen van je browser."); draw(); });
  if (t.dataset.meldingen) { state.meldingenAlle = t.dataset.meldingen === "true"; return beursView(); }
  if (t.dataset.beursLand) { state.beursLand = t.dataset.beursLand; return beursView(); }
  if (t.dataset.naarStad) return naarStad(t.dataset.naarStad);
  if (t.dataset.periode) { state.periode = t.dataset.periode; return rangView(); }
  if (t.dataset.form) {
    const k = kroegById(state.selected);
    if (!k) return;
    // Inchecken ("hier") vraagt de locatie; van afstand ("afstand") gaat er geen locatie mee.
    // In de Guinness-stand begint het formulier bij Guinness, anders bij pils.
    state.form = prijsFormulier(k, t.dataset.form === "hier", t.dataset.soort ?? (guinnessAan() ? GUINNESS : "pils"));
    // Vanuit een openstaande melding ("prijs gewijzigd") meteen naar de nieuwe prijs
    if (t.dataset.anders !== undefined) state.form.anders = true;
    // Het formulier helemaal open, zodat de prijs en de knop zonder scrollen in beeld zijn
    if (!wide()) setDetent("full");
    return draw();
  }
  if (t.dataset.soortForm && state.form) {
    const k = kroegById(state.selected);
    if (k && t.dataset.soortForm !== state.form.soort) state.form = prijsFormulier(k, state.form.hier, t.dataset.soortForm);
    return draw();
  }
  if (t.dataset.anderePrijs !== undefined && state.form) { state.form.anders = true; if (!wide()) setDetent("full"); return draw(); }
  if (t.dataset.incheck && state.form) return verstuurIncheck(t.dataset.incheck, t.closest("form"), t);
  if (t.dataset.cl && state.form) {
    state.form.clAnders = t.dataset.cl === "anders";
    if (!state.form.clAnders) state.form.cl = Number(t.dataset.cl);
    t.closest(".seg").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === t)));
    const veld = body.querySelector("[name=clAnders]");
    veld.hidden = !state.form.clAnders;
    if (state.form.clAnders) veld.focus();
    return prijsVoorbeeld();
  }
  if (t.dataset.wisMijn !== undefined) return wisMijn();
  if (t.dataset.stand) return kiesStand(t.dataset.stand);
  if (t.dataset.taal) {
    if (t.dataset.taal === TAAL) return;
    try { localStorage.setItem("bierkoers-taal", t.dataset.taal); } catch { /* privévenster: alleen voor nu */ }
    return location.reload();
  }
  if (t.dataset.mijnKaart !== undefined) { setModus("mijn"); if (!wide()) setDetent("peek"); return; }
  if (t.dataset.tochtOpen !== undefined) { planTocht(t.dataset.tochtOpen || undefined); draw(); body.scrollTop = 0; return; }
  if (t.dataset.tochtSluit !== undefined) { state.tocht = null; kaartBijwerken({ kroegen: false, ik: false, stijl: false }); return draw(); }
  if (t.dataset.tochtSoort) { planTocht(t.dataset.tochtSoort); return draw(); }
  if (t.dataset.tochtAantal) { planTocht(undefined, Number(t.dataset.tochtAantal)); return draw(); }
  if (t.dataset.tochtKaart !== undefined) return toonTochtOpKaart();
  if (t.dataset.tochtLocatie !== undefined) {
    return locatie().then((pos) => { if (!pos) return toast("Locatie niet beschikbaar"); planTocht(); draw(); });
  }
  if (t.dataset.oordeel) return beoordeel(Number(t.dataset.g), t.dataset.oordeel);
  // Alleen met een account; een anonieme speler heeft geen knop om uit te loggen
  if (t.dataset.logout !== undefined) return sb.auth.signOut();
  if (t.dataset.verwijder !== undefined) return verwijderAccount(t);
  if (t.dataset.nieuwecode !== undefined) return stuurCode(state.inlog.email, state.inlog.soort, t, state.inlog.naam);
  if (t.dataset.aanbieder) return inloggenMet(t.dataset.aanbieder, t);
  if (t.dataset.anderadres !== undefined) { state.inlog = null; state.nieuwAdres = null; return draw(); }
  if (t.dataset.import !== undefined) return importeer(t);
  if (t.dataset.stadOk !== undefined) return keurStad(t, t.dataset.stadOk, t.dataset.stadNaam);
  if (t.dataset.gemeente) return kiesGemeente(t.dataset.gemeente);
  if (t.dataset.stadNee !== undefined) return wijsStadAf(t, t.dataset.stadNee);
  if (t.dataset.ontbreekt !== undefined) return beginVoorstel();
  if (t.dataset.voorstelKaart) return toonVoorstel(Number(t.dataset.voorstelKaart));
  if (t.dataset.voorstelOk) return zetVoorstel(t, Number(t.dataset.voorstelOk), "goedgekeurd");
  if (t.dataset.voorstelNee) return zetVoorstel(t, Number(t.dataset.voorstelNee), "afgewezen");
  if (t.dataset.kaartfoto !== undefined) return $("#kaartFotoInvoer")?.click();
  if (t.dataset.fotoWeg) return verwijderKaartFoto(Number(t.dataset.fotoWeg));
  if (t.dataset.foto) return openFoto(t.dataset.foto);
  if (t.dataset.tekstenBewerken !== undefined) { teksten.zetBewerken(true); return toast("Tik op een tekst om hem aan te passen"); }
  if (t.dataset.tekstWis !== undefined) return teksten.wis(t.dataset.tekstWis).then(() => draw());
  if (t.dataset.uitleg !== undefined) return toonUitleg();
  if (t.dataset.regels !== undefined) { state.pagina = "regels"; if (!wide()) setDetent("full"); draw(); body.scrollTop = 0; return; }
  if (t.dataset.over !== undefined) { state.pagina = "over"; if (!wide()) setDetent("full"); draw(); body.scrollTop = 0; return; }
  if (t.dataset.sluitPagina !== undefined) return sluitPagina();
  if (t.dataset.pagina) { state.pagina = t.dataset.pagina; if (!wide()) setDetent("full"); draw(); body.scrollTop = 0; if (t.dataset.pagina === "beheer") laadBerichten().then(vulBerichten); return; }
  if (t.dataset.bericht) { state.paginaTerug = state.pagina; state.pagina = "bericht"; state.bericht = Number(t.dataset.bericht); if (!wide()) setDetent("full"); draw(); body.scrollTop = 0; return; }
  if (t.dataset.inbox) { state.inboxFilter = t.dataset.inbox; return vulBerichten(); }
  if (t.dataset.berichtStatus) return zetBerichtStatus(t, t.dataset.berichtStatus, t.dataset.berichtWijze || null, t.dataset.berichtId ? Number(t.dataset.berichtId) : state.bericht);
});

body.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const sp = e.target.closest("[data-speler][role='button']");
  if (!sp) return;
  e.preventDefault();
  e.stopPropagation();
  openSpeler(sp.dataset.speler, sp.dataset.spelerNaam);
});

// Wie iets gaat invullen, krijgt het hele blad te zien
body.addEventListener("focusin", (e) => {
  if (wide() || !e.target.matches("input, select, textarea")) return;
  if (!e.target.matches("[data-zoek]")) setDetent("full");
  // Wacht tot het blad open is en het toetsenbord staat, en zet het veld dan midden in beeld
  setTimeout(() => e.target.scrollIntoView({ block: "center", behavior: "smooth" }), 400);
});

// "toggle" bubbelt niet, maar is in de capture-fase wel te volgen
body.addEventListener("toggle", (e) => {
  const naam = e.target.dataset?.onthoud;
  if (naam) e.target.open ? state.uitgeklapt.add(naam) : state.uitgeklapt.delete(naam);
}, true);

body.addEventListener("change", (e) => {
  if (e.target.id === "stadKeuze") return kiesStad(e.target.value);
  if (e.target.id === "kaartFotoInvoer") return verstuurKaartFoto(e.target);
  if (e.target.name === "foto" && e.target.closest("#prijsForm")) {
    const img = $("#fotoVoorbeeld"), file = e.target.files?.[0];
    if (img.src) URL.revokeObjectURL(img.src);
    img.hidden = !file;
    if (file) img.src = URL.createObjectURL(file);
    $("#fotoNaam").textContent = file ? "Andere foto" : "Foto maken of kiezen";
    return;
  }
});

body.addEventListener("input", (e) => {
  if (e.target.matches("[data-zoek]")) {
    state.zoek = e.target.value;
    state.limiet = 40;
    const res = $("#lijstResultaat");
    if (res) res.innerHTML = lijstResultaatHtml();
    else draw();
  }
  if (e.target.matches("[data-gemeente-zoek]")) return toonGemeenten(e.target);
  // Kroeg ontbreekt: de invoer bewaren, zodat een nieuwe tekening (realtime) hem niet wist
  if (e.target.closest("#voorstelForm") && state.voorstel) state.voorstel[e.target.name] = e.target.value;
  if ((e.target.name === "prijs" || e.target.name === "clAnders") && e.target.closest("#prijsForm")) prijsVoorbeeld();
  if (e.target.name === "merk" && e.target.closest("#prijsForm")) {
    const anders = body.querySelector("[name=merkAnders]");
    anders.style.display = e.target.value === "_anders" ? "" : "none";
  }
});

body.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.id === "prijsForm") return verstuurIncheck("prijs", f, $("#verstuur"));
  if (f.id === "aanbodForm") return verstuurAanbod(f);
  if (f.id === "tijdenForm") return verstuurTijden(f);
  if (f.id === "kroegmeldingForm") return verstuurKroegmelding(f);
  if (f.id === "bugForm") return verstuurBug(f);
  if (f.id === "antwoordForm") return verstuurAntwoord(f);
  if (f.id === "stadForm") return verstuurStad(f);
  if (f.id === "voorstelForm") return verstuurVoorstel(f);
  if (f.id === "loginForm" || f.id === "aanmeldForm") {
    const fd = new FormData(f);
    const email = String(fd.get("email")).trim().toLowerCase();
    const naam = fd.has("naam") ? String(fd.get("naam")).trim() : undefined;
    onthouden.schrijf({ ...onthouden.lees(), email, ...(naam ? { naam } : {}) });
    // Een formulier voor inloggen en account maken: bestaat het account niet, dan biedt stuurCode er een aan (nieuwAdres)
    const soort = f.id === "aanmeldForm" ? "aanmelden" : "inloggen";
    return stuurCode(email, soort, f.querySelector("button[type=submit]"), naam);
  }
  // Nieuw account vanuit inloggen: hetzelfde als Account maken met dit e-mailadres. Het anonieme account
  // (zorgVoorSpeler) krijgt het e-mailadres; na de code kiest de speler zijn eigen naam (naamForm).
  if (f.id === "nieuwForm") {
    const email = state.nieuwAdres;
    if (!(await zorgVoorSpeler())) return;
    state.nieuwAdres = null;
    if (await stuurCode(email, "koppelen", f.querySelector("button[type=submit]"))) { await laadProfiel(); draw(); }
    return;
  }
  if (f.id === "codeForm") {
    const knop = f.querySelector("button[type=submit]");
    knop.disabled = true;
    const code = String(new FormData(f).get("code")).replace(/\D/g, "");
    const koppelen = state.inlog.soort === "koppelen";
    if (!koppelen) onthoudAnoniem();
    const { error } = await sb.auth.verifyOtp({ email: state.inlog.email, token: code, type: koppelen ? "email_change" : "email" });
    knop.disabled = false;
    if (error) return toast(vertaalAuthFout(error));
    state.inlog = null;
    // onAuthStateChange zet de sessie en tekent het scherm opnieuw
    if (koppelen) { await laadProfiel(); draw(); }
    toast(!koppelen ? "Je bent ingelogd"
      : state.profiel?.naam_vast === false ? "Je e-mailadres is gekoppeld. Kies nu je eigen spelersnaam" : "Je e-mailadres is gekoppeld. Je punten zijn bewaard");
    return;
  }
  if (f.id === "naamForm") {
    const naam = String(new FormData(f).get("naam")).trim();
    if (!(await vraag(`Wil je "${naam}" als spelersnaam? Je kunt hem daarna niet meer wijzigen.`, "Naam vastzetten", { gevaar: false }))) return;
    const { error } = await sb.from("profielen").update({ naam }).eq("id", state.sessie.user.id);
    if (error) return toast(error.code === "23505" ? "Die naam is al bezet" : error.code === "P0001" ? "Je spelersnaam staat al vast"
      : error.code === "42501" ? "Koppel eerst je e-mailadres om een eigen naam te kiezen" : "Opslaan lukte niet");
    toast("Naam opgeslagen");
    await laadProfiel(); draw();
  }
});

// Meespelen zonder account: de eerste bijdrage (prijs, check-in, Guinness, openingstijden, kroegmelding) of
// Account maken maakt ongemerkt een anoniem account van Supabase, met een vaste gebruikers-ID en een willekeurige
// naam uit de database (tap_tovenaar_62). Zo ontstaat alleen een account als er echt iets bewaard moet worden.
// De sessie blijft op dit apparaat bewaard (zoals een cookie). Maakt de speler later een account, dan krijgt
// hetzelfde account een e-mailadres: punten, check-ins en ranglijst blijven staan.
let anoniemBezig = null;
let sessieBekend = false; // pas na het starten: anders vervangt een vroege tik een bestaande sessie
let stilAangemeld = false; // het nieuwe anonieme account niet opnieuw tekenen midden in een bijdrage
async function zorgVoorSpeler() {
  if (state.sessie) return true;
  if (!sessieBekend) return false;
  if (!kanAnoniem()) { setTab("ik"); return false; }
  stilAangemeld = true;
  anoniemBezig ??= sb.auth.signInAnonymously().finally(() => { anoniemBezig = null; });
  const { data, error } = await anoniemBezig;
  if (error) {
    stilAangemeld = false;
    state.anoniemMislukt = true;
    toast(vertaalAuthFout(error));
    draw();
    return false;
  }
  state.sessie = data.session;
  return true;
}

// Stuurt een code per mail. "inloggen": bestaand account met e-mailadres. "koppelen": een anonieme speler
// koppelt zijn e-mailadres; het account met alle punten blijft hetzelfde. "aanmelden": nieuw account met
// e-mailadres, alleen als anonieme accounts in Supabase uit staan. Normaal beginnen nieuwe spelers anoniem
// (zorgVoorSpeler), dus inloggen maakt geen nieuw account aan. Hoort bij een e-mailadres nog geen account, dan
// bieden we er een aan (nieuwForm) in plaats van een weigering.
// De code typ je in de app: dat werkt ook als de mail op een ander apparaat of in een andere browser opengaat,
// en een virusscanner van het mailprogramma kan hem niet "opgebruiken" zoals bij een link.
// Geeft true als de code is verstuurd.
async function stuurCode(email, soort, knop, naam) {
  if (knop) knop.disabled = true;
  const terug = location.origin + location.pathname;
  const { error } = soort === "koppelen"
    ? await sb.auth.updateUser({ email }, { emailRedirectTo: terug })
    : await sb.auth.signInWithOtp({
      email,
      options: soort === "aanmelden"
        ? { shouldCreateUser: true, data: { naam }, emailRedirectTo: terug }
        : { shouldCreateUser: false, emailRedirectTo: terug },
    });
  if (knop) knop.disabled = false;
  if (error) {
    if (soort === "inloggen" && (kanAnoniem() || anoniem()) && /signups not allowed for otp/i.test(error.message ?? "")) {
      state.nieuwAdres = email;
      draw();
      return false;
    }
    toast(vertaalAuthFout(error));
    return false;
  }
  const nieuw = state.inlog == null;
  state.inlog = { ...state.inlog, email, soort, naam };
  if (nieuw) draw();
  else toast("Nieuwe code verstuurd. Gebruik de nieuwste mail.");
  return true;
}

async function importeer(knop) {
  knop.disabled = true;
  const data = await importeerStad({ gemeente: stadNaam }, knop);
  knop.disabled = false; knop.textContent = "Kroegen en wijken importeren";
  if (!data) return;
  toast(importTekst(data));
  vernieuw();
}

$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  // Nog eens op het open tabblad: blad helemaal open, of terug naar half
  if (b.dataset.tab === state.tab && state.selected == null && !wide()) return setDetent(sheet.dataset.detent === "full" ? "half" : "full");
  setTab(b.dataset.tab);
});
$("#guinness").addEventListener("click", () => setGuinness(!guinnessAan()));
$("#modus").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setModus(b.dataset.modus); });
$("#ticker").addEventListener("click", (e) => { const b = e.target.closest("[data-kroeg]"); if (b) openKroeg(b.dataset.kroeg); });
$("#hud").addEventListener("click", () => {
  if ((state.steden?.length ?? 0) > 1) return stadMenu();
  setTab(state.modus === "mijn" ? "ik" : "beurs"); if (!wide() && sheet.dataset.detent === "peek") setDetent("half"); });
$("#locate").addEventListener("click", async () => {
  const pos = await locatie();
  if (!pos) return toast("Locatie niet beschikbaar");
  map.easeTo({ center: pos, zoom: 16 });
  draw();
});

// ---------------------------------------------------------------------------
// Realtime: wijzigingen van andere spelers direct tonen
// ---------------------------------------------------------------------------

sb.channel("stad")
  .on("postgres_changes", { event: "INSERT", schema: "public", table: "gebeurtenissen" }, (p) => {
    if (p.new.door_id !== state.sessie?.user?.id) {
      const k = kroegById(p.new.kroeg_id);
      if (k) toast(p.new.soort === "check" ? `${k.naam} is net gecontroleerd` : p.new.soort === "eerst" ? `Eerste prijs bij ${k.naam}` : `Nieuwe prijs bij ${k.naam}`);
      // Iemand geeft de eerste prijs van een kroeg door: een gouden kring
      if (k && p.new.soort === "eerst") vierVrij(k);
    }
    vernieuw();
  })
  .on("postgres_changes", { event: "UPDATE", schema: "public", table: "gebeurtenissen" }, () => vernieuw())
  .on("postgres_changes", { event: "*", schema: "public", table: "kroegen" }, () => vernieuw())
  .on("postgres_changes", { event: "*", schema: "public", table: "kroeg_aanbod" }, () => vernieuw())
  .on("postgres_changes", { event: "*", schema: "public", table: "kroeg_meldingen" }, () => vernieuw())
  // Alleen een beheerder leest de voorstellen, dus alleen die hoort ervan
  .on("postgres_changes", { event: "*", schema: "public", table: "kroeg_voorstellen" }, () => { if (state.pagina === "beheer") laadBeheerVoorstellen(); })
  // Berichten: realtime volgt de leesregels, dus een speler hoort alleen over zijn eigen gesprekken
  .on("postgres_changes", { event: "*", schema: "public", table: "bugmeldingen" }, () => berichtenGewijzigd())
  .on("postgres_changes", { event: "INSERT", schema: "public", table: "bericht_antwoorden" }, () => berichtenGewijzigd())
  .subscribe();

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

sb.auth.onAuthStateChange((gebeurtenis, sessie) => {
  const vorigeId = state.sessie?.user?.id;
  state.sessie = sessie;
  if (sessie?.user?.id !== vorigeId) {
    state.soortStemmen.clear();
    state.mijnControles.clear();
    badgesGeladen = 0;
  }
  // Een ander account (of uitgelogd): het codeformulier is klaar. Bij koppelen en bij inloggen vanuit een
  // anonieme speler blijft de sessie tot de code is ingevuld; dan blijft het formulier staan.
  if (!sessie || (sessie.user.id !== vorigeId && state.inlog?.soort !== "koppelen")) state.inlog = null;
  // Elke nieuwe vernieuwingssleutel ook in de bewaarcookie; uitloggen wist hem
  if (sessie) bewaar.zet(sessie);
  else if (gebeurtenis === "SIGNED_OUT") bewaar.zet(null);
  // Tokenvernieuwing: niets opnieuw laden
  if (gebeurtenis === "TOKEN_REFRESHED") return;
  // Niet binnen deze callback op Supabase wachten: supabase-js houdt dan nog een slot vast en de app kan vastlopen.
  setTimeout(async () => {
    await Promise.all([laadProfiel().then(laadBerichten), laadMijn()]);
    if (stilAangemeld) { stilAangemeld = false; return; }
    if (sessie && !sessie.user.is_anonymous) samenvoegen(sessie.user.id);
    // Kwam de speler via "Doe mee" bij een kroeg? Dan terug naar die kroeg.
    if (sessie && gebeurtenis === "SIGNED_IN" && state.terugNaar != null) {
      const id = state.terugNaar;
      state.terugNaar = null;
      setTab("kaart");
      return openKroeg(id);
    }
    if (!bezigMetTypen()) draw();
  }, 0);
});

(async function start() {
  if (urlFout) {
    const f = urlFout.toLowerCase();
    toast(f.includes("otp") || f.includes("link")
      ? "Deze inloglink is verlopen of al gebruikt. Log in met de code uit de nieuwste mail."
      : f.includes("identity") && f.includes("exists")
        ? "Dit Apple- of Google-account hoort al bij een andere speler."
        : f.includes("access_denied") || f.includes("cancel")
          ? "Inloggen is afgebroken."
          : "Inloggen met Apple of Google lukte niet. Probeer het opnieuw of gebruik je e-mailadres.");
    history.replaceState(null, "", location.pathname);
    state.tab = "ik";
    document.querySelectorAll("#tabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tab === "ik")));
  }
  const { data } = await sb.auth.getSession();
  // Geen sessie in de browser: misschien wel in de bewaarcookie
  state.sessie = data.session ?? (await bewaar.herstel());
  await Promise.all([laadKroegen(), laadStad(), laadProfiel().then(laadBerichten), laadAanbieders(), laadBiersoorten(), laadMijn(), teksten.laad()]);
  sessieBekend = true; // nu weten we of er al een sessie is en of anonieme accounts in Supabase aanstaan
  koersen(); lichtkrant(); hud(); kaartBijwerken();
  draw();
  setDetent("half");
  if (startKroeg && !urlFout) {
    history.replaceState(null, "", location.pathname);
    await openKroeg(startKroeg);
  }
  try { if (!localStorage.getItem(INTRO) && !urlFout && !startKroeg) toonUitleg(); } catch { /* geen opslag: geen uitleg forceren */ }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
