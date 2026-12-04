// Openbare instellingen van de app. De publishable key mag in de browser staan:
// de toegang wordt geregeld door de RLS-regels in de database.
// Zet hier NOOIT de service_role- of secret-key of het databasewachtwoord.
export const SUPABASE_URL = "https://yzaootlrhxzyxtvacrot.supabase.co";
export const SUPABASE_KEY = "sb_publishable_Nc0p9wvcJJWZN6rRYiBOyA_2QW3IPKs";
// Publieke Google OAuth Client ID voor direct inloggen op bierkoers.nl via Google Sign-In
// (zonder Supabase-adres in het Google-scherm). Leeg = gewone redirect via Supabase.
export const GOOGLE_CLIENT_ID = "146213283416-9iicc47fk653evfi5n22jfiaair453uv.apps.googleusercontent.com";

// Pilotstad: de standaard zolang een speler onder Ik geen andere stad kiest. Andere steden komen uit de database.
export const STAD = {
  naam: "Nijmegen",
  centrum: [5.8638, 51.8426],
  zoom: 13.2,
};

export const KAARTSTIJL = {
  licht: "https://tiles.openfreemap.org/styles/positron",
  donker: "https://tiles.openfreemap.org/styles/dark",
};
