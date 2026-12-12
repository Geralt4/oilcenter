/*
 * Viva (Smart Checkout) integration test. Runs with NO network access, against a throwaway COPY of the local database:
 *   npm run test:viva
 * Every fetch is replaced by a recording mock with canned replies. Any URL outside the four Viva endpoints the code
 * is meant to call (token, order, transaction, webhook verification key) throws, and is also listed at the end.
 * The request shapes asserted here are the ones src/lib/payments/viva.ts is meant to send, per the Smart Checkout
 * integration guide linked from that file.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cloneDatabase, removeClone } from './test-db';

// Fake credentials, set BEFORE anything imports the payment modules (viva.ts reads VIVA_ENV at import time).
process.env.VIVA_ENV = 'demo';
process.env.VIVA_CLIENT_ID = 'test-client';
process.env.VIVA_CLIENT_SECRET = 'test-secret';
process.env.VIVA_SOURCE_CODE = '1234';
process.env.VIVA_MERCHANT_ID = 'test-merchant';
process.env.VIVA_API_KEY = 'test-key';
delete process.env.COMMERCE_ENABLED;
// keep the mail path offline: no Resend / SMTP, and the outbox goes into the temp dir
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_HOST;
delete process.env.STRIPE_SECRET_KEY;

let dir = '';
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

/**
 * A NEW instance of src/lib/payments/viva.ts, which reads VIVA_ENV / VIVA_TEST_BASE_URL and keeps its token at import time.
 * tsx runs these scripts as CommonJS, where import() with a query string returns the CACHED module, so the instance is
 * loaded around the require cache instead (and the cached one put back, so nothing else picks up the new instance).
 */
async function freshViva(tag: string): Promise<typeof import('../src/lib/payments/viva')> {
  if (typeof require !== 'undefined' && require.cache) {
    const file = require.resolve('../src/lib/payments/viva');
    const cached = require.cache[file];
    delete require.cache[file];
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- a require() is the only way around the CommonJS cache
      return require(file);
    } finally {
      if (cached) require.cache[file] = cached;
      else delete require.cache[file];
    }
  }
  const specifier = `../src/lib/payments/viva.ts?${tag}`; // ESM: the query string alone makes a new instance
  return import(specifier);
}

// ---- network mock -------------------------------------------------------------------------------------------------

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null; signal: AbortSignal | null };
type Kind = 'token' | 'order' | 'transaction' | 'webhook-key';

const ROUTES: [RegExp, Kind][] = [
  [/^https:\/\/(demo-)?accounts\.vivapayments\.com\/connect\/token$/, 'token'],
  [/^https:\/\/(demo-)?api\.vivapayments\.com\/checkout\/v2\/orders$/, 'order'],
  [/^https:\/\/(demo-)?api\.vivapayments\.com\/checkout\/v2\/transactions\/[0-9a-f-]{36}$/i, 'transaction'],
  [/^https:\/\/(demo|www)\.vivapayments\.com\/api\/messages\/config\/token$/, 'webhook-key'],
  // VIVA_TEST_BASE_URL section: the same two endpoints on the test host
  [/^http:\/\/127\.0\.0\.1:9999\/connect\/token$/, 'token'],
  [/^http:\/\/127\.0\.0\.1:9999\/checkout\/v2\/orders$/, 'order'],
];
const calls: Call[] = [];
const unexpected: string[] = [];
const missingSignal: string[] = [];
const seenKinds = new Set<Kind>();
// canned replies; the order reply is RAW TEXT on purpose (the code must not JSON.parse the 16-digit code)
const canned = {
  tokenStatus: 200,
  orderStatus: 200,
  /** statuses answered by the next order calls, before orderStatus applies (used for the 401 retry) */
  orderQueue: [] as number[],
  orderBody: '{"orderCode":9515982136481235}',
  txStatus: 200,
  txBody: '{}',
  /** when true, transaction fetches never resolve unless their AbortSignal fires */
  hangTransaction: false,
  keyStatus: 200,
  keyBody: '{"Key":"verify-key-123"}',
};
const kindOf = (url: string) => ROUTES.find(([re]) => re.test(url))?.[1];
const callsOf = (kind: Kind) => calls.filter((c) => kindOf(c.url) === kind);

function installFetchMock() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? init.body : null;
    const signal = init?.signal ?? null;
    calls.push({ url, method, headers, body, signal });
    const kind = kindOf(url);
    if (!kind) {
      unexpected.push(`${method} ${url}`);
      throw new Error(`test: unexpected network call ${method} ${url}`);
    }
    seenKinds.add(kind);
    if (!(signal instanceof AbortSignal)) missingSignal.push(`${method} ${url}`);
    if (kind === 'token') return new Response(canned.tokenStatus === 200 ? '{"access_token":"tok-test","expires_in":3600}' : 'denied', { status: canned.tokenStatus });
    if (kind === 'order') return new Response(canned.orderBody, { status: canned.orderQueue.shift() ?? canned.orderStatus });
    if (kind === 'transaction') {
      if (canned.hangTransaction) {
        return new Promise<Response>((_, reject) => {
          if (!signal) return;
          const onAbort = () => reject(signal.reason ?? new Error('aborted'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return new Response(canned.txBody, { status: canned.txStatus });
    }
    return new Response(canned.keyStatus === 200 ? canned.keyBody : 'nope', { status: canned.keyStatus });
  }) as typeof fetch;
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const TX_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const CODE_BEYOND_SAFE = '9515982136481235'; // > Number.MAX_SAFE_INTEGER (9007199254740991)

async function main() {
  dir = await cloneDatabase('oc-viva-');
  process.env.DATA_DIR = path.join(dir, 'data');
  installFetchMock();
  // Request headers for clientIp() (next/headers' headers() has no request scope here): a mutable map, so each case
  // can pick its own client address with x-forwarded-for.
  const requestHeaders = new Map<string, string>();
  const fromIp = (ip: string | null) => {
    if (ip) requestHeaders.set('x-forwarded-for', ip);
    else requestHeaders.delete('x-forwarded-for');
  };
  const headersPath = require.resolve('next/headers');
  require.cache[headersPath] = {
    id: headersPath, filename: headersPath, loaded: true,
    exports: { headers: async () => ({ get: (name: string) => requestHeaders.get(name.toLowerCase()) ?? null }) },
  } as unknown as NodeJS.Module;

  const { eq } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db');
  // the local database can be behind the code: bring the throwaway copy up to date first
  const { migrate } = await import('drizzle-orm/libsql/migrator');
  await migrate(db, { migrationsFolder: './drizzle' });
  const { orders, orderEvents } = await import('../src/lib/db/schema');
  const { startCardPayment, cardProvider, siteUrl } = await import('../src/lib/payments');
  const viva = await import('../src/lib/payments/viva');
  const { availablePaymentMethods } = await import('../src/lib/pricing');
  const { DEFAULT_SETTINGS } = await import('../src/lib/settings');
  const webhook = await import('../src/app/api/payments/viva/webhook/route');
  const returnRoute = await import('../src/app/api/payments/viva/return/route');

  const fakeOrder = (over: Partial<{ id: number; number: string; totalCents: number }> = {}) => ({
    id: 1,
    number: 'OC-TEST-1',
    accessToken: 'secret-access-token',
    totalCents: 1234,
    email: 'buyer@example.com',
    firstName: 'Ιωάννης',
    lastName: 'Τεστ',
    phone: '6900000000',
    ...over,
  });

  console.log('1. Token request');
  const first = await startCardPayment(fakeOrder());
  const tokenCalls = callsOf('token');
  check('token request is POST to the demo accounts host', tokenCalls.length === 1 && tokenCalls[0].url === 'https://demo-accounts.vivapayments.com/connect/token' && tokenCalls[0].method === 'POST', tokenCalls);
  check("token request uses Basic auth 'test-client:test-secret'", tokenCalls[0]?.headers.authorization === basic('test-client', 'test-secret'), tokenCalls[0]?.headers);
  check('token body is grant_type=client_credentials', tokenCalls[0]?.body === 'grant_type=client_credentials', tokenCalls[0]?.body);
  calls.length = 0;
  await startCardPayment(fakeOrder({ id: 2, number: 'OC-TEST-2' }));
  check('a second order within the token lifetime reuses the cached token (no new token request)', callsOf('token').length === 0 && callsOf('order').length === 1, calls.map((c) => c.url));

  console.log('2. Create order request');
  calls.length = 0;
  await startCardPayment(fakeOrder({ number: 'OC-TEST-3', totalCents: 1234 }));
  const orderCall = callsOf('order')[0];
  check('order is POST to demo-api /checkout/v2/orders', orderCall?.url === 'https://demo-api.vivapayments.com/checkout/v2/orders' && orderCall?.method === 'POST', orderCall?.url);
  check('order is sent with the cached Bearer token', orderCall?.headers.authorization === 'Bearer tok-test', orderCall?.headers);
  const body = JSON.parse(orderCall?.body ?? '{}');
  check('amount is the order total in integer cents (1234)', body.amount === 1234 && Number.isInteger(body.amount), body.amount);
  check('merchantTrns equals the order number', body.merchantTrns === 'OC-TEST-3', body.merchantTrns);
  check("sourceCode is '1234'", body.sourceCode === '1234', body.sourceCode);
  check('customer email and fullName are sent', body.customer?.email === 'buyer@example.com' && body.customer?.fullName === 'Ιωάννης Τεστ', body.customer);
  check('no currency field is sent', !('currency' in body), Object.keys(body));

  console.log('3. Order code parsing');
  canned.orderBody = `{"orderCode":${CODE_BEYOND_SAFE}}`;
  const parsed = await startCardPayment(fakeOrder({ number: 'OC-TEST-4' }));
  check('ref is the exact 16-digit order code', parsed.ref === CODE_BEYOND_SAFE, parsed.ref);
  check('the code really exceeds MAX_SAFE_INTEGER (a JSON.parse round trip would corrupt it)', String(Number(CODE_BEYOND_SAFE)) !== CODE_BEYOND_SAFE);
  canned.orderBody = '{"orderCode":9515982136481235}';

  console.log('4. Redirect URL');
  check('demo redirect is https://demo.vivapayments.com/web/checkout?ref=<code>&lang=el', first.redirectUrl === `https://demo.vivapayments.com/web/checkout?ref=${first.ref}&lang=el`, first.redirectUrl);
  // viva.ts reads VIVA_ENV at import time, so the live branch is loaded as a separate module instance
  process.env.VIVA_ENV = 'live';
  const liveViva = await freshViva('live=1');
  process.env.VIVA_ENV = 'demo';
  calls.length = 0;
  const liveOrder = await liveViva.vivaCreateOrder({ amountCents: 1234, orderNumber: 'OC-TEST-5', email: 'b@example.com', fullName: 'A B', phone: '6900000000' });
  check('live token request goes to the live accounts host', callsOf('token')[0]?.url === 'https://accounts.vivapayments.com/connect/token', calls.map((c) => c.url));
  check('live order goes to the live api host', callsOf('order')[0]?.url === 'https://api.vivapayments.com/checkout/v2/orders', calls.map((c) => c.url));
  check('live redirect is https://www.vivapayments.com/web/checkout?ref=<code>&lang=el', liveOrder.redirectUrl === `https://www.vivapayments.com/web/checkout?ref=${liveOrder.orderCode}&lang=el`, liveOrder.redirectUrl);

  console.log('5. Transaction check');
  calls.length = 0;
  canned.txBody = `{"statusId":"F","amount":12.34,"orderCode":${CODE_BEYOND_SAFE},"merchantTrns":"OC-TEST-6"}`;
  const paid = await viva.vivaRetrieveTransaction(TX_ID);
  const txCall = callsOf('transaction')[0];
  check('transaction is GET .../checkout/v2/transactions/<uuid> with Bearer', txCall?.method === 'GET' && txCall?.url === `https://demo-api.vivapayments.com/checkout/v2/transactions/${TX_ID}` && txCall?.headers.authorization === 'Bearer tok-test', txCall);
  check("statusId 'F' is paid", paid.paid === true && paid.statusId === 'F', paid);
  check('12.34 EUR becomes 1234 cents', paid.amountCents === 1234, paid.amountCents);
  check('orderCode from the transaction keeps its exact digits', paid.orderCode === CODE_BEYOND_SAFE, paid.orderCode);
  canned.txBody = '{"statusId":"F","amount":19.99}';
  check('19.99 EUR (float 1998.9999...) rounds to 1999 cents', (await viva.vivaRetrieveTransaction(TX_ID)).amountCents === 1999);
  canned.txBody = '{"statusId":"F","amount":0.29}';
  check('0.29 EUR (float 28.999...) rounds to 29 cents', (await viva.vivaRetrieveTransaction(TX_ID)).amountCents === 29);
  canned.txBody = '{"statusId":"A","amount":12.34}';
  check("statusId 'A' is not paid", (await viva.vivaRetrieveTransaction(TX_ID)).paid === false);
  canned.txBody = '{}';
  const before = calls.length;
  const badId = await viva.vivaRetrieveTransaction('not-a-uuid').then(() => 'resolved', (e: Error) => e.message);
  check('a non-UUID transaction id is rejected without any fetch', /Invalid Viva transaction id/.test(badId) && calls.length === before, { badId, calls: calls.length - before });

  console.log('6. Webhook GET (verification key)');
  calls.length = 0;
  const getRes = await webhook.GET();
  check('GET answers 200 with {Key: ...}', getRes.status === 200 && JSON.stringify(await getRes.json()) === '{"Key":"verify-key-123"}');
  const keyCall = callsOf('webhook-key')[0];
  check('key request is GET https://demo.vivapayments.com/api/messages/config/token', keyCall?.method === 'GET' && keyCall?.url === 'https://demo.vivapayments.com/api/messages/config/token', keyCall?.url);
  check("key request uses Basic auth 'test-merchant:test-key'", keyCall?.headers.authorization === basic('test-merchant', 'test-key'), keyCall?.headers);
  canned.keyStatus = 500;
  viva.clearVivaWebhookKeyCache(); // the key found above is kept for ten minutes: forget it to see what a failing lookup answers
  const failedGet = await webhook.GET();
  check('when the key request fails the GET answers 503', failedGet.status === 503, failedGet.status);
  canned.keyStatus = 200;

  console.log('7. Webhook POST');
  const orderA = await addOrder('OC-TEST-VIVA-A', CODE_BEYOND_SAFE, 1999);
  const orderC = await addOrder('OC-TEST-VIVA-C', '9515982136481236', 1999);
  const postJson = (body: string) => webhook.POST(new Request('https://shop.example/api/payments/viva/webhook', { method: 'POST', body }));
  calls.length = 0;
  const ignored = await postJson(JSON.stringify({ EventTypeId: 1797, EventData: { TransactionId: TX_ID, OrderCode: CODE_BEYOND_SAFE } }));
  check('EventTypeId 1797 answers 200 and is ignored', ignored.status === 200 && (await ignored.json()).ignored === true);
  check('EventTypeId 1797 makes no Viva call and changes no order', calls.length === 0 && (await paymentStatusOf(orderA.id)) === 'pending', calls.map((c) => c.url));

  const event = JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: TX_ID, OrderCode: CODE_BEYOND_SAFE }, Created: '2026-10-18T10:00:00Z' });
  canned.txBody = `{"statusId":"F","amount":19.99,"orderCode":${CODE_BEYOND_SAFE},"merchantTrns":"OC-TEST-VIVA-A"}`;
  const first1796 = await postJson(event);
  check('EventTypeId 1796 answers 200', first1796.status === 200, first1796.status);
  const paidRow = (await db.select().from(orders).where(eq(orders.id, orderA.id)))[0];
  check('the matching order becomes paid after the transaction is re-read from Viva', paidRow.paymentStatus === 'paid' && paidRow.paymentProvider === 'viva' && paidRow.paidAt !== null, paidRow);
  check('the webhook re-reads the transaction (GET to the transactions endpoint)', callsOf('transaction').length >= 1);
  const eventsAfterFirst = (await db.select().from(orderEvents).where(eq(orderEvents.orderId, orderA.id))).length;
  const paidAtFirst = paidRow.paidAt?.getTime();
  const second1796 = await postJson(event);
  const afterSecond = (await db.select().from(orders).where(eq(orders.id, orderA.id)))[0];
  const eventsAfterSecond = (await db.select().from(orderEvents).where(eq(orderEvents.orderId, orderA.id))).length;
  check('a second identical POST answers 200 and changes nothing (idempotent)', second1796.status === 200 && afterSecond.paidAt?.getTime() === paidAtFirst && eventsAfterSecond === eventsAfterFirst, { status: second1796.status, eventsAfterFirst, eventsAfterSecond });

  canned.txBody = `{"statusId":"F","amount":9.99,"orderCode":9515982136481236,"merchantTrns":"OC-TEST-VIVA-C"}`;
  await postJson(JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: TX_ID, OrderCode: '9515982136481236' } }));
  check('a wrong amount leaves the order unpaid', (await paymentStatusOf(orderC.id)) !== 'paid');

  console.log('9. Attempts, failures, currency, late payments, rate limit, allow-list, return route');
  const { recordPaymentAttempt } = await import('../src/lib/payments/attempts');
  const { cancelOrder } = await import('../src/lib/orders');
  const { paymentAttempts } = await import('../src/lib/db/schema');
  const TX_A = '3fa85f64-5717-4562-b3fc-2c963f66a0a1';
  const eventsOf = (id: number) => db.select().from(orderEvents).where(eq(orderEvents.orderId, id));
  const orderRow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
  const attemptOf = async (ref: string) => (await db.select().from(paymentAttempts).where(eq(paymentAttempts.ref, ref)))[0];
  const newAttempt = (orderId: number, ref: string) => recordPaymentAttempt(orderId, { provider: 'viva', ref });
  const hook = (eventType: number, txId: string, orderCode: string) =>
    postJson(JSON.stringify({ EventTypeId: eventType, EventData: { TransactionId: txId, OrderCode: orderCode } }));
  const txJson = (o: { status?: string; amount: number; orderCode: string; merchantTrns?: string; extra?: string }) =>
    `{"statusId":"${o.status ?? 'F'}","amount":${o.amount},"orderCode":${o.orderCode}${o.merchantTrns ? `,"merchantTrns":"${o.merchantTrns}"` : ''}${o.extra ?? ''}}`;
  const failedEvents = async (id: number) => (await eventsOf(id)).filter((e) => e.message.includes('απέτυχε')).length;
  const ret = (qs: string) => returnRoute.GET(new Request(`https://shop.example/api/payments/viva/return?${qs}`));

  console.log('A. Older attempt settles the order');
  fromIp('198.51.100.1');
  const R1 = '9515982136481301';
  const R2 = '9515982136481302';
  const oA2 = await addOrder('OC-TEST-VIVA-A2', R1, 1999);
  await newAttempt(oA2.id, R1);
  await newAttempt(oA2.id, R2);
  canned.txBody = txJson({ amount: 19.99, orderCode: R1, merchantTrns: 'OC-TEST-VIVA-A2' });
  const resA = await hook(1796, TX_A, R1);
  const rowA2 = await orderRow(oA2.id);
  check('A: 1796 for the older attempt answers 200', resA.status === 200, resA.status);
  check('A: the older attempt settles the order (paid, transaction id kept)', rowA2.paymentStatus === 'paid' && rowA2.paymentTransactionId === TX_A, rowA2);
  check("A: the older attempt is marked 'paid'", (await attemptOf(R1))?.status === 'paid', await attemptOf(R1));

  console.log('B. Order found through merchantTrns when no attempt row exists');
  fromIp('198.51.100.2');
  const R3 = '9515982136481402';
  const oB = await addOrder('OC-TEST-VIVA-B', '9515982136481499', 1999);
  canned.txBody = txJson({ amount: 19.99, orderCode: R3, merchantTrns: 'OC-TEST-VIVA-B' });
  const resB = await hook(1796, TX_A, R3);
  check('B: 1796 answers 200', resB.status === 200, resB.status);
  check('B: the card order is found by merchantTrns and settled', (await orderRow(oB.id)).paymentStatus === 'paid');

  console.log('C. Paid transaction matching no order');
  fromIp('198.51.100.3');
  const countsBefore = {
    orders: (await db.select().from(orders)).length,
    events: (await db.select().from(orderEvents)).length,
    attempts: (await db.select().from(paymentAttempts)).length,
  };
  canned.txBody = txJson({ amount: 19.99, orderCode: '9515982136481503', merchantTrns: 'OC-NOPE-999' });
  const resC = await hook(1796, TX_A, '9515982136481503');
  const countsAfter = {
    orders: (await db.select().from(orders)).length,
    events: (await db.select().from(orderEvents)).length,
    attempts: (await db.select().from(paymentAttempts)).length,
  };
  check('C: answers 200', resC.status === 200, resC.status);
  check('C: nothing is changed', JSON.stringify(countsBefore) === JSON.stringify(countsAfter), { countsBefore, countsAfter });

  console.log('D. Failed transactions (1798)');
  fromIp('198.51.100.4');
  const R4 = '9515982136481601';
  const oD = await addOrder('OC-TEST-VIVA-D', R4, 1999);
  await newAttempt(oD.id, R4);
  canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: R4, merchantTrns: 'OC-TEST-VIVA-D' });
  const dBefore = await orderRow(oD.id);
  const d1 = await hook(1798, TX_A, R4);
  check('D: 1798 with a non-F transaction answers 200', d1.status === 200, d1.status);
  check("D: exactly one 'απέτυχε' order event", (await failedEvents(oD.id)) === 1, await failedEvents(oD.id));
  check("D: attempt is 'failed'", (await attemptOf(R4))?.status === 'failed', await attemptOf(R4));
  const dAfter = await orderRow(oD.id);
  check('D: order status and payment status unchanged by the failure', dAfter.status === dBefore.status && dAfter.paymentStatus === dBefore.paymentStatus, { dBefore, dAfter });
  await hook(1798, TX_A, R4);
  check('D: a repeat 1798 adds no second event', (await failedEvents(oD.id)) === 1, await failedEvents(oD.id));
  canned.txBody = txJson({ amount: 19.99, orderCode: R4, merchantTrns: 'OC-TEST-VIVA-D' });
  await hook(1796, TX_A, R4);
  check("D: a later 1796 'F' still settles the order", (await orderRow(oD.id)).paymentStatus === 'paid');
  canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: R4, merchantTrns: 'OC-TEST-VIVA-D' });
  const eventsBeforeLate1798 = (await eventsOf(oD.id)).length;
  await hook(1798, TX_A, R4);
  check('D: a 1798 for an already paid order adds nothing', (await failedEvents(oD.id)) === 1 && (await eventsOf(oD.id)).length === eventsBeforeLate1798 && (await orderRow(oD.id)).paymentStatus === 'paid');

  console.log('E. Amount and currency mismatches through the webhook');
  fromIp('198.51.100.5');
  const R5 = '9515982136481701';
  const oE = await addOrder('OC-TEST-VIVA-E', R5, 1999);
  await newAttempt(oE.id, R5);
  canned.txBody = txJson({ amount: 9.99, orderCode: R5, merchantTrns: 'OC-TEST-VIVA-E' });
  const resE = await hook(1796, TX_A, R5);
  check('E: amount mismatch answers 200', resE.status === 200, resE.status);
  check('E: amount mismatch leaves the order unpaid', (await orderRow(oE.id)).paymentStatus !== 'paid');
  check("E: amount mismatch marks the attempt 'mismatch'", (await attemptOf(R5))?.status === 'mismatch', await attemptOf(R5));
  const currencyCases: [string, string, boolean][] = [
    ['currencyCode 826 (GBP)', ',"currencyCode":826', false],
    ['currencyCode 978 (EUR)', ',"currencyCode":978', true],
    ['no currency field', '', true],
  ];
  for (const [i, [label, extra, expectPaid]] of currencyCases.entries()) {
    fromIp(`198.51.100.${30 + i}`);
    const ref = `951598213648171${i + 1}`;
    const number = `OC-TEST-VIVA-CUR${i + 1}`;
    const o = await addOrder(number, ref, 1999);
    await newAttempt(o.id, ref);
    canned.txBody = txJson({ amount: 19.99, orderCode: ref, merchantTrns: number, extra });
    await hook(1796, TX_A, ref);
    const row = await orderRow(o.id);
    check(`E: ${label} -> ${expectPaid ? 'settles' : 'order stays unpaid'}`, (row.paymentStatus === 'paid') === expectPaid, row.paymentStatus);
    if (!expectPaid) {
      const flagged = (await eventsOf(o.id)).some((e) => e.message.includes('νόμισμα'));
      check(`E: ${label} is flagged to the owner as a currency problem`, flagged);
    }
  }

  console.log('F. Late payment on a cancelled order');
  fromIp('198.51.100.8');
  const R9 = '9515982136481801';
  const oF = await addOrder('OC-TEST-VIVA-F', R9, 1999);
  await newAttempt(oF.id, R9);
  check('F: cancelOrder cancels the order', (await cancelOrder(oF.id, 'test', 'late payment test')) === true);
  canned.txBody = txJson({ amount: 19.99, orderCode: R9, merchantTrns: 'OC-TEST-VIVA-F' });
  await hook(1796, TX_A, R9);
  const rowF = await orderRow(oF.id);
  check("F: late payment is recorded as paid, status stays 'cancelled'", rowF.paymentStatus === 'paid' && rowF.status === 'cancelled', rowF);

  console.log('G. Rate limit');
  fromIp('203.0.113.50');
  canned.txBody = txJson({ amount: 19.99, orderCode: CODE_BEYOND_SAFE, merchantTrns: 'OC-TEST-VIVA-A' });
  let firstSixty = true;
  for (let i = 0; i < 60; i++) {
    const r = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
    if (r.status !== 200) firstSixty = false;
  }
  check('G: the first 60 well-formed events answer 200', firstSixty);
  const txBeforeLimited = callsOf('transaction').length;
  const limited = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
  check('G: the 61st event answers 429', limited.status === 429, limited.status);
  check('G: the 61st carries a Retry-After header', Number(limited.headers.get('Retry-After')) >= 1, limited.headers.get('Retry-After'));
  check('G: the 61st makes no Viva transaction call', callsOf('transaction').length === txBeforeLimited, callsOf('transaction').length - txBeforeLimited);

  console.log('H. Webhook IP allow-list');
  process.env.VIVA_WEBHOOK_IPS = '10.0.0.1,10.0.0.2';
  fromIp('10.0.0.9');
  const txBeforeRefused = callsOf('transaction').length;
  const refused = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
  check('H: an IP off the allow-list answers 403', refused.status === 403, refused.status);
  check('H: the refused IP makes no Viva call', callsOf('transaction').length === txBeforeRefused);
  fromIp('10.0.0.1');
  const allowed = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
  check('H: an allow-listed IP is processed (200 and a Viva call)', allowed.status === 200 && callsOf('transaction').length === txBeforeRefused + 1, allowed.status);
  delete process.env.VIVA_WEBHOOK_IPS;
  fromIp('10.0.0.9');
  const open = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
  check('H: with the allow-list unset any IP is accepted again', open.status === 200, open.status);

  console.log('I. Return route');
  fromIp('198.51.100.20');
  const RO = '9515982136482001';
  const RN = '9515982136482002';
  const oI = await addOrder('OC-TEST-VIVA-I', RN, 1999);
  await newAttempt(oI.id, RO);
  await newAttempt(oI.id, RN);
  canned.txBody = txJson({ amount: 19.99, orderCode: RO, merchantTrns: 'OC-TEST-VIVA-I' });
  const rI = await ret(`t=${TX_A}&s=${RO}`);
  const locI = rI.headers.get('location') ?? '';
  check('I: paid older attempt redirects (302/307)', rI.status === 302 || rI.status === 307, rI.status);
  check('I: ... to the order page with the secret link and payment=success', locI === `${siteUrl()}/order/OC-TEST-VIVA-I?t=at-OC-TEST-VIVA-I&payment=success`, locI);

  fromIp('198.51.100.21');
  const RM = '9515982136482101';
  await addOrder('OC-TEST-VIVA-I2', RM, 1999);
  const oI2 = (await db.select().from(orders).where(eq(orders.number, 'OC-TEST-VIVA-I2')))[0];
  await newAttempt(oI2.id, RM);
  canned.txBody = txJson({ amount: 9.99, orderCode: RM, merchantTrns: 'OC-TEST-VIVA-I2' });
  const rI2 = await ret(`t=${TX_A}&s=${RM}`);
  const locI2 = rI2.headers.get('location') ?? '';
  check('I: amount mismatch redirects to /order-status?payment=review', locI2 === `${siteUrl()}/order-status?payment=review`, locI2);
  check('I: ... with no secret link in the Location header', !locI2.includes('at-OC-TEST-VIVA-I2'), locI2);

  fromIp('198.51.100.22');
  const txBeforeFailed = callsOf('transaction').length;
  const rFailed = await ret(`t=${TX_A}&s=${RM}&failed=1`);
  const locFailed = rFailed.headers.get('location') ?? '';
  check('I: ?failed=1 redirects to /order-status?payment=failed', locFailed === `${siteUrl()}/order-status?payment=failed`, locFailed);
  check('I: ?failed=1 makes no Viva call', callsOf('transaction').length === txBeforeFailed);

  console.log('K. Double charge');
  fromIp('198.51.100.40');
  const RK1 = '9515982136483001'; // older checkout
  const RK2 = '9515982136483002'; // newer checkout, the one that is paid first
  const TX_K1 = '3fa85f64-5717-4562-b3fc-2c963f66a0b1';
  const TX_K2 = '3fa85f64-5717-4562-b3fc-2c963f66a0b2';
  const oK = await addOrder('OC-TEST-VIVA-K', RK2, 1999);
  await newAttempt(oK.id, RK1);
  await newAttempt(oK.id, RK2);
  canned.txBody = txJson({ amount: 19.99, orderCode: RK2, merchantTrns: 'OC-TEST-VIVA-K' });
  await hook(1796, TX_K2, RK2);
  check('K: the newer checkout settles the order with its transaction id', (await orderRow(oK.id)).paymentTransactionId === TX_K2, (await orderRow(oK.id)).paymentTransactionId);
  const dupK = async () => (await eventsOf(oK.id)).filter((e) => e.message.includes('δεύτερη πληρωμή')).length;
  canned.txBody = txJson({ amount: 19.99, orderCode: RK1, merchantTrns: 'OC-TEST-VIVA-K' });
  const resK1 = await hook(1796, TX_K1, RK1);
  check('K: 1796 for the older checkout answers 200', resK1.status === 200, resK1.status);
  const rowK = await orderRow(oK.id);
  check('K: the order stays paid with its original transaction id', rowK.paymentStatus === 'paid' && rowK.paymentTransactionId === TX_K2, rowK.paymentTransactionId);
  check("K: exactly one 'δεύτερη πληρωμή' event", (await dupK()) === 1, await dupK());
  check("K: the older attempt is 'paid'", (await attemptOf(RK1))?.status === 'paid', await attemptOf(RK1));
  const eventsK = (await eventsOf(oK.id)).length;
  await hook(1796, TX_K1, RK1);
  check('K: the same webhook again adds no event', (await eventsOf(oK.id)).length === eventsK && (await dupK()) === 1, { eventsK, after: (await eventsOf(oK.id)).length });
  const retK1 = await ret(`t=${TX_K1}&s=${RK1}`);
  const locK1 = retK1.headers.get('location') ?? '';
  check('K: the return route for the older checkout redirects to /order-status?payment=review', locK1 === `${siteUrl()}/order-status?payment=review`, locK1);
  check('K: ... with no secret link in the Location header', !locK1.includes('at-OC-TEST-VIVA-K'), locK1);

  console.log('L. Same payment twice');
  fromIp('198.51.100.41');
  const RL = '9515982136483101';
  const TX_L = '3fa85f64-5717-4562-b3fc-2c963f66a0b3';
  const oL = await addOrder('OC-TEST-VIVA-L', RL, 1999);
  await newAttempt(oL.id, RL);
  canned.txBody = txJson({ amount: 19.99, orderCode: RL, merchantTrns: 'OC-TEST-VIVA-L' });
  await hook(1796, TX_L, RL);
  const retL = await ret(`t=${TX_L}&s=${RL}`);
  check('L: the return route for the same transaction answers a redirect', retL.status === 302 || retL.status === 307, retL.status);
  check("L: no 'δεύτερη πληρωμή' event for the same payment", !(await eventsOf(oL.id)).some((e) => e.message.includes('δεύτερη πληρωμή')));
  check('L: the order is paid once', (await orderRow(oL.id)).paymentTransactionId === TX_L);

  console.log('M. Repeated amount mismatch');
  fromIp('198.51.100.42');
  const RM3 = '9515982136483201';
  const TX_M = '3fa85f64-5717-4562-b3fc-2c963f66a0b4';
  const oM = await addOrder('OC-TEST-VIVA-M', RM3, 1999);
  await newAttempt(oM.id, RM3);
  canned.txBody = txJson({ amount: 9.99, orderCode: RM3, merchantTrns: 'OC-TEST-VIVA-M' });
  await hook(1796, TX_M, RM3);
  await hook(1796, TX_M, RM3);
  const warnM = (await eventsOf(oM.id)).filter((e) => e.message.includes('ΠΡΟΣΟΧΗ')).length;
  check('M: the same mismatched webhook twice leaves one ΠΡΟΣΟΧΗ event', warnM === 1, warnM);
  check('M: the order stays unpaid', (await orderRow(oM.id)).paymentStatus !== 'paid');

  console.log('N. Paid payment matching no order');
  const { unmatchedPayments } = await import('../src/lib/db/schema');
  const outboxDir = path.join(dir, 'data', 'outbox');
  const UNMATCHED_SUBJECT = 'Χρειάζεται έλεγχος: πληρωμή χωρίς παραγγελία';
  const unmatchedMails = () => {
    try {
      return readdirSync(outboxDir).filter((f) => readFileSync(path.join(outboxDir, f), 'utf8').includes(`subject: ${UNMATCHED_SUBJECT}`));
    } catch {
      return [] as string[];
    }
  };
  const unmatchedRows = (orderCode: string) => db.select().from(unmatchedPayments).where(eq(unmatchedPayments.orderCode, orderCode));
  // the shop needs a recipient for the mail to be written to the outbox (no shop e-mail in the copy is guaranteed)
  process.env.ORDERS_NOTIFY_EMAIL = 'shop@example.com';
  const CODE_U = '9515982136485001';
  const TX_U = '3fa85f64-5717-4562-b3fc-2c963f66a0d1';
  const mailsBeforeU = unmatchedMails().length;
  fromIp('198.51.100.60');
  canned.txBody = txJson({ amount: 45.67, orderCode: CODE_U, merchantTrns: 'OC-NOPE-UNM-1' });
  const u1 = await hook(1796, TX_U, CODE_U);
  check('N: a paid transaction for no order answers 200', u1.status === 200, u1.status);
  const rowsU1 = await unmatchedRows(CODE_U);
  check('N: exactly one unmatched_payments row with the amount in cents, order code and transaction id', rowsU1.length === 1 && rowsU1[0].amountCents === 4567 && rowsU1[0].orderCode === CODE_U && rowsU1[0].transactionId === TX_U, rowsU1);
  check('N: exactly one new outbox mail with the unmatched subject', unmatchedMails().length - mailsBeforeU === 1, unmatchedMails().length - mailsBeforeU);
  const mailsAfterU1 = unmatchedMails().length;
  const u2 = await hook(1796, TX_U, CODE_U);
  check('N: the same webhook again answers 200', u2.status === 200, u2.status);
  check('N: still one row', (await unmatchedRows(CODE_U)).length === 1, (await unmatchedRows(CODE_U)).length);
  check('N: and no new mail', unmatchedMails().length === mailsAfterU1, unmatchedMails().length - mailsAfterU1);
  fromIp('198.51.100.61');
  const uRet = await ret(`t=${TX_U}&s=${CODE_U}`);
  const locU = uRet.headers.get('location') ?? '';
  check('N: the return route for the same transaction redirects to /order-status?payment=review', locU === `${siteUrl()}/order-status?payment=review`, locU);
  check('N: …still one row', (await unmatchedRows(CODE_U)).length === 1, (await unmatchedRows(CODE_U)).length);
  check('N: …and still no new mail', unmatchedMails().length === mailsAfterU1, unmatchedMails().length - mailsAfterU1);

  console.log('N2. Failed transaction matching no order');
  const CODE_F = '9515982136485002';
  const TX_F = '3fa85f64-5717-4562-b3fc-2c963f66a0d2';
  const mailsBeforeF = unmatchedMails().length;
  fromIp('198.51.100.62');
  canned.txBody = txJson({ status: 'X', amount: 12.5, orderCode: CODE_F, merchantTrns: 'OC-NOPE-UNM-2' });
  const f1 = await hook(1798, TX_F, CODE_F);
  check('N2: a failed transaction for no order answers 200', f1.status === 200, f1.status);
  check('N2: it writes no unmatched_payments row', (await unmatchedRows(CODE_F)).length === 0, (await unmatchedRows(CODE_F)).length);
  check('N2: and sends no mail', unmatchedMails().length === mailsBeforeF, unmatchedMails().length - mailsBeforeF);
  delete process.env.ORDERS_NOTIFY_EMAIL;

  console.log('Q. Late payment and refund through the return route');
  {
    const TX_Q1 = '3fa85f64-5717-4562-b3fc-2c963f66a0c1';
    const TX_Q2 = '3fa85f64-5717-4562-b3fc-2c963f66a0c2';
    const RQ1 = '9515982136486001';
    const RQ3 = '9515982136486003';
    // mails the shop wrote for one order's confirmation
    const confirmationsFor = (number: string) =>
      readdirSync(outboxDir).filter((f) => {
        const text = readFileSync(path.join(outboxDir, f), 'utf8');
        const firstLine = text.split('\n', 1)[0] ?? '';
        return firstLine.includes('subject: Η παραγγελία σας') && firstLine.includes(number);
      });

    fromIp('198.51.100.70');
    const oQ1 = await addOrder('OC-TEST-VIVA-Q1', RQ1, 1999);
    await newAttempt(oQ1.id, RQ1);
    await cancelOrder(oQ1.id, 'test', 'late payment test');
    canned.txBody = txJson({ amount: 19.99, orderCode: RQ1, merchantTrns: 'OC-TEST-VIVA-Q1' });
    await hook(1796, TX_Q1, RQ1);
    const q1Row = await orderRow(oQ1.id);
    check("Q: the webhook records the late payment (paid, order still cancelled)", q1Row.paymentStatus === 'paid' && q1Row.status === 'cancelled', q1Row);
    const q1Events = (await eventsOf(oQ1.id)).length;
    fromIp('198.51.100.71');
    const retQ1 = await ret(`t=${TX_Q1}&s=${RQ1}`);
    const locQ1 = retQ1.headers.get('location') ?? '';
    check('Q: the return route after the webhook redirects to /order-status?payment=review', locQ1 === `${siteUrl()}/order-status?payment=review`, locQ1);
    const locQ1Url = new URL(locQ1);
    check('Q: ...with no t= and no payment=success', !locQ1Url.searchParams.has('t') && locQ1Url.searchParams.get('payment') !== 'success', locQ1);
    const q1After = await orderRow(oQ1.id);
    check('Q: the second delivery adds no event and changes no status', (await eventsOf(oQ1.id)).length === q1Events && q1After.paymentStatus === 'paid' && q1After.status === 'cancelled', { q1Events, after: (await eventsOf(oQ1.id)).length });

    fromIp('198.51.100.72');
    const oQ2 = await addOrder('OC-TEST-VIVA-Q2', RQ3, 1999);
    await newAttempt(oQ2.id, RQ3);
    canned.txBody = txJson({ amount: 19.99, orderCode: RQ3, merchantTrns: 'OC-TEST-VIVA-Q2' });
    await hook(1796, TX_Q2, RQ3);
    await db.update(orders).set({ paymentStatus: 'refunded' }).where(eq(orders.id, oQ2.id));
    const confBefore = confirmationsFor('OC-TEST-VIVA-Q2').length;
    check('Q: the webhook sent one confirmation mail', confBefore === 1, confBefore);
    fromIp('198.51.100.73');
    const retQ2 = await ret(`t=${TX_Q2}&s=${RQ3}`);
    check('Q: the return route for the refunded payment answers a redirect', retQ2.status === 302 || retQ2.status === 307, retQ2.status);
    check('Q: the replayed return sends no new confirmation mail', confirmationsFor('OC-TEST-VIVA-Q2').length === confBefore, confirmationsFor('OC-TEST-VIVA-Q2').length);
    check("Q: the order is still 'refunded'", (await orderRow(oQ2.id)).paymentStatus === 'refunded', (await orderRow(oQ2.id)).paymentStatus);
  }

  console.log('O. VIVA_TEST_BASE_URL is honoured only outside live');
  const TB = 'http://127.0.0.1:9999/';
  const savedEnvO = { env: process.env.VIVA_ENV, base: process.env.VIVA_TEST_BASE_URL };
  process.env.VIVA_ENV = 'demo';
  process.env.VIVA_TEST_BASE_URL = TB;
  // read at import time: a fresh module instance per environment (non-literal specifiers, as for the live case above)
  const demoTb = await freshViva('tb=demo');
  calls.length = 0;
  canned.orderBody = '{"orderCode":9515982136485101}';
  const demoTbOrder = await demoTb.vivaCreateOrder({ amountCents: 1234, orderNumber: 'OC-TEST-TB1', email: 'b@example.com', fullName: 'A B', phone: '6900000000' });
  check('demo + test base: the token request goes to the test host', calls.find((c) => c.url.endsWith('/connect/token'))?.url === 'http://127.0.0.1:9999/connect/token', calls.map((c) => c.url));
  check('demo + test base: the order goes to the test host', calls.find((c) => c.url.endsWith('/checkout/v2/orders'))?.url === 'http://127.0.0.1:9999/checkout/v2/orders', calls.map((c) => c.url));
  check('demo + test base: the redirect is built on the test host', demoTbOrder.redirectUrl === `http://127.0.0.1:9999/web/checkout?ref=${demoTbOrder.orderCode}&lang=el`, demoTbOrder.redirectUrl);

  process.env.VIVA_ENV = 'live';
  const liveTb = await freshViva('tb=live');
  process.env.VIVA_ENV = savedEnvO.env;
  calls.length = 0;
  canned.orderBody = '{"orderCode":9515982136485102}';
  await liveTb.vivaCreateOrder({ amountCents: 1234, orderNumber: 'OC-TEST-TB2', email: 'b@example.com', fullName: 'A B', phone: '6900000000' });
  check('live + test base: the token request still goes to the live accounts host', calls.find((c) => c.url.endsWith('/connect/token'))?.url === 'https://accounts.vivapayments.com/connect/token', calls.map((c) => c.url));
  check('live + test base: the order still goes to the live api host', calls.find((c) => c.url.endsWith('/checkout/v2/orders'))?.url === 'https://api.vivapayments.com/checkout/v2/orders', calls.map((c) => c.url));
  canned.orderBody = '{"orderCode":9515982136481235}';
  if (savedEnvO.base === undefined) delete process.env.VIVA_TEST_BASE_URL;
  else process.env.VIVA_TEST_BASE_URL = savedEnvO.base;
  check('the environment is restored', process.env.VIVA_ENV === 'demo' && process.env.VIVA_TEST_BASE_URL === savedEnvO.base);

  console.log('P. Production check refuses the test switch on live');
  const { checkProductionConfig, checkProductionWarnings } = await import('../src/lib/startup-check');
  const savedEnvP = { env: process.env.VIVA_ENV, base: process.env.VIVA_TEST_BASE_URL };
  const testSwitchProblems = (problems: string[]) => problems.filter((p) => p.includes('VIVA_TEST_BASE_URL'));
  process.env.VIVA_TEST_BASE_URL = TB;
  process.env.VIVA_ENV = 'live';
  const liveProblems = checkProductionConfig();
  check('live + VIVA_TEST_BASE_URL: a problem names the variable', testSwitchProblems(liveProblems).length === 1, liveProblems);
  process.env.VIVA_ENV = 'demo';
  const demoProblems = checkProductionConfig();
  check('demo + VIVA_TEST_BASE_URL: no such problem', testSwitchProblems(demoProblems).length === 0, demoProblems);
  process.env.VIVA_ENV = savedEnvP.env ?? 'demo';
  if (savedEnvP.base === undefined) delete process.env.VIVA_TEST_BASE_URL;
  else process.env.VIVA_TEST_BASE_URL = savedEnvP.base;

  // Helpers for the cases below: every outbox file's first line (`<!-- to: … | subject: … -->`).
  const outboxLines = () => {
    try {
      return readdirSync(outboxDir).map((f) => readFileSync(path.join(outboxDir, f), 'utf8').split('\n', 1)[0] ?? '');
    } catch {
      return [] as string[];
    }
  };

  console.log('A. Webhook bodies that are not an event object');
  fromIp('198.51.100.90');
  const CODE_A = '9515982136488001';
  const callsBeforeA = calls.length;
  const nullBody = await postJson('null');
  const numberBody = await postJson('123');
  const arrayBody = await postJson('[]');
  check('A: JSON null, a number and an array each answer 400', nullBody.status === 400 && numberBody.status === 400 && arrayBody.status === 400, [nullBody.status, numberBody.status, arrayBody.status]);
  const arrayId = await postJson(JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: [TX_ID], OrderCode: CODE_A } }));
  const numberId = await postJson(JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: 123, OrderCode: CODE_A } }));
  check('A: a TransactionId that is an array or a number answers 400', arrayId.status === 400 && numberId.status === 400, [arrayId.status, numberId.status]);
  check('A: none of them makes a Viva call', calls.length === callsBeforeA, calls.map((c) => c.url));

  console.log('B. A finished payment whose read-back is not paid');
  fromIp('198.51.100.91');
  const RB = '9515982136488101';
  const TX_B = '3fa85f64-5717-4562-b3fc-2c963f66a0e1';
  const oBB = await addOrder('OC-TEST-VIVA-B2', RB, 1999);
  await newAttempt(oBB.id, RB);
  const finishedEvent = JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: TX_B, OrderCode: RB, StatusId: 'F' } });
  canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RB, merchantTrns: 'OC-TEST-VIVA-B2' });
  const resBB = await postJson(finishedEvent);
  check("B: StatusId 'F' with a read-back that is not paid answers 500 (Viva retries)", resBB.status === 500, resBB.status);
  check('B: ... and the order is not changed', (await orderRow(oBB.id)).paymentStatus !== 'paid', (await orderRow(oBB.id)).paymentStatus);
  canned.txBody = txJson({ amount: 19.99, orderCode: RB, merchantTrns: 'OC-TEST-VIVA-B2' });
  const resBB2 = await postJson(finishedEvent);
  check('B: the same payload with a paid read-back settles the order', resBB2.status === 200 && (await orderRow(oBB.id)).paymentStatus === 'paid', resBB2.status);

  console.log('C. Payments from another payment source of the same Viva account');
  fromIp('198.51.100.92');
  const RC = '9515982136488201';
  const RC_NONE = '9515982136488203';
  const TX_C = '3fa85f64-5717-4562-b3fc-2c963f66a0e2';
  const oC = await addOrder('OC-TEST-VIVA-C2', RC, 1999);
  await newAttempt(oC.id, RC);
  const linesBeforeC = outboxLines().length;
  canned.txBody = txJson({ amount: 19.99, orderCode: RC, merchantTrns: 'OC-TEST-VIVA-C2', extra: ',"sourceCode":"9999"' });
  const resC9 = await hook(1796, TX_C, RC);
  const resC9Body = (await resC9.json()) as { ignored?: boolean };
  check('C: a payment from source 9999 answers 200 {ignored:true}', resC9.status === 200 && resC9Body.ignored === true, { status: resC9.status, body: resC9Body });
  check('C: ... and the order stays unpaid', (await orderRow(oC.id)).paymentStatus !== 'paid', (await orderRow(oC.id)).paymentStatus);
  canned.txBody = txJson({ amount: 19.99, orderCode: RC_NONE, merchantTrns: 'OC-NOPE-C2', extra: ',"sourceCode":"9999"' });
  await hook(1796, TX_C, RC_NONE);
  check('C: ... and a foreign payment for a code with no order leaves no unmatched_payments row', (await unmatchedRows(RC_NONE)).length === 0, (await unmatchedRows(RC_NONE)).length);
  check('C: ... and sends no mail', outboxLines().length === linesBeforeC, outboxLines().length - linesBeforeC);
  canned.txBody = txJson({ amount: 19.99, orderCode: RC, merchantTrns: 'OC-TEST-VIVA-C2', extra: ',"sourceCode":"1234"' });
  const resC1234 = await hook(1796, TX_C, RC);
  check("C: sourceCode '1234' is processed: the order is paid", resC1234.status === 200 && (await orderRow(oC.id)).paymentStatus === 'paid', resC1234.status);
  const RC2 = '9515982136488204';
  const oC2 = await addOrder('OC-TEST-VIVA-C3', RC2, 1999);
  await newAttempt(oC2.id, RC2);
  canned.txBody = txJson({ amount: 19.99, orderCode: RC2, merchantTrns: 'OC-TEST-VIVA-C3' });
  await hook(1796, TX_C, RC2);
  check('C: no sourceCode in the answer is processed as ours: the order is paid', (await orderRow(oC2.id)).paymentStatus === 'paid');

  // the buyer's return carries the same rule as the webhook
  const RC3 = '9515982136488205';
  const TX_C3 = '3fa85f64-5717-4562-b3fc-2c963f66a0e3';
  const oC3 = await addOrder('OC-TEST-VIVA-C4', RC3, 1999);
  await newAttempt(oC3.id, RC3);
  const linesBeforeRet = outboxLines().length;
  canned.txBody = txJson({ amount: 19.99, orderCode: RC3, merchantTrns: 'OC-TEST-VIVA-C4', extra: ',"sourceCode":"9999"' });
  const retC9 = await ret(`t=${TX_C3}&s=${RC3}`);
  check('C: the RETURN of a payment from source 9999 goes to the failed page', retC9.headers.get('location')?.endsWith('/order-status?payment=failed') === true, retC9.headers.get('location'));
  check('C: ... the order stays unpaid', (await orderRow(oC3.id)).paymentStatus !== 'paid', (await orderRow(oC3.id)).paymentStatus);
  const RC3_NONE = '9515982136488206';
  canned.txBody = txJson({ amount: 19.99, orderCode: RC3_NONE, merchantTrns: 'OC-NOPE-C4', extra: ',"sourceCode":"9999"' });
  await ret(`t=${TX_C3}&s=${RC3_NONE}`);
  check('C: ... a foreign payment for a code with no order leaves no unmatched_payments row and no mail', (await unmatchedRows(RC3_NONE)).length === 0 && outboxLines().length === linesBeforeRet, [(await unmatchedRows(RC3_NONE)).length, outboxLines().length - linesBeforeRet]);
  canned.txBody = txJson({ amount: 19.99, orderCode: RC3, merchantTrns: 'OC-TEST-VIVA-C4', extra: ',"sourceCode":"1234"' });
  const retC1234 = await ret(`t=${TX_C3}&s=${RC3}`);
  check("C: the RETURN of a source '1234' payment settles the order", retC1234.headers.get('location')?.includes('payment=success') === true && (await orderRow(oC3.id)).paymentStatus === 'paid', retC1234.headers.get('location'));

  console.log('D. Webhook verification key shapes');
  const savedKeyBody = canned.keyBody;
  canned.keyBody = '{"key":"abc"}';
  viva.clearVivaWebhookKeyCache();
  const keyLower = await webhook.GET();
  check('D: {"key":"abc"} is answered as {"Key":"abc"}', keyLower.status === 200 && JSON.stringify(await keyLower.json()) === '{"Key":"abc"}');
  canned.keyBody = '{"Key":"abc"}';
  viva.clearVivaWebhookKeyCache();
  const keyUpper = await webhook.GET();
  check('D: {"Key":"abc"} is answered as {"Key":"abc"}', keyUpper.status === 200 && JSON.stringify(await keyUpper.json()) === '{"Key":"abc"}');
  canned.keyBody = '{}';
  viva.clearVivaWebhookKeyCache();
  const keyEmpty = await webhook.GET();
  check('D: a reply with no key answers 503', keyEmpty.status === 503, keyEmpty.status);
  canned.keyBody = savedKeyBody;
  viva.clearVivaWebhookKeyCache();

  console.log('R9. Webhook verification GET: limited per address, key kept for ten minutes');
  {
    const { rateLimits } = await import('../src/lib/db/schema');
    await db.delete(rateLimits);
    viva.clearVivaWebhookKeyCache();
    calls.length = 0;
    const first = await webhook.GET();
    const second = await webhook.GET();
    check('R9: two verification requests in a row both answer the key', first.status === 200 && second.status === 200 && JSON.stringify(await second.json()) === '{"Key":"verify-key-123"}');
    check('R9: …and make ONE call to Viva (the key is kept)', callsOf('webhook-key').length === 1, callsOf('webhook-key').length);
    let lastOk = 2;
    let refused: Response | null = null;
    for (let i = 3; i <= 12 && !refused; i++) {
      const res = await webhook.GET();
      if (res.status === 429) refused = res; else lastOk = i;
    }
    check('R9: the 11th request within a minute is refused with 429', lastOk === 10 && refused?.status === 429, { lastOk, refused: refused?.status });
    check('R9: …with a Retry-After header', Number(refused?.headers.get('Retry-After')) >= 1, refused?.headers.get('Retry-After'));
    check('R9: …and the refused requests made no further call to Viva', callsOf('webhook-key').length === 1, callsOf('webhook-key').length);

    await db.delete(rateLimits);
    viva.clearVivaWebhookKeyCache();
    calls.length = 0;
    canned.keyStatus = 500;
    const down1 = await webhook.GET();
    canned.keyStatus = 200;
    const up = await webhook.GET();
    check('R9: a failed lookup answers 503 and is not kept: the next request asks Viva again and gets the key', down1.status === 503 && up.status === 200 && callsOf('webhook-key').length === 2, [down1.status, up.status, callsOf('webhook-key').length]);

    viva.clearVivaWebhookKeyCache();
    const savedKey = process.env.VIVA_API_KEY;
    await webhook.GET(); // kept under the current credentials
    process.env.VIVA_API_KEY = 'another-key';
    calls.length = 0;
    await webhook.GET();
    check('R9: a key found with other credentials is not reused', callsOf('webhook-key').length === 1, callsOf('webhook-key').length);
    process.env.VIVA_API_KEY = savedKey;

    const savedCommerce = process.env.COMMERCE_ENABLED;
    process.env.COMMERCE_ENABLED = 'false';
    const off = await webhook.GET();
    if (savedCommerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = savedCommerce;
    check('R9: with COMMERCE_ENABLED=false the verification GET still answers 503', off.status === 503, off.status);

    await db.delete(rateLimits);
    viva.clearVivaWebhookKeyCache();
  }

  console.log('E. Webhook IP allow-list: CIDR, plain IPv4, IPv6');
  const savedIpsE = process.env.VIVA_WEBHOOK_IPS;
  process.env.VIVA_WEBHOOK_IPS = '40.127.253.112/28,51.12.157.0/28';
  check('E: 40.127.253.115 is inside 40.127.253.112/28', viva.vivaWebhookIpAllowed('40.127.253.115'));
  check('E: 40.127.253.200 is outside it', !viva.vivaWebhookIpAllowed('40.127.253.200'));
  check('E: 51.12.157.9 is inside 51.12.157.0/28', viva.vivaWebhookIpAllowed('51.12.157.9'));
  check("E: '::ffff:51.12.157.9' is allowed", viva.vivaWebhookIpAllowed('::ffff:51.12.157.9'));
  check('E: 8.8.8.8 is refused', !viva.vivaWebhookIpAllowed('8.8.8.8'));
  process.env.VIVA_WEBHOOK_IPS = '10.1.1.1,2001:db8::1';
  check('E: a plain IPv4 entry matches only that address', viva.vivaWebhookIpAllowed('10.1.1.1') && !viva.vivaWebhookIpAllowed('10.1.1.2'));
  check('E: an IPv6 entry matches exactly', viva.vivaWebhookIpAllowed('2001:db8::1') && viva.vivaWebhookIpAllowed('2001:DB8::1') && !viva.vivaWebhookIpAllowed('2001:db8::2'));
  delete process.env.VIVA_WEBHOOK_IPS;
  check('E: unset = everyone', viva.vivaWebhookIpAllowed('8.8.8.8') && viva.vivaWebhookIpAllowed('2001:db8::2'));
  const badEntries = viva.invalidWebhookIps('40.127.253.112/99,abc,1.2.3.4');
  check("E: invalidWebhookIps('40.127.253.112/99,abc,1.2.3.4') returns the two bad entries", JSON.stringify(badEntries) === JSON.stringify(['40.127.253.112/99', 'abc']), badEntries);
  process.env.VIVA_WEBHOOK_IPS = '40.127.253.112/99';
  const badIpProblems = checkProductionConfig().filter((p) => p.includes('VIVA_WEBHOOK_IPS'));
  check('E: the startup check names VIVA_WEBHOOK_IPS for a bad entry', badIpProblems.length === 1, badIpProblems);
  process.env.VIVA_WEBHOOK_IPS = '40.127.253.112/28';
  check('E: ... and not for a valid range', checkProductionConfig().filter((p) => p.includes('VIVA_WEBHOOK_IPS')).length === 0);
  if (savedIpsE === undefined) delete process.env.VIVA_WEBHOOK_IPS;
  else process.env.VIVA_WEBHOOK_IPS = savedIpsE;

  console.log('F. A rejected token is refreshed once');
  // a fresh module instance starts with no cached token; the call is made through it
  const freshF = await freshViva('fresh401');
  const orderParamsF = { amountCents: 1234, orderNumber: 'OC-TEST-F1', email: 'b@example.com', fullName: 'A B', phone: '6900000000' };
  calls.length = 0;
  canned.orderQueue.push(401);
  const fF1 = await freshF.vivaCreateOrder(orderParamsF).then((r) => r, (e: Error) => e.message);
  check('F: a 401 once, then 200, succeeds', typeof fF1 === 'object' && fF1.orderCode === '9515982136481235', fF1);
  check('F: exactly two token requests and two order requests', callsOf('token').length === 2 && callsOf('order').length === 2, calls.map((c) => `${c.method} ${c.url}`));
  calls.length = 0;
  canned.orderQueue.push(401, 401);
  const f2 = await freshF.vivaCreateOrder(orderParamsF).then(() => 'resolved', (e: Error) => e.message);
  check('F: a 401 twice makes the call throw', /Viva create order failed \(401\)/.test(f2), f2);
  check('F: ... after two order requests and no third try (the token was still cached, so no new token request)', callsOf('order').length === 2 && callsOf('token').length === 1, calls.map((c) => `${c.method} ${c.url}`));
  canned.orderQueue.length = 0;

  console.log('G. Startup check: Viva environment');
  const savedG = { env: process.env.VIVA_ENV, base: process.env.VIVA_TEST_BASE_URL, id: process.env.VIVA_CLIENT_ID, site: process.env.SITE_URL };
  delete process.env.SITE_URL;
  const problemsWith = (name: string) => checkProductionConfig().filter((p) => p.includes(name));
  process.env.VIVA_TEST_BASE_URL = TB;
  for (const env of [undefined, 'Live', 'live']) {
    if (env === undefined) delete process.env.VIVA_ENV;
    else process.env.VIVA_ENV = env;
    check(`G: VIVA_TEST_BASE_URL with VIVA_ENV ${env === undefined ? 'unset' : `'${env}'`} is a problem`, problemsWith('VIVA_TEST_BASE_URL').length === 1, problemsWith('VIVA_TEST_BASE_URL'));
  }
  process.env.VIVA_ENV = 'demo';
  check('G: VIVA_TEST_BASE_URL with VIVA_ENV demo is no problem', problemsWith('VIVA_TEST_BASE_URL').length === 0, problemsWith('VIVA_TEST_BASE_URL'));
  delete process.env.VIVA_TEST_BASE_URL;
  process.env.VIVA_CLIENT_ID = 'test-client';
  process.env.VIVA_ENV = 'Live';
  check("G: VIVA_CLIENT_ID with VIVA_ENV 'Live' is a problem about VIVA_ENV", problemsWith('VIVA_ENV').length === 1, problemsWith('VIVA_ENV'));
  for (const env of ['demo', 'live']) {
    process.env.VIVA_ENV = env;
    check(`G: VIVA_CLIENT_ID with VIVA_ENV '${env}' is no problem about VIVA_ENV`, problemsWith('VIVA_ENV').length === 0, problemsWith('VIVA_ENV'));
  }
  process.env.VIVA_ENV = savedG.env;
  if (savedG.base === undefined) delete process.env.VIVA_TEST_BASE_URL;
  else process.env.VIVA_TEST_BASE_URL = savedG.base;
  if (savedG.id === undefined) delete process.env.VIVA_CLIENT_ID;
  else process.env.VIVA_CLIENT_ID = savedG.id;
  if (savedG.site === undefined) delete process.env.SITE_URL;
  else process.env.SITE_URL = savedG.site;

  console.log('H. Order marked paid by hand, then the gateway payment arrives');
  fromIp('198.51.100.93');
  process.env.ORDERS_NOTIFY_EMAIL = 'shop@example.com';
  const RH = '9515982136488301';
  const TX_H = '3fa85f64-5717-4562-b3fc-2c963f66a0e3';
  const oH = await addOrder('OC-TEST-VIVA-H', RH, 1999);
  await newAttempt(oH.id, RH);
  await db.update(orders).set({ paymentStatus: 'paid', paidAt: new Date(), status: 'confirmed' }).where(eq(orders.id, oH.id));
  canned.txBody = txJson({ amount: 19.99, orderCode: RH, merchantTrns: 'OC-TEST-VIVA-H' });
  const resH = await hook(1796, TX_H, RH);
  check('H: the webhook answers 200', resH.status === 200, resH.status);
  const rowH = await orderRow(oH.id);
  check('H: the order keeps paid and the transaction id is stored', rowH.paymentStatus === 'paid' && rowH.paymentTransactionId === TX_H, rowH);
  check("H: the order is flagged for review", rowH.paymentFlag === 'review', rowH.paymentFlag);
  check("H: an event says the payment was matched to a manually paid order", (await eventsOf(oH.id)).some((e) => e.message.includes('χειροκίνητα')));
  const ownerAlertsH = () => outboxLines().filter((l) => l.includes('subject: Χρειάζεται έλεγχος: πληρωμή OC-TEST-VIVA-H')).length;
  const confirmationsH = () => outboxLines().filter((l) => l.includes('subject: Η παραγγελία σας') && l.includes('OC-TEST-VIVA-H')).length;
  check('H: exactly one owner alert mail', ownerAlertsH() === 1, ownerAlertsH());
  check('H: the buyer gets exactly one confirmation mail', confirmationsH() === 1, confirmationsH());
  const eventsH = (await eventsOf(oH.id)).length;
  const linesH = outboxLines().length;
  const replayH = await hook(1796, TX_H, RH);
  const rowHReplay = await orderRow(oH.id);
  check('H: the replayed webhook answers 200 and adds no event and no mail', replayH.status === 200 && (await eventsOf(oH.id)).length === eventsH && outboxLines().length === linesH && rowHReplay.paymentTransactionId === TX_H, { status: replayH.status, eventsH, after: (await eventsOf(oH.id)).length, linesH, linesAfter: outboxLines().length });
  check('H: after the replay there is still exactly one owner alert and one confirmation', ownerAlertsH() === 1 && confirmationsH() === 1, { owner: ownerAlertsH(), buyer: confirmationsH() });
  const retH = await ret(`t=${TX_H}&s=${RH}`);
  const locH = retH.headers.get('location') ?? '';
  check('H: the return route for the same transaction goes to the SUCCESS page', locH === `${siteUrl()}/order/OC-TEST-VIVA-H?t=at-OC-TEST-VIVA-H&payment=success`, locH);
  check('H: ... and adds no event', (await eventsOf(oH.id)).length === eventsH, (await eventsOf(oH.id)).length - eventsH);
  delete process.env.ORDERS_NOTIFY_EMAIL;

  console.log('H2. Order marked paid by hand, then refunded by hand, then the gateway payment arrives');
  fromIp('198.51.100.98');
  process.env.ORDERS_NOTIFY_EMAIL = 'shop@example.com';
  const RH2 = '9515982136488901';
  const TX_H2 = '3fa85f64-5717-4562-b3fc-2c963f66a0e5';
  const oH2 = await addOrder('OC-TEST-VIVA-H2', RH2, 1999);
  await newAttempt(oH2.id, RH2);
  await db.update(orders).set({ paymentStatus: 'refunded', paidAt: new Date(), status: 'confirmed' }).where(eq(orders.id, oH2.id));
  canned.txBody = txJson({ amount: 19.99, orderCode: RH2, merchantTrns: 'OC-TEST-VIVA-H2' });
  const resH2 = await hook(1796, TX_H2, RH2);
  check('H2: the webhook answers 200', resH2.status === 200, resH2.status);
  const rowH2 = await orderRow(oH2.id);
  check("H2: the order stays 'refunded' and the transaction id is stored", rowH2.paymentStatus === 'refunded' && rowH2.paymentTransactionId === TX_H2, rowH2);
  check('H2: the order is flagged for review', rowH2.paymentFlag === 'review', rowH2.paymentFlag);
  const ownerAlertsH2 = outboxLines().filter((l) => l.includes('subject: Χρειάζεται έλεγχος: πληρωμή OC-TEST-VIVA-H2')).length;
  const buyerMailsH2 = outboxLines().filter((l) => l.includes('subject: Η παραγγελία σας') && l.includes('OC-TEST-VIVA-H2')).length;
  check('H2: exactly one owner alert and no buyer mail', ownerAlertsH2 === 1 && buyerMailsH2 === 0, { ownerAlertsH2, buyerMailsH2 });
  const retH2 = await ret(`t=${TX_H2}&s=${RH2}`);
  const locH2 = retH2.headers.get('location') ?? '';
  check('H2: the return route for the same transaction redirects to /order-status?payment=review (not the success page)', locH2 === `${siteUrl()}/order-status?payment=review`, locH2);
  delete process.env.ORDERS_NOTIFY_EMAIL;

  console.log('I2. Return route states: pending, Viva unreachable, paid for no order');
  fromIp('198.51.100.94');
  const RI3 = '9515982136488401';
  const oI3 = await addOrder('OC-TEST-VIVA-I3', RI3, 1999);
  await newAttempt(oI3.id, RI3);
  canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RI3, merchantTrns: 'OC-TEST-VIVA-I3' });
  const locPending = (await ret(`t=${TX_A}&s=${RI3}`)).headers.get('location') ?? '';
  check("I2: a transaction in status 'A' redirects to ?payment=pending", locPending === `${siteUrl()}/order-status?payment=pending`, locPending);
  check('I2: ... and the order stays unpaid', (await orderRow(oI3.id)).paymentStatus !== 'paid', (await orderRow(oI3.id)).paymentStatus);

  fromIp('198.51.100.95');
  // The transaction call is answered 401, which drops the cached token; the token request for the retry then fails (500).
  canned.txStatus = 401;
  canned.tokenStatus = 500;
  const locDown = (await ret(`t=${TX_A}&s=${RI3}`)).headers.get('location') ?? '';
  canned.txStatus = 200;
  canned.tokenStatus = 200;
  check("I2: Viva's token request failing (500) redirects to ?payment=pending", locDown === `${siteUrl()}/order-status?payment=pending`, locDown);

  fromIp('198.51.100.96');
  const RI4 = '9515982136488501';
  canned.txBody = txJson({ amount: 19.99, orderCode: RI4, merchantTrns: 'OC-NOPE-I4' });
  const locNoOrder = (await ret(`t=${TX_A}&s=${RI4}`)).headers.get('location') ?? '';
  check("I2: a paid transaction for an order code with no order redirects to ?payment=review", locNoOrder === `${siteUrl()}/order-status?payment=review`, locNoOrder);

  console.log('I3. Return route with a malformed transaction id');
  fromIp('198.51.100.99');
  const callsBeforeI3 = calls.length;
  const locGarbage = (await ret(`t=garbage&s=${RI4}`)).headers.get('location') ?? '';
  check('I3: a malformed t redirects to the shop home', locGarbage === `${siteUrl()}/`, locGarbage);
  check('I3: ... and makes no Viva call', calls.length === callsBeforeI3, calls.map((c) => c.url));

  console.log('I4. Pending payment (status A) marks the attempt processing on return and webhook');
  {
    const { hasProcessingPayment } = await import('../src/lib/payments/attempts');
    const { releaseAbandonedCardOrders } = await import('../src/lib/orders');
    const { retryCardPayment } = await import('../src/app/(store)/checkout/actions');
    const pendingEvents = async (id: number) => (await eventsOf(id)).filter((e) => e.message.includes('σε επεξεργασία'));

    // Return route with statusId 'A' and matching orderCode
    fromIp('198.51.100.110');
    const RP1 = '9515982136489101';
    const TX_P1 = '3fa85f64-5717-4562-b3fc-2c963f66a101';
    const oP1 = await addOrder('OC-TEST-VIVA-P1', RP1, 1999);
    await newAttempt(oP1.id, RP1);
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP1, merchantTrns: 'OC-TEST-VIVA-P1' });
    const locP1 = (await ret(`t=${TX_P1}&s=${RP1}`)).headers.get('location') ?? '';
    const evP1 = await pendingEvents(oP1.id);
    check("I4: return with status 'A' + matching orderCode redirects to ?payment=pending", locP1 === `${siteUrl()}/order-status?payment=pending`, locP1);
    check("I4: ... marks the attempt 'processing' with the transaction id", (await attemptOf(RP1))?.status === 'processing' && (await attemptOf(RP1))?.transactionId === TX_P1, await attemptOf(RP1));
    check('I4: ... and adds one order event naming Viva and the transaction', evP1.length === 1 && evP1[0].message === `Η πληρωμή είναι σε επεξεργασία: δεν έχει εισπραχθεί ακόμη (viva, αναφορά ${TX_P1}).`, evP1);
    const locP1Again = (await ret(`t=${TX_P1}&s=${RP1}`)).headers.get('location') ?? '';
    check('I4: a second identical return still redirects to ?payment=pending and adds no second event', locP1Again === `${siteUrl()}/order-status?payment=pending` && (await pendingEvents(oP1.id)).length === 1, (await pendingEvents(oP1.id)).length);

    // Return route with statusId 'A' and a DIFFERENT orderCode
    fromIp('198.51.100.111');
    const RP2 = '9515982136489102';
    const RP2_OTHER = '9515982136489199';
    const TX_P2 = '3fa85f64-5717-4562-b3fc-2c963f66a102';
    const oP2 = await addOrder('OC-TEST-VIVA-P2', RP2, 1999);
    await newAttempt(oP2.id, RP2);
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP2_OTHER, merchantTrns: 'OC-TEST-VIVA-P2' });
    const locP2 = (await ret(`t=${TX_P2}&s=${RP2}`)).headers.get('location') ?? '';
    check("I4: return with 'A' + a different orderCode still redirects to ?payment=pending without changing the attempt or adding an event", locP2 === `${siteUrl()}/order-status?payment=pending` && (await attemptOf(RP2))?.status === 'created' && (await pendingEvents(oP2.id)).length === 0, { locP2, attempt: await attemptOf(RP2), events: await pendingEvents(oP2.id) });

    // Webhook 1796 with read-back 'A'
    fromIp('198.51.100.112');
    const RP3 = '9515982136489103';
    const TX_P3 = '3fa85f64-5717-4562-b3fc-2c963f66a103';
    const oP3 = await addOrder('OC-TEST-VIVA-P3', RP3, 1999);
    await newAttempt(oP3.id, RP3);
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP3, merchantTrns: 'OC-TEST-VIVA-P3' });
    const hookP3 = await hook(1796, TX_P3, RP3);
    const evP3 = await pendingEvents(oP3.id);
    check("I4: webhook 1796 with read-back 'A' answers 200 and marks the attempt 'processing' with one event", hookP3.status === 200 && (await attemptOf(RP3))?.status === 'processing' && evP3.length === 1 && evP3[0].message === `Η πληρωμή είναι σε επεξεργασία: δεν έχει εισπραχθεί ακόμη (viva, αναφορά ${TX_P3}).`, { status: hookP3.status, attempt: await attemptOf(RP3), evP3 });
    const hookP3Again = await hook(1796, TX_P3, RP3);
    check('I4: repeating the pending webhook adds no duplicate event', hookP3Again.status === 200 && (await pendingEvents(oP3.id)).length === 1, (await pendingEvents(oP3.id)).length);

    // While 'processing': hasProcessingPayment is true, retryCardPayment refuses, and the 2-hour sweep skips it.
    check('I4: hasProcessingPayment is true for the processing order', await hasProcessingPayment(oP3.id));
    const retryRefused = await retryCardPayment(oP3.number, oP3.accessToken);
    check('I4: retryCardPayment refuses while a payment is processing', retryRefused.ok === false && retryRefused.message.includes('σε επεξεργασία'), retryRefused);
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await db.update(orders).set({ createdAt: threeHoursAgo }).where(eq(orders.id, oP3.id));
    await db.update(paymentAttempts).set({ createdAt: threeHoursAgo }).where(eq(paymentAttempts.orderId, oP3.id));
    await releaseAbandonedCardOrders();
    check('I4: the abandoned-order sweep does not cancel an order with a processing attempt', (await orderRow(oP3.id)).status === 'pending', (await orderRow(oP3.id)).status);

    // A later 1796 with 'F' settles the processing order normally.
    canned.txBody = txJson({ status: 'F', amount: 19.99, orderCode: RP3, merchantTrns: 'OC-TEST-VIVA-P3' });
    const hookP3Paid = await hook(1796, TX_P3, RP3);
    const rowP3Paid = await orderRow(oP3.id);
    check("I4: a later 1796 with 'F' settles the processing order as paid", hookP3Paid.status === 200 && rowP3Paid.paymentStatus === 'paid' && rowP3Paid.status === 'confirmed' && (await attemptOf(RP3))?.status === 'paid', { status: hookP3Paid.status, rowP3Paid, attempt: await attemptOf(RP3) });

    // A paid attempt is never moved back to 'processing' by a later 'A' (neither return nor webhook).
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP3, merchantTrns: 'OC-TEST-VIVA-P3' });
    await ret(`t=${TX_P3}&s=${RP3}`);
    await hook(1796, TX_P3, RP3);
    check("I4: a paid attempt is not moved back to 'processing' by a later 'A'", (await attemptOf(RP3))?.status === 'paid' && (await pendingEvents(oP3.id)).length === 1, { attempt: await attemptOf(RP3), events: await pendingEvents(oP3.id) });

    // Card declined (1798, tx X) → then IRIS pending ('A', tx Y) on the same order code → attempt moves to 'processing' and retry is refused.
    fromIp('198.51.100.113');
    const RP4 = '9515982136489104';
    const TX_P4_CARD = '3fa85f64-5717-4562-b3fc-2c963f66a104';
    const TX_P4_IRIS = '3fa85f64-5717-4562-b3fc-2c963f66a105';
    const oP4 = await addOrder('OC-TEST-VIVA-P4', RP4, 1999);
    await newAttempt(oP4.id, RP4);
    canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: RP4, merchantTrns: 'OC-TEST-VIVA-P4' });
    await hook(1798, TX_P4_CARD, RP4);
    check("I4: (setup) 1798 for declined card marks the attempt 'failed'", (await attemptOf(RP4))?.status === 'failed', await attemptOf(RP4));
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP4, merchantTrns: 'OC-TEST-VIVA-P4' });
    await ret(`t=${TX_P4_IRIS}&s=${RP4}`);
    check("I4: a failed attempt IS moved to 'processing' by a later 'A' on return (with one event)", (await attemptOf(RP4))?.status === 'processing' && (await attemptOf(RP4))?.transactionId === TX_P4_IRIS && (await pendingEvents(oP4.id)).length === 1, { attempt: await attemptOf(RP4), events: await pendingEvents(oP4.id) });
    const retryAfterDecline = await retryCardPayment(oP4.number, oP4.accessToken);
    check('I4: retryCardPayment is refused once IRIS pending moves the failed attempt to processing', retryAfterDecline.ok === false && retryAfterDecline.message.includes('σε επεξεργασία'), retryAfterDecline);

    // Same transition through the webhook: declined card (1798) → webhook 1796 with read-back 'A'.
    fromIp('198.51.100.114');
    const RP5 = '9515982136489105';
    const TX_P5_CARD = '3fa85f64-5717-4562-b3fc-2c963f66a106';
    const TX_P5_IRIS = '3fa85f64-5717-4562-b3fc-2c963f66a107';
    const oP5 = await addOrder('OC-TEST-VIVA-P5', RP5, 1999);
    await newAttempt(oP5.id, RP5);
    canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: RP5, merchantTrns: 'OC-TEST-VIVA-P5' });
    await hook(1798, TX_P5_CARD, RP5);
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP5, merchantTrns: 'OC-TEST-VIVA-P5' });
    await hook(1796, TX_P5_IRIS, RP5);
    check("I4: webhook 1796 with read-back 'A' also moves a failed attempt to 'processing' (one event)", (await attemptOf(RP5))?.status === 'processing' && (await attemptOf(RP5))?.transactionId === TX_P5_IRIS && (await pendingEvents(oP5.id)).length === 1, { attempt: await attemptOf(RP5), events: await pendingEvents(oP5.id) });

    // IRIS pending (tx Y) → late 1798 for older tx X is ignored; 1798 for tx Y clears 'processing' once and lets the 2-hour sweep cancel the order.
    fromIp('198.51.100.115');
    const RP6 = '9515982136489106';
    const TX_P6_OLD = '3fa85f64-5717-4562-b3fc-2c963f66a108';
    const TX_P6_IRIS = '3fa85f64-5717-4562-b3fc-2c963f66a109';
    const oP6 = await addOrder('OC-TEST-VIVA-P6', RP6, 1999);
    await newAttempt(oP6.id, RP6);
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP6, merchantTrns: 'OC-TEST-VIVA-P6' });
    await hook(1796, TX_P6_IRIS, RP6);
    canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: RP6, merchantTrns: 'OC-TEST-VIVA-P6' });
    const hookOldFail = await hook(1798, TX_P6_OLD, RP6);
    check("I4: a late 1798 for an older transaction does not undo a 'processing' IRIS payment", hookOldFail.status === 200 && (await attemptOf(RP6))?.status === 'processing' && (await attemptOf(RP6))?.transactionId === TX_P6_IRIS && (await failedEvents(oP6.id)) === 0, { attempt: await attemptOf(RP6), failed: await failedEvents(oP6.id) });

    // A 1798 (forged, or ahead of Viva's own data) whose read-back still says pending must not release the IRIS payment.
    canned.txBody = txJson({ status: 'A', amount: 19.99, orderCode: RP6, merchantTrns: 'OC-TEST-VIVA-P6' });
    const hookStillPending = await hook(1798, TX_P6_IRIS, RP6);
    check("I4: a 1798 whose read-back still says pending ('A') leaves the IRIS payment 'processing' and asks for a retry", hookStillPending.status === 500 && (await attemptOf(RP6))?.status === 'processing' && (await failedEvents(oP6.id)) === 0, { status: hookStillPending.status, attempt: await attemptOf(RP6), failed: await failedEvents(oP6.id) });
    canned.txBody = txJson({ status: 'X', amount: 19.99, orderCode: RP6, merchantTrns: 'OC-TEST-VIVA-P6' });
    const hookIrisFail = await hook(1798, TX_P6_IRIS, RP6);
    check("I4: 1798 for the pending IRIS transaction moves the attempt to 'failed' with one failed event", hookIrisFail.status === 200 && (await attemptOf(RP6))?.status === 'failed' && (await failedEvents(oP6.id)) === 1, { attempt: await attemptOf(RP6), failed: await failedEvents(oP6.id) });
    check('I4: hasProcessingPayment is false once the pending IRIS payment fails', (await hasProcessingPayment(oP6.id)) === false);
    await hook(1798, TX_P6_IRIS, RP6);
    check('I4: repeating 1798 for the failed IRIS transaction adds no second event', (await failedEvents(oP6.id)) === 1, await failedEvents(oP6.id));
    await db.update(orders).set({ createdAt: threeHoursAgo }).where(eq(orders.id, oP6.id));
    await db.update(paymentAttempts).set({ createdAt: threeHoursAgo }).where(eq(paymentAttempts.orderId, oP6.id));
    await releaseAbandonedCardOrders();
    check('I4: the abandoned-order sweep can now cancel the order once older than 2 hours', (await orderRow(oP6.id)).status === 'cancelled', (await orderRow(oP6.id)).status);
  }

  console.log('J. Mails after a paid settlement');
  fromIp('198.51.100.97');
  process.env.ORDERS_NOTIFY_EMAIL = 'shop@example.com';
  const RJ = '9515982136488601';
  const TX_J = '3fa85f64-5717-4562-b3fc-2c963f66a0e4';
  const oJ = await addOrder('OC-TEST-VIVA-J', RJ, 1999);
  await newAttempt(oJ.id, RJ);
  canned.txBody = txJson({ amount: 19.99, orderCode: RJ, merchantTrns: 'OC-TEST-VIVA-J' });
  await hook(1796, TX_J, RJ);
  check('J: the order is paid', (await orderRow(oJ.id)).paymentStatus === 'paid');
  const confirmationsJ = outboxLines().filter((l) => l.includes('subject: Η παραγγελία σας') && l.includes('OC-TEST-VIVA-J')).length;
  const paidMailsJ = outboxLines().filter((l) => l.includes('subject: Πληρώθηκε με κάρτα: OC-TEST-VIVA-J')).length;
  check('J: the customer gets exactly one confirmation', confirmationsJ === 1, confirmationsJ);
  check("J: the owner gets exactly one 'Πληρώθηκε με κάρτα:' mail", paidMailsJ === 1, paidMailsJ);
  delete process.env.ORDERS_NOTIFY_EMAIL;

  console.log('K. Viva fetch timeouts and webhook body size limit');
  {
    check('K: default Viva timeout is 15 s', viva.VIVA_TIMEOUT_MS === 15_000 && viva.vivaLimits.timeoutMs === 15_000, { default: viva.VIVA_TIMEOUT_MS, current: viva.vivaLimits.timeoutMs });
    // Confirm a 401 retry creates a brand-new AbortSignal inside call() rather than sharing one across attempts.
    const beforeRetry = calls.length;
    canned.orderQueue = [401, 200];
    await viva.vivaCreateOrder({ amountCents: 1000, orderNumber: 'OC-TEST-VIVA-SIG', email: 'b@example.com', fullName: 'A B', phone: '6900000000' });
    const retryOrders = calls.slice(beforeRetry).filter((c) => kindOf(c.url) === 'order');
    check('K: a 401 retry creates a fresh AbortSignal for the second attempt', retryOrders.length === 2 && retryOrders[0].signal instanceof AbortSignal && retryOrders[1].signal instanceof AbortSignal && retryOrders[0].signal !== retryOrders[1].signal, retryOrders.length);

    // Every fetch made by viva.ts across the entire run (including webhook-key) carried an AbortSignal.
    viva.clearVivaWebhookKeyCache();
    await viva.vivaWebhookVerificationKey();
    check('K: every fetch made by viva.ts carries an AbortSignal (token, order, transaction, webhook-key)', missingSignal.length === 0 && (['token', 'order', 'transaction', 'webhook-key'] as const).every((k) => seenKinds.has(k)), { missingSignal, kinds: [...seenKinds] });

    // A hanging transaction fetch that respects the signal rejects quickly when timeoutMs is shortened.
    const savedTimeout = viva.vivaLimits.timeoutMs;
    // AbortSignal.timeout timers are unref'd in Node, so keep the loop alive briefly while the mocked fetch hangs.
    const keepAlive = setInterval(() => undefined, 20);
    viva.vivaLimits.timeoutMs = 40;
    canned.hangTransaction = true;
    try {
      const started = Date.now();
      const err = await viva.vivaRetrieveTransaction(TX_ID).then(() => null, (e: Error) => e);
      const elapsed = Date.now() - started;
      check('K: a hanging transaction fetch makes vivaRetrieveTransaction reject on timeout', err !== null && err.name === 'TimeoutError' && elapsed < 2_000, { name: err?.name, message: err?.message, elapsed });

      fromIp('198.51.100.120');
      const locTimeout = (await ret(`t=${TX_ID}&s=${CODE_BEYOND_SAFE}`)).headers.get('location') ?? '';
      check('K: a Viva timeout on the return route redirects to ?payment=pending', locTimeout === `${siteUrl()}/order-status?payment=pending`, locTimeout);

      const hookTimeout = await hook(1796, TX_ID, CODE_BEYOND_SAFE);
      check('K: a Viva timeout on the webhook answers 500 so Viva retries', hookTimeout.status === 500, hookTimeout.status);
    } finally {
      clearInterval(keepAlive);
      canned.hangTransaction = false;
      viva.vivaLimits.timeoutMs = savedTimeout;
    }

    // Webhook body over 64 KB: refused with 413 and zero Viva calls (both streamed and with Content-Length).
    fromIp('198.51.100.121');
    const callsBeforeBig = calls.length;
    const bigPayload = JSON.stringify({ EventTypeId: 1796, EventData: { TransactionId: TX_ID, OrderCode: CODE_BEYOND_SAFE, pad: 'x'.repeat(65 * 1024) } });
    const streamedBig = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(bigPayload));
        controller.close();
      },
    });
    const resBigStream = await webhook.POST(new Request('https://shop.example/api/payments/viva/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: streamedBig, duplex: 'half' } as RequestInit));
    const bodyBigStream = (await resBigStream.json()) as { error?: string };
    check('K: webhook with a streamed body over 64 KB answers 413 too_large', resBigStream.status === 413 && bodyBigStream.error === 'too_large', { status: resBigStream.status, body: bodyBigStream });

    const resBigLen = await webhook.POST(new Request('https://shop.example/api/payments/viva/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(70 * 1024) }, body: '{}' }));
    const bodyBigLen = (await resBigLen.json()) as { error?: string };
    check('K: webhook declaring Content-Length over 64 KB also answers 413 too_large', resBigLen.status === 413 && bodyBigLen.error === 'too_large', { status: resBigLen.status, body: bodyBigLen });
    check('K: oversized webhook bodies make no Viva call', calls.length === callsBeforeBig, calls.slice(callsBeforeBig).map((c) => c.url));
  }

  console.log('L. Live-readiness guards');
  {
    const checkoutEnv = { VIVA_CLIENT_ID: 'test-client', VIVA_CLIENT_SECRET: 'test-secret', VIVA_SOURCE_CODE: '1234' };
    const merchantEnv = { VIVA_MERCHANT_ID: 'test-merchant', VIVA_API_KEY: 'test-key' };
    const envNames = [...Object.keys(checkoutEnv), ...Object.keys(merchantEnv), 'VIVA_ENV', 'SITE_URL', 'COMMERCE_ENABLED'];
    const savedL = envNames.map((name) => [name, process.env[name]] as const);
    const orderParams = { amountCents: 150, orderNumber: 'OC-TEST-L6', email: 'b@example.com', fullName: 'A B', phone: '+30 691 234-5678' };
    try {
      process.env.VIVA_ENV = 'demo';
      process.env.VIVA_CLIENT_ID = ' test-client\n';
      process.env.VIVA_CLIENT_SECRET = 'test-secret ';
      process.env.VIVA_SOURCE_CODE = ' 1234\n';
      const fresh = await freshViva('trim');
      calls.length = 0;
      await fresh.vivaCreateOrder(orderParams);
      check('L: credentials with stray whitespace are trimmed in the token request', callsOf('token')[0]?.headers.authorization === basic('test-client', 'test-secret'));
      check("L: the order carries the trimmed sourceCode '1234'", JSON.parse(callsOf('order')[0].body ?? '{}').sourceCode === '1234');

      process.env.VIVA_SOURCE_CODE = '1234 ';
      check('L: source comparison trims the configured source', viva.vivaTransactionIsOurs({ sourceCode: '1234' }));
      check('L: source comparison trims the reported source', viva.vivaTransactionIsOurs({ sourceCode: ' 1234\n' }));
      check('L: source comparison still rejects another source', !viva.vivaTransactionIsOurs({ sourceCode: '9999' }));
      for (const name of Object.keys(checkoutEnv)) process.env[name] = '   ';
      check('L: whitespace-only keys do not configure Viva checkout', !viva.vivaConfigured());
      Object.assign(process.env, checkoutEnv);

      process.env.VIVA_MERCHANT_ID = ' test-merchant\n';
      process.env.VIVA_API_KEY = 'test-key ';
      calls.length = 0;
      await fresh.vivaWebhookVerificationKeyCached();
      Object.assign(process.env, merchantEnv);
      await fresh.vivaWebhookVerificationKeyCached();
      check('L: webhook verification sends trimmed merchant credentials', callsOf('webhook-key')[0]?.headers.authorization === basic('test-merchant', 'test-key'));
      check('L: whitespace changes do not invalidate the webhook key cache', callsOf('webhook-key').length === 1);

      check('L: phone normalization preserves a leading + and removes formatting', viva.vivaPhone(orderParams.phone) === '+306912345678');
      check('L: phone normalization handles local mobile numbers', viva.vivaPhone('6912 345 678') === '6912345678');
      check('L: phone normalization handles landlines', viva.vivaPhone('210-1234567') === '2101234567');
      check('L: a phone with no digits normalizes to empty, never a lone +', viva.vivaPhone('+--------') === '' && viva.vivaPhone('  ') === '');
      calls.length = 0;
      await viva.vivaCreateOrder(orderParams);
      check('L: create order sends the normalized phone', JSON.parse(callsOf('order')[0].body ?? '{}').customer?.phone === '+306912345678');

      calls.length = 0;
      canned.orderQueue.push(400);
      const retried = await viva.vivaCreateOrder(orderParams);
      check('L: a 400 followed by a successful retry returns the exact order code', retried.orderCode === CODE_BEYOND_SAFE);
      const orderCalls = callsOf('order');
      check('L: the 400 fallback makes exactly two order requests', orderCalls.length === 2);
      const { customer: firstCustomer, ...firstOrder } = JSON.parse(orderCalls[0]?.body ?? '{}');
      const { customer: retryCustomer, ...retryOrder } = JSON.parse(orderCalls[1]?.body ?? '{}');
      const minimal = { countryCode: 'GR', requestLang: 'el-GR' };
      check('L: the first request includes buyer prefill', isDeepStrictEqual(firstCustomer, { email: orderParams.email, fullName: orderParams.fullName, phone: '+306912345678', ...minimal }));
      check('L: the retry includes only country and language in customer', isDeepStrictEqual(retryCustomer, minimal));
      check('L: the 400 fallback preserves the amount, merchant reference, source and all other order fields',
        retryOrder.amount === orderParams.amountCents && retryOrder.merchantTrns === orderParams.orderNumber && retryOrder.sourceCode === checkoutEnv.VIVA_SOURCE_CODE && isDeepStrictEqual(retryOrder, firstOrder));

      calls.length = 0;
      canned.orderQueue.push(400, 400);
      const twice = await viva.vivaCreateOrder(orderParams).then(() => 'resolved', (err: Error) => err.message);
      check('L: a second 400 is reported as a final failure', /Viva create order failed \(400\)/.test(twice), twice);
      check('L: two 400s result in exactly two order requests', callsOf('order').length === 2);

      calls.length = 0;
      canned.orderQueue.push(500);
      const serverError = await viva.vivaCreateOrder(orderParams).then(() => 'resolved', (err: Error) => err.message);
      check('L: a 500 is reported without a fallback request', /\(500\)/.test(serverError) && callsOf('order').length === 1, serverError);

      const partialProblems = () => checkProductionConfig().filter((problem) => problem.startsWith('Viva card payments are partially configured'));
      delete process.env.SITE_URL;
      delete process.env.VIVA_SOURCE_CODE;
      const missingSource = partialProblems();
      check('L: a missing checkout key fails startup and names the key', missingSource.length === 1 && missingSource[0].includes('VIVA_SOURCE_CODE'));
      process.env.VIVA_SOURCE_CODE = '  ';
      check('L: a blank checkout key also fails startup', partialProblems().length === 1);
      Object.assign(process.env, checkoutEnv);
      check('L: complete checkout credentials pass the partial-config check', partialProblems().length === 0);
      for (const name of Object.keys(checkoutEnv)) delete process.env[name];
      check('L: no checkout credentials pass the partial-config check', partialProblems().length === 0);
      process.env.VIVA_SOURCE_CODE = '1234';
      delete process.env.VIVA_ENV;
      check('L: a source code alone still requires an explicit Viva environment', problemsWith('VIVA_ENV').length === 1);
      Object.assign(process.env, checkoutEnv);

      const demoProblems = () => checkProductionConfig().filter((problem) => problem.startsWith('Viva is in demo mode on a public site'));
      const publicSite = 'https://www.oilcenter.gr';
      delete process.env.COMMERCE_ENABLED;
      process.env.SITE_URL = publicSite;
      process.env.VIVA_ENV = 'demo';
      check('L: demo mode on a public site with commerce on fails startup', demoProblems().length === 1);
      process.env.VIVA_ENV = 'live';
      check('L: live mode passes the public-site demo check', demoProblems().length === 0);
      process.env.VIVA_ENV = 'demo';
      for (const localSite of ['http://localhost:3000', 'http://10.1.2.3', 'http://192.168.1.23']) {
        process.env.SITE_URL = localSite;
        check(`L: demo mode is allowed on ${localSite}`, demoProblems().length === 0);
      }
      process.env.SITE_URL = 'http://10.example.com';
      check('L: a public DNS name with a private-address prefix still fails the demo and HTTPS checks',
        demoProblems().length === 1 && checkProductionConfig().some((problem) => problem.includes('is not https://')));
      process.env.SITE_URL = publicSite;
      process.env.COMMERCE_ENABLED = 'false';
      check('L: demo mode on a public site with commerce off passes the demo check', demoProblems().length === 0);
      delete process.env.COMMERCE_ENABLED;
      delete process.env.VIVA_CLIENT_ID;
      check('L: the public-site demo guard defers to the partial-config guard when a key is missing', demoProblems().length === 0 && partialProblems().length === 1);
      Object.assign(process.env, checkoutEnv);

      const merchantWarnings = () => checkProductionWarnings().filter((warning) => warning.includes('VIVA_MERCHANT_ID'));
      delete process.env.VIVA_MERCHANT_ID;
      check('L: checkout with a missing merchant ID logs a startup warning', merchantWarnings().length === 1);
      process.env.VIVA_MERCHANT_ID = merchantEnv.VIVA_MERCHANT_ID;
      process.env.VIVA_API_KEY = '  ';
      check('L: checkout with a blank merchant API key logs a startup warning', merchantWarnings().length === 1);
      Object.assign(process.env, merchantEnv);
      check('L: complete merchant credentials suppress the warning', merchantWarnings().length === 0);
      process.env.COMMERCE_ENABLED = 'false';
      delete process.env.VIVA_MERCHANT_ID;
      check('L: commerce off suppresses the warning', merchantWarnings().length === 0);
      delete process.env.COMMERCE_ENABLED;
      for (const name of Object.keys(checkoutEnv)) delete process.env[name];
      check('L: checkout unconfigured suppresses the warning', merchantWarnings().length === 0);
    } finally {
      for (const [name, value] of savedL) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      canned.orderQueue.length = 0;
    }
  }

  console.log('8. Closed gates');
  process.env.COMMERCE_ENABLED = 'false';
  calls.length = 0;
  const gateGet = await webhook.GET();
  const gatePost = await postJson(event);
  const gateReturn = await returnRoute.GET(new Request(`https://shop.example/api/payments/viva/return?t=${TX_ID}&s=${CODE_BEYOND_SAFE}`));
  check('COMMERCE_ENABLED=false: webhook GET answers 503', gateGet.status === 503);
  check('COMMERCE_ENABLED=false: webhook POST answers 503', gatePost.status === 503);
  check('COMMERCE_ENABLED=false: return route answers 503', gateReturn.status === 503);
  check('COMMERCE_ENABLED=false: the gated routes make no Viva call', calls.length === 0, calls.map((c) => c.url));
  const startErr = await startCardPayment(fakeOrder({ number: 'OC-TEST-7' })).then(() => 'resolved', (e: Error) => e.message);
  check('COMMERCE_ENABLED=false: startCardPayment throws', /switched off/.test(startErr), startErr);
  check('COMMERCE_ENABLED=false: no order call was made', calls.length === 0, calls.map((c) => c.url));
  delete process.env.COMMERCE_ENABLED;

  const savedVars = { id: process.env.VIVA_CLIENT_ID, secret: process.env.VIVA_CLIENT_SECRET, source: process.env.VIVA_SOURCE_CODE };
  delete process.env.VIVA_CLIENT_ID;
  delete process.env.VIVA_CLIENT_SECRET;
  delete process.env.VIVA_SOURCE_CODE;
  check('without the Viva variables cardProvider() is null', cardProvider() === null, cardProvider());
  const payments = { ...structuredClone(DEFAULT_SETTINGS.payments), card: true };
  const { bankAccounts: _ignored, ...publicPayments } = payments;
  check("without a card provider availablePaymentMethods omits 'card'", !availablePaymentMethods('courier', publicPayments, false).includes('card'));
  check("with a card provider availablePaymentMethods includes 'card' (control)", availablePaymentMethods('courier', publicPayments, true).includes('card'));
  const noProvider = await startCardPayment(fakeOrder({ number: 'OC-TEST-8' })).then(() => 'resolved', (e: Error) => e.message);
  check('without a provider startCardPayment throws', /No card payment provider/.test(noProvider), noProvider);
  process.env.VIVA_CLIENT_ID = savedVars.id;
  process.env.VIVA_CLIENT_SECRET = savedVars.secret;
  process.env.VIVA_SOURCE_CODE = savedVars.source;

  console.log('Mock');
  check('the mock saw no unexpected URL', unexpected.length === 0, unexpected);

  async function addOrder(number: string, paymentRef: string, totalCents: number) {
    const [row] = await db
      .insert(orders)
      .values({
        number,
        accessToken: `at-${number}`,
        paymentMethod: 'card',
        shippingMethod: 'courier',
        email: 'buyer@example.com',
        phone: '6900000000',
        firstName: 'Τεστ',
        lastName: 'Αγοραστής',
        subtotalCents: totalCents,
        totalCents,
        paymentProvider: 'viva',
        paymentRef,
      })
      .returning();
    return row;
  }
  async function paymentStatusOf(id: number) {
    return (await db.select().from(orders).where(eq(orders.id, id)))[0]?.paymentStatus;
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
