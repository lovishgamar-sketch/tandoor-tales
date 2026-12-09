# Tandoor Tales — Order from your table

A restaurant table-ordering system: every table gets its own QR code / link,
customers open the menu, build a cart and place an order, and the owner sees
live orders, edits the menu and prices, and manages table QR codes.

- **Customer menu** — search, veg-only filter, categories, cart, order ticket,
  GST, loyalty points. Open from a table link (`#t-<token>`) — the table is
  locked in, there is no table-number chooser.
- **Owner app** (`#owner`) — edit prices, add/hide/delete dishes, live orders
  (mark served / cancel), settings (GST, loyalty rule, table count), per-table
  QR codes with copy/print/regenerate.
- **Security** — 32-char per-table tokens, server-side token validation and
  price/availability re-validation, 5 orders per table+mobile per 5 min flood
  guard. Regenerating a table link kills the old one instantly.
- **Live sync** — the menu polls every 5s, so owner edits appear within
  seconds with no reload.
- **Installable app (PWA)** — `manifest.json` + `sw.js` + icons in
  `icons/`: on Android/Chrome the top bar shows an "Install app" button;
  on iPhone use Share → "Add to Home Screen". The menu shell and `menu.json`
  are cached for offline viewing. API calls are never cached, so orders,
  prices and loyalty always hit the live server.
- **Login (optional — guest ordering still works)** — a Login button in the
  top bar offers two real flows, and the logged-in identity is shown in the
  header and pre-fills checkout:
  - **Google** — Google Identity Services button. Needs a Google OAuth
    Client ID: put it in `config.js` (`window.APP_CONFIG.GOOGLE_CLIENT_ID`)
    or set the `GOOGLE_CLIENT_ID` env var on Render (the server serves it
    from the env var when set). Until a Client ID is configured, the button
    shows "Google login setup pending" and stays disabled.
  - **Mobile OTP** — enter a 10-digit Indian mobile number, get a 6-digit
    code by SMS, verify. Needs an SMS provider — set ONE on Render:
    `MSG91_API_KEY` (+ optional `MSG91_TEMPLATE_ID`) or `TWILIO_SID` +
    `TWILIO_TOKEN` + `TWILIO_FROM`. With no provider configured, the server
    answers 503 "OTP service not configured" and the app says so honestly —
    no demo/fake OTP is ever generated or accepted.
  - On the static GitHub Pages preview, login is hidden (it needs the live
    server) and ordering stays disabled; the menu still loads from `menu.json`.

## Run it

Zero dependencies — Node.js only.

```sh
node server.js
# listens on http://localhost:3000 (or $PORT)
```

On first boot, if `data.json` has no table links, the server generates a
fresh 32-char token for every table (1–20 by default) and saves them.

> **Never commit real table tokens.** `data.json` in this repo ships with an
> empty `tableLinks` array on purpose — fresh tokens are generated on first
> run. The live `data.json` with real tokens is git-ignored and stays on the
> restaurant's own server.

## Deploy (free)

**Render** — `render.yaml` is included: create a Web Service from this repo
on Render (free tier), build command is a no-op, start command is
`node server.js`. Render sets `$PORT` automatically.

**Static preview (GitHub Pages)** — the repo also works as a static site:
`index.html` falls back to the bundled `menu.json` when the API is
unreachable, so the menu is publicly readable. Live ordering is disabled on
the static page — it needs the full server link.

## Menu

61 dishes (North Indian + regional: Himachal, Punjab, Jammu, Haryana,
Rajasthan, Delhi, UP), GST 5%, loyalty 10 points per ₹100, 10 points = ₹5 off.
