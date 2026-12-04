# Bierkoers

De broncode van [bierkoers.nl](https://bierkoers.nl): een kaart met de prijs van een pils per kroeg, gepresenteerd als een beurs. Spelers geven prijzen door, bevestigen die van anderen en spelen zo samen hun stad vrij.

Deze repository bevat alleen de app. Ontwikkeling gebeurt elders; deze kopie wordt af en toe bijgewerkt, zodat iedereen kan meelezen en verbeteringen kan voorstellen.

## Meedenken

- **Een fout of een idee?** Open een [issue](../../issues). Zet erbij op welk toestel en in welke browser je het zag.
- **Een verbetering in de code?** Een pull request is welkom. Hij wordt niet hier samengevoegd maar met de hand overgenomen in de hoofdversie; je naam komt dan in de beschrijving van die wijziging.
- **Een beveiligingsprobleem?** Meld het niet in een issue, maar mail naar [proost@bierkoers.nl](mailto:proost@bierkoers.nl).

Teksten in de app en in issues zijn bij voorkeur Nederlands; Engels mag ook.

## Zo zit het in elkaar

Een PWA zonder bouwstap: gewone JavaScript-modules, HTML en CSS.

| Bestand | Wat |
| --- | --- |
| `app/index.html` | De pagina, met het logo als SVG |
| `app/app.js` | Kaart (MapLibre), koers, lijst, inloggen, prijzen melden, ranglijst en realtime |
| `app/styles.css` | Opmaak, licht en donker |
| `app/en.js` | Engelse vertaling; sleutel is de Nederlandse tekst |
| `app/sw.js` | Service worker (offline en cache) |
| `app/_worker.js` | Cloudflare Pages: sessiecookie en tekst voor zoekmachines |
| `app/overpass.js` | Kroegen ophalen uit OpenStreetMap |
| `app/config.js` | Openbare instellingen (adres en publishable key van Supabase) |

De gegevens staan in [Supabase](https://supabase.com). Iedereen mag lezen; schrijven gaat alleen via functies in de database die zelf controleren wie je bent. De database en de functies staan niet in deze repository.

## Lokaal draaien

```bash
python3 -m http.server 8765 --directory app
```

Open daarna `http://localhost:8765`. De app praat dan met de echte database: wat je meldt, komt in de echte app terecht. Kijk dus gerust rond, maar meld geen proefprijzen.

## English

The source of [bierkoers.nl](https://bierkoers.nl), a crowd-sourced map of beer prices per bar, shown as a stock exchange. This repository contains the app only and is updated from time to time. Bug reports and ideas are welcome as issues; pull requests are reviewed and copied over by hand. Please report security issues by email to proost@bierkoers.nl, not in an issue.
