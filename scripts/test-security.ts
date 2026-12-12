/*
 * Security-boundary regression test. Runs against a throwaway COPY of the local database:
 *   npm run test:security
 * Covers the deployment-level commerce switch (COMMERCE_ENABLED=false): no order creation, no accounts,
 * no payment sessions — regardless of the owner's settings, a logged-in admin, or a real order in the database.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { cloneDatabase, removeClone, TSX } from './test-db';

let dir = '';
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function main() {
  // Set BEFORE importing: the flag is read per call, but every module here should see the restricted deployment.
  process.env.COMMERCE_ENABLED = 'false';
  dir = await cloneDatabase('oc-sec-');
  // Stub request-scoped Next APIs before importing app modules: clientIp() / getAdmin() in route handlers and actions,
  // redirect() and after() for the order-lookup action. Each case sets its own client address in the header map.
  const requestHeaders = new Map<string, string>();
  const headersPath = require.resolve('next/headers');
  require.cache[headersPath] = {
    id: headersPath, filename: headersPath, loaded: true,
    exports: {
      headers: async () => ({ get: (name: string) => requestHeaders.get(name.toLowerCase()) ?? null }),
      cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
    },
  } as unknown as NodeJS.Module;
  class TestRedirect extends Error {
    constructor(public readonly url: string) {
      super(`REDIRECT:${url}`);
    }
  }
  const navPath = require.resolve('next/navigation');
  require.cache[navPath] = {
    id: navPath, filename: navPath, loaded: true,
    exports: { redirect: (url: string): never => { throw new TestRedirect(url); } },
  } as unknown as NodeJS.Module;
  const afterTasks: Array<() => unknown> = [];
  await import('next/server');
  (require.cache[require.resolve('next/server')]!.exports as { after: unknown }).after = (task: () => unknown) => {
    afterTasks.push(task);
  };
  const flushAfter = async () => {
    while (afterTasks.length) await afterTasks.shift()!();
  };
  const { eq, sql } = await import('drizzle-orm');
  const { client, db } = await import('../src/lib/db');
  const { orders } = await import('../src/lib/db/schema');
  const { DEFAULT_SETTINGS } = await import('../src/lib/settings');
  const { commerceEnabled } = await import('../src/lib/commerce-flag');
  const { accountsAvailable } = await import('../src/lib/catalogue-mode');
  const { createOrder } = await import('../src/lib/orders');
  const { startCardPayment } = await import('../src/lib/payments');

  const settings = structuredClone(DEFAULT_SETTINGS);
  // As if the owner had already opened the shop, then locked the deployment down.
  settings.storefront.ordersEnabled = true;

  console.log('Commerce switch (COMMERCE_ENABLED=false)');
  check('flag reads as disabled', commerceEnabled() === false);

  const { POST: postCart } = await import('../src/app/api/cart/route');
  const cartRequest = new Request('http://localhost/api/cart', { method: 'POST', body: 'not JSON' });
  const rateLimitsBefore = (await client.execute('select * from rate_limits order by 1')).rows;
  const cart = await postCart(cartRequest);
  const cartBody = await cart.json();
  check('posting a cart returns 503 commerce_disabled before reading the body', cart.status === 503 && cartBody.error === 'commerce_disabled' && !cartRequest.bodyUsed, { status: cart.status, body: cartBody });
  check('a closed cart request leaves the rate-limit table untouched', JSON.stringify((await client.execute('select * from rate_limits order by 1')).rows) === JSON.stringify(rateLimitsBefore));

  const { checkCoupon } = await import('../src/app/(store)/checkout/actions');
  const coupon = await checkCoupon('CATALOGUE', []);
  check('checking a coupon is refused while ordering is closed', coupon.coupon === null && coupon.error === 'Οι online παραγγελίες δεν είναι διαθέσιμες αυτή τη στιγμή.', coupon);

  const base = {
    email: 'buyer@example.com', phone: '6900000000', firstName: 'Τεστ', lastName: 'Αγοραστής', shippingMethod: 'courier' as const, paymentMethod: 'cod' as const,
    street: 'Οδός 1', city: 'Θεσαλονίκη', postalCode: '54624', docType: 'receipt' as const, acceptTerms: true as const,
  };
  const before = (await db.select().from(orders)).length;
  const refused = await createOrder({ ...base, lines: [{ variantId: 1, quantity: 1 }] }, settings, { customerId: null, cardProviderConfigured: false });
  check('createOrder refuses even with ordering enabled in settings', !refused.ok && refused.reason === 'commerce_disabled', refused);
  check('…and no order row was written', (await db.select().from(orders)).length === before);

  let cardThrew = false;
  try {
    await startCardPayment({ number: 'OC-00001', totalCents: 1000, email: 'a@b.gr', firstName: 'Α', lastName: 'Β', phone: '69' });
  } catch {
    cardThrew = true;
  }
  check('startCardPayment refuses without touching the gateway', cardThrew);

  // A real (non-test) order exists afterwards: the history escape hatch must STILL stay shut.
  await db.insert(orders).values({
    number: 'OC-99001', email: 'old@buyer.gr', phone: '6900000000', firstName: 'Παλιός', lastName: 'Πελάτης',
    street: 'Οδός 1', city: 'Θεσαλονίκη', postalCode: '54624', docType: 'receipt',
    shippingMethod: 'courier', paymentMethod: 'cod', paymentStatus: 'paid', status: 'completed',
    subtotalCents: 1000, shippingCents: 390, codFeeCents: 0, discountCents: 0, totalCents: 1390, totalWeightGrams: 1000,
    accessToken: 'tok', isTest: false,
  });
  check('a real order exists in the database', (await db.select().from(orders).where(eq(orders.isTest, false))).length === 1);
  check('accountsAvailable stays false with a real order present (no history escape)', (await accountsAvailable()) === false);
  const { updateProfile } = await import('../src/app/(store)/account/actions');
  const profile = await updateProfile(null, new FormData());
  check('updating a profile is refused before looking up the customer', profile?.ok === false && profile.message === 'Οι λογαριασμοί πελατών θα ανοίξουν μαζί με τις online παραγγελίες.', profile);

  console.log('Public form size guard');
  const { formTooBig } = await import('../src/lib/form-size');
  const small = new FormData();
  small.set('name', 'Γιώργος');
  small.set('message', 'Θέλω ένα λάδι για το αυτοκίνητό μου.');
  check('an ordinary Greek submission passes', !formTooBig(small));
  const big = new FormData();
  big.set('message', 'x'.repeat(300 * 1024));
  check('a 300 KB submission is refused', formTooBig(big));
  const fileFd = new FormData();
  fileFd.set('f', new File([new Uint8Array(300 * 1024)], 'a.txt'));
  check('file bytes count toward the limit too', formTooBig(fileFd));

  console.log('Login budgets (persistent)');
  const { rateLimit } = await import('../src/lib/rate-limit');
  // The counters themselves; the login actions that use them (per address, failure-only per account) are exercised in test-admin.ts.
  // The per-IP pool is what stops spraying; simulate it directly (no request context here for clientIp()).
  for (let i = 0; i < 20; i++) await rateLimit('login:ip:9.9.9.9', 20, 15 * 60 * 1000);
  const exhausted = await rateLimit('login:ip:9.9.9.9', 20, 15 * 60 * 1000);
  check('the 21st login attempt from one IP is refused', !exhausted.ok, exhausted);
  // ...while each separate account still has its own budget
  const otherAccount = await rateLimit('login:9.9.9.9:other@example.com', 8, 15 * 60 * 1000);
  check('per-account budget is independent of the IP pool', otherAccount.ok, otherAccount);
  // The counter is in SQLite: inspect the row directly (raw keys are hashed, never stored).
  // a counter that only failures move: peeking spends nothing, and the limit trips exactly when it is reached
  const { peekLimit } = await import('../src/lib/rate-limit');
  check('peeking at an untouched counter is allowed', (await peekLimit('peek:untouched', 3, 60_000)).ok);
  for (let i = 0; i < 2; i++) await rateLimit('peek:counter', 3, 60_000);
  check('peeking does not spend anything', (await peekLimit('peek:counter', 3, 60_000)).ok && (await peekLimit('peek:counter', 3, 60_000)).ok);
  await rateLimit('peek:counter', 3, 60_000);
  const peeked = await peekLimit('peek:counter', 3, 60_000);
  check('after the 3rd recorded failure the 4th attempt is paused, with a retry time', !peeked.ok && peeked.retryAfterSec > 0, peeked);
  const stored = await client.execute('select count(*) as n from rate_limits');
  check('limit counters are persisted in the database', Number(stored.rows[0]?.n ?? 0) >= 2, stored.rows[0]);

  // The housekeeping sweep must not reset a counter whose window is still running: the 24-hour cap on withdrawal receipts
  // per address is the longest window in use. Age one spent 24-hour counter by 3 hours and one stale counter by 26 hours,
  // then force a sweep (it runs at most once a minute, so the clock is moved past that).
  const { createHash } = await import('node:crypto');
  const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
  const DAY = 24 * 60 * 60 * 1000;
  for (let i = 0; i < 5; i++) await rateLimit('withdraw-to:sweep@example.com', 5, DAY);
  await rateLimit('sweep:stale', 5, 60_000);
  await client.execute({ sql: 'update rate_limits set window_start = window_start - ? where key = ?', args: [3 * 60 * 60 * 1000, hashKey('withdraw-to:sweep@example.com')] });
  await client.execute({ sql: 'update rate_limits set window_start = window_start - ? where key = ?', args: [26 * 60 * 60 * 1000, hashKey('sweep:stale')] });
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60_000;
  try {
    await rateLimit('sweep:trigger', 5, 60_000);
  } finally {
    Date.now = realNow;
  }
  const sixth = await rateLimit('withdraw-to:sweep@example.com', 5, DAY);
  check('the sweep keeps a 24-hour counter that is 3 hours old: the 6th receipt that day is still refused', !sixth.ok, sixth);
  const staleLeft = await client.execute({ sql: 'select count(*) as n from rate_limits where key = ?', args: [hashKey('sweep:stale')] });
  check('the sweep still removes a counter older than every window (26 hours)', Number(staleLeft.rows[0]?.n) === 0, staleLeft.rows[0]);

  // A fresh process against the SAME database simulates a deploy/restart.
  const { execFileSync } = await import('node:child_process');
  const probe = (mode: string, key: string) =>
    JSON.parse(execFileSync(TSX.node, [TSX.cli, 'scripts/limiter-probe.ts', mode, key, '2'], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })) as { ok: boolean };
  const exhaustedBefore = probe('exhaust', 'restart-probe');
  const afterRestart = probe('check', 'restart-probe');
  check('an exhausted budget stays exhausted in a fresh process (restart)', !exhaustedBefore.ok && !afterRestart.ok, { exhaustedBefore, afterRestart });
  const freshKey = probe('check', 'restart-probe-untouched');
  check('a different key still has its own budget after the restart', freshKey.ok, freshKey);

  console.log('Client address (X-Forwarded-For)');
  {
    const { pickClientIp, proxyHops } = await import('../src/lib/rate-limit');
    const chain = '203.0.113.9, 198.51.100.7, 192.0.2.1'; // forged by the client, then what two proxies appended
    check('hops 0 takes the leftmost entry (right when the edge overwrites the header)', pickClientIp(chain, 0, null) === '203.0.113.9');
    check('hops 1 takes the last entry: what the one proxy saw, not what the client wrote', pickClientIp(chain, 1, null) === '192.0.2.1');
    check('hops 2 takes the second from the end', pickClientIp(chain, 2, null) === '198.51.100.7');
    check('a chain shorter than the hops falls back to the first entry', pickClientIp('203.0.113.9', 2, null) === '203.0.113.9' && pickClientIp(chain, 9, null) === '203.0.113.9');
    check('with one proxy a forged leftmost entry changes nothing', pickClientIp('1.1.1.1, 192.0.2.1', 1, null) === pickClientIp('2.2.2.2, 192.0.2.1', 1, null));
    check('no header: x-real-ip, then «local»', pickClientIp(null, 0, '192.0.2.50') === '192.0.2.50' && pickClientIp(null, 1, null) === 'local' && pickClientIp('', 0, null) === 'local');
    check('a header of only commas and spaces counts as no header', pickClientIp(' , ,', 1, '192.0.2.50') === '192.0.2.50');
    check('spaces around entries are ignored', pickClientIp(' 203.0.113.9 ,198.51.100.7 ', 0, null) === '203.0.113.9' && pickClientIp(' 203.0.113.9 ,198.51.100.7 ', 1, null) === '198.51.100.7');
    check('TRUSTED_PROXY_HOPS: empty, text, negative and fractions become whole numbers of at least 0', proxyHops(undefined) === 0 && proxyHops('') === 0 && proxyHops('abc') === 0 && proxyHops('-2') === 0 && proxyHops('1') === 1 && proxyHops('2.9') === 2);
  }

  console.log('Session secret');
  {
    const { resolveAuthSecret } = await import('../src/lib/auth/secret');
    // the secret the code used to fall back to: published in the repository history, so it must never sign anything again
    const OLD_PUBLISHED_SECRET = new TextEncoder().encode('dev-only-insecure-secret-do-not-use-in-production');
    const text = (key: Uint8Array | null) => (key ? new TextDecoder().decode(key) : null);
    const good = 'k'.repeat(40);
    check('a secret of 32 characters or more is used as it is', text(resolveAuthSecret({ AUTH_SECRET: good, NODE_ENV: 'production' })) === good);
    check('…in development as well', text(resolveAuthSecret({ AUTH_SECRET: good })) === good);
    check('a missing secret gives no key, also outside production (no built-in fallback)', resolveAuthSecret({}) === null && resolveAuthSecret({ NODE_ENV: 'development' }) === null);
    check('a short secret gives no key', resolveAuthSecret({ AUTH_SECRET: 'k'.repeat(31) }) === null);
    check('the development secret needs ALLOW_DEV_AUTH_SECRET=1 and a non-production NODE_ENV', text(resolveAuthSecret({ ALLOW_DEV_AUTH_SECRET: '1' })) === text(OLD_PUBLISHED_SECRET));
    check('…any other value of the opt-in does not count', resolveAuthSecret({ ALLOW_DEV_AUTH_SECRET: 'true' }) === null && resolveAuthSecret({ ALLOW_DEV_AUTH_SECRET: '0' }) === null);
    check('…and in production the opt-in is ignored', resolveAuthSecret({ NODE_ENV: 'production', ALLOW_DEV_AUTH_SECRET: '1' }) === null);
    check('a real secret wins over the opt-in', text(resolveAuthSecret({ AUTH_SECRET: good, ALLOW_DEV_AUTH_SECRET: '1' })) === good);

    // the session code and the proxy both use that helper: sign without a secret and it must refuse, not fall back
    const savedEnv = { secret: process.env.AUTH_SECRET, opt: process.env.ALLOW_DEV_AUTH_SECRET };
    delete process.env.AUTH_SECRET;
    delete process.env.ALLOW_DEV_AUTH_SECRET;
    const { SignJWT } = await import('jose');
    const forged = await new SignJWT({ role: 'admin', ver: 0 }).setProtectedHeader({ alg: 'HS256' }).setSubject('1').setExpirationTime('1h').sign(OLD_PUBLISHED_SECRET);
    const { proxy } = await import('../src/proxy');
    const { NextRequest } = await import('next/server');
    const gated = await proxy(new NextRequest('http://localhost:3000/admin/orders', { headers: { cookie: `oc_admin=${forged}` } }));
    check('with no AUTH_SECRET a cookie signed with the old published development secret does not open /admin', gated.status >= 300 && gated.status < 400 && (gated.headers.get('location') ?? '').includes('/admin/login'), [gated.status, gated.headers.get('location')]);
    process.env.AUTH_SECRET = good;
    const signedWithGood = await new SignJWT({ role: 'admin', ver: 0 }).setProtectedHeader({ alg: 'HS256' }).setSubject('1').setExpirationTime('1h').sign(new TextEncoder().encode(good));
    const passed = await proxy(new NextRequest('http://localhost:3000/admin/orders', { headers: { cookie: `oc_admin=${signedWithGood}` } }));
    check('…while a cookie signed with the real secret still passes the gate', passed.status === 200 || passed.headers.get('x-middleware-next') === '1', [passed.status, passed.headers.get('location')]);
    if (savedEnv.secret === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = savedEnv.secret;
    if (savedEnv.opt === undefined) delete process.env.ALLOW_DEV_AUTH_SECRET; else process.env.ALLOW_DEV_AUTH_SECRET = savedEnv.opt;
  }

  console.log('Constant-time secret comparison');
  {
    const { safeEqual } = await import('../src/lib/secure-compare');
    check('equal secrets compare equal', safeEqual('order-token', 'order-token'));
    check('a one-character difference is not equal', !safeEqual('order-token', 'order-tokeN'));
    check('a length difference is not equal and does not throw', !safeEqual('short', 'a-much-longer-value'));
    check('an empty value never matches a real secret', !safeEqual('', 'order-token'));
    const orderPage = readFileSync('src/app/(store)/order/[number]/page.tsx', 'utf8');
    const retry = readFileSync('src/app/(store)/checkout/actions.ts', 'utf8');
    check('the order page and the card retry compare the access token in constant time', orderPage.includes('safeEqual(token, order.accessToken)') && retry.includes('safeEqual(order.accessToken, token)') && !/accessToken\s*(===|!==)/.test(orderPage + retry));
  }

  console.log('Admin pages and downloads check the session themselves');
  {
    const pathMod = (await import('node:path')).default;
    const walk = async (d: string): Promise<string[]> => {
      const entries = await readdir(d, { withFileTypes: true });
      const out: string[] = [];
      for (const e of entries) {
        const p = pathMod.join(d, e.name);
        if (e.isDirectory()) out.push(...(await walk(p)));
        else out.push(p);
      }
      return out;
    };
    const files = (await walk(pathMod.join('src', 'app', 'admin', '(panel)'))).filter((f) => ['page.tsx', 'route.ts'].includes(pathMod.basename(f)));
    const missing = files.filter((f) => {
      const text = readFileSync(f, 'utf8');
      // a page redirects to the login form; a download route answers 401 and never renders HTML
      return pathMod.basename(f) === 'page.tsx' ? !/\brequireAdmin\s*\(/.test(text) : !/\b(getAdmin|requireAdmin)\s*\(/.test(text);
    });
    check('every admin page and route handler checks the admin session itself, not only the layout', files.length >= 17 && missing.length === 0, { files: files.length, missing });
  }

  console.log('Startup configuration checks');
  const { checkProductionConfig } = await import('../src/lib/startup-check');
  const saved = { secret: process.env.AUTH_SECRET, site: process.env.SITE_URL, commerce: process.env.COMMERCE_ENABLED };
  const cfg = (secret: string | undefined, site: string | undefined, commerce?: string): string[] => {
    if (secret === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = secret;
    if (site === undefined) delete process.env.SITE_URL; else process.env.SITE_URL = site;
    if (commerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = commerce;
    return checkProductionConfig();
  };
  const missing = cfg(undefined, 'https://www.oilcenter.gr');
  check('missing AUTH_SECRET is reported', missing.some((p) => p.includes('AUTH_SECRET')), missing);
  const http = cfg('x'.repeat(48), 'http://shop.example.gr');
  check('a public http SITE_URL is reported', http.some((p) => p.includes('https')), http);
  const local = cfg('x'.repeat(48), 'http://localhost:3000');
  check('…but http on the developer machine is fine', local.length === 0, local);
  const weird = cfg('x'.repeat(48), 'https://www.oilcenter.gr', 'maybe');
  check('a nonsense COMMERCE_ENABLED is reported', weird.some((p) => p.includes('COMMERCE_ENABLED')), weird);
  const mailEnv = ['RESEND_API_KEY', 'MAIL_FROM', 'SMTP_HOST', 'COMMERCE_ENABLED', 'SITE_PASSWORD'] as const;
  const savedMail = Object.fromEntries(mailEnv.map((n) => [n, process.env[n]]));
  const withMail = (env: Partial<Record<(typeof mailEnv)[number], string>>) => {
    for (const n of mailEnv) delete process.env[n];
    for (const [n, v] of Object.entries(env)) process.env[n] = v;
  };
  withMail({ RESEND_API_KEY: 're_test', MAIL_FROM: 'Oil Center <no-reply@oilcenter.gr>' });
  const good = cfg('x'.repeat(48), 'https://www.oilcenter.gr', 'false');
  check('a complete production configuration passes', good.length === 0, good);

  // A public site must send mail: the withdrawal receipt is owed at once, whatever COMMERCE_ENABLED says
  const mailProblems = (env: Partial<Record<(typeof mailEnv)[number], string>>, site = 'https://www.oilcenter.gr', commerce = 'true') => {
    withMail(env);
    return cfg('x'.repeat(48), site, commerce).filter((p) => /mail service|MAIL_FROM/.test(p));
  };
  const noMail = mailProblems({});
  check('public site with commerce on and without Resend or SMTP → boot-stopping problem', noMail.length === 1 && noMail[0].includes('RESEND_API_KEY or SMTP_HOST'), noMail);
  check('…with commerce off it does not stop the boot (a catalogue site must keep running)', mailProblems({}, 'https://www.oilcenter.gr', 'false').length === 0);
  const { checkProductionWarnings: warningsNow } = await import('../src/lib/startup-check');
  withMail({ COMMERCE_ENABLED: 'false' });
  process.env.SITE_URL = 'https://www.oilcenter.gr';
  const offWarnings = warningsNow().filter((w) => w.includes('/withdraw'));
  check('…but it is warned about at every boot (earlier buyers are still owed withdrawal receipts)', offWarnings.length === 1, offWarnings);
  check('…a blank SMTP_HOST counts as unset', mailProblems({ SMTP_HOST: '  ' }).length === 1);
  check('…SMTP alone is enough', mailProblems({ SMTP_HOST: 'smtp.example.gr' }).length === 0);
  const resendNoFrom = mailProblems({ RESEND_API_KEY: 're_test', MAIL_FROM: '  ' });
  check('public site with Resend and a blank MAIL_FROM → boot-stopping problem naming MAIL_FROM', resendNoFrom.length === 1 && resendNoFrom[0].includes('MAIL_FROM'), resendNoFrom);
  check('…SMTP next to it does not help (Resend wins in email.ts)', mailProblems({ RESEND_API_KEY: 're_test', SMTP_HOST: 'smtp.example.gr' }).length === 1);
  check('the developer machine may use the file fallback', mailProblems({}, 'http://localhost:3000').length === 0);

  // Non-fatal warning: Resend without MAIL_FROM while commerce is on
  const { checkProductionWarnings } = await import('../src/lib/startup-check');
  const warnWith = (env: Partial<Record<(typeof mailEnv)[number], string>>): string[] => {
    for (const n of mailEnv) delete process.env[n];
    for (const [n, v] of Object.entries(env)) process.env[n] = v;
    return checkProductionWarnings();
  };
  const noSender = warnWith({ RESEND_API_KEY: 're_test' });
  check('Resend without MAIL_FROM while commerce is on → one warning naming MAIL_FROM', noSender.length === 1 && noSender[0].includes('MAIL_FROM'), noSender);
  const blankSender = warnWith({ RESEND_API_KEY: 're_test', MAIL_FROM: '   ' });
  check('…a blank MAIL_FROM counts as unset', blankSender.length === 1, blankSender);
  const explicitCommerce = warnWith({ RESEND_API_KEY: 're_test', COMMERCE_ENABLED: 'true' });
  check('…also with COMMERCE_ENABLED=true', explicitCommerce.length === 1, explicitCommerce);
  const withSender = warnWith({ RESEND_API_KEY: 're_test', MAIL_FROM: 'Oil Center <no-reply@oilcenter.gr>' });
  check('no warning when MAIL_FROM is set', withSender.length === 0, withSender);
  const catalogue = warnWith({ RESEND_API_KEY: 're_test', COMMERCE_ENABLED: 'false' });
  check('no warning in catalogue mode (COMMERCE_ENABLED=false)', catalogue.length === 0, catalogue);
  const smtpOnly = warnWith({ SMTP_HOST: 'smtp.example.gr' });
  check('no warning when mail goes through SMTP', smtpOnly.length === 0, smtpOnly);
  const fileFallback = warnWith({});
  check('no warning with the file fallback (no Resend, no SMTP)', fileFallback.length === 0, fileFallback);
  const fatalLocal = (() => {
    withMail({ RESEND_API_KEY: 're_test' });
    return cfg('x'.repeat(48), 'http://localhost:3000', undefined);
  })();
  check('on the developer machine the warning is not a boot-stopping problem', fatalLocal.length === 0, fatalLocal);
  const curtain = warnWith({ RESEND_API_KEY: 're_test', MAIL_FROM: 'Oil Center <no-reply@oilcenter.gr>', SITE_PASSWORD: 'preview' });
  check('SITE_PASSWORD while commerce is on → a warning (the curtain hides /withdraw)', curtain.length === 1 && curtain[0].includes('SITE_PASSWORD'), curtain);
  const curtainCatalogue = warnWith({ RESEND_API_KEY: 're_test', MAIL_FROM: 'Oil Center <no-reply@oilcenter.gr>', SITE_PASSWORD: 'preview', COMMERCE_ENABLED: 'false' });
  check('…not in catalogue mode', curtainCatalogue.length === 0, curtainCatalogue);

  // The two e-mail lines of the admin dashboard are worked out together and must not contradict each other.
  const { mailDashboardLines } = await import('../src/lib/startup-check');
  const { mailConfigured } = await import('../src/lib/email');
  const linesWith = (env: Partial<Record<(typeof mailEnv)[number], string>>, shopAddress = true) => {
    for (const n of mailEnv) delete process.env[n];
    for (const [n, v] of Object.entries(env)) process.env[n] = v;
    return mailDashboardLines(shopAddress);
  };
  const nothing = linesWith({});
  check('no mail service: «Αποστολή e-mail» says it is not set up, and the address line says the site does not send yet', !nothing.send.done && nothing.send.detail.includes('Δεν έχει ρυθμιστεί') && !nothing.notify.done && nothing.notify.detail.includes('δεν στέλνει ακόμη'), nothing);
  const smtp = linesWith({ SMTP_HOST: 'smtp.example.gr' });
  check('SMTP: both lines are fine', smtp.send.done && smtp.send.detail === 'Ρυθμισμένο.' && smtp.notify.done && smtp.notify.detail.includes('Εκεί έρχονται'), smtp);
  const resendOk = linesWith({ RESEND_API_KEY: 're_test', MAIL_FROM: 'Oil Center <no-reply@oilcenter.gr>' });
  check('Resend with MAIL_FROM: both lines are fine, and the address line no longer claims the site cannot send', resendOk.send.done && resendOk.notify.done && !resendOk.notify.detail.includes('δεν στέλνει ακόμη'), resendOk);
  const resendBare = linesWith({ RESEND_API_KEY: 're_test' });
  check('Resend without MAIL_FROM: both lines warn and name MAIL_FROM', !resendBare.send.done && resendBare.send.detail.includes('MAIL_FROM') && !resendBare.notify.done && resendBare.notify.detail.includes('MAIL_FROM'), resendBare);
  check('…a blank MAIL_FROM counts as unset', !linesWith({ RESEND_API_KEY: 're_test', MAIL_FROM: '   ' }).send.done);
  check('…and the warning does not claim that the site sends nothing', !resendBare.notify.detail.includes('δεν στέλνει ακόμη') && !resendBare.send.detail.includes('Δεν έχει ρυθμιστεί'));
  const noAddress = linesWith({ SMTP_HOST: 'smtp.example.gr' }, false);
  check('no shop address: the address line says so, whatever the mail setup', !noAddress.notify.done && noAddress.notify.detail.includes('Δεν έχει οριστεί') && noAddress.send.done, noAddress);
  const agree = [{}, { SMTP_HOST: 'smtp.example.gr' }, { RESEND_API_KEY: 're_test' }, { RESEND_API_KEY: 're_test', MAIL_FROM: 'a@b.gr' }, { RESEND_API_KEY: 're_test', SMTP_HOST: 'smtp.example.gr' }]
    .map((env) => {
      const lines = linesWith(env);
      // the sending line and mailConfigured() (what the rest of the app uses) agree on whether anything is configured
      return { env, sendsAgree: mailConfigured() === (lines.send.done || lines.send.detail.startsWith('Ρυθμισμένο μέσω Resend')), contradiction: lines.send.done && !lines.notify.done };
    });
  check('in every combination the lines agree with mailConfigured() and never contradict each other', agree.every((a) => a.sendsAgree && !a.contradiction), agree);
  for (const n of mailEnv) { if (savedMail[n] === undefined) delete process.env[n]; else process.env[n] = savedMail[n]; }

  if (saved.secret === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = saved.secret;
  if (saved.site === undefined) delete process.env.SITE_URL; else process.env.SITE_URL = saved.site;
  if (saved.commerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = saved.commerce;

  console.log('Admin second factor (TOTP)');
  const { newTotpSecret, totpFor, totpStep, totpUri, verifyTotp } = await import('../src/lib/auth/totp');
  const secret = newTotpSecret();
  check('secret is base32 (160-bit), as authenticator apps expect', /^[A-Z2-7]{32}$/.test(secret), secret);
  const email = 'owner@example.com';
  const now = totpFor(secret, email).generate();
  check('the current 6-digit code verifies', /^\d{6}$/.test(now) && verifyTotp(secret, email, now), now);
  check('a wrong code is refused', !verifyTotp(secret, email, now === '000000' ? '111111' : '000000'));
  check('a non-numeric token is refused', !verifyTotp(secret, email, 'abcdef'));
  check('a code from the previous 30 s step is accepted (clock drift)', verifyTotp(secret, email, totpFor(secret, email).generate({ timestamp: Date.now() - 30_000 })));
  check('a code three steps old is refused', !verifyTotp(secret, email, totpFor(secret, email).generate({ timestamp: Date.now() - 90_000 })));
  const uri = totpUri(secret, email);
  check('otpauth URI names the issuer and the account', uri.startsWith('otpauth://totp/') && uri.includes('Oil%20Center') && uri.includes(encodeURIComponent(email)), uri);
  const step = totpStep(secret, email, now);
  check('a valid code maps to one stable time step (single-use storage)', step !== null && step === totpStep(secret, email, now), step);
  check('a code outside the drift window maps to no step', totpStep(secret, email, totpFor(secret, email).generate({ timestamp: Date.now() - 90_000 })) === null);

  console.log('Off-site backup encryption');
  process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  const { decryptBackup, encryptBackup, expired, expiredBackups, expiredVersions } = await import('../src/lib/backup-offsite');
  const plain = Buffer.from('SQLite format 3\0customer data and password hashes');
  const sealed = encryptBackup(plain);
  check('decrypt(encrypt(x)) === x', decryptBackup(sealed).equals(plain));
  check('the ciphertext does not contain the plaintext', !sealed.subarray(20).includes('customer data'));
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 0xff;
  let tamperRefused = false;
  try {
    decryptBackup(tampered);
  } catch {
    tamperRefused = true;
  }
  check('a flipped ciphertext byte is refused (GCM authentication)', tamperRefused);
  let foreignRefused = false;
  try {
    decryptBackup(Buffer.from('not a backup at all................'));
  } catch {
    foreignRefused = true;
  }
  check('a foreign file is refused (magic header)', foreignRefused);
  const names = ['shop-2026-10-16.db.gz.enc', 'shop-2026-10-17.db.gz.enc', 'shop-2026-10-15.db.gz.enc', 'uploads-2026-10-17.tar.gz.enc'];
  check('retention keeps the newest N and marks the rest for deletion', JSON.stringify(expired(names, 'shop-', '.db.gz.enc', 2)) === JSON.stringify(['shop-2026-10-15.db.gz.enc']));
  check('uploads archives and database snapshots never mix', expired(names, 'uploads-', '.tar.gz.enc', 4).length === 0);
  const versions = [
    { fileName: 'shop-a.db.gz.enc', uploadTimestamp: 1 },
    { fileName: 'shop-b.db.gz.enc', uploadTimestamp: 3 },
    { fileName: 'shop-c.db.gz.enc', uploadTimestamp: 2 },
    { fileName: 'uploads-x.tar.gz.enc', uploadTimestamp: 9 },
  ];
  check('version retention keeps the newest and marks older versions', expiredVersions(versions, 'shop-', 2).map((v) => v.fileName).join(',') === 'shop-a.db.gz.enc');
  check('version retention never mixes archive families', expiredVersions(versions, 'uploads-', 2).length === 0);
  // a busy week of deploys: 20 days of daily copies, 5 boot snapshots and 5 uploads versions per day
  const busy: Array<{ fileName: string; uploadTimestamp: number }> = [];
  for (let d = 1; d <= 20; d++) {
    const day = `2026-10-${String(d).padStart(2, '0')}`;
    busy.push({ fileName: `shop-${day}.db.gz.enc`, uploadTimestamp: d * 100 });
    for (let b = 1; b <= 5; b++) {
      busy.push({ fileName: `shop-${day}-0${b}0000.db.gz.enc`, uploadTimestamp: d * 100 + b });
      busy.push({ fileName: `uploads-${day}.tar.gz.enc`, uploadTimestamp: d * 100 + b });
    }
  }
  const pruned = new Set(expiredBackups(busy));
  const left = busy.filter((v) => !pruned.has(v));
  check('frequent deploys do not shorten the 14 daily database copies', left.filter((v) => /^shop-[\d-]{10}\.db/.test(v.fileName)).length === 14, left.map((v) => v.fileName));
  check('…boot snapshots are kept separately (7 newest)', left.filter((v) => /^shop-[\d-]{10}-\d{6}/.test(v.fileName)).length === 7);
  check('…and the uploads archives of 14 days survive, one version each', new Set(left.filter((v) => v.fileName.startsWith('uploads-')).map((v) => v.fileName)).size === 14 && left.filter((v) => v.fileName.startsWith('uploads-')).length === 14);
  process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(31, 1).toString('base64');
  let badKeyRefused = false;
  try {
    encryptBackup(plain);
  } catch {
    badKeyRefused = true;
  }
  check('a key that is not 32 bytes is refused', badKeyRefused);
  delete process.env.BACKUP_ENCRYPTION_KEY;

  console.log('Off-site backup configuration check');
  process.env.B2_KEY_ID = 'only-one-of-four';
  const partialB2 = cfg('x'.repeat(48), 'https://www.oilcenter.gr', 'false');
  check('a partially configured B2 is reported', partialB2.some((p) => p.includes('partially configured')), partialB2);
  delete process.env.B2_KEY_ID;
  process.env.B2_KEY_ID = 'a'; process.env.B2_APP_KEY = 'b'; process.env.B2_BUCKET = 'c';
  process.env.BACKUP_ENCRYPTION_KEY = 'too-short';
  const badBackupKey = cfg('x'.repeat(48), 'https://www.oilcenter.gr', 'false');
  check('a bad BACKUP_ENCRYPTION_KEY is reported', badBackupKey.some((p) => p.includes('BACKUP_ENCRYPTION_KEY')), badBackupKey);
  delete process.env.B2_KEY_ID; delete process.env.B2_APP_KEY; delete process.env.B2_BUCKET; delete process.env.BACKUP_ENCRYPTION_KEY;

  console.log('Off-site backup: timeouts and stuck runs');
  {
    const { B2Error, ensureOffsiteBackup, offsiteIsFresh, offsiteLimits, offsiteStatus, pushSnapshotNow, uploadTimeoutMs } = await import('../src/lib/backup-offsite');
    const nodePath = (await import('node:path')).default;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const lim0 = { ...offsiteLimits };
    check('the limits: 30 s for a call, 60 s + 4 s per MiB for an upload, 2 h before a run is taken for dead', lim0.callMs === 30_000 && lim0.uploadBaseMs === 60_000 && lim0.uploadPerMibMs === 4_000 && lim0.staleMs === 7_200_000, lim0);
    check('an upload of 5 MiB gets 80 s, an empty one 60 s, and the cap holds', uploadTimeoutMs(5 * 1024 * 1024) === 80_000 && uploadTimeoutMs(0) === 60_000 && uploadTimeoutMs(10_000 * 1024 * 1024) === 1_800_000);

    // a fake B2: every step answers, hangs (and gives up when its signal aborts, like the real fetch) or answers an HTTP error
    type Rule = 'hang' | 'deaf' | number;
    let rules: Partial<Record<string, Rule>> = {};
    const release: Array<() => void> = [];
    const stepOf = (url: string) => url.includes('b2_authorize_account') ? 'authorize' : url.includes('b2_list_buckets') ? 'bucket' : url.includes('b2_list_file_names') ? 'list' : url.includes('b2_get_upload_url') ? 'upload URL' : url.includes('up.b2.test') ? 'upload' : 'cleanup';
    const answers: Record<string, unknown> = {
      authorize: { apiUrl: 'https://api.b2.test', authorizationToken: 't', accountId: 'acc' },
      bucket: { buckets: [{ bucketId: 'b1', bucketName: 'bucket-test' }] },
      list: { files: [], nextFileName: null },
      'upload URL': { uploadUrl: 'https://up.b2.test/file', authorizationToken: 'u' },
      upload: {},
      cleanup: { files: [], nextFileName: null, nextFileId: null },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const step = stepOf(String(input));
      const rule = rules[step];
      if (rule === 'hang') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
      // a hang the deadline cannot reach: it ignores the signal until the test lets it go, and then fails
      if (rule === 'deaf') { await new Promise<void>((resolve) => release.push(resolve)); throw new Error('connection reset'); }
      if (typeof rule === 'number') return new Response('boom', { status: rule });
      return new Response(JSON.stringify(answers[step]));
    }) as typeof fetch;

    const saved = { data: process.env.DATA_DIR, key: process.env.BACKUP_ENCRYPTION_KEY };
    const offDir = nodePath.join(dir, 'offsite-data');
    await mkdir(nodePath.join(offDir, 'backups'), { recursive: true });
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens' }).format(new Date());
    await writeFile(nodePath.join(offDir, 'backups', `shop-${day}.db.gz`), 'a tiny snapshot');
    process.env.DATA_DIR = offDir;
    process.env.B2_KEY_ID = 'k'; process.env.B2_APP_KEY = 'a'; process.env.B2_BUCKET = 'bucket-test';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    offsiteLimits.callMs = 150; offsiteLimits.uploadBaseMs = 150; offsiteLimits.uploadPerMibMs = 0; offsiteLimits.uploadMaxMs = 150; offsiteLimits.staleMs = 400;

    const attempt = async () => {
      const t = Date.now();
      try {
        return { result: await ensureOffsiteBackup(), err: null as unknown as InstanceType<typeof B2Error>, ms: Date.now() - t };
      } catch (err) {
        return { result: null, err: err as InstanceType<typeof B2Error>, ms: Date.now() - t };
      }
    };
    const steps = ['authorize', 'bucket', 'list', 'upload URL', 'upload', 'cleanup'];
    // AbortSignal.timeout timers do not keep a process alive, and the fake fetch has no socket: hold the loop open while the section runs
    const keepAlive = setInterval(() => undefined, 1000);
    try {
      for (const step of steps) {
        rules = { [step]: 'hang' };
        const r = await attempt();
        check(`a «${step}» call that never answers fails within the limit and says so`, r.err instanceof B2Error && r.err.step === step && r.err.timedOut && r.err.message.includes(step) && r.err.message.includes('timed out') && r.ms < 2000, { message: r.err?.message, ms: r.ms });
        const status = await offsiteStatus();
        check('…the failure is recorded with the step', status?.ok === false && (status.error ?? '').includes(step), status);
        rules = {};
        const next = await attempt();
        check('…and the next run goes ahead (the flag was reset)', next.result === 'uploaded', next.err?.message ?? next.result);
      }
      for (const step of steps) {
        rules = { [step]: 500 };
        const r = await attempt();
        check(`an HTTP 500 at «${step}» names the step and is not a timeout`, r.err instanceof B2Error && r.err.step === step && !r.err.timedOut && r.err.message.includes(step) && r.err.message.includes('500'), r.err?.message);
        rules = {};
        check('…and the next run goes ahead', (await attempt()).result === 'uploaded');
      }

      // a hang the deadline cannot reach: the run stays marked as running until the stale limit passes
      rules = { authorize: 'deaf' };
      const warnings: string[] = [];
      const realWarn = console.warn;
      console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
      try {
        const stuck = ensureOffsiteBackup().then(() => 'finished', (err: Error) => err.message);
        await sleep(20);
        check('while a run is young, the next call leaves it alone', (await ensureOffsiteBackup()) === 'exists' && warnings.length === 0, warnings);
        await sleep(450);
        const takeover = ensureOffsiteBackup().then(() => 'finished', (err: Error) => err.message);
        await sleep(20);
        check('a run marked as running past the stale limit is taken for dead, with a warning', warnings.length === 1 && warnings[0].includes('treating it as dead'), warnings);
        release[0]();
        check('the dead run failing late is reported to its own caller', (await stuck).includes('authorize'));
        check('…and does not clear the flag of the run that replaced it', (await ensureOffsiteBackup()) === 'exists');
        release[1]();
        await takeover;
        rules = {};
        check('once the replacement ends, runs go ahead again', (await attempt()).result === 'uploaded');
      } finally {
        console.warn = realWarn;
      }

      // the time of the last success survives a failed attempt
      const good = await offsiteStatus();
      check('a successful run records the time of the success', good?.ok === true && good.lastOkAt === good.at, good);
      rules = { upload: 500 };
      await attempt();
      const failed = await offsiteStatus();
      check('a failed run keeps the time of the last success', failed?.ok === false && failed.lastOkAt === good?.at, failed);
      check('…so the checklist stays green for a day after one failed run', offsiteIsFresh(failed));
      const H = 3600 * 1000;
      check('fresh at 25 h, not at 27 h', offsiteIsFresh({ at: Date.now(), ok: true, object: 'x', lastOkAt: Date.now() - 25 * H }) && !offsiteIsFresh({ at: Date.now(), ok: true, object: 'x', lastOkAt: Date.now() - 27 * H }));
      check('a failed attempt after an old success is not fresh', !offsiteIsFresh({ at: Date.now(), ok: false, object: null, lastOkAt: Date.now() - 30 * H }));
      check('a status file from before lastOkAt existed still reads right', offsiteIsFresh({ at: Date.now() - H, ok: true, object: 'x' }) && !offsiteIsFresh({ at: Date.now() - H, ok: false, object: null }) && !offsiteIsFresh(null));

      // the «backup now» path has the same deadlines
      rules = { upload: 'hang' };
      const pushed = await pushSnapshotNow().then(() => null, (err: InstanceType<typeof B2Error>) => err);
      check('«backup now» also gives up on a hung upload and says which step', pushed instanceof B2Error && pushed.step === 'upload' && pushed.timedOut, pushed?.message);
    } finally {
      clearInterval(keepAlive);
      globalThis.fetch = realFetch;
      Object.assign(offsiteLimits, lim0);
      if (saved.data === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = saved.data;
      if (saved.key === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = saved.key;
      delete process.env.B2_KEY_ID; delete process.env.B2_APP_KEY; delete process.env.B2_BUCKET;
    }
  }

  console.log('Stored snapshots are encrypted');
  {
    const nodePath = (await import('node:path')).default;
    const { readFile: readF, readdir: readD, rm: rmF } = await import('node:fs/promises');
    const { gunzipSync, gzipSync } = await import('node:zlib');
    const { createClient } = await import('@libsql/client');
    const { ensureDailyBackup, encryptStoredSnapshots, listBackups, writeSnapshot, backupsDir } = await import('../src/lib/backup');
    const { decryptBackup, encryptBackup } = await import('../src/lib/backup-crypto');
    const { ensureOffsiteBackup } = await import('../src/lib/backup-offsite');
    const saved = { data: process.env.DATA_DIR, key: process.env.BACKUP_ENCRYPTION_KEY, b2: [process.env.B2_KEY_ID, process.env.B2_APP_KEY, process.env.B2_BUCKET] };
    const dataDir = nodePath.join(dir, 'stored-data');
    process.env.DATA_DIR = dataDir;
    const KEY_A = Buffer.alloc(32, 7).toString('base64');
    const KEY_B = Buffer.alloc(32, 9).toString('base64');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens' }).format(new Date());
    const names = async () => (await readD(backupsDir()).catch(() => [] as string[])).sort();
    const reset = async () => { await rmF(backupsDir(), { recursive: true, force: true }); await mkdir(backupsDir(), { recursive: true }); };
    const isSqlite = (buf: Buffer) => buf.subarray(0, 15).toString() === 'SQLite format 3';
    try {
      // without a key nothing changes: a plain .db.gz, as before
      delete process.env.BACKUP_ENCRYPTION_KEY;
      await reset();
      check('without a backup key the daily snapshot is a plain .db.gz, as before', (await ensureDailyBackup()) === 'created' && (await names()).join() === `shop-${today}.db.gz`, await names());
      const plainFile = nodePath.join(backupsDir(), `shop-${today}.db.gz`);
      check('…and it is a gzip of a SQLite file', isSqlite(gunzipSync(await readF(plainFile))));
      check('…listed as not encrypted', (await listBackups())[0]?.encrypted === false);

      // with a key the stored file is sealed and no plain copy is left behind
      process.env.BACKUP_ENCRYPTION_KEY = KEY_A;
      await reset();
      check('with a key the daily snapshot is created sealed', (await ensureDailyBackup()) === 'created');
      check('…as .db.gz.enc only: no plain .db.gz, no raw .db, no partial file is left in the folder', (await names()).join() === `shop-${today}.db.gz.enc`, await names());
      const sealedFile = nodePath.join(backupsDir(), `shop-${today}.db.gz.enc`);
      const sealed = await readF(sealedFile);
      check('…it starts with the backup header and does not contain the database text', sealed.subarray(0, 5).toString() === 'OCBK1' && !sealed.includes('SQLite format 3') && !sealed.includes('CREATE TABLE'));
      check('…it decrypts to a gzip of a SQLite file', isSqlite(gunzipSync(decryptBackup(sealed))));
      check('…listed as encrypted, and a second run the same day does nothing', (await listBackups())[0]?.encrypted === true && (await ensureDailyBackup()) === 'exists' && (await names()).length === 1);
      const flipped = Buffer.from(sealed); flipped[flipped.length - 1] ^= 0xff;
      check('a flipped byte in the stored file is refused', (() => { try { decryptBackup(flipped); return false; } catch { return true; } })());
      process.env.BACKUP_ENCRYPTION_KEY = KEY_B;
      check('…and so is the wrong key', (() => { try { decryptBackup(sealed); return false; } catch { return true; } })());
      process.env.BACKUP_ENCRYPTION_KEY = KEY_A;

      // restore drill: open the stored copy with the developer tool and compare it with the live database
      const out = nodePath.join(dir, 'restored', 'shop.db');
      const run = spawnSync(TSX.node, [TSX.cli, 'scripts/backup-decrypt.ts', sealedFile, out], { encoding: 'utf8', env: { ...process.env, BACKUP_ENCRYPTION_KEY: KEY_A } });
      check('npm run backup:decrypt writes a SQLite file from the stored copy', run.status === 0 && isSqlite(await readF(out)), run.stderr || run.stdout);
      const restored = createClient({ url: `file:${out}` });
      const live = createClient({ url: process.env.DATABASE_URL! });
      const counts = async (c: typeof live) => Object.fromEntries(await Promise.all(['products', 'variants', 'orders', 'customers', 'settings', '__drizzle_migrations'].map(async (t) => [t, Number((await c.execute(`select count(*) as n from ${t}`)).rows[0]!.n)] as const)));
      const integrity = String((await restored.execute('pragma integrity_check')).rows[0]![0]);
      const [rc, lc] = [await counts(restored), await counts(live)];
      check('…the restored copy passes the integrity check and has the same rows as the live database', integrity === 'ok' && JSON.stringify(rc) === JSON.stringify(lc), { integrity, rc, lc });
      restored.close(); live.close();
      const wrongKeyRun = spawnSync(TSX.node, [TSX.cli, 'scripts/backup-decrypt.ts', sealedFile, nodePath.join(dir, 'restored', 'bad.db')], { encoding: 'utf8', env: { ...process.env, BACKUP_ENCRYPTION_KEY: KEY_B } });
      check('…and with the wrong key it fails with a message and writes nothing', wrongKeyRun.status !== 0 && /Decrypt failed/.test(wrongKeyRun.stderr) && !existsSync(nodePath.join(dir, 'restored', 'bad.db')), wrongKeyRun.stderr.slice(0, 200));

      // plain snapshots from an older version are sealed once, verified, and only then removed
      await reset();
      delete process.env.BACKUP_ENCRYPTION_KEY;
      const oldDaily = nodePath.join(backupsDir(), 'shop-2020-01-01.db.gz');
      const oldManual = nodePath.join(backupsDir(), 'shop-2020-01-02-030405.db.gz');
      await writeSnapshot(oldDaily);
      await writeSnapshot(oldManual);
      const originals = { daily: await readF(oldDaily), manual: await readF(oldManual) };
      process.env.BACKUP_ENCRYPTION_KEY = KEY_A;
      const converted = await encryptStoredSnapshots();
      check('plain snapshots of an older version (daily and boot / «backup now») are encrypted', converted.converted === 2 && converted.kept.length === 0 && (await names()).join() === 'shop-2020-01-01.db.gz.enc,shop-2020-01-02-030405.db.gz.enc', { converted, names: await names() });
      check('…each decrypts to exactly what the plain file held', decryptBackup(await readF(`${oldDaily}.enc`)).equals(originals.daily) && decryptBackup(await readF(`${oldManual}.enc`)).equals(originals.manual));
      check('…and running it again changes nothing', (await encryptStoredSnapshots()).converted === 0 && (await names()).length === 2);

      // a plain file whose sealed twin cannot be verified is NOT removed
      await reset();
      const keep = nodePath.join(backupsDir(), 'shop-2020-01-03.db.gz');
      await writeSnapshot(keep, { encrypt: false });
      await writeFile(`${keep}.enc`, 'garbage that is not a backup');
      const errors: string[] = [];
      const realError = console.error; console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' '));
      const unverified = await encryptStoredSnapshots();
      console.error = realError;
      check('a plain snapshot whose encrypted twin does not verify stays, and the problem is logged', unverified.converted === 0 && unverified.kept.join() === 'shop-2020-01-03.db.gz' && (await names()).includes('shop-2020-01-03.db.gz') && errors.some((e) => e.includes('shop-2020-01-03.db.gz')), { unverified, errors });
      process.env.BACKUP_ENCRYPTION_KEY = KEY_B;
      const keptByWrongKey = await encryptStoredSnapshots();
      check('…and a key that does not match an existing encrypted copy keeps the plain one too', keptByWrongKey.kept.length === 1 && (await names()).includes('shop-2020-01-03.db.gz'));
      process.env.BACKUP_ENCRYPTION_KEY = KEY_A;
      delete process.env.BACKUP_ENCRYPTION_KEY;
      check('without a key the conversion does nothing', (await encryptStoredSnapshots()).converted === 0);

      // retention counts both forms: 14 days stay, older ones go in either form
      process.env.BACKUP_ENCRYPTION_KEY = KEY_A;
      await reset();
      const stub = encryptBackup(gzipSync(Buffer.from('SQLite format 3\0x')));
      for (let d = 1; d <= 20; d++) {
        const day = `2020-01-${String(d).padStart(2, '0')}`;
        await writeFile(nodePath.join(backupsDir(), `shop-${day}.db.gz.enc`), stub);
        if (d % 2 === 0) await writeFile(nodePath.join(backupsDir(), `shop-${day}.db.gz`), 'plain twin'); // never converted: the twin exists
      }
      const quiet = console.error; console.error = () => undefined; // the unverifiable plain twins log, as intended
      await ensureDailyBackup();
      console.error = quiet;
      const left = await listBackups();
      check('retention keeps the newest 14 days (today and 13 older ones)', left.length === 14 && left[0]!.day === today && left[13]!.day === '2020-01-08', left.map((f) => f.day));
      check('…and removes every file of an older day, plain and encrypted', !(await names()).some((n) => /2020-01-0[1-7]\./.test(n)) && !(await names()).includes('shop-2020-01-06.db.gz'), await names());
      check('a day that exists in both forms is listed once, as the encrypted one', left.filter((f) => f.day === '2020-01-20').length === 1 && left.find((f) => f.day === '2020-01-20')!.encrypted);

      // off-site: the sealed file is uploaded as it is (not sealed a second time) under the same object name
      await reset();
      await ensureDailyBackup();
      const stored = await readF(nodePath.join(backupsDir(), `shop-${today}.db.gz.enc`));
      process.env.B2_KEY_ID = 'k'; process.env.B2_APP_KEY = 'a'; process.env.B2_BUCKET = 'bucket-test';
      const uploads: Array<{ name: string; body: Buffer }> = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('b2_authorize_account')) return new Response(JSON.stringify({ apiUrl: 'https://api.b2.test', authorizationToken: 't', accountId: 'acc' }));
        if (url.includes('b2_list_buckets')) return new Response(JSON.stringify({ buckets: [{ bucketId: 'b1', bucketName: 'bucket-test' }] }));
        if (url.includes('b2_list_file_names')) return new Response(JSON.stringify({ files: [], nextFileName: null }));
        if (url.includes('b2_get_upload_url')) return new Response(JSON.stringify({ uploadUrl: 'https://up.b2.test/file', authorizationToken: 'u' }));
        if (url.includes('up.b2.test')) {
          const headers = init?.headers as Record<string, string>;
          uploads.push({ name: decodeURIComponent(headers['X-Bz-File-Name']!), body: Buffer.from(init!.body as Uint8Array) });
          return new Response('{}');
        }
        return new Response(JSON.stringify({ files: [], nextFileName: null, nextFileId: null }));
      }) as typeof fetch;
      try {
        const result = await ensureOffsiteBackup();
        check('off-site uploads the stored sealed file byte for byte, under the usual object name', result === 'uploaded' && uploads.length === 1 && uploads[0]!.name === `shop-${today}.db.gz.enc` && uploads[0]!.body.equals(stored), { result, uploads: uploads.map((u) => u.name) });
        check('…so one decryption opens it (not two)', isSqlite(gunzipSync(decryptBackup(uploads[0]!.body))));
      } finally {
        globalThis.fetch = realFetch;
      }

      // the admin download is still a plain gzip
      const dl = await writeSnapshot(nodePath.join(backupsDir(), 'download-test.db.gz'), { encrypt: false });
      check('the admin download (encrypt: false) stays a plain gzip even with a key', !dl.encrypted && dl.file.endsWith('.db.gz') && isSqlite(gunzipSync(await readF(dl.file))));
    } finally {
      if (saved.data === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = saved.data;
      if (saved.key === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = saved.key;
      [process.env.B2_KEY_ID, process.env.B2_APP_KEY, process.env.B2_BUCKET] = saved.b2;
      for (const [i, k] of ['B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET'].entries()) if (saved.b2[i] === undefined) delete process.env[k];
    }
  }

  console.log('Snapshot before pending migrations');
  {
    const nodePath = (await import('node:path')).default;
    const { readdir: readD, readFile: readF } = await import('node:fs/promises');
    const { gunzipSync } = await import('node:zlib');
    const { createClient } = await import('@libsql/client');
    const { decryptBackup } = await import('../src/lib/backup-crypto');
    const { pendingMigrations, preMigrateName, expiredPreMigrate, readJournal } = await import('../src/lib/pre-migrate');
    const KEY = Buffer.alloc(32, 5).toString('base64');
    // this block switches the key on and off, and leaves the environment as it found it: it starts from a known value so the check below can fail
    const originalKey = process.env.BACKUP_ENCRYPTION_KEY;
    const keyBefore = 'a-value-this-block-must-give-back';
    process.env.BACKUP_ENCRYPTION_KEY = keyBefore;

    // ── the decision, without starting anything ──
    const journal = await readJournal();
    const last = journal.at(-1)!;
    check('the journal of this repository is readable and has entries', journal.length > 20 && last.tag.length > 0, journal.length);
    check('nothing is pending when the newest recorded migration is the newest in the journal', pendingMigrations(journal, last.when).length === 0);
    check('one is pending when the newest recorded one is the one before the last', pendingMigrations(journal, journal.at(-2)!.when).map((e) => e.tag).join() === last.tag);
    check('everything is pending when nothing is recorded', pendingMigrations(journal, null).length === journal.length);
    check('a database NEWER than the code (a rollback) has nothing pending', pendingMigrations(journal, last.when + 1).length === 0);
    check('the file name says when and from which migration count to which', preMigrateName(new Date('2026-11-02T10:15:30Z'), 23, 24) === 'pre-migrate-20261102-101530-23to24.db.gz');
    const fakeNames = ['pre-migrate-20261101-000001-20to21.db.gz.enc', 'pre-migrate-20261102-000001-21to22.db.gz', 'pre-migrate-20261102-000001-21to22.db.gz.enc', 'pre-migrate-20261103-000001-22to23.db.gz.enc', 'shop-2026-11-01.db.gz.enc'];
    check('retention counts a plain and a sealed copy of one snapshot once and never touches other files', expiredPreMigrate(fakeNames, 2).join() === 'pre-migrate-20261101-000001-20to21.db.gz.enc' && expiredPreMigrate(fakeNames, 5).length === 0);

    // ── the script, as the Docker CMD runs it ──
    const root = nodePath.join(dir, 'premigrate');
    let n = 0;
    /** a copy of the (fully migrated) test database in its own data folder; `behind` = how many of the newest migrations to forget */
    const makeInstall = async (behind: number) => {
      const home = nodePath.join(root, `i${++n}`);
      mkdirSync(nodePath.join(home, 'data'), { recursive: true });
      const file = nodePath.join(home, 'data', 'shop.db');
      const source = createClient({ url: process.env.DATABASE_URL! });
      await source.execute(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      source.close();
      if (behind > 0) {
        const c = createClient({ url: `file:${file}` });
        await c.execute(`DELETE FROM __drizzle_migrations WHERE created_at IN (SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT ${behind})`);
        c.close();
      }
      return { home, file, data: nodePath.join(home, 'data'), backups: nodePath.join(home, 'data', 'backups') };
    };
    const run = (install: { data: string; file: string }, extra: Record<string, string> = {}, chain = false) => {
      const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: `file:${install.file}`, DATA_DIR: install.data, BACKUP_ENCRYPTION_KEY: '', ...extra };
      if (!chain) return spawnSync(TSX.node, [TSX.cli, 'scripts/pre-migrate-snapshot.ts'], { encoding: 'utf8', env });
      // the same && chain as the Docker CMD, in the platform shell (sh, or cmd on Windows): what follows the snapshot only runs when it succeeds
      return spawnSync('npx tsx scripts/pre-migrate-snapshot.ts && echo THE-NEXT-STEP-RAN', { shell: true, encoding: 'utf8', env });
    };
    const filesIn = async (folder: string) => (await readD(folder).catch(() => [] as string[])).sort();
    const rowsOf = async (file: string, sql: string) => {
      const c = createClient({ url: `file:${file}` });
      const out = (await c.execute(sql)).rows[0]!;
      c.close();
      return Number(out[0]);
    };

    // 1. nothing to migrate: no snapshot, and the start does not depend on the snapshot machinery at all
    const clean = await makeInstall(0);
    writeFileSync(clean.backups, 'a FILE where the folder should be: any attempt to write a snapshot would fail'); // data/backups is not a folder
    const quiet = run(clean, { BACKUP_ENCRYPTION_KEY: 'not-a-valid-key' }, true);
    check('nothing pending: the script succeeds and the next step runs', quiet.status === 0 && quiet.stdout.includes('THE-NEXT-STEP-RAN') && quiet.stdout.includes('nothing to migrate'), [quiet.status, quiet.stdout, quiet.stderr.slice(0, 200)]);
    check('…even with an unusable backups folder and a broken backup key (they are never touched)', quiet.stderr === '' || !/FAILED/.test(quiet.stderr), quiet.stderr.slice(0, 200));
    check('…and nothing was written', (await readF(clean.backups, 'utf8')).startsWith('a FILE'));
    const overrideQuiet = run(clean, { SKIP_PREMIGRATE_SNAPSHOT: '1' });
    check('…the escape hatch makes no noise when there is nothing to skip', overrideQuiet.status === 0 && !/WARNING/.test(overrideQuiet.stdout + overrideQuiet.stderr), overrideQuiet.stdout);
    const newer = await makeInstall(0);
    const c0 = createClient({ url: `file:${newer.file}` });
    await c0.execute(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('from-a-newer-release', ${last.when + 1000})`);
    c0.close();
    check('a database newer than the code (rollback): nothing pending, success', run(newer).status === 0 && (await filesIn(newer.backups)).length === 0);

    // 2. a new install: nothing to protect
    const fresh = await makeInstall(0);
    rmSync(fresh.file); // no database file at all
    const noFile = run(fresh, { BACKUP_ENCRYPTION_KEY: 'not-a-valid-key' });
    check('no database file yet (a new install): success, and the script does not create one', noFile.status === 0 && !existsSync(fresh.file) && noFile.stdout.includes('new install'), [noFile.status, noFile.stdout]);
    const emptyDb = await makeInstall(0);
    const c1 = createClient({ url: `file:${emptyDb.file}` });
    await c1.execute('DROP TABLE __drizzle_migrations');
    c1.close();
    const noTable = run(emptyDb);
    check('a database without a migrations table (new): success, no snapshot', noTable.status === 0 && noTable.stdout.includes('new database') && (await filesIn(emptyDb.backups)).length === 0, noTable.stdout);
    const hosted = run(await makeInstall(0), { DATABASE_URL: 'libsql://example.invalid' });
    check('a hosted database: success, nothing to do here', hosted.status === 0 && hosted.stdout.includes('hosted database'), hosted.stdout + hosted.stderr);

    // 3. migrations pending: a snapshot of the state BEFORE them, verified
    const pending = await makeInstall(1);
    const before = await rowsOf(pending.file, 'SELECT count(*) FROM __drizzle_migrations');
    const taken = run(pending, {}, true);
    const took = (await filesIn(pending.backups)).filter((f) => f.startsWith('pre-migrate-'));
    const total = journal.length;
    check('one pending migration: a snapshot is taken and the next step runs', taken.status === 0 && took.length === 1 && taken.stdout.includes('THE-NEXT-STEP-RAN'), [taken.status, took, taken.stderr.slice(0, 200)]);
    check(`…named with the counts (${total - 1}to${total}) and plain without a key`, took[0]?.endsWith(`-${total - 1}to${total}.db.gz`) === true, took);
    const snapDb = gunzipSync(await readF(nodePath.join(pending.backups, took[0]!)));
    const snapFile = nodePath.join(root, 'snap-plain.db');
    writeFileSync(snapFile, snapDb);
    check('…it holds the database as it was BEFORE the migration (one fewer migration recorded) and passes the integrity check', (await rowsOf(snapFile, 'SELECT count(*) FROM __drizzle_migrations')) === before && String((await (async () => { const c = createClient({ url: `file:${snapFile}` }); const r = (await c.execute('PRAGMA integrity_check')).rows[0]![0]; c.close(); return r; })())) === 'ok');
    check('…and the migrate step later finds the same pending migration (the script did not migrate)', (await rowsOf(pending.file, 'SELECT count(*) FROM __drizzle_migrations')) === before);

    const sealedRun = await makeInstall(2);
    const sealed = run(sealedRun, { BACKUP_ENCRYPTION_KEY: KEY });
    const sealedName = (await filesIn(sealedRun.backups)).find((f) => f.startsWith('pre-migrate-'));
    check('with a backup key the snapshot is encrypted', sealed.status === 0 && sealedName?.endsWith(`-${total - 2}to${total}.db.gz.enc`) === true && sealed.stdout.includes('encrypted'), [sealed.status, sealedName, sealed.stderr.slice(0, 200)]);
    process.env.BACKUP_ENCRYPTION_KEY = KEY;
    check('…and one decryption opens it to a SQLite file', gunzipSync(decryptBackup(await readF(nodePath.join(sealedRun.backups, sealedName!)))).subarray(0, 15).toString() === 'SQLite format 3');
    process.env.BACKUP_ENCRYPTION_KEY = keyBefore;

    // 4. pending and the snapshot cannot be made: the boot stops, the migration does not run
    const stuck = await makeInstall(1);
    writeFileSync(stuck.backups, 'a FILE where the snapshot folder should be');
    const failed = run(stuck, {}, true);
    check('pending + no snapshot possible: the script fails with exit 1', failed.status === 1, [failed.status, failed.stderr.slice(0, 300)]);
    check('…the next step (the migration) does NOT run', !failed.stdout.includes('THE-NEXT-STEP-RAN'), failed.stdout);
    check('…and the message says so and names the escape hatch', failed.stderr.includes('no snapshot, no migration') && failed.stderr.includes('SKIP_PREMIGRATE_SNAPSHOT=1'), failed.stderr.slice(0, 400));
    check('…the database was not touched', (await rowsOf(stuck.file, 'SELECT count(*) FROM __drizzle_migrations')) === (await rowsOf(pending.file, 'SELECT count(*) FROM __drizzle_migrations')));
    const skipped = run(stuck, { SKIP_PREMIGRATE_SNAPSHOT: '1' }, true);
    check('with SKIP_PREMIGRATE_SNAPSHOT=1 the same start goes on, with a loud warning that names the migration', skipped.status === 0 && skipped.stdout.includes('THE-NEXT-STEP-RAN') && skipped.stderr.includes('WARNING') && skipped.stderr.includes(last.tag), [skipped.status, skipped.stderr.slice(0, 300)]);

    // 5. only the newest 5 are kept
    const many = await makeInstall(1);
    mkdirSync(many.backups, { recursive: true });
    for (let i = 1; i <= 7; i++) writeFileSync(nodePath.join(many.backups, `pre-migrate-2026010${i}-000000-1to2.db.gz`), 'old');
    writeFileSync(nodePath.join(many.backups, 'shop-2026-01-01.db.gz'), 'another kind of file');
    const pruned = run(many);
    const after = await filesIn(many.backups);
    check('older pre-migration snapshots are pruned to the newest 5 (the new one included)', pruned.status === 0 && after.filter((f) => f.startsWith('pre-migrate-')).length === 5, after);
    check('…the oldest went first and the daily snapshot was left alone', !after.includes('pre-migrate-20260101-000000-1to2.db.gz') && after.includes('pre-migrate-20260107-000000-1to2.db.gz') && after.includes('shop-2026-01-01.db.gz'), after);
    check('the block leaves BACKUP_ENCRYPTION_KEY as it found it', process.env.BACKUP_ENCRYPTION_KEY === keyBefore, process.env.BACKUP_ENCRYPTION_KEY);
    if (originalKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = originalKey;
  }

  console.log('Request-size boundaries');
  const { readJsonLimited, readTextLimited } = await import('../src/lib/form-size');
  const okText = await readTextLimited(new Request('http://localhost/x', { method: 'POST', body: '{"OrderCode":9515982136481235}' }), 1024);
  check('readTextLimited returns valid UTF-8 raw text within the cap', okText.ok && okText.text === '{"OrderCode":9515982136481235}');
  const bigText = await readTextLimited(new Request('http://localhost/x', { method: 'POST', body: 'x'.repeat(5000) }), 1024);
  check('readTextLimited refuses an oversized streamed body', !bigText.ok && bigText.tooLarge);
  const okBody = await readJsonLimited(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ lines: [] }), headers: { 'Content-Type': 'application/json' } }), 1024);
  check('valid JSON within the cap is parsed', okBody.ok && JSON.stringify(okBody.value) === '{"lines":[]}');
  const bigBody = await readJsonLimited(new Request('http://localhost/x', { method: 'POST', body: 'x'.repeat(5000) }), 1024);
  check('an oversized streamed body is refused', !bigBody.ok && bigBody.tooLarge);
  const badJson = await readJsonLimited(new Request('http://localhost/x', { method: 'POST', body: '{not json' }), 1024);
  check('malformed JSON is refused separately from an oversized body', !badJson.ok && !badJson.tooLarge);

  {
    const { POST: postTrack } = await import('../src/app/api/t/route');
    const savedFlag = process.env.COMMERCE_ENABLED;
    delete process.env.COMMERCE_ENABLED;
    requestHeaders.set('x-forwarded-for', '198.51.100.201');
    try {
      const cartBig = await postCart(new Request('http://localhost/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lines: [], pad: 'x'.repeat(33 * 1024) }) }));
      const cartBigBody = await cartBig.json();
      const trackBigPayload = JSON.stringify({ t: 'view', path: '/', ref: 'x'.repeat(5 * 1024) });
      const trackBig = await postTrack(new Request('http://localhost/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: trackBigPayload }));
      const trackBigBody = await trackBig.json();
      check('/api/t answers an oversized body identically to /api/cart (413 too_large)', trackBig.status === 413 && trackBig.status === cartBig.status && JSON.stringify(trackBigBody) === JSON.stringify(cartBigBody) && trackBigBody.error === 'too_large', { cart: [cartBig.status, cartBigBody], track: [trackBig.status, trackBigBody] });

      const streamedTrackBig = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(trackBigPayload));
          controller.close();
        },
      });
      const trackStreamed = await postTrack(new Request('http://localhost/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: streamedTrackBig, duplex: 'half' } as RequestInit));
      const trackStreamedBody = await trackStreamed.json();
      check('/api/t also refuses a streamed body over 4 KB without Content-Length', trackStreamed.status === 413 && trackStreamedBody.error === 'too_large', { status: trackStreamed.status, body: trackStreamedBody });

      const trackSmall = await postTrack(new Request('http://localhost/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: JSON.stringify({ t: 'click', what: 'call' }) }));
      const trackBad = await postTrack(new Request('http://localhost/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: '{bad json' }));
      check('/api/t still answers 204 for valid and malformed small beacons', trackSmall.status === 204 && trackBad.status === 204, [trackSmall.status, trackBad.status]);
    } finally {
      requestHeaders.delete('x-forwarded-for');
      if (savedFlag === undefined) delete process.env.COMMERCE_ENABLED;
      else process.env.COMMERCE_ENABLED = savedFlag;
    }
  }

  console.log('Staged admin uploads');
  const path = (await import('node:path')).default;
  process.env.DATA_DIR = path.join(dir, 'data');
  const { stageUpload, claimUpload, releaseUpload, finishUpload, readBodyLimited, isUploadKind, uploadLimit, isSameOrigin, stagingDir } = await import('../src/lib/uploads');
  const { pendingUploads } = await import('../src/lib/db/schema');
  check('only explicit upload kinds are accepted', isUploadKind('photo') && !isUploadKind('toString') && !isUploadKind('__proto__'));
  check('an explicit kind has a positive byte limit', uploadLimit('photo') > 0);
  check('inherited/unknown kinds have no limit', uploadLimit('toString' as 'photo') === 0);
  const sameHost = new Request('https://shop.example/api/admin/upload', { method: 'POST', headers: { origin: 'https://shop.example', host: 'shop.example', 'sec-fetch-site': 'same-origin' } });
  const crossHost = new Request('https://shop.example/api/admin/upload', { method: 'POST', headers: { origin: 'https://evil.example', host: 'shop.example' } });
  const crossSite = new Request('https://shop.example/api/admin/upload', { method: 'POST', headers: { origin: 'https://shop.example', host: 'shop.example', 'sec-fetch-site': 'cross-site' } });
  check('a same-origin upload request is accepted', isSameOrigin(sameHost));
  check('a foreign Origin is rejected', !isSameOrigin(crossHost));
  check('cross-site fetch metadata is rejected', !isSameOrigin(crossSite));
  const token = await stageUpload(1, 'photo', 'x.jpg', Buffer.from('synthetic-webp-bytes'));
  check('a staged upload can be claimed once', Boolean(await claimUpload(token, 'photo', 1)));
  check('the same upload cannot be claimed twice', (await claimUpload(token, 'photo', 1)) === null);
  await releaseUpload(token);
  check('a released upload can be claimed again after a failed save', Boolean(await claimUpload(token, 'photo', 1)));
  const foreign = await stageUpload(1, 'photo', 'y.jpg', Buffer.alloc(4));
  check('another administrator cannot claim it', (await claimUpload(foreign, 'photo', 2)) === null);
  check('a different kind cannot claim it', (await claimUpload(foreign, 'sds', 1)) === null);
  const expiredToken = await stageUpload(1, 'price-csv', 'z.csv', Buffer.from('a'));
  await db.update(pendingUploads).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(pendingUploads.token, expiredToken));
  check('an expired upload cannot be claimed', (await claimUpload(expiredToken, 'price-csv', 1)) === null);
  const smallStream = new Request('http://localhost/x', { method: 'POST', body: '12345' });
  check('a streamed body within the upload cap is read', (await readBodyLimited(smallStream.body, 10))?.toString() === '12345');
  const largeStream = new Request('http://localhost/x', { method: 'POST', body: 'x'.repeat(100) });
  check('a streamed body over the upload cap is refused', (await readBodyLimited(largeStream.body, 10)) === null);
  const stalled = new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } });
  const startedAt = Date.now();
  const stalledResult = await readBodyLimited(stalled, 1024, 30);
  check('a stalled upload deadline interrupts the pending read', stalledResult === null && Date.now() - startedAt < 1000, Date.now() - startedAt);
  const hungCancel = new ReadableStream<Uint8Array>({ cancel() { return new Promise<void>(() => undefined); } });
  const hungStarted = Date.now();
  const hungResult = await Promise.race([readBodyLimited(hungCancel, 1024, 30), new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 1000))]);
  check('cancellation that never settles cannot hold the request open', hungResult === null && Date.now() - hungStarted < 1000, hungResult);
  const late = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Simulates a read that was already in flight while the event loop was blocked past the deadline.
      const until = Date.now() + 60;
      while (Date.now() < until) { /* deliberately block */ }
      controller.close();
    },
  });
  const lateStarted = Date.now();
  check('a completion delivered after the deadline is still refused', (await readBodyLimited(late, 1024, 10)) === null, Date.now() - lateStarted);

  const movedToken = await stageUpload(1, 'photo', 'moved.webp', Buffer.from('synthetic-photo'));
  await claimUpload(movedToken, 'photo', 1);
  const movedStaging = path.join(stagingDir(), movedToken);
  const movedFinal = path.join(dir, 'synthetic-moved.webp');
  await rename(movedStaging, movedFinal);
  await releaseUpload(movedToken, movedFinal);
  check('a moved file is restored to staging on rollback', await stat(movedStaging).then(() => true).catch(() => false));
  check('…and its token is claimable again', Boolean(await claimUpload(movedToken, 'photo', 1)));
  await finishUpload(movedToken);

  const brokenToken = await stageUpload(1, 'photo', 'broken.webp', Buffer.from('synthetic-photo'));
  await claimUpload(brokenToken, 'photo', 1);
  await rm(path.join(stagingDir(), brokenToken), { force: true });
  let restoreReported = false;
  try {
    await releaseUpload(brokenToken, path.join(dir, 'missing', 'broken.webp'));
  } catch {
    restoreReported = true;
  }
  check('a failed file restore is reported instead of swallowed', restoreReported);
  check('…and the token is not made claimable while its bytes are missing', (await claimUpload(brokenToken, 'photo', 1)) === null);
  await releaseUpload(brokenToken);
  await finishUpload(brokenToken);

  // Bytes whose record cannot be written must not survive: the sweeper works from the table, so it
  // would never learn about them. Hiding the table makes the insert fail the way a locked database would.
  const stagedBefore = await readdir(stagingDir());
  await client.execute('ALTER TABLE pending_uploads RENAME TO pending_uploads_hidden');
  let registrationFailed = false;
  try {
    await stageUpload(1, 'photo', 'unregistered.png', Buffer.from('orphaned bytes'));
  } catch {
    registrationFailed = true;
  }
  await client.execute('ALTER TABLE pending_uploads_hidden RENAME TO pending_uploads');
  check('a failed token registration is reported', registrationFailed);
  check('…and the bytes it had already written are removed again', (await readdir(stagingDir())).length === stagedBefore.length);

  // The mirror case at the other end of the lifecycle: a file that cannot be deleted keeps its record,
  // so the hourly sweeper can still find it. Deleting the record first would orphan the bytes forever.
  const stuckToken = await stageUpload(1, 'price-csv', 'stuck.csv', Buffer.from('synthetic csv'));
  const stuckPath = path.join(stagingDir(), stuckToken);
  await rm(stuckPath, { force: true });
  await mkdir(stuckPath);
  await writeFile(path.join(stuckPath, 'child'), 'undeletable');
  let finishFailed = false;
  try {
    await finishUpload(stuckToken);
  } catch {
    finishFailed = true;
  }
  const stuckRow = await db.select().from(pendingUploads).where(eq(pendingUploads.token, stuckToken));
  check('a file that cannot be deleted fails the cleanup instead of hiding it', finishFailed);
  check('…and its record survives for the sweeper to finish the job', stuckRow.length === 1);
  await rm(stuckPath, { recursive: true, force: true });
  await finishUpload(stuckToken);
  check('the record is removed once the bytes are gone', (await db.select().from(pendingUploads).where(eq(pendingUploads.token, stuckToken))).length === 0);

  console.log('Media files cannot leave the uploads folder');
  {
    const uploads = path.join(process.env.DATA_DIR!, 'uploads');
    await mkdir(uploads, { recursive: true });
    await writeFile(path.join(uploads, 'real.webp'), Buffer.from('synthetic-webp'));
    const outside = path.join(dir, 'outside.webp');
    await writeFile(outside, Buffer.from('not for the public'));
    await symlink(outside, path.join(uploads, 'link.webp'));
    const { GET } = await import('../src/app/media/[...path]/route');
    const get = (name: string) => GET(new Request(`http://localhost/media/${name}`), { params: Promise.resolve({ path: [name] }) });
    const real = await get('real.webp');
    const link = await get('link.webp');
    check('a regular uploaded file is served', real.status === 200 && real.headers.get('content-type') === 'image/webp', real.status);
    check('a symlink in the uploads folder is refused, even when it points at a file', link.status === 404, link.status);
  }

  console.log('Upload submit coordination');
  const { beginUpload, endUpload, pendingUploads: pendingUploadCount } = await import('../src/components/admin/upload-pending');
  const button = { disabled: false };
  const listeners: Array<(event: { preventDefault: () => void; stopImmediatePropagation: () => void }) => void> = [];
  const fakeForm = {
    querySelector: () => button,
    addEventListener: (_name: string, fn: (typeof listeners)[number]) => listeners.push(fn),
  } as unknown as HTMLFormElement;
  beginUpload(fakeForm);
  beginUpload(fakeForm);
  check('save stays disabled while any upload runs', button.disabled && pendingUploadCount(fakeForm) === 2);
  let prevented = false;
  for (const listener of listeners) listener({ preventDefault: () => (prevented = true), stopImmediatePropagation: () => undefined });
  check('submitting while uploads run is blocked', prevented);
  endUpload(fakeForm);
  check('one finished upload does not re-enable save', button.disabled && pendingUploadCount(fakeForm) === 1);
  endUpload(fakeForm);
  check('save is enabled only after the last upload finishes', !button.disabled && pendingUploadCount(fakeForm) === 0);

  console.log('Statistics: visitor input cannot grow the counters table');
  {
    const { and: andOp } = await import('drizzle-orm');
    const { statCounters, products, brands } = await import('../src/lib/db/schema');
    const { recordEvent, athensDay, statLimits, statSearchKey, forgetStatSlugs, OTHER_SEARCH, OTHER_SOURCE } = await import('../src/lib/stats');
    const day = athensDay();
    let visitorNo = 0;
    const ctx = () => ({ ip: `203.0.113.${++visitorNo % 250}`, userAgent: `Mozilla/5.0 test-${visitorNo}`, host: 'www.oilcenter.gr', ordersEnabled: false });
    const countOf = async (kind: string, key: string) => (await db.select().from(statCounters).where(andOp(eq(statCounters.day, day), eq(statCounters.kind, kind), eq(statCounters.key, key))))[0]?.count ?? 0;
    const rowsOf = async (kind: string) => (await db.select().from(statCounters).where(andOp(eq(statCounters.day, day), eq(statCounters.kind, kind)))).length;

    const [product] = await db.select().from(products).where(eq(products.isActive, true)).limit(1);
    const [brand] = product.brandId ? await db.select().from(brands).where(eq(brands.id, product.brandId)) : [];
    forgetStatSlugs();
    const known0 = await countOf('product', product.slug);
    await recordEvent({ t: 'view', path: `/product/${product.slug}` }, ctx());
    check('a view of an existing product is counted', (await countOf('product', product.slug)) === known0 + 1);
    const productRows = await rowsOf('product');
    const brandRows = await rowsOf('brand');
    const categoryRows = await rowsOf('category');
    const cartRows = await rowsOf('cart');
    for (let i = 0; i < 20; i++) {
      await recordEvent({ t: 'view', path: `/product/no-such-oil-${i}` }, ctx());
      await recordEvent({ t: 'view', path: `/brand/no-such-brand-${i}` }, ctx());
      await recordEvent({ t: 'view', path: `/category/no-such-category-${i}` }, ctx());
      await recordEvent({ t: 'cart', slug: `no-such-oil-${i}` }, ctx());
    }
    check('views of unknown product, brand and category slugs add no rows', (await rowsOf('product')) === productRows && (await rowsOf('brand')) === brandRows && (await rowsOf('category')) === categoryRows, [await rowsOf('product'), productRows]);
    check('…nor does a cart event for an unknown product', (await rowsOf('cart')) === cartRows);
    const pv = await countOf('pageview', '/product');
    await recordEvent({ t: 'view', path: '/product/no-such-oil-x' }, ctx());
    check('…while the page view itself still counts in its section', (await countOf('pageview', '/product')) === pv + 1);
    const cart0 = await countOf('cart', product.slug);
    await recordEvent({ t: 'cart', slug: product.slug }, ctx());
    check('a cart event for a listed product is counted', (await countOf('cart', product.slug)) === cart0 + 1);
    if (brand) {
      const b0 = await countOf('brand', brand.slug);
      await recordEvent({ t: 'view', path: `/brand/${brand.slug}` }, ctx());
      check('a view of an existing brand is counted', (await countOf('brand', brand.slug)) === b0 + 1);
    }

    // the slug list is cached, not read per view: a product switched off still counts until the list is read again
    await db.update(products).set({ isActive: false }).where(eq(products.id, product.id));
    const cachedN = await countOf('product', product.slug);
    await recordEvent({ t: 'view', path: `/product/${product.slug}` }, ctx());
    check('the slug list is reused between views (no lookup per hit)', (await countOf('product', product.slug)) === cachedN + 1);
    forgetStatSlugs();
    await recordEvent({ t: 'view', path: `/product/${product.slug}` }, ctx());
    check('…and once read again, a product that is gone is no longer counted', (await countOf('product', product.slug)) === cachedN + 1);
    await db.update(products).set({ isActive: true }).where(eq(products.id, product.id));
    forgetStatSlugs();

    check('search text is trimmed, lower-cased and its spaces collapsed', statSearchKey('   Castrol    EDGE   5W-30  ') === 'castrol edge 5w 30', statSearchKey('   Castrol    EDGE   5W-30  '));
    check('…accents and final sigma folded as before', statSearchKey('Λάδι ΚΙΝΗΤΉΡΑ γρασσος') === 'λαδι κινητηρα γρασσοσ', statSearchKey('Λάδι ΚΙΝΗΤΉΡΑ γρασσος'));
    const long = statSearchKey('motul '.repeat(30));
    check('…a long search is cut to 60 characters at most', long.length <= 60 && long.startsWith('motul motul'), long.length);
    check('…text with control characters is dropped', statSearchKey('castrol\u0000edge') === '' && statSearchKey('mobil\n1') === '' && statSearchKey('total\u007f') === '');
    check('…empty, blank or one-letter text is dropped', statSearchKey('') === '' && statSearchKey('   ') === '' && statSearchKey(' ;; ') === '' && statSearchKey('a') === '');
    const searchRows0 = await rowsOf('search');
    await recordEvent({ t: 'search', q: 'motul\u0000injected', n: 3 }, ctx());
    await recordEvent({ t: 'search', q: '   ', n: 3 }, ctx());
    check('a dropped search writes nothing', (await rowsOf('search')) === searchRows0);
    await recordEvent({ t: 'search', q: '  ELF   Evolution ', n: 2 }, ctx());
    check('a counted search is stored normalised', (await countOf('search', 'elf evolution')) === 1);

    // the daily cap: a small one, so the test does not need hundreds of rows
    const savedCap = statLimits.dailyNewKeys;
    const distinctNow = async () => (await db.select().from(statCounters).where(andOp(eq(statCounters.day, day), sql`${statCounters.kind} in ('search', 'search_empty')`, sql`${statCounters.key} <> ${OTHER_SEARCH}`))).length;
    statLimits.dailyNewKeys = (await distinctNow()) + 3;
    try {
      for (let i = 0; i < 10; i++) await recordEvent({ t: 'search', q: `flood text ${i}`, n: i % 2 }, ctx());
      check('the daily cap of new search keys holds (3 new keys, not 10)', (await distinctNow()) === statLimits.dailyNewKeys, await distinctNow());
      const overflow = (await countOf('search', OTHER_SEARCH)) + (await countOf('search_empty', OTHER_SEARCH));
      check(`…the other 7 are counted under «${OTHER_SEARCH}»`, overflow === 7, overflow);
      const before = await countOf('search', 'elf evolution');
      await recordEvent({ t: 'search', q: 'elf evolution', n: 2 }, ctx());
      check('…a search already counted today still adds up after the cap', (await countOf('search', 'elf evolution')) === before + 1);
      const sourcesNow = await rowsOf('source');
      statLimits.dailyNewKeys = sourcesNow + 1;
      for (let i = 0; i < 5; i++) await recordEvent({ t: 'view', path: '/', ref: `https://spam-${i}.example/` }, ctx());
      check(`referrer hosts have the same cap, the rest under «${OTHER_SOURCE}»`, (await rowsOf('source')) === sourcesNow + 2 && (await countOf('source', OTHER_SOURCE)) === 4, [await rowsOf('source'), sourcesNow, await countOf('source', OTHER_SOURCE)]);
    } finally {
      statLimits.dailyNewKeys = savedCap;
    }
  }

  console.log('Mail file fallback (no Resend, no SMTP)');
  {
    const { sendMail } = await import('../src/lib/email');
    const saved = { data: process.env.DATA_DIR, resend: process.env.RESEND_API_KEY, smtp: process.env.SMTP_HOST };
    const realIso = Date.prototype.toISOString;
    process.env.DATA_DIR = path.join(dir, 'mail-fallback');
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;
    // every file name starts with the time: freeze it, so "the same millisecond" is certain and not a matter of luck
    Date.prototype.toISOString = () => '2026-01-01T00:00:00.000Z';
    const logs: string[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const { log, warn, error } = console;
    console.log = (...args: unknown[]) => void logs.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
    const mail = { to: 'same@example.gr', subject: 'ίδιο', html: '<p>ένα</p>' };
    let results: boolean[];
    let missing: boolean;
    let writeFailed: boolean;
    let files: string[];
    try {
      results = await Promise.all([sendMail(mail), sendMail({ ...mail, html: '<p>δύο</p>' }), sendMail({ ...mail, html: '<p>τρία</p>' })]);
      files = await readdir(path.join(process.env.DATA_DIR, 'outbox'));
      missing = await sendMail({ ...mail, to: '' });
      // Force the write to fail with the recipient-bearing file name in the filesystem error.
      Date.prototype.toISOString = () => '2026-01-01T00:00:00.000Z'.padEnd(300, '0');
      writeFailed = !(await sendMail({ ...mail, to: 'john-doe@example.gr' }));
    } finally {
      console.log = log;
      console.warn = warn;
      console.error = error;
      Date.prototype.toISOString = realIso;
      for (const [key, value] of [['DATA_DIR', saved.data], ['RESEND_API_KEY', saved.resend], ['SMTP_HOST', saved.smtp]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    check('three mails to one address in the same millisecond are all reported as sent', results.every(Boolean), results);
    check('…and each lands in its own file (none overwritten)', files.length === 3 && new Set(files).size === 3, files);
    check('…the file name still carries the address', files.every((f) => f.includes('same@example.gr')), files);
    check('the file-fallback log masks the address and omits the subject', logs.length === 3 && logs.every((line) => line.includes('s***@example.gr') && !line.includes(mail.to) && !line.includes(mail.subject)), logs);
    check('the no-recipient warning omits the subject and address', !missing && warnings.length === 1 && warnings[0].includes('[mail] no recipient') && !warnings[0].includes(mail.subject) && !warnings[0].includes(mail.to), warnings);
    check('a failed outbox write masks the address in the diagnostic path', writeFailed && errors.length === 1 && errors[0].includes('__j***@example.gr__') && !/john[-_]doe@example\.gr/i.test(errors[0]), errors);
  }

  console.log('SMTP transport and mail failure log');
  {
    const { redactEmail, sendMail, smtpOptions } = await import('../src/lib/email');
    const saved = { host: process.env.SMTP_HOST, port: process.env.SMTP_PORT, resend: process.env.RESEND_API_KEY };
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1'; // nothing listens there: the connection is refused at once
    delete process.env.RESEND_API_KEY;
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    let sent: boolean;
    try {
      sent = await sendMail({ to: 'customer.name@example.gr', subject: 'Παραγγελία', html: '<p>x</p>' });
    } finally {
      console.error = realError;
      for (const [key, value] of [['SMTP_HOST', saved.host], ['SMTP_PORT', saved.port], ['RESEND_API_KEY', saved.resend]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    const o = smtpOptions();
    check('the SMTP connection has a connection, a greeting and a socket timeout (all set, none longer than 30 s)', [o.connectionTimeout, o.greetingTimeout, o.socketTimeout].every((t) => t > 0 && t <= 30_000), o);
    check('a mail that cannot be sent reports failure', sent === false);
    check('…the failure is logged', logged.some((l) => l.includes('[mail] failed to send')), logged);
    check('…without the recipient\'s address', !logged.some((l) => l.includes('customer.name@example.gr')) && logged.some((l) => l.includes('c***@example.gr')), logged);
    check('redactEmail keeps the first letter and the domain only', redactEmail('a@b.gr') === 'a***@b.gr' && redactEmail('no-at-sign') === '***' && redactEmail('') === '***');

    // The transport can echo the recipient or subject in a refusal, so check both in the logged diagnostic text.
    const { redactAddressIn } = await import('../src/lib/email');
    check('redactAddressIn replaces every occurrence, in any letter case, and leaves other text alone', redactAddressIn('550 <Ann.Lee@Example.gr>: rejected; ann.lee@example.gr again', 'ann.lee@example.gr') === '550 <a***@example.gr>: rejected; a***@example.gr again' && redactAddressIn('no address here', 'ann.lee@example.gr') === 'no address here' && redactAddressIn('x', '') === 'x');
    const { createServer } = await import('node:net');
    const subject = 'Customer.Name';
    const refuser = createServer((socket) => {
      socket.write('220 test ESMTP\r\n');
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk;
        for (let end = pending.indexOf('\r\n'); end >= 0; end = pending.indexOf('\r\n')) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 OK\r\n');
          else if (/^MAIL FROM/i.test(line) || /^RSET/i.test(line)) socket.write('250 OK\r\n');
          else if (/^RCPT TO/i.test(line)) socket.write(`550 5.1.1 ${line.slice(8)}: Recipient address rejected (${subject}; ${subject.toUpperCase()})\r\n`);
          else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => refuser.listen(0, '127.0.0.1', resolve));
    const refuserPort = (refuser.address() as { port: number }).port;
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(refuserPort);
    delete process.env.RESEND_API_KEY;
    const refusedLog: string[] = [];
    console.error = (...args: unknown[]) => void refusedLog.push(args.map(String).join(' '));
    let refused: boolean;
    try {
      refused = await sendMail({ to: 'Customer.Name@Example.gr', subject, html: '<p>x</p>' });
    } finally {
      console.error = realError;
      refuser.close();
      for (const [key, value] of [['SMTP_HOST', saved.host], ['SMTP_PORT', saved.port], ['RESEND_API_KEY', saved.resend]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    const refusedText = refusedLog.join('\n');
    check('a server that refuses the recipient: the send fails and the refusal is logged', refused === false && /Recipient address rejected/.test(refusedText), refusedText.slice(0, 300));
    check('…the logged refusal does not contain the address, in any letter case', !/customer\.name@example\.gr/i.test(refusedText) && refusedText.includes('550 5.1.1 <C***@Example.gr>'), refusedText.slice(0, 300));
    check('the failure log omits the subject even when the transport echoes it', logged.every((line) => !line.includes('Παραγγελία')) && !refusedText.includes(subject), [logged, refusedText]);
    check('the failure log also omits a subject echoed in uppercase', !refusedText.includes(subject.toUpperCase()), refusedText.slice(0, 300));
  }

  console.log('Test database guard');
  {
    const savedUrl = process.env.DATABASE_URL; // points at this run's copy now
    process.env.DATABASE_URL = 'libsql://x.io';
    let refused = '';
    try {
      await cloneDatabase('oc-guard-');
    } catch (err) {
      refused = String(err);
    } finally {
      process.env.DATABASE_URL = savedUrl;
    }
    check('cloneDatabase refuses a database that is not a local file', refused.includes('must be a local file'), refused);
    check('…and names only the scheme, not the host it refused', refused.includes('libsql:') && !refused.includes('x.io'), refused);
  }

  console.log('seed --force');
  {
    const { db } = await import('../src/lib/db');
    const { products, variants } = await import('../src/lib/db/schema');
    const { count } = await import('drizzle-orm');
    const catalogue = JSON.parse(readFileSync('catalog/catalog.json', 'utf8')) as { products: Array<{ slug: string; variants: unknown[] }> };
    const seed = (env: Record<string, string>, cwd = process.cwd()) =>
      spawnSync(TSX.node, [TSX.cli, path.resolve('scripts/seed.ts'), '--force'], { cwd, env: { ...process.env, TSX_TSCONFIG_PATH: path.resolve('tsconfig.json'), ...env }, encoding: 'utf8' });
    const totals = async () => [(await db.select({ n: count() }).from(products))[0].n, (await db.select({ n: count() }).from(variants))[0].n];
    const before = await totals();

    const hosted = seed({ DATABASE_URL: 'libsql://hosted-shop.example.turso.io', DATABASE_AUTH_TOKEN: 'x' });
    check('--force refuses a hosted database before touching it', hosted.status === 1 && hosted.stderr.includes('only works on a local file database'), [hosted.status, hosted.stderr.slice(0, 200)]);

    // a catalogue that breaks half-way (the same slug twice): the wipe must roll back with it
    const broken = path.join(dir, 'broken-catalogue');
    mkdirSync(path.join(broken, 'catalog'), { recursive: true });
    const bad = structuredClone(catalogue);
    bad.products[5].slug = bad.products[0].slug;
    writeFileSync(path.join(broken, 'catalog', 'catalog.json'), JSON.stringify(bad));
    const failed = seed({}, broken);
    const afterFailure = await totals();
    check('--force on a catalogue that fails half-way exits non-zero', failed.status !== 0, failed.status);
    check('…and the old catalogue is still all there (wipe and re-insert are one transaction)', before[0] > 0 && afterFailure.join() === before.join(), [before, afterFailure]);

    const ok = seed({});
    const afterOk = await totals();
    const sizes = catalogue.products.reduce((n, p) => n + p.variants.length, 0);
    check('--force with a good catalogue replaces it completely', ok.status === 0 && afterOk[0] === catalogue.products.length && afterOk[1] === sizes, [ok.status, afterOk, ok.stderr.slice(0, 200)]);
  }

  console.log('Order look-up (/order-status)');
  {
    const { orderEvents } = await import('../src/lib/db/schema');
    const { lookupOrder } = await import('../src/app/(store)/order-status/actions');
    const saved = {
      commerce: process.env.COMMERCE_ENABLED,
      data: process.env.DATA_DIR,
      resend: process.env.RESEND_API_KEY,
      smtp: process.env.SMTP_HOST,
      smtpPort: process.env.SMTP_PORT,
      site: process.env.SITE_URL,
    };
    const outboxDir = path.join(dir, 'lookup-mail', 'outbox');
    const listMail = async () => (await readdir(outboxDir).catch(() => [] as string[])).sort();
    const runLookup = async (ip: string, number: string, email: string): Promise<string> => {
      requestHeaders.set('x-forwarded-for', ip);
      const fd = new FormData();
      fd.set('number', number);
      fd.set('email', email);
      try {
        await lookupOrder(fd);
        return '';
      } catch (err) {
        if (err instanceof TestRedirect) return err.url;
        throw err;
      }
    };

    try {
      process.env.DATA_DIR = path.join(dir, 'lookup-mail');
      process.env.SITE_URL = 'https://www.oilcenter.gr';
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;

      const secretToken = 'secret-lookup-token-xyz-99100';
      const [lookupOrderRow] = await db
        .insert(orders)
        .values({
          number: 'OC-99100', email: 'lookup.buyer@example.gr', phone: '6900000000', firstName: 'Νίκος', lastName: 'Πελάτης',
          street: 'Οδός 1', city: 'Θεσσαλονίκη', postalCode: '54624', docType: 'receipt',
          shippingMethod: 'courier', paymentMethod: 'card', paymentStatus: 'pending', status: 'pending',
          subtotalCents: 1000, shippingCents: 390, codFeeCents: 0, discountCents: 0, totalCents: 1390, totalWeightGrams: 1000,
          accessToken: secretToken, isTest: false,
        })
        .returning({ id: orders.id });

      // Catalogue-mode guard still holds while COMMERCE_ENABLED=false.
      process.env.COMMERCE_ENABLED = 'false';
      const closedLoc = await runLookup('198.51.100.50', 'OC-99100', 'lookup.buyer@example.gr');
      check('with COMMERCE_ENABLED=false the look-up redirects home and queues no mail', closedLoc === '/' && afterTasks.length === 0, closedLoc);

      // Enable commerce: a real order already exists in DB, so accountsAvailable() is true.
      process.env.COMMERCE_ENABLED = 'true';

      // Matching look-up (with whitespace and mixed case): never redirects to /order/... and never leaks the token.
      const matchLoc = await runLookup('198.51.100.10', '  oc-99100 ', ' Lookup.Buyer@Example.GR ');
      check('a matching look-up does not redirect to /order/... and never reveals the token', matchLoc === '/order-status?sent=1' && !matchLoc.includes('/order/') && !matchLoc.includes(secretToken), matchLoc);
      check('…mail sending is deferred via after() so a match does not wait on the mail server', afterTasks.length === 1 && (await listMail()).length === 0, { queued: afterTasks.length });
      await flushAfter();
      const sentFiles = await listMail();
      const mailText = sentFiles.length === 1 ? readFileSync(path.join(outboxDir, sentFiles[0]), 'utf8') : '';
      check(
        '…exactly one mail is sent to the order address with the secret link',
        sentFiles.length === 1 &&
          mailText.includes('<!-- to: lookup.buyer@example.gr | subject: Ο σύνδεσμος της παραγγελίας σας OC-99100 — Oil Center -->') &&
          mailText.includes(`https://www.oilcenter.gr/order/OC-99100?t=${secretToken}`),
        sentFiles,
      );
      const matchEvents = await db.select().from(orderEvents).where(eq(orderEvents.orderId, lookupOrderRow.id));
      check(
        '…and one email event is recorded on the order timeline',
        matchEvents.length === 1 &&
          matchEvents[0].type === 'email' &&
          matchEvents[0].message === 'Στάλθηκε ο σύνδεσμος της παραγγελίας στο lookup.buyer@example.gr (αναζήτηση από τη σελίδα «Η παραγγελία μου»).',
        matchEvents,
      );

      // Non-matching look-ups (wrong order number, wrong e-mail, unknown pair): identical redirect, zero mails, zero events.
      const eventsBeforeMiss = (await db.select().from(orderEvents)).length;
      const wrongNumber = await runLookup('198.51.100.11', 'OC-99999', 'lookup.buyer@example.gr');
      const wrongEmail = await runLookup('198.51.100.12', 'OC-99100', 'stranger@example.gr');
      const unknownBoth = await runLookup('198.51.100.13', 'OC-88888', 'nobody@example.gr');
      check('matching and non-matching look-ups produce the exact same redirect', wrongNumber === matchLoc && wrongEmail === matchLoc && unknownBoth === matchLoc, [wrongNumber, wrongEmail, unknownBoth]);
      check('…and non-matching look-ups queue no mail', afterTasks.length === 0, afterTasks.length);
      await flushAfter();
      check('…still only the single earlier mail in the outbox', (await listMail()).length === 1, await listMail());
      check('…and non-matching look-ups add no event to any order', (await db.select().from(orderEvents)).length === eventsBeforeMiss);

      // Failed mail send: sendMail returns false → failure event is recorded on the order timeline.
      const [failOrderRow] = await db
        .insert(orders)
        .values({
          number: 'OC-99102', email: 'failmail.buyer@example.gr', phone: '6900000000', firstName: 'Κώστας', lastName: 'Δοκιμή',
          street: 'Οδός 3', city: 'Θεσσαλονίκη', postalCode: '54624', docType: 'receipt',
          shippingMethod: 'courier', paymentMethod: 'card', paymentStatus: 'pending', status: 'pending',
          subtotalCents: 1000, shippingCents: 390, codFeeCents: 0, discountCents: 0, totalCents: 1390, totalWeightGrams: 1000,
          accessToken: 'secret-lookup-token-fail-99102', isTest: false,
        })
        .returning({ id: orders.id });
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = '1'; // nothing listens there: connection refused immediately so sendMail returns false
      const realError = console.error;
      console.error = () => undefined;
      try {
        await runLookup('198.51.100.30', 'OC-99102', 'failmail.buyer@example.gr');
        await flushAfter();
      } finally {
        console.error = realError;
        delete process.env.SMTP_HOST;
        delete process.env.SMTP_PORT;
      }
      const failEvents = await db.select().from(orderEvents).where(eq(orderEvents.orderId, failOrderRow.id));
      check(
        'when sendMail fails, a failure email event is recorded on the order timeline',
        failEvents.length === 1 &&
          failEvents[0].type === 'email' &&
          failEvents[0].message === 'ΑΠΟΤΥΧΙΑ αποστολής του συνδέσμου της παραγγελίας στο failmail.buyer@example.gr.',
        failEvents,
      );

      // Per-e-mail limit (3 per hour) kicks in across different IPs, keyed on the normalised e-mail.
      await db.insert(orders).values({
        number: 'OC-99101', email: 'ratelimit.buyer@example.gr', phone: '6900000000', firstName: 'Μαρία', lastName: 'Δοκιμή',
        street: 'Οδός 2', city: 'Θεσσαλονίκη', postalCode: '54624', docType: 'receipt',
        shippingMethod: 'courier', paymentMethod: 'card', paymentStatus: 'pending', status: 'pending',
        subtotalCents: 1000, shippingCents: 390, codFeeCents: 0, discountCents: 0, totalCents: 1390, totalWeightGrams: 1000,
        accessToken: 'secret-lookup-token-rl-99101', isTest: false,
      });
      const rl1 = await runLookup('198.51.100.21', 'OC-99101', '  RateLimit.Buyer@Example.GR  ');
      const rl2 = await runLookup('198.51.100.22', 'OC-99101', 'ratelimit.buyer@example.gr');
      const rl3 = await runLookup('198.51.100.23', 'OC-99101', 'RATELIMIT.BUYER@example.gr');
      await flushAfter();
      const mailsBefore4th = (await listMail()).length;
      const rl4 = await runLookup('198.51.100.24', 'OC-99101', 'ratelimit.buyer@example.gr');
      check('the per-e-mail limit allows 3 look-ups across different IPs and blocks the 4th with ?error=rate', rl1 === '/order-status?sent=1' && rl2 === '/order-status?sent=1' && rl3 === '/order-status?sent=1' && rl4 === '/order-status?error=rate', [rl1, rl2, rl3, rl4]);
      check('…and the rate-limited 4th look-up queues no mail', afterTasks.length === 0 && (await listMail()).length === mailsBefore4th, { queued: afterTasks.length });
      const otherAddrSameIp = await runLookup('198.51.100.24', 'OC-99999', 'fresh.address@example.gr');
      check('…while a different e-mail from that same IP is still allowed', otherAddrSameIp === '/order-status?sent=1', otherAddrSameIp);

      // Per-IP limit (8 per 10 min) still holds across distinct e-mails.
      const ipResults: string[] = [];
      for (let i = 1; i <= 8; i++) ipResults.push(await runLookup('198.51.100.99', 'OC-99999', `ip-burst-${i}@example.gr`));
      const ip9th = await runLookup('198.51.100.99', 'OC-99999', 'ip-burst-9@example.gr');
      check('the per-IP limit still blocks the 9th look-up from one IP even with fresh e-mails', ipResults.every((r) => r === '/order-status?sent=1') && ip9th === '/order-status?error=rate', { ipResults, ip9th });

      // Page copy: neutral confirmation on ?sent=1, rate-limit error on ?error=rate, no notfound branch, accurate failed-payment text.
      const pageSrc = readFileSync('src/app/(store)/order-status/page.tsx', 'utf8');
      check(
        'the /order-status page shows the neutral e-mail confirmation and has no notfound branch',
        pageSrc.includes('sent === \'1\'') &&
          pageSrc.includes('Αν υπάρχει παραγγελία με αυτά τα στοιχεία, θα λάβετε σε λίγα λεπτά e-mail με τον σύνδεσμό της.') &&
          pageSrc.includes('error === \'rate\'') &&
          !pageSrc.includes('notfound') &&
          !pageSrc.includes('βρείτε την παραγγελία σας παρακάτω και πατήστε «Πληρωμή με κάρτα»'),
      );
    } finally {
      await flushAfter();
      for (const [key, value] of [
        ['COMMERCE_ENABLED', saved.commerce],
        ['DATA_DIR', saved.data],
        ['RESEND_API_KEY', saved.resend],
        ['SMTP_HOST', saved.smtp],
        ['SMTP_PORT', saved.smtpPort],
        ['SITE_URL', saved.site],
      ] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      requestHeaders.delete('x-forwarded-for');
    }
  }

  console.log('Public form anti-spam guard');
  {
    const { createHash } = await import('node:crypto');
    const { contactMessages, launchSignups } = await import('../src/lib/db/schema');
    const { FORM_GUARD_FIELDS, hasLeadingZeroBits, sha256, solvePow, solvePowSync } = await import('../src/lib/pow');
    const { ipKey } = await import('../src/lib/rate-limit');
    const {
      CHALLENGE_TTL_MS,
      MIN_FILL_MS,
      consumeFormNonce,
      createFormChallenge,
      detectEnquirySpam,
      extractExternalUrls,
      hasPersonNameLetters,
      verifyFormGuard,
    } = await import('../src/lib/spam-guard');
    const { getSettings, saveSettingsGroup } = await import('../src/lib/settings.server');
    const { sendContactMessage } = await import('../src/app/(store)/contact/actions');
    const { sendVehicleEnquiry } = await import('../src/app/(store)/find-my-oil/actions');
    const { sendQuoteRequest } = await import('../src/app/(store)/professionals/actions');
    const { signupForLaunch } = await import('../src/app/(store)/checkout/signup-actions');

    const saved = { secret: process.env.AUTH_SECRET, data: process.env.DATA_DIR, resend: process.env.RESEND_API_KEY, smtp: process.env.SMTP_HOST };
    process.env.AUTH_SECRET = 'spam-guard-test-secret-at-least-32-characters-long';
    process.env.DATA_DIR = path.join(dir, 'spam-guard-data');
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;

    try {
      // 1. Pure-JS SHA-256 matches Node crypto byte-for-byte
      const vectors = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(130), 'Λάδι κινητήρα 5W-30 · Oil Center'];
      const shaMatches = vectors.every((v) => Buffer.from(sha256(v)).equals(createHash('sha256').update(v, 'utf8').digest()));
      check('pure-JS SHA-256 matches Node crypto on ASCII, block-boundary and Greek UTF-8 inputs', shaMatches);
      check(
        'hasLeadingZeroBits checks byte and sub-byte boundaries accurately',
        hasLeadingZeroBits(new Uint8Array([0, 0x01, 0xff]), 15) &&
          !hasLeadingZeroBits(new Uint8Array([0, 0x02, 0x00]), 15) &&
          hasLeadingZeroBits(new Uint8Array([0, 0, 0xff]), 16) &&
          !hasLeadingZeroBits(new Uint8Array([0, 0x01, 0x00]), 16),
      );
      const solvedSync = solvePowSync('0123456789abcdef0123456789abcdef', 12);
      const solvedAsync = await solvePow('0123456789abcdef0123456789abcdef', 12);
      const nodeDigest = createHash('sha256').update(`0123456789abcdef0123456789abcdef:${solvedSync}`).digest();
      check('solvePow (sync and async) finds a valid solution verified by Node SHA-256', solvedSync === solvedAsync && hasLeadingZeroBits(nodeDigest, 12), { solvedSync, solvedAsync });
      const abort = new AbortController();
      abort.abort();
      check('solvePow returns null when aborted before finishing', (await solvePow('deadbeefdeadbeefdeadbeefdeadbeef', 20, abort.signal)) === null);

      // 2. IPv6 /64 normalization
      check(
        'ipKey keeps IPv4 intact and normalises IPv6 addresses to their /64 prefix',
        ipKey('203.0.113.5') === '203.0.113.5' &&
          ipKey('2001:db8:1:2::1') === '2001:db8:1:2::/64' &&
          ipKey('2001:0db8:0001:0002:abcd:ef01:2345:6789') === '2001:db8:1:2::/64' &&
          ipKey('2001:db8:1:3::1') !== '2001:db8:1:2::/64',
      );
      check(
        'ipKey counts an IPv4 address in IPv6 form (::ffff:…) as that IPv4 address, not as one /64 for every IPv4 visitor',
        ipKey('::ffff:203.0.113.5') === '203.0.113.5' && ipKey('::FFFF:198.51.100.7') === '198.51.100.7' && ipKey('::ffff:203.0.113.5') !== ipKey('::ffff:198.51.100.7'),
        [ipKey('::ffff:203.0.113.5'), ipKey('::ffff:198.51.100.7')],
      );

      // 3. Challenge verification layers (honeypot, token, timing, PoW, expiry refresh, single-use nonce)
      const t0 = 1_770_000_000_000;
      const makeSolvedForm = (form: 'contact' | 'oil-finder' | 'quote' | 'launch-signup', issuedAt = t0, diff = 10) => {
        const ch = createFormChallenge(form, { now: issuedAt, difficulty: diff });
        const pow = solvePowSync(ch.salt, ch.difficulty);
        const fd = new FormData();
        fd.set(FORM_GUARD_FIELDS.token, ch.token);
        fd.set(FORM_GUARD_FIELDS.pow, pow);
        return { ch, pow, fd };
      };

      const valid = makeSolvedForm('contact');
      const okGuard = await verifyFormGuard('contact', valid.fd, t0 + MIN_FILL_MS.contact + 500);
      check('a valid aged token with solved PoW passes verifyFormGuard', okGuard.status === 'ok', okGuard);

      const hpWeb = makeSolvedForm('contact');
      hpWeb.fd.set(FORM_GUARD_FIELDS.honeypotWebsite, 'https://spam.example');
      const hpWebRes = await verifyFormGuard('contact', hpWeb.fd, t0 + 10_000);
      check('filling the legacy website honeypot is flagged as spam', hpWebRes.status === 'spam' && hpWebRes.reason === 'honeypot', hpWebRes);

      const hpFax = makeSolvedForm('contact');
      hpFax.fd.set(FORM_GUARD_FIELDS.honeypotFax, '249431827');
      const hpFaxRes = await verifyFormGuard('contact', hpFax.fd, t0 + 10_000);
      check('filling the secondary fax_number honeypot is flagged as spam', hpFaxRes.status === 'spam' && hpFaxRes.reason === 'honeypot', hpFaxRes);

      const missingTok = await verifyFormGuard('contact', new FormData(), t0 + 10_000);
      check('missing token is flagged as invalid_token', missingTok.status === 'spam' && missingTok.reason === 'invalid_token', missingTok);

      const tampered = makeSolvedForm('contact');
      tampered.fd.set(FORM_GUARD_FIELDS.token, `${tampered.ch.token}x`);
      const tamperedRes = await verifyFormGuard('contact', tampered.fd, t0 + 10_000);
      check('tampered token signature is refused', tamperedRes.status === 'spam' && tamperedRes.reason === 'invalid_token', tamperedRes);

      const wrongForm = makeSolvedForm('launch-signup');
      const wrongFormRes = await verifyFormGuard('contact', wrongForm.fd, t0 + 10_000);
      check('a token minted for another form cannot be used on /contact', wrongFormRes.status === 'spam' && wrongFormRes.reason === 'invalid_token', wrongFormRes);

      const fast = makeSolvedForm('contact');
      const fastRes = await verifyFormGuard('contact', fast.fd, t0 + MIN_FILL_MS.contact - 500);
      check('submitting faster than the minimum fill time is flagged as too_fast', fastRes.status === 'spam' && fastRes.reason === 'too_fast', fastRes);

      const badPow = makeSolvedForm('contact');
      badPow.fd.set(FORM_GUARD_FIELDS.pow, 'not-a-number');
      const badPowRes = await verifyFormGuard('contact', badPow.fd, t0 + 10_000);
      check('invalid or missing PoW is flagged as invalid_pow', badPowRes.status === 'spam' && badPowRes.reason === 'invalid_pow', badPowRes);

      const expired = makeSolvedForm('contact');
      const expiredAt = t0 + CHALLENGE_TTL_MS + 1_000;
      const expiredRes = await verifyFormGuard('contact', expired.fd, expiredAt);
      let refreshedWorks = false;
      if (expiredRes.status === 'expired') {
        const retryFd = new FormData();
        retryFd.set(FORM_GUARD_FIELDS.token, expiredRes.freshChallenge.token);
        retryFd.set(FORM_GUARD_FIELDS.pow, solvePowSync(expiredRes.freshChallenge.salt, expiredRes.freshChallenge.difficulty));
        // A real visitor clicking Submit right after seeing the expired notice must not trip too_fast.
        refreshedWorks = (await verifyFormGuard('contact', retryFd, expiredAt + 500)).status === 'ok';
      }
      check('an expired token returns a fresh challenge that works right away on retry', expiredRes.status === 'expired' && refreshedWorks, expiredRes);

      // Single-use nonce replay protection
      if (okGuard.status === 'ok') {
        const firstBurn = await consumeFormNonce(okGuard.nonce);
        const secondBurn = await consumeFormNonce(okGuard.nonce);
        const replayedGuard = await verifyFormGuard('contact', valid.fd, t0 + 10_000);
        check('a nonce can be consumed once and any replay is caught', firstBurn && !secondBurn && replayedGuard.status === 'spam' && replayedGuard.reason === 'replay', { firstBurn, secondBurn, replayedGuard });
      }

      // 4. Field & content spam heuristics
      check('digits-only bot names fail hasPersonNameLetters while Greek and Latin names pass', !hasPersonNameLetters('249431827') && !hasPersonNameLetters('---') && hasPersonNameLetters('Ηλίας') && hasPersonNameLetters('John Smith'));
      check(
        'extractExternalUrls ignores oilcenter.gr links and oil grades while catching external URLs',
        extractExternalUrls('Δείτε https://www.oilcenter.gr/product/castrol-edge-5w-30 και MB 229.51').length === 0 &&
          extractExternalUrls('Try https://ultraleadgeneration.com and www.boostleadgen.com/demo').length === 2,
      );

      const boostLeadGenMessage = [
        'Hi there,',
        "You're reading this because I just filled in your contact form. If I were a customer, the clock would already be ticking.",
        'An MIT study found that calling a online lead within 5 minutes rather than 30 makes you 100 times more likely to connect with them.',
        '2. Our AI voice agent. It answers their questions, finds out what they need and books the appointment.',
        'Try it: go to https://ultraleadgeneration.com, click the blue phone icon.',
        'The first 14 days are free. No credit card is needed on our Basic plan.',
        'Not a fit? Unsubscribe here: https://ultraleadgeneration.com/unsubscribe.aspx?d=oilcenter.gr',
      ].join('\n\n');
      check('the reported boostleadgen / ultraleadgeneration spam pitch is caught', detectEnquirySpam({ subject: 'A note about your website form', message: boostLeadGenMessage }) !== null);
      check('a variant without the unsubscribe footer (pitch + 1 external URL) is still caught', detectEnquirySpam({ subject: 'A note about your website form', message: 'I just filled in your contact form. Visit https://ultraleadgeneration.com for a demo.' }) === 'outreach_url');
      check('a linkless cold-outreach pitch with multiple outreach signals is still caught', detectEnquirySpam({ subject: 'A note about your website form', message: 'Our AI voice agent calls every online lead. The first 14 days are free and no credit card is needed.' }) === 'outreach_pitch');
      check('HTML and BBCode links are caught', detectEnquirySpam({ message: 'Check <a href="https://spam.example">this</a>' }) === 'html_links' && detectEnquirySpam({ message: '[url=https://spam.example]offer[/url]' }) === 'html_links');
      check('two external URLs are caught', detectEnquirySpam({ message: 'See https://one.example and https://two.example' }) === 'multiple_urls');

      check('ordinary Greek enquiry passes', detectEnquirySpam({ subject: 'Λάδι για Toyota Yaris 2018', message: 'Καλησπέρα, έχω Toyota Yaris 1.33 βενζίνη του 2018. Ποιο λάδι 0W-20 προτείνετε;' }) === null);
      check('Greek enquiry with two oilcenter.gr product links passes', detectEnquirySpam({ message: 'Ποιο ταιριάζει καλύτερα; https://www.oilcenter.gr/product/castrol-edge-5w-30-ll ή https://oilcenter.gr/product/motul-8100' }) === null);
      check('Greek enquiry with one external manufacturer datasheet link passes', detectEnquirySpam({ message: 'Φέρνετε αυτό το πρόσθετο; https://www.liqui-moly.com/en/cera-tec-p000017.html' }) === null);
      check('genuine English customer enquiry passes', detectEnquirySpam({ subject: 'Castrol Edge 5W-30', message: 'Hello, I am visiting Thessaloniki and need 5L of Castrol Edge 5W-30 LL for my Audi A3. Do you have it in stock?' }) === null);

      // 5. End-to-end server actions on the throwaway database
      requestHeaders.set('x-forwarded-for', '198.51.100.220');
      const infoLogs: string[] = [];
      const realInfo = console.info;
      console.info = (...args: unknown[]) => void infoLogs.push(args.map(String).join(' '));
      const countMessages = async () => (await db.select().from(contactMessages)).length;
      const countSignups = async () => (await db.select().from(launchSignups)).length;
      const agedToken = (form: 'contact' | 'oil-finder' | 'quote' | 'launch-signup') => {
        const ch = createFormChallenge(form, { now: Date.now() - MIN_FILL_MS[form] - 2_000, difficulty: 8 });
        return { token: ch.token, pow: solvePowSync(ch.salt, ch.difficulty) };
      };

      const msgBefore = await countMessages();
      try {
        // Raw bot POST without token/PoW → pretends success, stores nothing, logs redacted line
        const rawBot = new FormData();
        rawBot.set('name', 'Shela');
        rawBot.set('email', 'hello@boostleadgen.com');
        rawBot.set('subject', 'A note about your website form');
        rawBot.set('message', boostLeadGenMessage);
        const rawBotRes = await sendContactMessage(null, rawBot);
        check('raw bot POST to /contact pretends success and stores nothing', rawBotRes?.ok === true && (await countMessages()) === msgBefore, rawBotRes);
        check('spam log is redacted (no e-mail or subject in the log)', infoLogs.some((l) => l.includes('[spam] blocked contact submission (invalid_token)')) && !infoLogs.some((l) => l.includes('boostleadgen') || l.includes('website form')), infoLogs);

        // Even with a valid aged token + PoW, digits-only name 249431827 fails validation (never stored)
        const digitsGuard = agedToken('contact');
        const digitsFd = new FormData();
        digitsFd.set(FORM_GUARD_FIELDS.token, digitsGuard.token);
        digitsFd.set(FORM_GUARD_FIELDS.pow, digitsGuard.pow);
        digitsFd.set('name', '249431827');
        digitsFd.set('email', 'hello@boostleadgen.com');
        digitsFd.set('subject', 'A note about your website form');
        digitsFd.set('message', boostLeadGenMessage);
        const digitsRes = await sendContactMessage(null, digitsFd);
        check('digits-only name «249431827» fails validation and stores nothing', digitsRes?.ok === false && Boolean(digitsRes.fieldErrors?.name) && (await countMessages()) === msgBefore, digitsRes);

        // With valid aged token + PoW + lettered name, boostleadgen content is silently dropped and nonce burned
        digitsFd.set('name', 'Shela');
        const contentSpamRes = await sendContactMessage(null, digitsFd);
        check('boostleadgen pitch with solved PoW is silently dropped and writes no DB row', contentSpamRes?.ok === true && (await countMessages()) === msgBefore, contentSpamRes);
        // The nonce was burned by the content-spam block, so reusing the same token for a clean message also fails
        digitsFd.set('name', 'Γιώργος Παπαδόπουλος');
        digitsFd.set('email', 'giorgos@example.gr');
        digitsFd.set('subject', 'Λάδι 5W-30');
        digitsFd.set('message', 'Καλησπέρα, έχετε Castrol Edge 5W-30 σε συσκευασία 4 λίτρων;');
        const afterSpamReplay = await sendContactMessage(null, digitsFd);
        check('…and burning the nonce stops the bot from reusing that token', afterSpamReplay?.ok === true && (await countMessages()) === msgBefore);

        // Genuine customer: makes an e-mail typo first, fixes it, and succeeds with the SAME token; replay is dropped
        const realGuard = agedToken('contact');
        const realFd = new FormData();
        realFd.set(FORM_GUARD_FIELDS.token, realGuard.token);
        realFd.set(FORM_GUARD_FIELDS.pow, realGuard.pow);
        realFd.set('name', 'Γιώργος Παπαδόπουλος');
        realFd.set('email', 'not-an-email');
        realFd.set('subject', 'Λάδι για Yaris');
        realFd.set('message', 'Καλησπέρα, τι λάδι 0W-20 προτείνετε για Toyota Yaris 2018 βενζίνη;');
        const typoRes = await sendContactMessage(null, realFd);
        check('a real customer with a mistyped e-mail gets a normal field error (nonce kept)', typoRes?.ok === false && Boolean(typoRes.fieldErrors?.email) && (await countMessages()) === msgBefore, typoRes);
        realFd.set('email', 'giorgos@example.gr');
        const realRes = await sendContactMessage(null, realFd);
        check('…fixing the typo and re-submitting with the same token saves the message', realRes?.ok === true && (await countMessages()) === msgBefore + 1, realRes);
        const replayReal = await sendContactMessage(null, realFd);
        check('…and replaying the same submitted form saves nothing a second time', replayReal?.ok === true && (await countMessages()) === msgBefore + 1);

        // Oil-finder & professionals & launch-signup all enforce the guard too
        const finderBot = new FormData();
        finderBot.set('make', 'Toyota'); finderBot.set('model', 'Yaris'); finderBot.set('year', '2018');
        finderBot.set('cc', '1364'); finderBot.set('power', '90 PS'); finderBot.set('name', 'Νίκος'); finderBot.set('phone', '6900000000');
        const finderBotRes = await sendVehicleEnquiry(null, finderBot);
        check('unprotected bot POST to /find-my-oil is silently dropped', finderBotRes?.ok === true && (await countMessages()) === msgBefore + 1);
        const finderGuard = agedToken('oil-finder');
        finderBot.set(FORM_GUARD_FIELDS.token, finderGuard.token);
        finderBot.set(FORM_GUARD_FIELDS.pow, finderGuard.pow);
        const finderOkRes = await sendVehicleEnquiry(null, finderBot);
        check('genuine /find-my-oil submission with valid guard is stored', finderOkRes?.ok === true && (await countMessages()) === msgBefore + 2, finderOkRes);

        const sfBefore = (await getSettings()).storefront;
        await saveSettingsGroup('storefront', { ...sfBefore, b2bPage: true, launchSignup: true, ordersEnabled: false });
        try {
          const quoteBot = new FormData();
          quoteBot.set('business', 'Auto Service'); quoteBot.set('name', 'Κώστας'); quoteBot.set('phone', '6900000000');
          quoteBot.set('email', 'garage@example.gr'); quoteBot.set('message', 'Θέλουμε προσφορά για βαρέλια 5W-30 C3.');
          const quoteBotRes = await sendQuoteRequest(null, quoteBot);
          check('unprotected bot POST to /professionals is silently dropped', quoteBotRes?.ok === true && (await countMessages()) === msgBefore + 2);
          const quoteGuard = agedToken('quote');
          quoteBot.set(FORM_GUARD_FIELDS.token, quoteGuard.token);
          quoteBot.set(FORM_GUARD_FIELDS.pow, quoteGuard.pow);
          const quoteOkRes = await sendQuoteRequest(null, quoteBot);
          check('genuine /professionals submission with valid guard is stored', quoteOkRes?.ok === true && (await countMessages()) === msgBefore + 3, quoteOkRes);

          const signupsBefore = await countSignups();
          const signupBot = new FormData();
          signupBot.set('email', 'bot-signup@example.invalid');
          signupBot.set('consent', 'on');
          const signupBotRes = await signupForLaunch(null, signupBot);
          check('unprotected bot POST to launch signup is silently dropped', signupBotRes?.ok === true && (await countSignups()) === signupsBefore);
          const signupGuard = agedToken('launch-signup');
          signupBot.set(FORM_GUARD_FIELDS.token, signupGuard.token);
          signupBot.set(FORM_GUARD_FIELDS.pow, signupGuard.pow);
          const signupOkRes = await signupForLaunch(null, signupBot);
          check('genuine launch signup with valid guard is stored', signupOkRes?.ok === true && (await countSignups()) === signupsBefore + 1, signupOkRes);
        } finally {
          await saveSettingsGroup('storefront', sfBefore);
        }
      } finally {
        console.info = realInfo;
        requestHeaders.delete('x-forwarded-for');
      }
    } finally {
      if (saved.secret === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = saved.secret;
      if (saved.data === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = saved.data;
      if (saved.resend === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.resend;
      if (saved.smtp === undefined) delete process.env.SMTP_HOST; else process.env.SMTP_HOST = saved.smtp;
    }
  }

  console.log('package.json');
  {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string>; engines?: { node?: string } };
    // every `tsx scripts/<file>` an npm script runs must exist (the `images` script once pointed at a file that was never there)
    const missing = Object.entries(pkg.scripts).flatMap(([name, cmd]) => [...cmd.matchAll(/\btsx\s+(scripts\/[\w.-]+\.ts)/g)].map((m) => ({ name, file: m[1] }))).filter((s) => !existsSync(s.file));
    check('every npm script that runs a tsx file points at a file that exists', missing.length === 0, missing);
    // scripts/env.ts calls process.loadEnvFile, which arrived in Node 20.12
    const [major, minor] = (/(\d+)\.(\d+)/.exec(pkg.engines?.node ?? '') ?? []).slice(1).map(Number);
    check('engines.node asks for at least 20.12 (process.loadEnvFile in scripts/env.ts)', major > 20 || (major === 20 && minor >= 12), pkg.engines);
    // the lockfile (not node_modules) records what CI and the deploy install
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { version?: string }> };
    const locked = (name: string) => lock.packages[`node_modules/${name}`]?.version;
    const parts = (v?: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '') ?? []).slice(1).map(Number);
    const atLeast = (name: string, wantMajor: number, wantMinor: number, minPatch: number) => {
      const [a, b, c] = parts(locked(name));
      return a === wantMajor && b === wantMinor && c >= minPatch;
    };
    check('next is locked at 16.4.5 or a later 16.4 release (the November 2026 security release)', atLeast('next', 16, 4, 5), locked('next'));
    check('zod is locked at 4.6.6 or later in the 4.6 line', atLeast('zod', 4, 6, 6), locked('zod'));
    check('nodemailer is locked at 10.1.4 or later in the 10.1 line', atLeast('nodemailer', 10, 1, 4), locked('nodemailer'));
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    check('the CI workflow audits the production dependencies', ci.includes('npm audit --omit=dev --audit-level=high'), 'no audit step in ci.yml');
  }
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(async () => {
    if (dir) await removeClone(dir);
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
  });
