/*
 * Full-flow browser test. Runs against a throwaway copy of the local database and a locally started
 * production build. It signs in with password + TOTP, confirms the identity for the protected database
 * download, imports a price CSV (including an unknown SKU), and saves a product with a new photo and SDS.
 *
 *   npm run build
 *   npm run test:flows
 *
 * No production account, database, uploads or backups are touched. Playwright's browser binary is
 * detected from the standard cache; set CHROMIUM_PATH to override it.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import sharp from 'sharp';
import { cloneDatabase, removeClone } from './test-db';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

/** Playwright expects the revision from its own package; a compatible cached build is fine locally. */
function cachedChromium(): string | undefined {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const roots = [path.join(homedir(), 'Library', 'Caches', 'ms-playwright'), path.join(homedir(), '.cache', 'ms-playwright')];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const revisions = readdirSync(root).filter((name) => /^chromium(_headless_shell)?-\d+$/.test(name)).sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const revision of revisions) {
      const dir = path.join(root, revision);
      const candidates = [
        path.join(dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        path.join(dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        path.join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(dir, 'chrome-linux64', 'chrome'),
      ];
      const found = candidates.find((candidate) => existsSync(candidate));
      if (found) return found;
    }
  }
  return undefined;
}

async function main() {
  const repo = process.cwd();
  const dir = await cloneDatabase('oc-flows-');
  const databaseUrl = process.env.DATABASE_URL!;
  const dataDir = path.join(dir, 'data');
  const port = 3199;
  const base = `http://127.0.0.1:${port}`;
  const authSecret = 'e2e-only-secret-not-used-in-production-0123456789';
  process.env.DATA_DIR = dataDir;
  process.env.AUTH_SECRET = authSecret;
  process.env.COMMERCE_ENABLED = 'false';
  process.env.SITE_URL = base;

  const { and, eq, asc } = await import('drizzle-orm');
  const { db, client } = await import('../src/lib/db');
  const { adminUsers, pendingUploads, products, productImages, variants } = await import('../src/lib/db/schema');
  const { hashPassword } = await import('../src/lib/auth/password');
  const { newTotpSecret, totpFor } = await import('../src/lib/auth/totp');

  const email = 'e2e-owner@example.invalid';
  const unenrolledEmail = 'e2e-unenrolled@example.invalid';
  const password = 'E2E-Only-Password-123!';
  const totpSecret = newTotpSecret();
  await db.delete(adminUsers);
  await db.insert(adminUsers).values([
    { email, name: 'E2E owner', passwordHash: await hashPassword(password), totpSecret, totpConfirmedAt: new Date() },
    // a second account without an authenticator: it must not be able to obtain the privileged confirmation
    { email: unenrolledEmail, name: 'E2E without 2FA', passwordHash: await hashPassword(password) },
  ]);

  const [product] = await db.select({ id: products.id }).from(products).orderBy(asc(products.id)).limit(1);
  if (!product) throw new Error('The throwaway database has no products to edit.');
  const [variant] = await db.select({ sku: variants.sku, priceCents: variants.priceCents }).from(variants).where(eq(variants.productId, product.id)).limit(1);
  if (!variant) throw new Error('The throwaway database product has no variants.');

  let server: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const nextBin = path.join(repo, 'node_modules', 'next', 'dist', 'bin', 'next');
    server = spawn(process.execPath, [nextBin, 'start', '-p', String(port), '-H', '127.0.0.1'], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DATA_DIR: dataDir,
        AUTH_SECRET: authSecret,
        NODE_ENV: 'production',
        COMMERCE_ENABLED: 'false',
        SITE_URL: base,
        SITE_PASSWORD: '',
        SMTP_HOST: '',
        B2_KEY_ID: '',
        B2_APP_KEY: '',
        B2_BUCKET: '',
        B2_ENDPOINT: '',
        BACKUP_ENCRYPTION_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    server.stdout?.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-8000); });
    server.stderr?.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-8000); });

    let healthy = false;
    for (let attempt = 0; attempt < 60 && !healthy; attempt++) {
      await delay(500);
      if (server.exitCode !== null) break;
      healthy = await fetch(`${base}/api/health`).then((res) => res.ok).catch(() => false);
    }
    if (!healthy) throw new Error(`The test server did not start.\n${logs}`);

    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      const executablePath = cachedChromium();
      if (!executablePath) throw new Error('Chromium is not installed. Run: npx playwright-core install chromium');
      browser = await chromium.launch({ headless: true, executablePath });
    }
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    console.log('Storefront on a phone in catalogue mode');
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const phone = await phoneContext.newPage();
    await phone.goto(`${base}/products`);
    await phone.getByRole('region', { name: 'Ενημέρωση για cookies' }).getByRole('button', { name: 'Εντάξει' }).click();
    const privacyLink = phone.locator('footer').getByRole('link', { name: 'Απόρρητο', exact: true });
    check('the privacy link can be tapped at the bottom of the phone viewport', await privacyLink.evaluate((link) => {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
      const { x, y, width, height } = link.getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2) === link;
    }));

    const filterButton = phone.getByRole('button', { name: 'Φίλτρα', exact: true });
    const filterDialog = phone.getByRole('dialog', { name: 'Φίλτρα' });
    const focusIsInside = () => filterDialog.evaluate((el) => el.contains(document.activeElement));
    await filterButton.click();
    await filterDialog.waitFor({ timeout: 10_000 });
    check('opening the filter sheet moves focus into the dialog', await focusIsInside());
    await phone.keyboard.press('Shift+Tab');
    let trapped = await focusIsInside();
    for (let i = 0; i < 10; i++) {
      await phone.keyboard.press('Tab');
      trapped = (await focusIsInside()) && trapped;
    }
    check('Tab and Shift+Tab keep focus inside the filter sheet', trapped);
    const filterScroll = filterDialog.locator('.overflow-y-auto');
    const scrollFocused = await filterScroll.evaluate((el: HTMLElement) => {
      // Firefox can focus a scroll container during Tab navigation.
      el.tabIndex = -1;
      el.focus();
      return el === document.activeElement;
    });
    await phone.keyboard.press('Tab');
    check('Tab from the filter scroll container reaches a control inside it', scrollFocused && await filterScroll.evaluate((el) => {
      const focused = document.activeElement;
      return focused instanceof HTMLElement && focused !== el && el.contains(focused) && focused.tabIndex >= 0;
    }));
    await phone.keyboard.press('Escape');
    check('Escape closes the filter sheet', await filterDialog.waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => false));
    check('closing the filter sheet returns focus to the filter button', await filterButton.evaluate((el) => el === document.activeElement));

    const orderLink = await phoneContext.request.get(`${base}/order/OC-10001?t=aaaaaaaaaaaaaaaa`, { maxRedirects: 0 });
    const orderLocation = orderLink.headers().location;
    check('a direct order link redirects home in catalogue mode', orderLink.status() === 307 && (orderLocation === '/' || orderLocation === `${base}/`), { status: orderLink.status(), location: orderLocation });

    const descriptions = [];
    for (const route of ['/', '/terms', '/privacy', '/cookies']) {
      await phone.goto(`${base}${route}`);
      descriptions.push(await phone.locator('meta[name="description"]').getAttribute('content', { timeout: 10_000 }).catch(() => null));
    }
    check('the three legal pages have their own descriptions, distinct from the home page', descriptions.every(Boolean) && new Set(descriptions).size === 4, descriptions);
    await phoneContext.close();

    /**
     * A code for a step that has not been spent yet. Every accepted code burns its 30-second step, so
     * a second code has to wait for the next step rather than reuse a step the account already used.
     */
    let spentStep = 0;
    const freshCode = async () => {
      const current = Math.floor(Date.now() / 30_000);
      if (current <= spentStep) while (Math.floor(Date.now() / 30_000) <= spentStep) await delay(200);
      spentStep = Math.floor(Date.now() / 30_000);
      return totpFor(totpSecret, email).generate();
    };
    /** One login attempt in its own page: returns the visible refusal, or the signed-in URL. */
    const attemptLogin = async (own: BrowserContext, code?: string, who = email) => {
      const signIn = await own.newPage();
      await signIn.goto(`${base}/admin/login`);
      await signIn.locator('input[name="email"]').fill(who);
      await signIn.locator('input[name="password"]').fill(code === '@wrong-password' ? 'not-the-password' : password);
      if (code && code !== '@wrong-password') await signIn.locator('input[name="totp"]').fill(code);
      await signIn.getByRole('button', { name: 'Σύνδεση' }).click();
      const alert = signIn.locator('form').getByRole('alert');
      const refused = await alert
        .waitFor({ state: 'visible', timeout: 4_000 })
        .then(async () => ({ text: (await alert.first().textContent()) ?? '', html: (await alert.first().innerHTML()).slice(0, 120) }))
        .catch(() => null);
      const url = refused ? null : signIn.url();
      await signIn.close();
      return { refused: refused?.text ?? null, alertHtml: refused?.html ?? null, url };
    };

    console.log('Authentication is refused without both factors');
    const anonymousPanel = await context.request.get(`${base}/admin`, { maxRedirects: 0 });
    const anonymousBackup = await context.request.get(`${base}/admin/backup`, { maxRedirects: 0 });
    check('an anonymous visitor cannot reach the admin panel', anonymousPanel.status() === 307 && anonymousPanel.headers().location?.endsWith('/admin/login'));
    check('an anonymous visitor cannot download the database', anonymousBackup.status() === 307 && anonymousBackup.headers().location?.endsWith('/admin/login'));

    const wrongPassword = await attemptLogin(context, '@wrong-password');
    check('a wrong password is refused', Boolean(wrongPassword.refused?.includes('Λάθος e-mail ή κωδικός')), wrongPassword.alertHtml);
    const noCode = await attemptLogin(context);
    check('the password alone is refused while 2FA is enrolled', Boolean(noCode.refused?.includes('6ψήφιο')), noCode.alertHtml);

    // Two throwaway sessions for one code: the first spends the step, the second must be turned away.
    const spentCode = await freshCode();
    const firstUse = await attemptLogin(await browser.newContext(), spentCode);
    check('password + code signs in', firstUse.url === `${base}/admin`, firstUse.alertHtml);
    const replayed = await attemptLogin(await browser.newContext(), spentCode);
    check('the same authenticator code cannot be used twice', Boolean(replayed.refused?.includes('Λάθος ή ήδη χρησιμοποιημένος')), replayed.alertHtml);

    console.log('Authentication and privileged download');
    await page.goto(`${base}/admin/login`);
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(password);
    const loginCode = await freshCode();
    await page.locator('input[name="totp"]').fill(loginCode);
    await page.getByRole('button', { name: 'Σύνδεση' }).click();
    await page.waitForURL(`${base}/admin`, { timeout: 20_000 });
    check('a later sign-in with a fresh code also works', page.url() === `${base}/admin`);

    await page.goto(`${base}/admin/settings`);
    const earlyDownload = await context.request.get(`${base}/admin/backup`, { maxRedirects: 0 });
    check('a logged-in session without confirmation cannot download the database', earlyDownload.status() === 307 && earlyDownload.headers().location?.includes('sudo=1'));
    await page.goto(`${base}/admin/settings`);
    const identity = page.locator('#identity');
    // the password is checked first, so a wrong password must be refused even with a spent code in the box
    await identity.locator('input[name="currentPassword"]').fill('not-the-password');
    await identity.locator('input[name="totp"]').fill(loginCode);
    await identity.getByRole('button', { name: 'Επιβεβαίωση' }).click();
    const identityAlert = identity.getByRole('alert');
    await identityAlert.waitFor({ timeout: 10_000 });
    check('a wrong password cannot confirm the identity', ((await identityAlert.textContent()) ?? '').includes('Λάθος κωδικός'));

    await identity.locator('input[name="currentPassword"]').fill(password);
    await identity.locator('input[name="totp"]').fill(await freshCode());
    await identity.getByRole('button', { name: 'Επιβεβαίωση' }).click();
    await identity.getByText('Η ταυτότητα είναι επιβεβαιωμένη').waitFor({ timeout: 20_000 });
    check('password + a fresh code confirms the identity', await identity.getByText('Η ταυτότητα είναι επιβεβαιωμένη').isVisible());

    // A direct download navigation is awkward in headless browsers; the context request below
    // shares the browser's HttpOnly cookies, so it exercises the same confirmed session.
    const snapshot = await context.request.get(`${base}/admin/backup`);
    const bytes = Buffer.from(await snapshot.body());
    check('the confirmed administrator receives a gzipped database snapshot', snapshot.ok() && bytes.length > 20 && bytes[0] === 0x1f && bytes[1] === 0x8b, { status: snapshot.status(), bytes: bytes.length });
    const downloadStatuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) downloadStatuses.push((await context.request.get(`${base}/admin/backup`)).status());
    check('repeated downloads are throttled', downloadStatuses.slice(0, 4).every((status) => status === 200) && downloadStatuses[4] === 429, downloadStatuses);

    console.log('CSV import');
    await page.goto(`${base}/admin/prices`);
    const csvInput = page.locator('input[type="file"][accept*="csv"]');
    const stagedCsv = page.locator('input[type="hidden"][name="file"]');
    const asCsv = (body: string) => ({ mimeType: 'text/csv', buffer: Buffer.from(body, 'utf8') });
    const amount = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
    const nextPriceCents = Math.max(100, variant.priceCents + 123);
    const csv = `sku;price\n${variant.sku};${amount(nextPriceCents)}\nNO-SUCH-SKU-E2E;9,99\n`;
    // the action writes through the same database file the test reads, so poll instead of racing the UI text
    const priceStoredAs = async (cents: number) => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const [row] = await db.select({ priceCents: variants.priceCents }).from(variants).where(eq(variants.sku, variant.sku));
        if (row?.priceCents === cents) return true;
        await delay(250);
      }
      return false;
    };

    await csvInput.setInputFiles({ name: 'prices.csv', ...asCsv(csv) });
    await stagedCsv.waitFor({ state: 'attached', timeout: 20_000 });
    check('the CSV upload produces a staged token', (await stagedCsv.count()) === 1);

    // A refused upload must be visible AND must not leave the field holding an error or a blocked validation.
    await page.route('**/api/admin/upload*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) }));
    await csvInput.setInputFiles({ name: 'replacement.csv', ...asCsv('sku;price\nBROKEN-E2E;1,00\n') });
    // Next's route announcer is a second role=alert on every page, so the message itself is addressed by tag
    await page.locator('p[role="alert"]').waitFor({ timeout: 20_000 });
    await page.unroute('**/api/admin/upload*');
    check('a refused upload is reported and stages nothing new', (await stagedCsv.count()) === 1 && !(await csvInput.evaluate((el: HTMLInputElement) => el.checkValidity())));
    await page.getByRole('button', { name: 'Καθαρισμός' }).click();
    check('clearing the field removes its staged token', (await stagedCsv.count()) === 0);
    const csvForm = csvInput.locator('xpath=ancestor::form');
    await csvForm.getByRole('alert').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    check('…and its error and blocked validation with it', (await csvForm.getByRole('alert').count()) === 0 && (await csvInput.evaluate((el: HTMLInputElement) => el.checkValidity())));

    await csvInput.setInputFiles({ name: 'prices.csv', ...asCsv(csv) });
    await stagedCsv.waitFor({ state: 'attached', timeout: 20_000 });
    await page.getByRole('button', { name: 'Εισαγωγή CSV' }).click();
    await page.getByText(/Άγνωστοι κωδικοί: NO-SUCH-SKU-E2E/).waitFor({ timeout: 20_000 });
    check('the CSV changes the known price and reports the unknown SKU', await priceStoredAs(nextPriceCents));
    await page.waitForFunction(() => document.querySelectorAll('input[type="hidden"][name="file"]').length === 0, undefined, { timeout: 10_000 });
    check('the completed import clears the consumed upload token', (await stagedCsv.count()) === 0);

    const secondPriceCents = nextPriceCents + 11;
    await csvInput.setInputFiles({ name: 'second.csv', ...asCsv(`sku;price\n${variant.sku};${amount(secondPriceCents)}\n`) });
    await stagedCsv.waitFor({ state: 'attached', timeout: 20_000 });
    await page.getByRole('button', { name: 'Εισαγωγή CSV' }).click();
    check('a second import works immediately after the first', await priceStoredAs(secondPriceCents));
    await page.waitForFunction(() => document.querySelectorAll('input[type="hidden"][name="file"]').length === 0, undefined, { timeout: 10_000 });

    console.log('Photo and SDS upload');
    await page.goto(`${base}/admin/products/${product.id}`);
    const photo = await sharp({ create: { width: 320, height: 320, channels: 3, background: { r: 250, g: 250, b: 250 } } }).png().toBuffer();
    await page.locator('input[type="file"][accept*="image"]').setInputFiles({ name: 'e2e-photo.png', mimeType: 'image/png', buffer: photo });
    await page.locator('input[type="hidden"][name="images"]').waitFor({ state: 'attached', timeout: 20_000 });
    check('the photo upload produces a staged token', (await page.locator('input[type="hidden"][name="images"]').count()) === 1);
    const sds = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({ name: 'e2e-sds.pdf', mimeType: 'application/pdf', buffer: sds });
    await page.locator('input[type="hidden"][name="sds"]').waitFor({ state: 'attached', timeout: 20_000 });
    check('the SDS upload produces a staged token', (await page.locator('input[type="hidden"][name="sds"]').count()) === 1);
    await page.getByRole('button', { name: 'Αποθήκευση προϊόντος' }).click();
    await page.getByText('Το προϊόν αποθηκεύτηκε.').waitFor({ timeout: 30_000 });
    const images = await db.select({ url: productImages.url }).from(productImages).where(eq(productImages.productId, product.id));
    const [savedProduct] = await db.select({ hazard: products.hazard }).from(products).where(eq(products.id, product.id));
    const uploadedPhoto = images.map((image) => image.url).find((url) => url.startsWith('/media/products/'));
    const sdsUrl = savedProduct?.hazard?.sdsUrl ?? '';
    const fileFor = (url: string) => path.join(dataDir, 'uploads', url.slice('/media/'.length));
    check('the saved product keeps the uploaded photo on disk', Boolean(uploadedPhoto) && existsSync(fileFor(uploadedPhoto!)), uploadedPhoto);
    check('the saved product keeps the uploaded SDS on disk', sdsUrl.startsWith('/media/sds/') && existsSync(fileFor(sdsUrl)), sdsUrl);

    // Both imported CSVs must be gone from the staging table. The one the owner cleared before importing
    // may still be there — the hourly sweeper is what removes an upload nobody claimed — but it must
    // never sit there claimed, which is what a half-finished import would look like. (The photo and SDS
    // rows stay claimed on purpose: they are the claim records of a save that succeeded.)
    const staged = await db.select({ kind: pendingUploads.kind, claimedAt: pendingUploads.claimedAt }).from(pendingUploads);
    check('no CSV upload is left claimed', staged.filter((row) => row.kind.endsWith('-csv')).every((row) => row.claimedAt === null), staged.map((row) => `${row.kind}:${row.claimedAt ? 'claimed' : 'open'}`));

    console.log('A failed optional upload can be cleared');
    await page.goto(`${base}/admin/products/${product.id}`);
    const sdsPicker = page.locator('input[type="file"][accept*="pdf"]');
    const sdsField = sdsPicker.locator('xpath=..');
    await sdsPicker.setInputFiles({ name: 'not-a-pdf.pdf', mimeType: 'application/pdf', buffer: Buffer.from('this is plain text, not a PDF', 'utf8') });
    await sdsField.locator('p[role="alert"]').waitFor({ timeout: 20_000 });
    check('a refused SDS upload is reported and blocks the form', !(await sdsPicker.evaluate((el: HTMLInputElement) => el.checkValidity())));
    const clearFailed = sdsField.locator('button', { hasText: 'Καθαρισμός' });
    check('…and there is a way to clear it, although no upload succeeded', (await clearFailed.count()) === 1, (await clearFailed.count()) === 1 ? undefined : (await sdsField.innerHTML()).slice(0, 900));
    if ((await clearFailed.count()) === 1) {
      await clearFailed.click();
      check('clearing removes the message and the blocked validation', (await sdsField.locator('p[role="alert"]').count()) === 0 && (await sdsPicker.evaluate((el: HTMLInputElement) => el.checkValidity())));
    }

    console.log('Search box');
    await page.goto(`${base}/`);
    const searchBox = page.locator('input[role="combobox"]:visible').first();
    await searchBox.fill('castrol');
    await page.locator('[role="option"]').first().waitFor({ timeout: 20_000 });
    await searchBox.press('ArrowDown');
    await searchBox.fill('');
    await searchBox.press('Enter');
    await delay(1500);
    check('after clearing the box, Enter does not open the suggestion that was selected', !page.url().includes('/product/'), page.url());

    console.log('Favourites');
    const favouriteIds = (await db.selectDistinct({ id: products.id }).from(products).innerJoin(variants, eq(variants.productId, products.id)).where(eq(products.isActive, true)).orderBy(asc(products.id)).limit(61)).map((row) => row.id);
    check('there are 61 products to favourite', favouriteIds.length === 61, favouriteIds.length);
    await page.goto(`${base}/`);
    await page.evaluate((ids) => localStorage.setItem('oilcenter-wishlist', JSON.stringify({ state: { ids }, version: 1 })), favouriteIds);
    await page.goto(`${base}/wishlist`);
    await page.locator('main article').first().waitFor({ timeout: 20_000 });
    await delay(1500);
    check('all 61 favourites are listed, not only the first 60', (await page.locator('main article').count()) === 61, await page.locator('main article').count());
    // the product request fails (a server error, then the network itself): an error with a retry, not an empty list or a spinner for ever
    await page.evaluate((ids) => localStorage.setItem('oilcenter-wishlist', JSON.stringify({ state: { ids }, version: 1 })), favouriteIds.slice(0, 3));
    let answer: 'error' | 'offline' | 'real' = 'error';
    const productRequests = /\/api\/products\?/;
    await page.route(productRequests, (route) => (answer === 'error' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }) : answer === 'offline' ? route.abort('failed') : route.continue()));
    await page.goto(`${base}/wishlist`);
    const retry = page.getByRole('button', { name: 'Δοκιμάστε ξανά' });
    await retry.waitFor({ timeout: 20_000 });
    check('a server error on the favourites shows an error and a retry button', ((await page.locator('main [role="alert"]').textContent()) ?? '').includes('Δεν φορτώθηκαν τα αγαπημένα σας'));
    check('…not the «no favourites yet» message', !(await page.locator('main').innerText()).includes('Δεν έχετε αγαπημένα ακόμη'));
    answer = 'offline';
    await retry.click();
    await retry.waitFor({ timeout: 20_000 });
    check('a network failure on retry shows the error again, not a spinner for ever', (await page.locator('main article').count()) === 0 && (await page.locator('main [role="alert"]').count()) === 1);
    answer = 'real';
    await retry.click();
    await page.locator('main article').first().waitFor({ timeout: 20_000 });
    check('once the request works, the retry shows the favourites', (await page.locator('main article').count()) === 3 && (await page.locator('main [role="alert"]').count()) === 0, await page.locator('main article').count());
    await page.unroute(productRequests);
    await page.evaluate(() => localStorage.removeItem('oilcenter-wishlist'));

    console.log('Statistics page and sign-ups export');
    {
      const { statCounters, launchSignups } = await import('../src/lib/db/schema');
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens' }).format(new Date());
      await db
        .insert(statCounters)
        .values([
          { day: today, kind: 'pageview', key: '/', count: 3 },
          { day: today, kind: 'search', key: 'Άλλες αναζητήσεις', count: 2 },
        ])
        .onConflictDoNothing();
      await db.insert(launchSignups).values({ email: 'flows-signup@example.com' }).onConflictDoNothing();
      const statsPage = await page.goto(`${base}/admin/stats`);
      check('the statistics page renders for the admin', statsPage?.status() === 200 && (await page.getByRole('heading', { name: 'Στατιστικά' }).count()) > 0, statsPage?.status());
      check('…and lists the shared key for searches over the daily cap', (await page.locator('main').innerText()).includes('Άλλες αναζητήσεις'));
      const csv = await page.request.get(`${base}/admin/stats/signups`);
      const csvText = await csv.text();
      check('the sign-ups CSV export still downloads', csv.status() === 200 && (csv.headers()['content-type'] ?? '').startsWith('text/csv') && csvText.includes('email;date') && csvText.includes('flows-signup@example.com'), [csv.status(), csvText.slice(0, 80)]);
    }

    console.log('Resending a payment mail that was given up');
    {
      const { orders, mailOutbox } = await import('../src/lib/db/schema');
      const [mailOrder] = await db
        .insert(orders)
        .values({ number: 'OC-FLOWS-MAIL', accessToken: 'flows-mail-token', paymentMethod: 'card', shippingMethod: 'courier', email: 'buyer@example.com', phone: '6900000000', firstName: 'Τεστ', lastName: 'Αγοραστής', subtotalCents: 1999, totalCents: 1999, status: 'confirmed', paymentStatus: 'paid', paidAt: new Date() })
        .returning();
      const [given] = await db.insert(mailOutbox).values({ kind: 'order_confirmation', orderId: mailOrder.id, attempts: 27, givenUpAt: new Date() }).returning();
      await page.goto(`${base}/admin/orders?mail=failed`);
      check('the «not sent» filter lists the order with a given-up mail', (await page.locator('main a', { hasText: 'OC-FLOWS-MAIL' }).count()) === 1);
      await page.goto(`${base}/admin/orders/${mailOrder.id}`);
      const resendButton = page.getByRole('button', { name: 'Επαναποστολή e-mail' });
      check('the order page offers «Επαναποστολή e-mail»', (await resendButton.count()) === 1);
      await resendButton.click();
      await page.waitForLoadState('networkidle');
      await delay(1000);
      const [after] = await db.select().from(mailOutbox).where(eq(mailOutbox.id, given.id));
      check('…pressing it sends the mail and the button goes away', after.sentAt !== null && after.givenUpAt === null && (await page.getByRole('button', { name: 'Επαναποστολή e-mail' }).count()) === 0, [after.sentAt, after.givenUpAt]);
      check('…and the history shows the resend', (await page.locator('main').innerText()).includes('Επαναποστολή e-mail από διαχειριστή: στάλθηκαν 1 από 1.'));
    }

    console.log('Orders that wait too long, and late bank transfers');
    {
      const { orders } = await import('../src/lib/db/schema');
      const person = { email: 'buyer@example.com', phone: '6900000000', firstName: 'Τεστ', lastName: 'Αγοραστής', shippingMethod: 'courier' as const, subtotalCents: 1999, totalCents: 1999, isTest: false };
      const DAY = 24 * 60 * 60 * 1000;
      const [waiting] = await db.insert(orders).values({ ...person, number: 'OC-FLOWS-WAIT', accessToken: 'flows-wait-token', paymentMethod: 'cod', createdAt: new Date(Date.now() - 8 * DAY) }).returning();
      await db.insert(orders).values({ ...person, number: 'OC-FLOWS-FRESH', accessToken: 'flows-fresh-token', paymentMethod: 'cod', createdAt: new Date(Date.now() - 2 * DAY) });
      await db.insert(orders).values({ ...person, number: 'OC-FLOWS-BANK', accessToken: 'flows-bank-token', paymentMethod: 'bank_transfer', createdAt: new Date(Date.now() - 1 * DAY) });

      await page.goto(`${base}/admin`);
      const box = page.locator('section', { has: page.getByRole('heading', { name: /Παραγγελίες σε αναμονή πάνω από 7 ημέρες/ }) });
      check('the dashboard shows the box for an order that has waited more than 7 days', (await box.count()) === 1);
      const boxText = await box.innerText();
      check('…it lists that order with its method and its age, and not the 2-day-old one', boxText.includes('OC-FLOWS-WAIT') && boxText.includes('8 ημέρες') && boxText.includes('Αντικαταβολή') && !boxText.includes('OC-FLOWS-FRESH'), boxText);
      check('…and says nothing cancels them by itself', boxText.includes('δεν ακυρώνονται μόνες τους'));
      await box.getByRole('link', { name: /Δείτε όλες/ }).click();
      await page.waitForURL((url) => url.searchParams.get('stale') === '1', { timeout: 20_000 });
      const listed = await page.locator('main a', { hasText: /^OC-FLOWS-/ }).allInnerTexts();
      check('the link opens the orders list filtered to those orders', listed.includes('OC-FLOWS-WAIT') && !listed.includes('OC-FLOWS-FRESH') && !listed.includes('OC-FLOWS-BANK'), listed);
      check('…with a chip that removes the filter', (await page.getByRole('link', { name: /Σε αναμονή πάνω από 7 ημέρες/ }).count()) === 1);
      await page.getByRole('link', { name: /Σε αναμονή πάνω από 7 ημέρες/ }).click();
      await page.waitForURL((url) => !url.searchParams.has('stale'), { timeout: 20_000 });
      check('…and with the filter off the list has the other orders again', (await page.locator('main a', { hasText: 'OC-FLOWS-FRESH' }).count()) === 1);
      await db.update(orders).set({ status: 'confirmed' }).where(eq(orders.id, waiting.id));
      await page.goto(`${base}/admin`);
      check('once the order is confirmed the box is gone', (await page.getByRole('heading', { name: /Παραγγελίες σε αναμονή πάνω από 7 ημέρες/ }).count()) === 0);

      // a transfer that arrives after the order expired: marking it paid flags it for the owner, and nothing else moves
      const [expired] = await db.insert(orders).values({ ...person, number: 'OC-FLOWS-LATE', accessToken: 'flows-late-token', paymentMethod: 'bank_transfer', status: 'cancelled', paymentStatus: 'pending', createdAt: new Date(Date.now() - 6 * DAY) }).returning();
      await page.goto(`${base}/admin/orders/${expired.id}`);
      await page.locator('select[name="paymentStatus"]').selectOption('paid');
      await page.getByRole('button', { name: 'Ενημέρωση παραγγελίας' }).click();
      await page.waitForLoadState('networkidle');
      await delay(800);
      await page.goto(`${base}/admin/orders/${expired.id}`);
      const notices = (await page.getByRole('alert').allInnerTexts()).join(' | ');
      check('the order page says it is cancelled but marked as paid, and still needs a check', notices.includes('Η παραγγελία είναι ακυρωμένη, αλλά σημειωμένη ως εξοφλημένη') && notices.includes('Χρειάζεται έλεγχο η πληρωμή αυτής της παραγγελίας'), notices);
      check('…the status stays «Ακυρώθηκε»', (await page.locator('select[name="status"]').inputValue()) === 'cancelled');
      await page.goto(`${base}/admin`);
      const review = page.locator('section', { has: page.getByRole('heading', { name: 'Πληρωμές που θέλουν έλεγχο' }) });
      const reviewText = (await review.count()) === 1 ? await review.innerText() : '';
      check('the dashboard lists it in «Πληρωμές που θέλουν έλεγχο» with the reason', reviewText.includes('OC-FLOWS-LATE') && reviewText.includes('ήδη ακυρωμένη'), reviewText.slice(0, 300));
      // handled: «Το χειρίστηκα» clears the flag and the row goes (the flag also shows as a count in the sidebar, so it must not be left behind)
      await review.locator('li', { hasText: 'OC-FLOWS-LATE' }).getByRole('button', { name: 'Το χειρίστηκα' }).click();
      await page.waitForLoadState('networkidle');
      await delay(800);
      await page.goto(`${base}/admin`);
      check('«Το χειρίστηκα» clears it: the row is gone and the order is no longer flagged', (await page.getByRole('heading', { name: 'Πληρωμές που θέλουν έλεγχο' }).count()) === 0 && (await db.select().from(orders).where(eq(orders.id, expired.id)))[0]!.paymentFlag === null);
    }

    console.log('Edits typed while a save is in flight');
    page.on('dialog', (dialog) => void dialog.accept());
    // hold the server action back so there is time to type while it is running
    const slowActions = async (path: string, ms: number) =>
      page.route(`**${path}`, async (route) => {
        if (route.request().method() === 'POST' && route.request().headers()['next-action']) await delay(ms);
        await route.continue();
      });
    const money = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');

    await page.goto(`${base}/admin/prices`);
    const priceBox = page.locator('[data-price-input]').first();
    const priceBefore = Math.round(Number((await priceBox.inputValue()).replace(',', '.')) * 100);
    await slowActions('/admin/prices', 2500);
    await priceBox.fill(money(priceBefore + 10));
    await page.getByRole('button', { name: /^Αποθήκευση 1 αλλαγής/ }).click();
    await delay(400);
    await priceBox.fill(money(priceBefore + 20));
    await page.getByText(/Αποθηκεύτηκε 1 αλλαγή/).waitFor({ timeout: 20_000 });
    await page.unroute('**/admin/prices');
    check('a price typed while the save was running is still in the box…', (await priceBox.inputValue()) === money(priceBefore + 20), await priceBox.inputValue());
    check('…and still counts as an unsaved change', (await page.getByRole('button', { name: /^Αποθήκευση 1 αλλαγής/ }).count()) === 1);
    if ((await page.getByRole('button', { name: /^Αποθήκευση 1 αλλαγής/ }).count()) === 1) {
      await page.getByRole('button', { name: /^Αποθήκευση 1 αλλαγής/ }).click();
      await page.getByText(/Αποθηκεύτηκε 1 αλλαγή/).first().waitFor({ timeout: 20_000 });
    }

    await page.goto(`${base}/admin/skroutz`);
    const mpnBox = page.locator('[data-code-input="mpn"]').first();
    const codeRowId = Number(await mpnBox.getAttribute('data-row-id'));
    const saveCodes = page.getByRole('button', { name: /^Αποθήκευση \(1\)/ });
    await slowActions('/admin/skroutz', 2500);
    await mpnBox.fill('E2E-ONE');
    await saveCodes.click();
    await delay(400);
    await mpnBox.fill('E2E-TWO');
    await page.getByText(/Αποθηκεύτηκε 1 συσκευασία/).waitFor({ timeout: 20_000 });
    await page.unroute('**/admin/skroutz');
    check('a code typed while the save was running is still in the box…', (await mpnBox.inputValue()) === 'E2E-TWO', await mpnBox.inputValue());
    check('…and still counts as an unsaved change', (await page.getByRole('button', { name: /^Αποθήκευση \(1\)/ }).count()) === 1);
    // whatever the box holds, now save the second code for real
    await mpnBox.fill('E2E-TWO');
    await page.getByRole('button', { name: /^Αποθήκευση \(1\)/ }).click();
    const savedMpn = async () => (await db.select({ mpn: variants.mpn, sku: variants.sku }).from(variants).where(eq(variants.id, codeRowId)))[0];
    for (let attempt = 0; attempt < 40 && (await savedMpn()).mpn !== 'E2E-TWO'; attempt++) await delay(250);
    check('the second code is saved', (await savedMpn()).mpn === 'E2E-TWO', await savedMpn());

    console.log('A code imported after a manual save');
    const codeSku = (await savedMpn()).sku;
    await page.getByText('Έχετε λίστα από προμηθευτή; Εισαγωγή από CSV').click();
    await page.locator('input[type="file"][accept*="csv"]').setInputFiles({ name: 'codes.csv', mimeType: 'text/csv', buffer: Buffer.from(`sku;mpn\n${codeSku};E2E-CSV\n`, 'utf8') });
    await page.locator('input[type="hidden"][name="file"]').waitFor({ state: 'attached', timeout: 20_000 });
    await page.getByRole('button', { name: 'Εισαγωγή CSV' }).click();
    for (let attempt = 0; attempt < 40 && (await savedMpn()).mpn !== 'E2E-CSV'; attempt++) await delay(250);
    check('the CSV import changed the code in the database', (await savedMpn()).mpn === 'E2E-CSV', await savedMpn());
    let shownAfterCsv = await mpnBox.inputValue();
    for (let attempt = 0; attempt < 20 && shownAfterCsv !== 'E2E-CSV'; attempt++) {
      await delay(250);
      shownAfterCsv = await mpnBox.inputValue();
    }
    check('…and the editor shows the imported code, not the one saved by hand earlier', shownAfterCsv === 'E2E-CSV', shownAfterCsv);

    console.log('Sales and targeted coupons');
    // The owner's path end to end: the form posts the ticked brand and the picked product, the shop shows the sale,
    // and the coupon list says what the code is limited to. (The unit tests build their FormData by hand.)
    const { brands, coupons, sales } = await import('../src/lib/db/schema');
    const [target] = await db.select({ id: products.id, slug: products.slug, name: products.name, brandId: products.brandId }).from(products).where(eq(products.id, product.id));
    await db.update(variants).set({ priceVerified: true, compareAtCents: null, isActive: true }).where(eq(variants.productId, product.id));
    await db.update(products).set({ isActive: true }).where(eq(products.id, product.id));
    const [size] = await db.select({ priceCents: variants.priceCents }).from(variants).where(eq(variants.productId, product.id)).orderBy(asc(variants.sort), asc(variants.volumeMl)).limit(1);
    const [brand] = target.brandId ? await db.select({ id: brands.id }).from(brands).where(eq(brands.id, target.brandId)) : [];
    check('the test product has a brand to put on sale', !!brand);

    await page.goto(`${base}/admin/sales`);
    const newSale = page.locator('section', { has: page.getByRole('heading', { name: 'Νέα προσφορά' }) });
    await newSale.locator('input[name="name"]').fill('E2E προσφορά');
    await newSale.locator('input[name="value"]').fill('20');
    await newSale.getByRole('button', { name: 'Δημιουργία' }).click();
    await newSale.getByText('Επιλέξτε τουλάχιστον ένα προϊόν, μάρκα ή κατηγορία.').waitFor({ timeout: 20_000 });
    check('a sale with nothing ticked is refused in the form', (await db.select().from(sales)).length === 0);
    await newSale.locator(`input[name="brandIds"][value="${brand.id}"]`).check();
    await newSale.getByRole('button', { name: 'Δημιουργία' }).click();
    await newSale.getByText('Αποθηκεύτηκε.').waitFor({ timeout: 20_000 });
    const [savedSale] = await db.select().from(sales);
    check('the ticked brand is what the form saved', !!savedSale && savedSale.brandIds.length === 1 && savedSale.brandIds[0] === brand.id && savedSale.type === 'percent' && savedSale.value === 20, savedSale);

    await page.goto(`${base}/product/${target.slug}`);
    // scoped to the product's own price block, so a related-product card cannot satisfy these checks
    const bigPrice = page.locator('p.text-4xl').first();
    await bigPrice.waitFor({ timeout: 20_000 });
    const priceBlock = bigPrice.locator('xpath=..');
    const regular = priceBlock.locator('.line-through').first();
    await regular.waitFor({ timeout: 20_000 });
    check('the shop strikes through the regular price', ((await regular.textContent()) ?? '').includes(amount(size.priceCents)));
    check('…and shows the sale price', ((await bigPrice.textContent()) ?? '').includes(amount(Math.round(size.priceCents * 0.8))));

    await page.goto(`${base}/admin/coupons`);
    const newCoupon = page.locator('section', { has: page.getByRole('heading', { name: 'Νέο κουπόνι' }) });
    await newCoupon.locator('input[name="code"]').fill('E2EPICK');
    await newCoupon.locator('input[name="value"]').fill('10');
    await newCoupon.getByPlaceholder('Αναζήτηση προϊόντος για προσθήκη…').fill(target.name.slice(0, 8));
    await newCoupon.getByRole('button', { name: new RegExp(target.name.slice(0, 8).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first().click();
    check('the picked product becomes a chip', (await newCoupon.locator('input[type="hidden"][name="productIds"]').count()) === 1);
    await newCoupon.getByRole('button', { name: 'Δημιουργία' }).click();
    await newCoupon.getByText('Αποθηκεύτηκε.').waitFor({ timeout: 20_000 });
    const [savedCoupon] = await db.select().from(coupons).where(eq(coupons.code, 'E2EPICK'));
    check('the coupon is limited to the picked product', !!savedCoupon && savedCoupon.productIds.length === 1 && savedCoupon.productIds[0] === target.id && savedCoupon.excludeSaleItems === true, savedCoupon);
    await page.reload();
    check('the coupon list names what the coupon covers', await page.getByText('1 προϊόν').first().isVisible());

    await db.delete(sales);
    await db.delete(coupons).where(eq(coupons.code, 'E2EPICK'));

    console.log('Admin sidebar at a short window');
    const previousViewport = page.viewportSize() ?? { width: 1280, height: 720 };
    await page.setViewportSize({ width: 1280, height: 500 });
    await page.goto(`${base}/admin`);
    check('the dashboard checklist lists the payment-mail line (no mail has been given up)', (await page.getByText('E-mail πληρωμών που δεν στάλθηκαν').count()) > 0 && (await page.getByText('Κανένα e-mail πληρωμής δεν έμεινε απέσταλτο.').count()) > 0);
    // this server has no mail service: the two e-mail lines both say so, instead of one claiming the site cannot send while the other says it is set up
    check('the dashboard says the site does not send e-mail yet, in both e-mail lines', (await page.getByText('Δεν έχει ρυθμιστεί: τα e-mail γράφονται σε αρχεία').count()) === 1 && (await page.getByText('το site δεν στέλνει ακόμη e-mail').count()) === 1 && (await page.getByText('Ρυθμισμένο.', { exact: true }).count()) === 0);
    // a data patch that failed at start-up (and one that waits for it) shows on the checklist, and the line goes when they have applied
    {
      const { settings } = await import('../src/lib/db/schema');
      check('the checklist says the data updates are all applied (nothing failed)', (await page.getByText('Όλες οι ενημερώσεις δεδομένων που περίμεναν έχουν εφαρμοστεί.').count()) > 0);
      const value = { failed: [{ id: '2026-09-22-shop-details', error: 'database is locked' }], waiting: [{ id: '2026-10-09-shop-email', for: ['2026-09-22-shop-details'] }], at: new Date().toISOString() };
      await db.insert(settings).values({ key: 'dataPatchProblems', value });
      await page.goto(`${base}/admin`);
      const problem = ((await page.getByText('Η ενημέρωση δεδομένων').first().textContent()) ?? '').replace(/\s+/g, ' ');
      check('a failed patch is named on the dashboard, with its error and the patch that waits for it', problem.includes('2026-09-22-shop-details') && problem.includes('database is locked') && problem.includes('2026-10-09-shop-email'), problem);
      await db.delete(settings).where(eq(settings.key, 'dataPatchProblems'));
      await page.goto(`${base}/admin`);
      check('…and the line is gone again once the record is', (await page.getByText('Η ενημέρωση δεδομένων').count()) === 0 && (await page.getByText('Όλες οι ενημερώσεις δεδομένων που περίμεναν έχουν εφαρμοστεί.').count()) > 0);
    }
    const menu = page.locator('aside nav[aria-label="Διαχείριση"]');
    const lastLink = menu.getByRole('link').last();
    const firstLink = menu.getByRole('link', { name: 'Επισκόπηση', exact: true });
    const signOutButton = page.getByRole('button', { name: 'Αποσύνδεση' });
    const scrollMenu = (position: 'top' | 'bottom') => menu.evaluate((el, where) => { el.scrollTop = where === 'top' ? 0 : el.scrollHeight; }, position);
    const inWindow = (box: { x: number; y: number; width: number; height: number } | null) => !!box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 500;

    await scrollMenu('bottom');
    await lastLink.scrollIntoViewIfNeeded();
    const lastBox = await lastLink.boundingBox();
    check('the last menu link («Ρυθμίσεις») can be scrolled fully into view', ((await lastLink.textContent()) ?? '').includes('Ρυθμίσεις') && inWindow(lastBox), { text: await lastLink.textContent(), lastBox });
    const signOutAtBottom = await signOutButton.boundingBox();
    check('«Αποσύνδεση» stays visible inside the window while the menu is scrolled to the bottom', inWindow(signOutAtBottom), signOutAtBottom);

    await scrollMenu('top');
    await firstLink.scrollIntoViewIfNeeded();
    const firstBox = await firstLink.boundingBox();
    check('the first item («Επισκόπηση») can be scrolled back into view', inWindow(firstBox), firstBox);
    const signOutAtTop = await signOutButton.boundingBox();
    check('«Αποσύνδεση» stays visible without scrolling the menu', inWindow(signOutAtTop), signOutAtTop);

    await page.setViewportSize(previousViewport);

    console.log('Sign out');
    await page.goto(`${base}/admin`);
    await page.getByRole('button', { name: 'Αποσύνδεση' }).click();
    await page.waitForURL(`${base}/admin/login`, { timeout: 20_000 });
    const afterLogout = await context.request.get(`${base}/admin`, { maxRedirects: 0 });
    check('signing out closes the session', page.url() === `${base}/admin/login` && afterLogout.status() === 307);

    await context.close();

    console.log('An administrator without an authenticator');
    const secondContext = await browser.newContext();
    const secondPage = await secondContext.newPage();
    await secondPage.goto(`${base}/admin/login`);
    await secondPage.locator('input[name="email"]').fill(unenrolledEmail);
    await secondPage.locator('input[name="password"]').fill(password);
    await secondPage.getByRole('button', { name: 'Σύνδεση' }).click();
    await secondPage.waitForURL(`${base}/admin`, { timeout: 20_000 });
    check('an account without 2FA still signs in with its password', secondPage.url() === `${base}/admin`);
    await secondPage.goto(`${base}/admin/settings`);
    const secondIdentity = secondPage.locator('#identity');
    check('its confirmation form asks for no authenticator code', (await secondIdentity.locator('input[name="totp"]').count()) === 0);
    await secondIdentity.locator('input[name="currentPassword"]').fill(password);
    await secondIdentity.getByRole('button', { name: 'Επιβεβαίωση' }).click();
    const secondAlert = secondIdentity.getByRole('alert');
    await secondAlert.waitFor({ timeout: 10_000 });
    check('it cannot obtain the privileged confirmation', ((await secondAlert.textContent()) ?? '').includes('2FA'));
    const secondDownload = await secondContext.request.get(`${base}/admin/backup`, { maxRedirects: 0 });
    check('…so it cannot download the database either', secondDownload.status() === 307 && Boolean(secondDownload.headers().location?.includes('sudo=1')));

    // starting the enrolment asks for the password (a stolen session must not be able to enrol its own authenticator)
    const mfaBox = secondPage.locator('#mfa');
    check('its 2FA section asks for the current password before enabling', (await mfaBox.locator('input[name="currentPassword"]').count()) === 1);
    await mfaBox.locator('input[name="currentPassword"]').fill('λάθος-κωδικός');
    await mfaBox.getByRole('button', { name: 'Ενεργοποίηση' }).click();
    await secondPage.waitForURL((url) => url.searchParams.get('mfa') === 'password', { timeout: 20_000 });
    check('a wrong password is turned away with a message and no QR code', (await secondPage.getByRole('alert').filter({ hasText: 'Ο κωδικός που γράψατε δεν ήταν σωστός' }).count()) === 1 && (await secondPage.locator('img[alt^="QR"]').count()) === 0);
    await secondPage.locator('#mfa input[name="currentPassword"]').fill(password);
    await secondPage.locator('#mfa').getByRole('button', { name: 'Ενεργοποίηση' }).click();
    check('the right password starts the enrolment: the QR code appears', await secondPage.locator('img[alt^="QR"]').waitFor({ timeout: 20_000 }).then(() => true, () => false));
    await secondContext.close();

    // ── Website-only deployment (COMMERCE_ENABLED=false) with the owner's «online παραγγελίες» box ticked ──────────────
    // The box must do nothing: no offer for Google, no cart or checkout, no sentence that promises an order or a delivery, and
    // the terms and privacy policy keep the text for a site that takes no orders. The delivery and returns policies are the
    // exception: public at all times since 07.12.2026 (the card provider wants them readable before the shop opens), each
    // starting with the notice that online orders are not open yet. Everything is read as a visitor would, from the running server.
    console.log('Ordering box ticked while the deployment is website-only');
    const { getSettings, saveSettingsGroup } = await import('../src/lib/settings.server');
    const storefrontBefore = (await getSettings()).storefront;
    const paymentsBefore = (await getSettings()).payments;
    await saveSettingsGroup('storefront', { ...storefrontBefore, ordersEnabled: true, demoMode: false, launchSignup: true });
    // the card line of «Αποστολές & πληρωμές» is read below: it is there only while the shop accepts cards
    await saveSettingsGroup('payments', { ...paymentsBefore, card: true });
    try {
      const read = async (route: string) => {
        const res = await fetch(`${base}${route}`, { redirect: 'manual' });
        return { status: res.status, location: res.headers.get('location'), text: await res.text() };
      };
      const [priced] = await db
        .select({ slug: products.slug })
        .from(products)
        .innerJoin(variants, eq(variants.productId, products.id))
        .where(and(eq(products.isActive, true), eq(variants.isActive, true), eq(variants.priceVerified, true)))
        .limit(1);
      check('the throwaway database has a product with a confirmed price to look at', !!priced);

      const productPage = await read(`/product/${priced?.slug}`);
      const ld = [...productPage.text.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]) as { '@type': string; offers?: unknown });
      const productLd = ld.find((block) => block['@type'] === 'Product');
      check('the product page still carries its structured data…', productPage.status === 200 && !!productLd);
      check('…with no offer in it', !!productLd && productLd.offers === undefined && !/AggregateOffer|"lowPrice"/.test(productPage.text));
      check('its description does not offer «Αγορά online»', !productPage.text.includes('Αγορά online'));

      const sitemap = await read('/sitemap.xml');
      check('the sitemap lists the delivery and returns policies, which are public pages', sitemap.status === 200 && sitemap.text.includes('/shipping-payments') && sitemap.text.includes('/returns'));
      check('…and the terms and the product', sitemap.text.includes('/terms') && sitemap.text.includes(`/product/${priced?.slug}`));
      for (const route of ['/cart', '/checkout']) {
        const closed = await read(route);
        check(`${route} is still closed to visitors`, closed.status === 307 && (closed.location === '/' || closed.location === `${base}/`), { status: closed.status, location: closed.location });
      }
      // The notice depends on whether a real order exists (legal-shell.tsx): «not open yet» before the first one, «temporarily
      // closed» after it. The sections above left real orders (OC-FLOWS-…) in this throwaway database, so both states are
      // read: first with those orders marked as tests, then as they are.
      const { orders } = await import('../src/lib/db/schema');
      const realIds = (await db.select({ id: orders.id }).from(orders).where(eq(orders.isTest, false))).map((o) => o.id);
      for (const id of realIds) await db.update(orders).set({ isTest: true }).where(eq(orders.id, id));
      const notOpen = 'Οι online παραγγελίες δεν έχουν ανοίξει ακόμη.';
      const delivery = await read('/shipping-payments');
      check('/shipping-payments is public and starts with the notice that online orders are not open yet', delivery.status === 200 && delivery.text.includes(notOpen) && delivery.text.indexOf(notOpen) < delivery.text.indexOf('Αποστολή με courier'), delivery.status);
      check('…its card line names Viva and shows the viva.com logo', delivery.text.includes('σελίδα πληρωμών της Viva.com') && delivery.text.includes('src="/payments/viva-com.svg"'));
      const logo = await fetch(`${base}/payments/viva-com.svg`);
      check('…and the logo file is served as an SVG image', logo.status === 200 && (logo.headers.get('content-type') ?? '').includes('image/svg+xml'), [logo.status, logo.headers.get('content-type')]);
      const returnsPage = await read('/returns');
      check('/returns is public and starts with the same notice', returnsPage.status === 200 && returnsPage.text.includes(notOpen) && returnsPage.text.indexOf(notOpen) < returnsPage.text.indexOf('Δικαίωμα υπαναχώρησης 14 ημερών'), returnsPage.status);
      const noRealHome = await read('/');
      check('…and before any real order the footer has no withdrawal link (nothing to withdraw from)', !noRealHome.text.includes('href="/withdraw"'));

      // the withdrawal function stays open whatever COMMERCE_ENABLED says (lib/withdrawals.ts)
      const withdrawPage = await read('/withdraw');
      check('/withdraw is open to visitors on a website-only deployment (no redirect)', withdrawPage.status === 200 && withdrawPage.text.includes('Υπαναχώρηση από τη σύμβαση'), withdrawPage.status);
      check('/returns leads to it with the «Υπαναχώρηση από τη σύμβαση εδώ» button', returnsPage.text.includes('href="/withdraw"') && returnsPage.text.includes('Υπαναχώρηση από τη σύμβαση εδώ'));
      {
        const withdrawer = await browser.newContext();
        const page = await withdrawer.newPage();
        await page.goto(`${base}/withdraw`);
        await page.locator('#w-name').fill('Δοκιμή Υπαναχώρησης');
        await page.locator('#w-email').fill('e2e-withdraw@example.invalid');
        await page.locator('#w-desc').fill('1 × λάδι, αγορά της προηγούμενης εβδομάδας');
        await page.getByRole('button', { name: 'Συνέχεια' }).click();
        const confirmButton = page.getByRole('button', { name: 'Επιβεβαίωση υπαναχώρησης' });
        check('step 1 → a read-only summary with one confirm button', await confirmButton.waitFor({ timeout: 20_000 }).then(() => true, () => false));
        check('…showing what was typed', (await page.textContent('body'))?.includes('e2e-withdraw@example.invalid') === true);
        await confirmButton.click();
        const done = page.locator('#withdrawal-done');
        const confirmed = await done.waitFor({ timeout: 20_000 }).then(() => true, () => false);
        const doneText = confirmed ? await done.innerText() : '';
        check('step 2 → «Λάβαμε τη δήλωση», a W- reference and the time to the second', confirmed && /W-\d{4,}/.test(doneText) && /\d{2}:\d{2}:\d{2}/.test(doneText), doneText);
        const { withdrawals: withdrawalTable } = await import('../src/lib/db/schema');
        const stored = await db.select().from(withdrawalTable).where(eq(withdrawalTable.email, 'e2e-withdraw@example.invalid'));
        check('…stored once, unmatched, from the public form', stored.length === 1 && stored[0].orderId === null && stored[0].source === 'public_form', stored.length);
        await db.delete(withdrawalTable).where(eq(withdrawalTable.email, 'e2e-withdraw@example.invalid'));
        await withdrawer.close();
      }

      const home = await read('/');
      check('the home page does not say «Παραγγείλετε online»', home.status === 200 && !home.text.includes('Παραγγείλετε online'));
      check('…nor promise «Αποστολή σε όλη την Ελλάδα» (text or description)', !home.text.includes('Αποστολή σε όλη την Ελλάδα'));
      check('…it asks people to call instead', home.text.includes('Καλέστε μας ή επισκεφθείτε'));

      const terms = await read('/terms');
      check('the terms keep the catalogue text: «Ο ιστότοπος λειτουργεί ως κατάλογος»', terms.status === 200 && terms.text.includes('Ο ιστότοπος λειτουργεί ως κατάλογος'));
      check('…without the clauses about ordering, paying and shipping', !terms.text.includes('Παραγγελία και σύναψη της σύμβασης') && !terms.text.includes('Πληρωμή, αποστολή, επιστροφές'));
      check('…and name the two policies that will apply, with a link to each', terms.text.includes('Οι online παραγγελίες δεν έχουν ανοίξει ακόμη') && terms.text.includes('href="/shipping-payments"') && terms.text.includes('href="/returns"'));
      check('the footer of the home page links to both policies', home.text.includes('href="/shipping-payments"') && home.text.includes('href="/returns"'));

      const privacy = await read('/privacy');
      check('the privacy policy keeps the catalogue text: no order processing, no courier, no card provider', privacy.status === 200 && !privacy.text.includes('Εκτέλεση και παράδοση της παραγγελίας') && !privacy.text.includes('Στον πάροχο ηλεκτρονικών πληρωμών'));
      const cookies = await read('/cookies');
      check('the cookie policy lists no cart and no customer cookie', cookies.status === 200 && !cookies.text.includes('oilcenter-cart') && !cookies.text.includes('oc_customer'));

      for (const id of realIds) await db.update(orders).set({ isTest: false }).where(eq(orders.id, id));
      const closedNow = 'Οι online παραγγελίες είναι προσωρινά κλειστές.';
      const returnsAfter = await read('/returns');
      check('once a real order exists, /returns says ordering is temporarily closed and the terms bind past purchases', realIds.length > 0 && returnsAfter.text.includes(closedNow) && !returnsAfter.text.includes(notOpen), realIds.length);
      const realHome = await read('/');
      check('…and the footer links to the withdrawal page, whatever COMMERCE_ENABLED says', realHome.text.includes('href="/withdraw"'));
      const termsAfter = await read('/terms');
      check('…the terms keep the ordering clauses for those purchases, with the link to /withdraw', termsAfter.text.includes(closedNow) && termsAfter.text.includes('Πληρωμή, αποστολή, επιστροφές') && termsAfter.text.includes('href="/withdraw"'));
      const privacyAfter = await read('/privacy');
      check('…and the privacy policy describes the order data it still holds', privacyAfter.text.includes('Εκτέλεση και παράδοση της παραγγελίας'));

      // the launch sign-up form is shown on the home page while ordering is closed; it must also be accepted
      const { contactMessages, launchSignups: launchSignupsTable } = await import('../src/lib/db/schema');
      const visitor = await browser.newContext();
      const visitorPage = await visitor.newPage();
      await visitorPage.goto(`${base}/`);
      const signup = visitorPage.locator('form').filter({ has: visitorPage.locator('button', { hasText: 'Ειδοποιήστε με' }) });
      check('the home page shows the «Ειδοποιήστε με» sign-up', (await signup.count()) === 1);
      if ((await signup.count()) === 1) {
        await signup.locator('input[name="email"]').fill('e2e-ordering-box@example.invalid');
        await signup.locator('input[name="consent"]').check();
        // Wait past the anti-spam minimum fill time (1.5 s) before submitting like a real visitor.
        await delay(1_600);
        await signup.locator('button', { hasText: 'Ειδοποιήστε με' }).click();
        const signupShown = await visitorPage.getByText('Ευχαριστούμε!').first().waitFor({ timeout: 20_000 }).then(() => true, () => false);
        const savedSignup = await db.select().from(launchSignupsTable).where(eq(launchSignupsTable.email, 'e2e-ordering-box@example.invalid'));
        check('…and accepts and stores an address', signupShown && savedSignup.length === 1, { signupShown, rows: savedSignup.length });
        await db.delete(launchSignupsTable).where(eq(launchSignupsTable.email, 'e2e-ordering-box@example.invalid'));
      }

      // Contact form anti-spam end-to-end in a real browser: genuine Greek enquiry is stored; cold-outreach spam is silently dropped.
      await visitorPage.goto(`${base}/contact`);
      await visitorPage.locator('#c-name').fill('Δοκιμή Πελάτη');
      await visitorPage.locator('#c-email').fill('e2e-contact@example.invalid');
      await visitorPage.locator('#c-subject').fill('Λάδι 5W-30');
      await visitorPage.locator('#c-message').fill('Καλησπέρα, θα ήθελα να ρωτήσω αν έχετε διαθέσιμο Castrol Edge 5W-30 σε 4 λίτρα.');
      await delay(2_600);
      await visitorPage.getByRole('button', { name: 'Αποστολή μηνύματος' }).click();
      const contactDone = await visitorPage.getByText('Ευχαριστούμε! Λάβαμε το μήνυμά σας').waitFor({ timeout: 20_000 }).then(() => true, () => false);
      const savedContact = await db.select().from(contactMessages).where(eq(contactMessages.email, 'e2e-contact@example.invalid'));
      check('a genuine /contact submission solves PoW invisibly and is stored', contactDone && savedContact.length === 1, { contactDone, rows: savedContact.length });
      await db.delete(contactMessages).where(eq(contactMessages.email, 'e2e-contact@example.invalid'));

      await visitorPage.goto(`${base}/contact`);
      await visitorPage.locator('#c-name').fill('Shela');
      await visitorPage.locator('#c-email').fill('hello@boostleadgen.com');
      await visitorPage.locator('#c-subject').fill('A note about your website form');
      await visitorPage.locator('#c-message').fill('You are reading this because I just filled in your contact form. Visit https://ultraleadgeneration.com — Unsubscribe here: https://ultraleadgeneration.com/unsubscribe.aspx?d=oilcenter.gr');
      await delay(2_600);
      await visitorPage.getByRole('button', { name: 'Αποστολή μηνύματος' }).click();
      const spamPretend = await visitorPage.getByText('Ευχαριστούμε! Λάβαμε το μήνυμά σας').waitFor({ timeout: 20_000 }).then(() => true, () => false);
      const savedSpam = await db.select().from(contactMessages).where(eq(contactMessages.email, 'hello@boostleadgen.com'));
      check('…while a cold-outreach spam submission pretends success and stores nothing', spamPretend && savedSpam.length === 0, { spamPretend, rows: savedSpam.length });
      await visitor.close();
    } finally {
      await saveSettingsGroup('storefront', storefrontBefore);
      await saveSettingsGroup('payments', paymentsBefore);
    }
  } finally {
    await browser?.close().catch(() => undefined);
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await delay(1_000);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    client.close();
    await removeClone(dir);
  }
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(() => {
    console.log(failures ? `\n${failures} flow check(s) FAILED` : '\nAll flow checks passed');
    process.exit(failures ? 1 : 0);
  });
