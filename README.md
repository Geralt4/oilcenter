# Oil Center — e-shop

Ηλεκτρονικό κατάστημα για το **Oil Center — Τσακιρίδης Ηλίας** (Σόλωνος 52, Θεσσαλονίκη · 2310 850778).
Replaces the 2015 static site at oilcenter.gr with a full shop: catalogue, cart, checkout, orders, customer
accounts and an admin panel the owner runs himself.

**Stack:** Next.js 16 (App Router) · TypeScript · Tailwind CSS 4 · Drizzle ORM on libSQL/SQLite · zustand · zod.
No external services are required to run it.

## Quick start

```bash
npm install
cp .env.example .env.local      # then set AUTH_SECRET and ADMIN_PASSWORD (already done on the dev machine)
npm run setup                   # migrate + seed the catalogue + create the admin user
npm run dev                     # http://localhost:3000   ·   admin: http://localhost:3000/admin
```

Admin login = `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env.local`. Change the password from *Ρυθμίσεις* after the first login.

| Script | What it does |
| --- | --- |
| `npm run dev` / `build` / `start` | development server / production build / production server |
| `npm run db:snapshot` | the first step of the container start: when migrations are pending, write a verified snapshot of the database first (`DATA_DIR/backups/pre-migrate-…`, newest 5 kept) and stop the start if that fails; with nothing pending it does nothing. `SKIP_PREMIGRATE_SNAPSHOT=1` skips it for one start |
| `npm run db:migrate` | apply SQL migrations in `drizzle/` (idempotent) |
| `npm run db:seed` | load `catalog/catalog.json` into an **empty** catalogue + create the first admin. `-- --force` replaces the catalogue in one transaction, on a local `file:` database only (never touches orders or customers) |
| `npm run db:reset` | **local only** — delete the SQLite file, migrate, seed |
| `npm run db:generate` | create a new migration after editing `src/lib/db/schema.ts` |
| `npm run admin:create -- <email> <password> [name]` | add an admin or reset a password |
| `npm run catalog:build` | rebuild `catalog/catalog.json` + `public/catalog/*.webp` from the client's photos |
| `npm run test:orders` | order logic, incl. availability and payment outcomes, the confirmation-mail state the order page reads, the checkout's length limits, the footer's service line and the Stripe return link with its per-address limit (runs on a throwaway snapshot of the DB) — 355 checks |
| `npm run test:viva` | Viva adapter with a mocked `fetch`: create, return, webhook, pending payments, timeouts, IP allow-list, unmatched payments — 228 checks |
| `npm run test:admin` | admin actions: prices and CSV round trip, sales, coupons, orders and payment review, categories, product sizes, IBANs, the settings behind the identity confirmation, a password change with 2FA, a sign-in crossed by each change that ends the sessions of an account, customer and admin sign-in and password-reset limits, given-up payment mails, registration and account activation, products with history kept, `create-admin`, `skroutz-prices --force`, and the data patches (a failing one, their order, a retry giving the result of a clean run, the dashboard record, the copied Google texts, the dead safety data sheet link and the «Ανταλλακτικά» categories) — 466 checks |
| `npm run test:withdrawals` | the withdrawal function: the signed review step, the stored statement, replays and the limit, matching (link, account, number + e-mail, none), the hold against payments, releases and admin moves, the receipt date and the 14 days across a clock change, the mails and their retries, the per-address and site-wide limits, detaching a wrong match, the deadline moved past weekends and Greek holidays — 78 checks |
| `npm run test:catalog` | catalogue data, search, sizes and hazard tables, the saved cart and favourites (tabs, migration), the checkout draft and the product title and description for Google — 153 checks |
| `npm run test:security` | commerce switch, MFA, limits, upload tokens/deadline/rollback, media symlinks, constant-time access tokens, the admin-session scan, backup encryption, statistics limits, mail transport (file fallback, SMTP timeouts, address redaction), public form anti-spam guard (SHA-256 PoW, signed single-use tokens, fill-time, honeypots and outreach heuristics), `seed --force` and `package.json` — 325 checks |
| `npm run test:feed` | Skroutz feed regression test: what is listed, valid XML, barcodes, cache and rate limit (same throwaway snapshot) — 104 checks |
| `npm run test:flows` | real browser flow on a throwaway DB: login + TOTP, confirmed database download, CSV import, photo/SDS save, statistics page, resending a payment mail, the favourites error and retry, the dashboard's data-update line, and public contact/signup anti-spam (builds first) — 128 checks |
| `npm run test:card` | whole card journey in a browser against a fake Viva server, the checkout's field errors and its draft after Back, the order page's confirmation-mail notice, plus registration, activation and sign-out of a customer account (builds first) — 97 checks |
| `npm run lint` / `typecheck` | ESLint / TypeScript |

The counts above are the checks each script prints itself. `test:flows` and `test:card` build first, and the three build lines that start with a tick (compile, static pages, config) are not checks.

## ⚠️ Before going live

The shop ships in **demo mode** (hidden from Google, orders flagged as tests) with **online ordering closed**. The
admin dashboard (`/admin`) shows a live checklist of what is still missing. The plan for going public in two steps —
first as a catalogue, later with ordering — is in [`TEST-RUN.md`](TEST-RUN.md). In short:

1. **Some prices are still unconfirmed.** On the live catalogue 295 of 303 sizes have a confirmed price (checked
   2026-11-01; see "Prices from the shop's Skroutz listing" for how most of them got there); the other 8 carry
   `price_verified = false`. **An unconfirmed price is never
   shown**: the storefront says «Καλέστε για τιμή», offers a call button instead of add-to-cart, and the amount is
   zeroed on the server so it cannot leak. Confirm prices in *Τιμές* — on screen, or export the CSV, fill it in Excel
   and import it back.
1b. **Instagram and Skroutz links are empty.** Paste them in *Ρυθμίσεις → Instagram & Skroutz* (an Instagram
   `@handle` is accepted too). Filled-in links appear in the header strip, the mobile menu, the footer, next to the map
   (home / about / contact) and in the `sameAs` structured data; empty ones are simply not rendered.
2. **43 products are flagged "προς έλεγχο".** Mostly pack sizes that are not printed on the front of the container
   (e.g. Liqui Moly additives) and were inferred from its shape, plus a few labels that were hard to read. Each one
   carries a note explaining what to check.
3. **Product specifications are deliberately conservative.** The client photos are AI-upscaled, so small print on many
   labels is garbled. Only approvals that were clearly legible were recorded; the rest were left empty rather than
   guessed, because a wrong OEM approval means the wrong oil in a customer's engine. Complete them from the
   manufacturers' data sheets.
4. **Opening hours are confirmed** (Mon–Fri 08:30–17:00, Sat 09:00–13:00, Sun closed; marked «επιβεβαιωμένο» on the
   live site). They appear on the site and, once demo mode is off, in the structured data Google reads. If they
   change, correct them in *Ρυθμίσεις* and keep «επιβεβαιωμένο» ticked.
2b. The full list of those 43, grouped by what to check, is in [`REVIEW.md`](REVIEW.md).
5. **ΑΦΜ, Αρ. ΓΕΜΗ and ΔΟΥ** were supplied by the owner on 22.09.2026 (defaults in `src/lib/settings.ts`, data patch
   `2026-09-22-shop-details` for existing databases) and appear in the footer and the terms page, as ΠΔ 131/2003 art. 4
   and N. 2251/1994 require. The same patch keeps a single landline, drops the old fax / mobile / e-mail and marks the
   opening hours confirmed. **The shop's e-mail is empty until the owner's new Gmail arrives** — enter it in
   *Ρυθμίσεις → Στοιχεία*; until then the pages simply omit it and site mail has no recipient (see `ORDERS_NOTIFY_EMAIL`).
6. **Bank account (IBAN)** — only needed *if* bank transfer is offered; it is shown solely to a buyer who picks that
   method (order page + e-mail). Otherwise switch bank transfer off in the settings.
7. **Shipping rates** (3,90 € up to 2 kg, +0,90 €/kg, free over 60 € up to 15 kg, COD +2,00 €) are sensible defaults,
   not the courier's actual contract. Set the real ones.
8. **Legal pages** (terms, privacy, cookies, returns, shipping) are good-faith templates around Greek/EU consumer law.
   They are not legal advice — have a lawyer review them.
9. **E-mail**: set `RESEND_API_KEY` (Resend's HTTPS API — needed on hosts that block outgoing SMTP, such as Railway below its Pro plan) or the `SMTP_*` variables. Without either, e-mails are written to `data/outbox/*.html` instead of sent. **On a public `SITE_URL` with commerce on, the server refuses to boot without a mail service, and with Resend but no `MAIL_FROM`**: order mail and the withdrawal receipt (below) are owed at once. With commerce off it only warns at boot, since buyers of earlier orders can still withdraw.
9b. **Withdrawal function** (Art. 3za Law 2251/1994, added by Law 5317/2026 Art. 69; Art. 11a Directive 2011/83/EU as
    amended by Directive 2023/2673). Buyers withdraw online at `/withdraw` (also from the order page) in two steps:
    a statement (name, e-mail, which purchase), then a summary with one «Επιβεβαίωση υπαναχώρησης» button. They get a
    W-#### reference on screen and a receipt by e-mail with the date and time to the second. The page never depends on
    `COMMERCE_ENABLED`, the ordering box or a login, and its footer link stays from the first real order on. A
    declaration is never refused: an unknown number, another e-mail or a late one is stored and shown to the owner.
    A matched order that has not been received yet is put **on hold**: no new card payment, no automatic cancellation, no move
    towards shipping or pickup without an explicit «Προχώρησε παρά τη δήλωση», and a payment that lands meanwhile is recorded
    and flagged, not confirmed. The owner handles declarations in *Υπαναχωρήσεις* (refund in the payment provider first, then
    mark the outcome). The receipt date of an order («Παραλαβή από τον πελάτη», filled with today at «Ολοκληρώθηκε») starts
    the 14 days. **For the lawyer:** the button wordings are in `src/lib/withdrawal-labels.ts` and were not checked
    against the published Greek text; confirm them before ordering opens. The pre-launch curtain (`SITE_PASSWORD`) also
    hides `/withdraw`: remove it before opening ordering (a boot warning and a dashboard line say so). Refund amounts and
    stock disposition are recorded by hand for now. Limits on the form: 10 declarations per connection (IPv6 per /64) per
    10 minutes, 5 receipts per typed address per day, 120 declarations per hour for the whole site; a refused one is told it
    was NOT recorded and given the e-mail and phone. The 14-day end shown to the owner moves past weekends and Greek public
    holidays (Regulation 1182/71); receipt times carry their UTC offset.
10. **Card payments**: see below. Until a provider is configured the "card" option is simply not offered.
10b. **Online ordering is closed** (*Ρυθμίσεις → Λειτουργία καταστήματος → «Το κατάστημα δέχεται online παραγγελίες»*,
    off by default). Visitors can browse, see prices and fill a cart, but the cart and `/checkout` show "οι online
    παραγγελίες ανοίγουν σύντομα — καλέστε μας" and the `placeOrder` action refuses them server-side. A logged-in admin
    still gets the full checkout, and whatever they place is flagged as a test order — that is how to test before launch.
    That holds only while commerce is on: with `COMMERCE_ENABLED=false` the box does nothing and nobody, an admin included,
    gets the cart or the checkout.
11. **Demo mode** (*Ρυθμίσεις → Λειτουργία καταστήματος*) keeps the site out of Google (`noindex` + robots.txt) and
    flags orders as tests. It can be switched off while ordering stays closed — that is the public *catalogue* of the
    test run. Product structured data carries offers only when demo mode is off **and** ordering is open.
    **Switching demo mode off needs the identity confirmation, which needs 2FA: enrol 2FA first** (step 1 of "Launch day"
    below). Without it the save is refused and the site stays hidden from search engines.

12. **Hazard labelling of chemicals.** The live catalogue has 76 chemicals (antifreeze & fluids, additives, sprays,
    2-stroke oils, checked 2026-11-01): 14 carry prefilled label data and none is ticked as checked against the pack,
    so none is public yet; 62 have no hazard data at all — see "Borrowed from the competition" → hazard labelling. The
    dashboard lists them; the legal question behind it is F1 in [`questions.md`](questions.md).
13. **The domain.** `oilcenter.gr` is registered at Papaki inside the old web agency's account, together with a free
    hosting package that also serves the domain's DNS and still shows the 2015 site. The handover (owner's own Papaki
    account, domain moved or re-registered to him, DNS rebuilt off the old server, both hostnames on Railway,
    `SITE_URL` set, old hosting deleted last) is the runbook in [`DOMAIN.md`](DOMAIN.md). Nothing public can happen before it.

## Launch day: opening online ordering

Do these in this order. Several steps are refused, or fail, if an earlier one is missing. The reasons and the details are
in "Before going live" above and in [`VIVA.md`](VIVA.md) section 10.

1. **Enable 2FA** on the owner's admin account: *Ρυθμίσεις → «Επαλήθευση δύο βημάτων (2FA)» → «Ενεργοποίηση»* (it asks
   for the current password), scan the QR code, type the code. Without 2FA the identity confirmation in step 2 cannot be
   given, and without that, switching demo mode off, changing the shop e-mail, changing the IBAN (step 3) and opening
   ordering (step 8) are refused.
2. **Confirm identity:** *Ρυθμίσεις → «Επιβεβαίωση ταυτότητας»* (password + the 2FA code). It lasts 5 minutes, for that
   session only.
3. **Set the IBAN** in *Τρόποι πληρωμής* and save while the confirmation is valid. It is needed if bank transfer is
   offered; otherwise switch bank transfer off. An unpaid bank-transfer order is cancelled automatically after 5 days.
4. **Set `MAIL_FROM`** on Railway to a sender on a domain verified in Resend. Without it, mail to customers leaves from
   Resend's test address, which reaches only the Resend account's own mailbox. The dashboard line «Διεύθυνση αποστολέα
   e-mail» turns green. Every variable set on Railway must also be in `.railway/railway.ts`, or the next
   `railway config apply` deletes it.
5. **Cancel the old test order `OC-10001`** (bank transfer, pending since 20 Sep) in *Παραγγελίες*. If you do not, the
   first hourly sweep after `COMMERCE_ENABLED=false` is removed (step 6) cancels it and e-mails the address on it.
6. **Card payments (Viva), if they are offered at launch.** Follow VIVA.md section 10 in its order: (1) re-run all tests
   (`test:viva`, `test:orders`, `test:admin`, `test:card`); (2) the demo run (VIVA.md section 6); (3) the real merchant
   account and its payment source; (4) set the live keys and `VIVA_ENV=live` on Railway and remove
   `COMMERCE_ENABLED=false`; (5) **then** register the webhook and press «Verify» (it is answered with 503 while commerce
   is off, so registering it earlier fails). If card payments are not offered at launch, still remove
   `COMMERCE_ENABLED=false`: while it is set the site takes no orders, whatever the settings say.
7. **Check the Stripe return route.** With `COMMERCE_ENABLED=false` removed (step 6), request
   `/api/payments/stripe/return?session_id=cs_test_invalid` on the live site. It must redirect to `/order-status`
   (a bad session must not reach an order page or answer 500). While commerce is off it answers 503, which is
   correct for catalogue mode.
8. **Open ordering:** confirm identity again if more than 5 minutes have passed since step 2, then *Ρυθμίσεις →
   «Λειτουργία καταστήματος» → «Το κατάστημα δέχεται online παραγγελίες»*, and save.
8b. **Check the withdrawal function:** `SITE_PASSWORD` is not set; open `/withdraw` in a private window, submit a
   declaration for the test order of step 9 and check the receipt arrives. Then mark it handled in *Υπαναχωρήσεις*.
9. **Place one real small order and refund it** (VIVA.md section 10, step 7). Refund it in Viva's dashboard (the app has
   no refund button) and mark the order «Επιστροφή χρημάτων». Check that the customer's confirmation e-mail and the
   shop's notice arrive.

Off again at any moment: set `COMMERCE_ENABLED=false` (orders, accounts and payments refuse server-side). Orders already
paid stay paid.

## Security hardening (October 2026)

What the deployment-level protections do and where they live — read together with "Before going live".

- **Website-only mode:** with `COMMERCE_ENABLED=false` (set in `.env.example`, kept in `.railway/railway.ts`) the site
  refuses orders, customer accounts and payments **server-side**, regardless of Admin → Ρυθμίσεις or who is logged in —
  enforced in `src/lib/commerce-flag.ts` at four layers (catalogue mode, `createOrder`, `startCardPayment`, the four
  payment routes). Remove the variable on the day the e-shop opens. The two policy pages, `/shipping-payments` and
  `/returns`, stay public in this mode (since 07.12.2026: Viva wants the delivery and returns policy readable before
  it opens a payment source); each starts with a notice that online orders are not open yet.
- **Startup checks:** a production boot fails loudly (`src/instrumentation.ts` → `src/lib/startup-check.ts`) when
  `AUTH_SECRET` is missing/short, `SITE_URL` is absent or not https, or `COMMERCE_ENABLED` holds a nonsense value.
  A restart loop with a clear log message beats a silently misconfigured site. Deliberately skipped during `next build`.
  With commerce on, a public `SITE_URL` (not localhost or a LAN address) also fails the boot when no mail service is
  configured, or when mail goes through Resend (`RESEND_API_KEY`) with `MAIL_FROM` empty: the sender would be Resend's test
  address, which reaches only the Resend account's own mailbox. Softer cases only log a `[startup] WARNING:` line (the same
  `MAIL_FROM` gap on a local host, no mail service while commerce is off, `SITE_PASSWORD` set while commerce is on, Viva
  without `VIVA_MERCHANT_ID` / `VIVA_API_KEY`). The admin dashboard checklist shows the mail state too.
- **Login throttling:** both logins use two limits that only count the visitor's own address — per address+e-mail (8 tries
  per 15 minutes for customers, 6 for admins) and an address-wide pool (20 per 15 minutes, against spraying) — so a stranger
  cannot spend somebody else's tries. On top sits one account-wide ceiling that counts **failed passwords only**, from any
  address: 50 an hour, the same answer for an e-mail with no account. It does not apply to an admin with two-step
  verification (a password alone does not open that account, and the code has its own cap, below). This reduces lockout, it
  does not remove it: while the ceiling is tripped even the right password is refused for up to an hour, and a few addresses
  can trip it (two for a customer, about three for an admin without 2FA).
  Counters live in SQLite (`rate_limits`, keys hashed with SHA-256, never raw addresses; indexed, bounded cleanup), so a
  restart or redeploy does not reset them.
- **Customer registration and activation:** registering answers the same for a new and an already registered e-mail
  («Σας στείλαμε e-mail…», the password is hashed on both paths) and opens no session. A new address gets an account that
  cannot sign in yet and a single-use activation link (stored hashed, valid 24 h) to `/activate`. Opening that page only
  checks the link (mail scanners open links before the customer does); the button «Ενεργοποίηση λογαριασμού» spends it,
  activates the account and signs the customer in. The page sends `Referrer-Policy: no-referrer` and is not indexed;
  `/api/account/activate`, the address of the first mails, only forwards there. A registered address gets a short notice with sign-in and reset links, at most 3 an hour, and
  the account is not touched. Signing in to an account that was never activated is refused with a link to
  `/resend-activation` (5 requests per 30 minutes per address of the visitor, 3 per hour per e-mail, same answer whatever
  the e-mail). A password reset also activates the account. Customers from before migration 0022 were activated by its
  backfill. Guest checkout and the order lookup do not need an account.
- **Admin sessions:** a session lasts 12 hours. A successful sign-in ends that administrator's earlier sessions, so an
  account is signed in on one device at a time. «Αποσύνδεση», a password change and a 2FA change end all of them. A
  sign-in that was under way with the old password while the password changed is refused or signed out as well.
- **Admin two-step verification (TOTP):** Admin → Ρυθμίσεις → «Επαλήθευση δύο βημάτων» enrolls an authenticator app
  (QR code). Once confirmed, every admin login also requires the 6-digit code; each code is **single-use** (its time step
  is burned in the database, so replay inside the 30 s window fails), and separate limits guard guessing the code (5 wrong codes per address and 10 per account, per 15 minutes; the account cap is only reachable with the right password). Turning
  it off requires a current code and revokes all sessions; to move to another app, turn it off and enrol again (an active
  factor is never replaced in place). Lost phone:
  `npm run admin:reset-mfa -- <email>` on the server (also signs every session out), or — for the *other* administrator —
  the «Επαναφορά 2FA» button under «Διαχειριστές». No recovery-code list by design.
- **Re-authentication for sensitive admin changes:** adding/removing administrators, resetting a colleague's 2FA and
  **downloading the full database** require the acting administrator's password **and** current authenticator code inside
  a five-minute "sudo" window. Both factors are mandatory — an account without confirmed 2FA cannot obtain the proof.
  The proof (`oc_admin_sudo`) is bound to the account, the current session id and `tokenVersion`, so a stolen session
  cookie, an old tab or a new login cannot reuse it; expiry is enforced, not extended. Removing the last administrator is
  impossible, enforced inside the DELETE itself.
- **Two administrators, two phones:** the shop and the maintainer each get their own account (Admin → Ρυθμίσεις →
  «Διαχειριστές» → «Προσθήκη διαχειριστή»), each with its own password and its own authenticator app. Never share one
  account between two people: two accounts mean individual revocation, an honest audit trail (order events name the actor)
  and no single phone as a single point of failure. The owner (first account) can add/remove administrators and reset a
  colleague's 2FA; the last administrator cannot be deleted. To set it up: sign in as the owner → Ρυθμίσεις → Διαχειριστές
  → add the maintainer's e-mail with a temporary password → the maintainer signs in, changes it (same page) and enables 2FA
  with their own phone.
- **Public request sizes:** large admin files go to `POST /api/admin/upload`, which enforces the pre-launch curtain,
  same-origin/CSRF checks, authentication and a per-admin limit before reading anything; the body is streamed with a hard
  per-kind cap (photo 20 MB, SDS 10 MB, CSV 2 MB), a 60-second deadline that interrupts a stalled read and at most
  two concurrent parses, then validated/re-encoded and staged behind a single-use token. The form blocks submission until
  **every** file field finishes uploading. The save/import action claims the token atomically; a failed save **releases it
  again** so the form can be retried. With uploads out of the way the global server-action ceiling is **256 KB** and the
  proxy buffers at most 1 MB. Public FormData checks remain as post-parse defence in depth; `/api/cart` still stops at
  32 KB while streaming. Abandoned staging files are swept hourly.
- **API throttling:** `/api/cart`, `/api/products` and `/api/search` are rate-limited per IP (the search endpoint scans
  the whole in-memory catalogue per request, so it was the expensive one to leave open).
- **Non-root container:** `docker/entrypoint.sh` starts as root only to `chown` the persistent volume to `node`, then
  re-execs migrations and the server as uid 1000 via gosu; the Dockerfile pre-creates Next's runtime image cache owned by
  `node`, so optimized images are cached without permission errors.
- **Stored snapshots are encrypted too:** with `BACKUP_ENCRYPTION_KEY` set, the daily snapshots kept on the volume are
  `shop-YYYY-MM-DD.db.gz.enc` (same AES-256-GCM, same key), so a copy of the volume does not give away customer data or
  password hashes. Plain `.db.gz` files left by older versions are encrypted at the next run, verified by reading them back,
  and only then removed. The admin «download a backup» stays a plain gzip behind the identity confirmation. Open a stored
  copy with `npm run backup:decrypt -- shop-2026-11-02.db.gz.enc ./restore/shop.db`.
- **Off-site backups:** every night's local snapshot (`shop-*.db.gz.enc`) is uploaded as it is (already encrypted with AES-256-GCM) to a
  private Backblaze B2 bucket as `shop-YYYY-MM-DD.db.gz.enc`, together with a daily archive of uploaded photos and safety
  data sheets. Fourteen versions of each family are kept; pruning uses `b2_list_file_versions`, so superseded versions
  are deleted too, not just the visible filename. **Every deploy also writes a fresh uniquely named snapshot and uploads
  that exact file** (`npm run backup:now` does the same on demand), so a recovery point follows setup changes instead of
  waiting for the next day. Configuration: `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET`, `BACKUP_ENCRYPTION_KEY` — all four or
  none (the startup check enforces this). The B2 key is restricted to that one bucket and cannot decrypt anything; the
  encryption key must never be stored in the B2 account. Keep two offline copies (owner + developer). Status is shown in
  Admin → Ρυθμίσεις.

### Restoring from B2

1. On any machine with Node 20+: `npm ci`, then export `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET` and
   `BACKUP_ENCRYPTION_KEY` (one of the two offline copies).
2. `npm run backup:pull -- shop-2026-10-17.db.gz.enc ./restore/shop.db` — downloads, decrypts, gunzips.
3. Stop the shop, replace `DATA_DIR/shop.db` with the restored file (delete stale `shop.db-wal`/`shop.db-shm`), start.
   Point `DATABASE_URL` at it for a dry run first; do not restore over a live database.
4. Photos/SDS: `npm run backup:pull -- uploads-2026-10-17.tar.gz.enc ./restore/uploads.tar`, then
   `tar -xf uploads.tar -C DATA_DIR`.
5. Sign in to `/admin` and spot-check products, orders and settings. A restore that has never been tried is not a backup.

A snapshot that is still on the volume (not in B2) is opened with `npm run backup:decrypt -- <file>.db.gz.enc ./restore/shop.db`
(same key, same steps from 3).
- **Dependency audit (2026-10-17):** production dependencies report **0 known vulnerabilities**. The flagged packages in
  a full-lockfile audit are all dev tooling, none shipped in the runtime request path: `braces@3.0.3` (via the Next ESLint
  plugin; the advisory CVE-2026-93687 has **no fixed release yet** — newest version IS 3.0.3), and `drizzle-kit`'s legacy
  `@esbuild-kit` chain (fixed only in drizzle-kit ≥ 0.19 which is a rewrite; current 0.31.x still bundles it; it executes
  only on the dev machine's `npm run db:generate`, never in the container). Re-check with `npm audit` after updates.

## Borrowed from the competition (September 2026)

A review of two local competitors (lazaridis-lubricants.gr, todos.gr) produced seven additions. None copies their
material; each is a common technique built from this shop's own data. Everything that needs the owner's input ships
empty or switched off and **renders nothing until he fills it in**. `npm run test:catalog` covers the logic.

- **Viscosity pages** — `/viscosity` and `/viscosity/5w-30`. Filtered listings are `noindex` with `/products` as their
  canonical, so nothing could rank for «λάδια 5W-30»; each SAE grade now has an indexable page whose title, intro and
  "from" price come from the live catalogue (`getViscosities()` in `src/lib/catalog.ts`). Adding any filter turns it
  `noindex`. Grades with ≥ 2 products are in the sitemap; home chips, product pages and the footer link to them.
- **Category facet** — `?cat=` on every listing that is not a category page (so `/brand/castrol` can be narrowed to
  motorcycle oils). A facet the page hides (`?cat=` on a category page, `?visc=` on a viscosity page) is ignored.
- **«Ποιο λάδι χρειάζεται το όχημά μου;»** — `/find-my-oil`. The big parts sites answer this with a licensed vehicle
  database; this shop answers with a person. The form (vehicle, make, model, year, fuel, engine, km, phone) lands in
  *Admin → Μηνύματα* and in the shop's e-mail; `?product=<slug>` carries the product being asked about. All forms now
  go through `src/lib/enquiries.ts`; `contact_messages.kind` (`contact` / `oil-finder` / `quote`) filters the inbox.
- **Product codes** — every size's SKU, manufacturer code and barcode are searchable (added to the in-memory index at
  load time, because *Admin → Skroutz* edits codes without rebuilding `search_text`), shown per size on the product
  page, named in search suggestions, and — for single-size products — sent as `mpn` / `gtin` in the JSON-LD. The
  catalogue has no codes yet (question N5).
- **Hazard labelling + safety data sheets** — `products.hazard` (`src/lib/ghs.ts`): pictograms, signal word, hazard and
  precautionary statements as printed on the pack, an SDS link or uploaded PDF (`DATA_DIR/uploads/sds`, served by
  `/media`, not part of the DB backup — same as photos). Edited in the product form; **public only once «Το έλεγξα με
  τη συσκευασία» is ticked**. Source must be the pack or the manufacturer's SDS (section 2.2), never our AI-upscaled
  photos. Worklist: *Προϊόντα → «Χωρίς σήμανση κινδύνου»*. The nine symbols in `public/ghs/` are the public-domain
  UNECE artwork (via Wikimedia Commons) — official signs, never restyle them. `src/lib/ghs-statements-el.ts` is
  **generated** from the regulation's consolidated Greek text (EU Publications Office, version of 01.07.2026; 245
  statements, identical in the 01.12.2023 text): typing a bare code (`H302`, `P301+P330+P331`) prints the official
  wording. 35 statements are templates the label completes (`H373` organs, `EUH208` substance, `P501` where to dispose)
  — those are never auto-filled; the form asks for the pack's own wording. 14 products have prefilled hazard data (see
  `catalog/hazard-labels.json` below), none confirmed, so none is shown to customers yet.
- **Real social proof** — *Ρυθμίσεις → «Κριτικές & ιστορία»*: Google link / rating / count, Skroutz rating / count,
  founding year, typed in exactly as the platforms show them. `<TrustBadges>` renders what is filled (home hero, footer,
  contact, about), each rating linking to the platform. Deliberately **no `aggregateRating`** in the JSON-LD.
- **«Για συνεργεία & επαγγελματίες»** — `/professionals`, behind *Ρυθμίσεις → Λειτουργία καταστήματος* (off = 404, no
  links, the action refuses). A quote form with Greek VAT-number check; the copy promises a quote, not terms.
- **Filter by approval** — `?spec=vw-504-00,mb-229.51`. `src/lib/approvals.ts` turns the specification lines ("as
  printed on the pack") into keys: it merges spellings of the same approval, splits lines naming several, **never
  infers compatibility and never guesses** — an unknown line stays a plain chip. Approvals *narrow* (an oil carrying
  all ticked ones). 45 lubricants have no specification lines yet: *Προϊόντα → «Χωρίς προδιαγραφές»*.

Considered and rejected: a make/model vehicle selector (licensed TecDoc data), on-site product reviews (empty review
blocks look worse than none), newsletter pop-ups, splash loaders, one product page per pack size.

### Pre-filled from the manufacturers' documents (22.09.2026)

Two data files, applied by `scripts/manufacturer-data.ts` at seed time and as data patches (`2026-09-22-*` in
`scripts/patches.ts`), so a fresh database and the hosted one end up the same. Both **only fill gaps**: a product that
already has specs keeps them, a hazard card that exists is never touched, and every entry names the document it came
from. `npm run test:catalog` checks the files against the catalogue and the regulation's table.

- `catalog/manufacturer-specs.json` — specification lines for 29 of the 45 lubricants that had none, copied from the
  current product data sheets: Castrol (portal `msdspds.castrol.com`), Motul (Greek product pages + TDS), Valvoline
  (PI sheets), Mobil 1 ESP 5W-30. "Warranted suitable" / "recommended for" lines were left out; "meets" lines are in.
  Each product's internal note records the source. Still empty (no reachable manufacturer document): Castrol POWER1
  15W-50 / 20W-50 / ULTIMATE 10W-50 (not in Castrol's portal for Greece), Mobil Super 3000 ×3 and Mobil 1 FS ×2
  (mobil.com blocks automated reading), Toyota ×3, Petronas Tutela ×4, Selenia 20K.
- `catalog/hazard-labels.json` — label elements (SDS section 2.2) for 14 of the 76 chemicals on the live catalogue (2026-11-01), **all `confirmed:
  false`**: Liqui Moly ×11 (Greek SDS via the public `pim.liqui-moly.com/sheets/<article>` endpoint, which lists the
  current sheet per language; the Greek-market article, language line EL-EN-IT, was chosen), Mannol ×3 (Greek SDS
  linked from mannol.de). Bare codes rely on the official wording; template statements carry the sheet's sentence
  (`EUH208 Περιέχει …`, `P501 …`); pictograms are the sheet's, or derived from the hazard classes as CLP Annex I
  prescribes. Discrepancies found on the way sit in the entry's `note` and in the product's internal note (Liqui Moly
  Radiator Stop Leak is a 150 ml product, not 250 ml; Mannol coolants: only the first six P statements copied). Not
  done: Mannol ×13 (their `sct-b2b.com` host refuses automated access; the Greek sheets on `b2b.sct.lt` could only be
  read in part), PRO-TEC ×10 (SDS behind the dealer login), MAG 1 ×7 (US-format sheets in a portal — the Greek
  importer's CLP label is the right source), Motul 2T ×2 (SDS behind a personal-data form), Castrol POWER1 ULTIMATE 2T,
  AISIN, Valeo, Avista, SilverSpin, Liqui Moly coolant. Question F1 in `questions.md` asks the distributors for these.

To redo or extend: put the sheet's section 2.2 into an entry (codes only where the official wording is complete), run
`npm run test:catalog`, then `npm run db:patch` locally — the hosted database picks it up at the next deploy only if
the patch id is new, so add a new `2026-…` patch entry rather than editing the applied one.

## Pre-launch tools

- **Site password** — while the `SITE_PASSWORD` variable is set, `src/proxy.ts` asks for HTTP Basic credentials
  (`SITE_USER`, default `oilcenter`) before showing anything: storefront, admin, images. `/api/health` and
  `/api/payments/*` stay open. Unset the variable on launch day. On Railway the variable must also be listed in
  `.railway/railway.ts`, or the next `railway config apply` deletes it and opens the gate.
- **Statistics** (*Admin → Στατιστικά*) — first-party and cookieless, so no consent banner: `src/lib/track.ts` sends
  beacons to `/api/t`, `src/lib/stats.ts` turns them into daily counters (`stat_counters`). A visitor counts once per day
  via a salted IP + user-agent hash that is deleted the next day. Robots, DNT / Global Privacy Control browsers and
  logged-in admins are not counted. The page shows visitors per day, top products / categories / brands, searches
  **with no results**, sources, devices, clicks on call / directions / Skroutz / social, cart adds and how many people
  reached the closed checkout.
- **"Notify me when online orders open"** — shown on the closed `/checkout` when *Ρυθμίσεις → «Ειδοποιήστε με…»* is on.
  Addresses land in `launch_signups`; the statistics page lists them, deletes one on request and exports a CSV.
- **Backups** — `src/instrumentation.ts` writes a gzipped `VACUUM INTO` snapshot to `DATA_DIR/backups` once a day (14
  kept, encrypted with the backup key); *Ρυθμίσεις → Αντίγραφα ασφαλείας* downloads a fresh one. The stored copies
  sit on the same disk as the database, but an encrypted off-site copy exists too: every night and at every deploy
  the snapshot goes to Backblaze B2 (see "Off-site backups" and "Restoring from B2" below), and photos and safety data
  sheets uploaded through the admin go to B2 as a daily archive (they are not inside the database snapshot). Snapshot
  files have been downloaded and opened (integrity check, row counts); a full restore into a running shop has not
  been tried yet.

## Card payments

Two adapters are included; a provider switches on as soon as its keys are present (Viva wins if both are set).
**Neither has been exercised against a real merchant account yet — run a full sandbox payment before going live.**

**Viva (viva.com) Smart Checkout** — the usual choice for Greek shops.
Set `VIVA_ENV=demo|live`, `VIVA_CLIENT_ID`, `VIVA_CLIENT_SECRET`, `VIVA_SOURCE_CODE` (+ `VIVA_MERCHANT_ID`, `VIVA_API_KEY`
for webhook verification). In the Viva dashboard, on the payment source, set:

- Success URL: `{SITE_URL}/api/payments/viva/return`
- Failure URL: `{SITE_URL}/api/payments/viva/return?failed=1`
- Webhook "Transaction Payment Created": `{SITE_URL}/api/payments/viva/webhook`
- Same URL for the "Transaction Failed" event. Optional: `VIVA_WEBHOOK_IPS` (comma-separated) limits who may call it; copy
  Viva's current address list from their webhooks page, or leave it unset.

Every checkout opened for an order is kept in `payment_attempts`, so a payment on an older attempt still finds its order;
payments that do not add up (wrong amount or currency, or arriving after the order was cancelled) are not marked as an
ordinary sale and the shop e-mail is told. `VIVA.md` has the full assessment, gap list and test plan.

`npm run test:card` (builds first) drives the whole card journey in a browser against a fake Viva server
(`scripts/fake-viva.ts`). The fake is reached through `VIVA_TEST_BASE_URL`, a test-only switch that `src/lib/payments/viva.ts`
ignores when `VIVA_ENV=live` and that the startup check refuses to boot with. Unmatched payments and payments that need
the owner's attention show on the admin dashboard («Πληρωμές που θέλουν έλεγχο»). `VIVA-OWNER.md` is the Greek message for
the shop owner about opening the Viva account.

**Stripe Checkout** — set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; webhook endpoint
`{SITE_URL}/api/payments/stripe/webhook`, events `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed` (the last two matter only for delayed methods such as SEPA: without them an order whose bank payment fails stays «σε επεξεργασία» until the owner cancels it).

Both flows re-verify the payment server-side with the provider's API (the browser redirect is never trusted), check the
paid amount against the order total, and are idempotent, so a return + webhook for the same payment settles it once.

## How it is put together

```
catalog/            labels/*.json (what is printed on each photographed product) → catalog.json (seed data)
drizzle/            SQL migrations
public/catalog/     normalised 1000×1000 product images        public/shop/   shop photos
scripts/            migrate · seed · build-catalog · create-admin · test-orders
src/app/(store)/    storefront pages            src/app/admin/   admin panel          src/app/api/   cart, search, payments
src/components/     store/ · admin/ · ui/
src/lib/            db/ (schema, client) · catalog (read model) · orders · pricing · payments/ · email · settings · images
```

- **Money** is integer cents, VAT included. **The browser never supplies a price**: the cart stores `{variantId, quantity}`
  and checkout re-prices everything from the database, then re-runs the same pure functions in `src/lib/pricing.ts`.
- **Stock** is reserved with an atomic `UPDATE … WHERE stock >= qty`, so the last unit cannot be sold twice. Cancelling
  an order restocks exactly once. Variants are sold freely until the owner opts them into stock tracking.
- **Orders that nobody settles do not hold stock for ever.** An unpaid card order is released after 2 hours (or at once when
  the card payment cannot even start). A **bank-transfer** order still unpaid and untouched **5 days** after it was placed is
  cancelled by the hourly sweep: the stock and coupon use go back and the customer gets an e-mail; the order page, the
  confirmation e-mail and the shipping page say so up front. **Cash-on-delivery and pay-in-store** orders are never cancelled
  by themselves; one still «pending» after **7 days** is listed on the admin dashboard (and under Orders → the link in that
  box). The two periods are constants in `src/lib/order-ageing.ts`.
- **Products have size variants** (1L / 4L / 5L / 20L …), each with its own price, SKU, weight, stock and photo.
- **Search** is accent- and case-insensitive for Greek via a normalised `search_text` column (SQLite's `LIKE` only folds ASCII).
- **Listings** are filtered from a per-request in-memory index with exact facet counts; filter state lives in the URL.
  Comfortable up to a few thousand products; past ~10k move the filtering into SQL inside `src/lib/catalog.ts`.
- **Orders** are reachable by an unguessable link (`/order/OC-10001?t=…`) or by the logged-in owner — never by number alone.
- **Settings** (`/admin/settings`) drive phone, address, map pin, hours, shipping, payment methods and VAT at runtime.
- Client components must never import a module that imports `@/lib/db` — that is why `settings.ts` (pure, shared) and
  `settings.server.ts` (database) are separate files.

## Changing prices

Prices move every few days, so this is the most-used admin screen: *Admin → Τιμές* (`/admin/prices`, also the
"Αλλαγή τιμών" button on the dashboard).

- Type a product, brand or code in the search box (accent-insensitive; `5w40` finds 5W-40 but not 15W-40), type the new
  price in the box, press **Enter** or *Αποθήκευση*. Only the touched rows are sent; the storefront reads prices live,
  so the change is visible immediately. ↑/↓ move between boxes. `/admin/prices?q=motul` deep-links to a search.
- *Αύξηση ή μείωση με ποσοστό* fills the boxes of the rows currently shown (e.g. +3 % on every Motul, rounded to
  10 cents / 50 cents / ending in ,90). Nothing is saved until the owner reviews and presses save. The percentage is
  always taken from the saved price, so pressing the button twice does not compound.
- Safety nets: a change of ±35 % or more asks for confirmation (the usual typo is 4,29 for 42,90), invalid input is
  refused, leaving the page with unsaved edits warns, and the success message offers a one-click *Αναίρεση*.
- Every real change — from this screen, from a product's own page or from a CSV import — is written to the
  `price_changes` table (old price, new price, source, time). The editor shows "άλλαξε 18/9 · ήταν 42,90 €" next to each
  box and lists the 30 latest changes underneath.
- Code: `src/components/admin/price-editor.tsx` (client) and `updatePrices` in `src/app/admin/actions.ts`.

### Prices from the shop's Skroutz listing

On 2026-09-20 the 290 listings of the shop's [Skroutz page](https://www.skroutz.gr/shop/30368/Tsakiridis-Oil-Center/products.html)
were matched by hand to the catalogue: 157 of the 215 SKUs then in the catalogue got their real price (140 exact →
marked confirmed, 17 probable → price applied but still flagged). That is the state of 2026-09-20; the catalogue has
grown to 303 sizes since, and on 2026-11-01 295 of them had a confirmed price (8 did not). The result lives in `catalog/skroutz-prices.json`; the report for the
shop owner — written in Greek: what to double-check, what is still a placeholder, and the 133 Skroutz products the site
does not list yet — is [`SKROUTZ-PRICES.md`](SKROUTZ-PRICES.md).

- `npm run db:seed` applies the file to a fresh database; `npm run prices:skroutz` applies it to an existing one
  (`--dry` previews, `--force` also overwrites prices the owner already confirmed).
- The hosted database got it through **`scripts/patches.ts`** (`npm run db:patch`, part of the container start-up):
  one-time data patches, each recorded in the `settings` table under `dataPatches` so it runs once per database. That
  is the way to ship any future data fix to the hosted shop — `railway ssh` needs an SSH key registered with Railway,
  which has not been set up.
- Skroutz blocks non-browser clients, so the listing was read through a normal browser session; there is no scraper in
  the repo. The durable fix for "two places to update every three days" is the opposite direction — the XML product
  feed below, which Skroutz polls.

## Skroutz XML feed

`/feeds/skroutz.xml` is the product file skroutz.gr reads ([their specification](https://developer.skroutz.gr/products/xml_feed)).
Once Skroutz has the address it downloads the file about every hour (08:00–00:00), so a price saved in *Admin → Τιμές*
reaches Skroutz without being typed a second time. Everything the owner needs is on **Admin → Skroutz**
(`/admin/skroutz`): the address to hand over, an on/off switch, what is in the file and what is left out and why, when
Skroutz last read it, and a quick editor for barcodes and manufacturer codes. **It is built and tested but not connected:**
nobody has given the address to Skroutz, and the switch ships **off** (the address answers 404 to everyone but a
logged-in admin).

- **One `<product>` per pack size.** On Skroutz "…5W-30 1lt" and "…4lt" are separate products and their `<size>` field is
  for clothing only, so the pack goes into the title: brand + name + pack ("Castrol MAGNATEC 5W-40 C3 4L").
- **`<id>` is the SKU.** Skroutz requires an id that never changes and is never reused; the SKU survives a rebuild of
  the database, a row id does not. Renaming a SKU makes Skroutz see a new product — don't, once the feed is connected.
- **Only confirmed prices.** A size whose price is still a placeholder is left out, as are switched-off products and
  sizes, and sizes with counted stock at 0 (Skroutz then shows them as unavailable until they return).
- **Links open on the advertised size:** `/product/<slug>?v=<size id>` preselects the pack (Skroutz spot-checks that the
  page shows the price in the file). The canonical URL stays without the parameter.
- **Barcode (EAN) and manufacturer code (MPN)** are what Skroutz matches products on; both are "required" in their
  spec and the catalogue has none yet. Until they are entered the feed sends the SKU as `<mpn>` and omits `<ean>`;
  Skroutz then falls back to matching by title, which is slower and lands more products in manual review. Entry is
  built for a USB barcode scanner — click the first box, scan, and every scan saves and moves to the next size — and
  there is a CSV import (`sku;ean;mpn`). Barcodes are checked against their check digit (`src/lib/gtin.ts`) here and in
  the product form; a wrong or duplicated one is refused and never sent.
- Availability phrase (one of the four Skroutz recognises) and the quantity declared for sizes whose stock is not
  counted are settings on the same page. Weight, VAT rate, category path and a `<specifications>` block (viscosity,
  type, approvals, pack) come from the catalogue. Paragraphs that talk to the shop's own customer ("…ή καλέστε μας")
  are dropped from `<description>`.
- SkroutzBot cannot log in anywhere, so while `SITE_PASSWORD` locks the site it can read neither the file nor the
  product pages and photos it checks. The admin page warns about this, about demo mode, about a temporary domain and
  about closed ordering. `robots.txt` keeps `/feeds/` out of search engines.
- **Validated on 2026-09-20** at [validator.skroutz.gr](https://validator.skroutz.gr) with a file generated from the
  local catalogue (139 products, `https://www.oilcenter.gr` addresses): *"Your feed is compliant with the Skroutz
  specification"*, no errors, no warnings. The first run had one warning — a top-level category ("Γράσα") counts as a
  partial path — which is why every category path now starts from a common root (`CATEGORY_ROOT`). A second file with
  barcodes on only two products passed as well, so partial barcode coverage does not fail validation. The validator
  could not guess three of our element names by itself (name, image, category) and had to be told in its mapping step;
  when the feed is connected Skroutz's staff do that mapping once. It checks structure and field formats only — it does
  not open the product links or photos.
- Code: `src/lib/skroutz-feed.ts` (builder + fetch log), `src/app/feeds/skroutz.xml/route.ts`,
  `src/app/admin/(panel)/skroutz/page.tsx`, `src/components/admin/codes-editor.tsx`. Test: `npm run test:feed`.

**Connecting it** (after launch on the real domain): switch the feed on → *Λήψη XML* and upload the file to
[validator.skroutz.gr](https://validator.skroutz.gr) → send the address to Skroutz through the merchant panel
(*Βοήθεια → Προϊόντα → Αρχείο XML*); they review it and reply with corrections if they want any. **Ask them first what
happens to the listings the shop has on Skroutz today that are not on this site** (133 when last counted, see
`SKROUTZ-PRICES.md`): as a rule, once a feed is connected the shop shows only what the file contains.

## Availability

The shop does not count stock — nearly every size is "sold freely" — so the only way to say "I have run out of the 4 L"
used to be switching the size off, which hides it. Each pack size now carries an availability the owner sets by hand
(`src/lib/availability.ts`):

| State | The customer reads | Can be bought | Skroutz feed |
| --- | --- | --- | --- |
| `in_stock` (default) | Άμεσα διαθέσιμο | yes | the phrase chosen in *Admin → Skroutz* («Άμεσα διαθέσιμο» or «1 έως 3 ημέρες») |
| `days_1_3` | Διαθέσιμο σε 1–3 ημέρες — comes from the supplier | yes | «Διαθέσιμο από 4 έως 6 ημέρες» |
| `on_order` | Κατόπιν παραγγελίας — call for the lead time | yes | «Διαθέσιμο από 7 έως 12 ημέρες» |
| `unavailable` | Προσωρινά μη διαθέσιμο | **no** — shown with its price, refused by the cart and by `createOrder` | left out |

- **Where it is set:** the select next to every price in *Admin → Τιμές* (saved together with the prices; the chip
  «Όχι άμεσα διαθέσιμα» lists everything that is not on the shelf), the *Διαθεσιμότητα* column of a product's sizes,
  or an `availability` column in the price CSV (the export writes it, the import reads it).
- **Counted stock still wins:** a size whose stock is counted and has reached 0 is unavailable whatever the label says
  (`effectiveAvailability`). The «Τελευταία Ν τεμάχια» warning is unchanged.
- **Where it shows:** the status line under the buy button (with one line of explanation), product cards, cart lines,
  the checkout summary (plus a "this order will take longer" notice), the order page, the order e-mail and the admin
  order page — the last three from a snapshot on `order_items.availability`, so an order keeps what the buyer was told.
  Anything that is simply on the shelf stays quiet everywhere except the product page. Structured data reports
  `InStock` / `BackOrder` / `OutOfStock`.
- Skroutz's phrases promise delivery to the customer's door while ours say when the size is in the shop, which is why
  each state maps one step later than it sounds.
- Every size starts as `in_stock`, which is what the site already claimed before this existed — nothing changes for
  visitors until the owner marks a size. Migration `0004_availability.sql`.

## Adding products

*Admin → Προϊόντα → Νέο προϊόν.* Upload photos taken against a light background: the server whitens the backdrop, trims,
centres and converts them to the same 1000×1000 format as the rest of the catalogue (`src/lib/images.ts`).

## Deployment

The app needs Node ≥ 20.12 and **one persistent directory** (`DATA_DIR`) for the SQLite file and uploaded images.

- **Any VPS / Docker host** (Hetzner, Railway, Fly.io, Render with a disk, Coolify…): `docker build -t oilcenter .` then run
  with `-v oilcenter-data:/app/data --env-file .env.production`. The container migrates and seeds (if empty) on start.
  Put Caddy or nginx in front for HTTPS.
- **Serverless (Vercel etc.)**: the filesystem is not persistent, so point `DATABASE_URL` at a Turso database
  (`libsql://…` + `DATABASE_AUTH_TOKEN`; same schema and migrations) and move uploads to object storage
  (`storeUploads` in `src/app/admin/actions.ts` and the `/media` route are the two places to change).

Set `SITE_URL` to the public origin, generate a fresh `AUTH_SECRET` (`openssl rand -base64 48`), and back up
`DATA_DIR` nightly. The rate-limit counters live in SQLite (`rate_limits`), so they survive restarts and are shared by
every process that uses the same database file.

### Hosted preview (Railway)

The preview the owner reviews runs on Railway: project `oilcenter`, service `web` in EU West, built from the
`Dockerfile`, with the volume `web-volume-Q6Vy` mounted at `/app/data`. The service settings (builder, the `/api/health`
check, the restart policy) are described in `.railway/railway.ts`.

- URL: <https://web-production-c64ee.up.railway.app> — admin at `/admin`. The admin e-mail and password of the hosted
  shop are in the git-ignored `.env.railway.local`; on Railway they are the `ADMIN_EMAIL` / `ADMIN_PASSWORD` variables.
  The two variables are read only while the admin table is empty (the very first boot), and the password must have at
  least 10 characters. After that, admins are managed in *Admin → Ρυθμίσεις*: a deleted admin does not come back at the next
  deploy.
- Ship a new version: first `railway status` must show project `oilcenter`, environment `production` and service `web`
  (link the directory with `railway link -p d90ae816-6d1b-400e-bb80-ff40a82f74b6 -e production -s web` if it does not);
  then `railway up --project d90ae816-6d1b-400e-bb80-ff40a82f74b6 --environment production --service web --ci` (uploads
  the working tree, honours `.gitignore`). In a directory that is not linked, a bare `railway up` creates a NEW project.
- Logs: `railway logs --service web --deployment --lines 100`. Variables: `railway variable list --service web`
  (prints secret values — do not paste the output anywhere).
- `SITE_URL` is set to this Railway address, so the app builds its links from it and `src/proxy.ts` redirects any other
  host to it. The move to `www.oilcenter.gr` — both hostnames on the service, DNS off the old Papaki hosting,
  `SITE_URL=https://www.oilcenter.gr`, redeploy — is the step-by-step runbook in [`DOMAIN.md`](DOMAIN.md). Once
  `SITE_URL` names `www.oilcenter.gr`, the bare domain and this preview address are redirected to it.
- The volume survives redeploys: a restart logs "Database already has … products — skipping catalogue seed".
  Catalogue edits made in the hosted admin therefore stay; `catalog/catalog.json` is only used for an empty database.
- Anything set on Railway outside the repo (a variable, a custom domain) must also be listed in `.railway/railway.ts`
  — see below.

#### Railway settings: `.railway/railway.ts`

`railway.json` (Config as Code, retired by Railway on 2026-12-01) is gone. Since 2026-10-13 the settings live in
`.railway/railway.ts`; the first deploy without `railway.json` was built from the Dockerfile, passed the `/api/health`
check and runs with the `ON_FAILURE` restart policy.

Railway never reads `.railway/railway.ts` on deploy. `railway config apply` compares the file with the live project and
writes the difference into the service settings. The file describes the **whole project, and whatever it leaves out is
deleted**: it therefore lists the volume, its mount and every variable of `.env.example` (as `preserve()`: the value
stays on Railway, and a variable that is not set is left alone).

To change a setting:

1. `npm install --prefix .railway` once — the SDK the CLI needs; it lives there so it never reaches the production image.
2. Edit `.railway/railway.ts`, then `railway config plan` (read-only). **Stop at any `Delete` line or any change to
   `web-volume-Q6Vy`** (the shop database) and fix the file instead; never pass `--confirm-destructive`. A
   `Delete variable` line means the variable is missing from the `env` list.
3. `railway config apply` and confirm. It may start a deployment by itself.

A new variable goes into the `env` list. A custom domain cannot be registered from the file: add it on Railway first,
then copy how `railway config pull --json` describes it into the file, or the next apply proposes to delete it.
(With CLI 5.77.2 the plan does not compare domains at all; the three hostnames are listed anyway, see the comment in the file.)

Known quirk: after the apply the plan keeps listing `build.builder (null → "DOCKERFILE")` and
`deploy.restartPolicyType (null → "ON_FAILURE")`. Both are in effect on the running deployment
(`railway deployment list --json` → `meta.serviceManifest`); the two lines are harmless.

Old URLs from the 2015 site (`/castrol.html`, `/contact.html`, …) are 301-redirected in `next.config.ts`.
