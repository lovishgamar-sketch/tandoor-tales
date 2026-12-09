# Lavish — Order from your table

> Brand note: the app is called **Lavish**. The GitHub repo and the Google
> Cloud project are still named "Tandoor Tales" for now; only the in-app
> brand is Lavish.

A restaurant table-ordering system: every table gets its own QR code / link,
customers open the menu, build a cart and place an order, and the owner sees
live orders, edits the menu and prices, and manages table QR codes.

- **Customer menu** — search, veg-only filter, categories, cart, order ticket,
  GST, loyalty points. Open from a table link (`/t/<token>` — clean path, no
  `#` in shared links; old `#t-<token>` links keep working) — the table is
  locked in, there is no table-number chooser.
- **Owner app** (`#owner`) — edit prices, add/hide/delete dishes, live orders
  (mark served / cancel), settings (shop name, GST, loyalty rule, table
  count), per-table QR codes with copy/print/regenerate. Locked behind
  owner login (Google only).
- **Multi-tenant — one app, many shops** — every Google account is its own
  restaurant with completely separate data: its own menu, tables, table
  links, orders and loyalty. Log in with Gmail A and you see only shop A;
  log in with Gmail B and you see only shop B (a brand-new empty shop).
  The first Google login ever claims the existing shop data; later accounts
  start empty. Customers need no login: a table QR link opens that shop's
  menu. The platform name is "Lavish"; each shop sets its own
  shop name in Settings, shown on its menu and QR cards.
- **Owner onboarding** — the first Google login for a brand-new shop shows
  a short setup screen: shop/company name + how many tables. The shop is
  then created with that many tables and fresh table links, an empty menu
  and default settings; the owner adds dishes next. (The very first login
  ever instead migrates the existing shop data, so the original owner skips
  setup.)
- **Security** — 32-char per-table tokens, server-side token validation and
  price/availability re-validation, 5 orders per table+mobile per 5 min flood
  guard, plus a per-IP cap (100 orders / 10 min) and a per-IP cap on Google
  login attempts (30 / 15 min). Regenerating a table link kills the old one
  instantly. Owner endpoints require a Google session with role=owner for
  that tenant; customer endpoints require a customer session AND a valid
  table token for that shop; a token from one shop can never read another
  shop's menu, orders or links. The Google ID token is verified server-side
  against Google's keys (RS256, issuer, audience, expiry) — never just
  decoded in the browser. Responses carry security headers (CSP, nosniff,
  frame-ancestors, no-store on API), error responses never leak internals,
  and dish data is HTML-escaped before rendering (no stored XSS via dish
  names/emojis). Nothing is reachable from a bare link: trimming a table
  link shows only the scan-QR notice, and the owner console never renders
  without a valid owner session.
- **Live sync** — the menu polls every 5s, so owner edits appear within
  seconds with no reload.
- **Installable app (PWA)** — `manifest.json` + `sw.js` + icons in
  `icons/`: on Android/Chrome the top bar shows an "Install app" button;
  on iPhone use Share → "Add to Home Screen". The menu shell and `menu.json`
  are cached for offline viewing. API calls are never cached, so orders,
  prices and loyalty always hit the live server.
- **Login (optional — guest ordering still works)** — a Login button in the
  top bar offers Google sign-in, and the logged-in identity is shown in the
  header. The **owner console** (`#owner`) uses Google login only — each
  Google account opens its own shop. There is no PIN login and no mobile
  OTP login.
  - **Google — owner** — Google Identity Services button on the owner login
    screen. The ID token is verified server-side (signature, issuer,
    audience, expiry) and the owner session it issues is bound to that
    Google account's shop only.
  - **Google — customer** — the same button in the customer menu logs the
    customer in with an identity-only session (Google account, no shop
    attached). The shop always comes from the table QR link: scan another
    restaurant's QR and the menu, points and orders switch to that
    restaurant — no re-login needed. Points are stored per restaurant per
    customer, never shared across shops. They get a Profile view with
    their loyalty points at that shop, their order history at that shop,
    and small settings (display name, veg-only). A customer session can
    never open the owner console or touch owner data. Loyalty points are
    earned only by Google-logged-in customers (10 points per ₹100) and are
    stored server-side per Google account, so they show on every login from
    any device. Guests order without login and earn no points. Loyalty
    redemption at checkout is not built yet.
  - **Google Client ID** — put it in `config.js`
    (`window.APP_CONFIG.GOOGLE_CLIENT_ID`) or set the `GOOGLE_CLIENT_ID`
    env var on the host (the server serves it from the env var when set).
    Until a Client ID is configured, the button shows "Google login setup
    pending" and stays disabled. The Client ID is public by design; the
    Client Secret is never needed for this flow and must never be stored.
    Note: while the OAuth consent screen is in "Testing" status, only the
    project owner account (and added test users) can sign in — publish the
    consent screen (or add test users) for other accounts. The consent
    screen needs a privacy policy link: this repo ships `privacy.html`,
    served at `/privacy.html`.
  - **Dish photos** — the owner can add a photo when adding or editing a
    dish: upload a file (PNG/JPG/WebP, under 2 MB) or paste an image URL.
    Uploaded photos are stored on the server (persistent data dir) and
    served from `/images/`; the bundled dish photos keep working as the
    fallback. A dish without a photo shows its emoji.
  - **Mobile OTP — removed.** Login is Google-only. The old mobile/OTP
    endpoints answer 503 "not available". (The mobile number a guest types
    at checkout is just the order contact number, not a login.)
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
