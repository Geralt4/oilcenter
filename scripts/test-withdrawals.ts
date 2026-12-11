/*
 * The withdrawal function (lib/withdrawals.ts, Art. 3za Law 2251/1994): the two steps, the stored statement, the hold on
 * the order, the receipt mails and the owner's side. Runs against a throwaway COPY of the local database:
 *   npm run test:withdrawals
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cloneDatabase, removeClone } from './test-db';

process.env.AUTH_SECRET = 'withdrawal-test-only-secret-not-used-anywhere-0123456789';
process.env.COMMERCE_ENABLED = 'true';
process.env.ORDERS_NOTIFY_EMAIL = 'shop-notify@example.com';
for (const n of ['RESEND_API_KEY', 'SMTP_HOST', 'MAIL_FROM']) delete process.env[n];

let dir = '';
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function main() {
  dir = await cloneDatabase('oc-withdraw-');
  process.env.DATA_DIR = dir; // the outbox files of the file fallback land in the throwaway folder
  const cookieJar = new Map<string, string>();
  let currentIp = '203.0.113.50';
  const headersPath = require.resolve('next/headers');
  require.cache[headersPath] = {
    id: headersPath, filename: headersPath, loaded: true,
    exports: {
      headers: async () => new Headers({ 'x-forwarded-for': currentIp }),
      cookies: async () => ({
        get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
        set: (name: string, value: string) => void cookieJar.set(name, value),
        delete: (name: string) => void cookieJar.delete(name),
      }),
    },
  } as unknown as NodeJS.Module;
  const afterTasks: Promise<unknown>[] = [];
  await import('next/server');
  (require.cache[require.resolve('next/server')]!.exports as { after: unknown }).after = (task: () => unknown) => void afterTasks.push(Promise.resolve().then(task));
  const flushAfter = async () => {
    while (afterTasks.length) await afterTasks.shift();
  };
  const cachePath = require.resolve('next/cache');
  require.cache[cachePath] = { id: cachePath, filename: cachePath, loaded: true, exports: { revalidatePath: () => undefined, revalidateTag: () => undefined } } as unknown as NodeJS.Module;

  const { and, eq } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db');
  const { adminUsers, mailOutbox, orderEvents, orders, rateLimits, withdrawalMails, withdrawals } = await import('../src/lib/db/schema');
  /** the limits are per IP, per typed address and site-wide: each section starts with fresh counters */
  const resetLimits = () => db.delete(rateLimits);
  const W = await import('../src/lib/withdrawals');
  const { confirmWithdrawal, reviewWithdrawal } = await import('../src/app/(store)/withdraw/actions');
  const { deliverPendingWithdrawalMail, failingWithdrawalMailCount, resendWithdrawalMail } = await import('../src/lib/withdrawal-mail');
  const { cancelOrder, recordPayment, releaseAbandonedCardOrders, releaseExpiredBankTransferOrders } = await import('../src/lib/orders');
  const { athensEndOfDayAfter, formatAthensDate, parseAthensDate } = await import('../src/lib/utils');

  let made = 0;
  const createdOrderIds: number[] = [];
  const makeOrder = async (over: Partial<typeof orders.$inferInsert> = {}) => {
    made++;
    const [row] = await db
      .insert(orders)
      .values({
        number: `OC-WTEST${made}`,
        accessToken: `withdraw-test-token-${made}-abcdefghij`,
        paymentMethod: 'card',
        shippingMethod: 'courier',
        email: 'Buyer@Example.com',
        phone: '6900000000',
        firstName: 'Τεστ',
        lastName: 'Αγοραστής',
        subtotalCents: 1990,
        totalCents: 1990,
        ...over,
      })
      .returning();
    createdOrderIds.push(row.id);
    return row;
  };
  const orderNow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
  const eventsOf = async (id: number) => (await db.select().from(orderEvents).where(eq(orderEvents.orderId, id))).map((e) => e.message);
  const fields = (over: Partial<Record<'fullName' | 'email' | 'orderNumber' | 'purchaseDescription' | 'note', string>> = {}) => ({ fullName: 'Τεστ Αγοραστής', email: 'buyer@example.com', orderNumber: '', purchaseDescription: '', note: '', ...over });
  /** both steps, as the form does them */
  const declare = async (f: ReturnType<typeof fields>, source: 'order_page' | 'public_form' = 'public_form', token: string | null = null) => {
    const review = await reviewWithdrawal({ fields: f, source, token });
    if (!review.ok) throw new Error(`review refused: ${review.message} ${JSON.stringify(review.fieldErrors)}`);
    const confirmed = await confirmWithdrawal(review.token);
    return { review, confirmed };
  };
  const byReference = async (reference: string) => (await db.select().from(withdrawals).where(eq(withdrawals.reference, reference)))[0];
  const mailsOf = async (withdrawalId: number) => db.select().from(withdrawalMails).where(eq(withdrawalMails.withdrawalId, withdrawalId));
  const outbox = () => {
    try {
      return readdirSync(path.join(dir, 'outbox')).map((f) => readFileSync(path.join(dir, 'outbox', f), 'utf8'));
    } catch {
      return [];
    }
  };

  console.log('Input');
  check('«10002», «oc 10002», «OC10002» all become OC-10002', ['10002', 'oc 10002', 'OC10002', ' oc-10002 '].every((s) => W.normalizeOrderNumber(s.trim()) === 'OC-10002'));
  check('anything else is kept as typed (upper case, no spaces)', W.normalizeOrderNumber('abc 12') === 'ABC12');
  const noWhich = W.WithdrawalInputSchema.safeParse(fields());
  check('neither an order number nor a description → refused on the order-number field', !noWhich.success && noWhich.error.issues[0].path[0] === 'orderNumber');
  check('a description alone is enough', W.WithdrawalInputSchema.safeParse(fields({ purchaseDescription: '2 × Motul 5W-30, 3/12' })).success);
  const parsedEmail = W.WithdrawalInputSchema.parse(fields({ email: '  Buyer@Example.COM ', orderNumber: '10002' }));
  check('e-mail is trimmed and lower-cased; number normalised', parsedEmail.email === 'buyer@example.com' && parsedEmail.orderNumber === 'OC-10002', parsedEmail);

  console.log('The signed review step');
  const draft = { ...W.WithdrawalInputSchema.parse(fields({ orderNumber: 'OC-1' })), source: 'public_form' as const, token: null };
  const signed = W.signReview(draft);
  const ok = W.verifyReview(signed);
  check('a fresh token verifies and carries the statement back unchanged', ok.ok && ok.draft.fullName === draft.fullName && ok.draft.orderNumber === 'OC-1');
  const [body, sig] = signed.split('.');
  const tamperedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), draft: { ...draft, fullName: 'Κάποιος Άλλος' } })).toString('base64url');
  check('a changed statement with the old signature is refused', !W.verifyReview(`${tamperedBody}.${sig}`).ok);
  check('garbage is refused', !W.verifyReview('nonsense').ok && !W.verifyReview(42).ok && !W.verifyReview('a.b').ok);
  const old = W.signReview(draft, Date.now() - 3 * 60 * 60 * 1000);
  const expired = W.verifyReview(old);
  check('a token older than 2 hours is «expired»', !expired.ok && expired.reason === 'expired', expired);
  check('…but its key can still be read to find a stored replay', typeof W.reviewKeyOf(old) === 'string' && W.reviewKeyOf(`${tamperedBody}.${sig}`) === null);

  console.log('Declaring on a matched order (number + the order e-mail)');
  const pending = await makeOrder({ status: 'pending', createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000) });
  const badReview = await reviewWithdrawal({ fields: fields({ email: 'not-an-email', orderNumber: pending.number }), source: 'public_form', token: null });
  check('the review step reports field errors and stores nothing', !badReview.ok && Boolean(badReview.fieldErrors?.email) && (await db.select().from(withdrawals)).length === 0, badReview);
  const first = await declare(fields({ orderNumber: pending.number.toLowerCase(), note: 'όλα τα προϊόντα' }));
  check('the confirmation returns a W- reference and the time to the second', first.confirmed.ok && /^W-\d{4,}$/.test(first.confirmed.reference) && /\d{2}:\d{2}:\d{2}/.test(first.confirmed.submittedAt), first.confirmed);
  if (!first.confirmed.ok) throw new Error('cannot go on without a declaration');
  const w1 = await byReference(first.confirmed.reference);
  check('stored with the order, «number_email», exactly as confirmed', w1.orderId === pending.id && w1.verification === 'number_email' && w1.note === 'όλα τα προϊόντα' && w1.email === 'buyer@example.com' && w1.source === 'public_form', w1);
  const heldOrder = await orderNow(pending.id);
  check('the open order is now on hold', heldOrder.withdrawalHold === true);
  const ev1 = await eventsOf(pending.id);
  check('the order history names the declaration (by the customer) and the hold', ev1.some((m) => m.includes(w1.reference)) && ev1.some((m) => m.includes('αναμονή')), ev1);
  const m1 = await mailsOf(w1.id);
  check('two mails queued: the receipt to the typed address and the shop notice (no owner notice: same address)', m1.length === 2 && m1.some((m) => m.kind === 'receipt' && m.toEmail === 'buyer@example.com') && m1.some((m) => m.kind === 'shop_notice'), m1.map((m) => m.kind));
  await flushAfter();
  const m1sent = await mailsOf(w1.id);
  check('both are sent right after the reply', m1sent.every((m) => m.sentAt !== null), m1sent.map((m) => [m.kind, m.attempts, m.lastError]));
  const receipt = outbox().find((f) => f.includes(`to: buyer@example.com`) && f.includes(w1.reference));
  check('the receipt carries the reference, the time to the second and the order number', Boolean(receipt) && /\d{2}:\d{2}:\d{2}/.test(receipt!) && receipt!.includes(pending.number));
  check('the shop notice goes to ORDERS_NOTIFY_EMAIL', outbox().some((f) => f.includes('to: shop-notify@example.com') && f.includes(w1.reference)));

  console.log('Replays and the limit');
  const replay = await confirmWithdrawal(first.review.ok ? first.review.token : '');
  check('the same confirmation again returns the SAME record (double click, lost reply)', replay.ok && replay.reference === w1.reference, replay);
  check('…and stores nothing new', (await db.select().from(withdrawals).where(eq(withdrawals.orderId, pending.id))).length === 1);
  await flushAfter();
  check('…and sends nothing twice', (await mailsOf(w1.id)).length === 2);
  await resetLimits();
  currentIp = '203.0.113.77';
  const flood: boolean[] = [];
  for (let i = 0; i < 11; i++) flood.push((await declare(fields({ email: `flood${i}@example.com`, purchaseDescription: `flood ${i}` }))).confirmed.ok);
  check('10 new declarations per 10 minutes from one address; the 11th is refused and says it was NOT recorded', flood.slice(0, 10).every(Boolean) && flood[10] === false, flood);
  const limitedReplay = await confirmWithdrawal(first.review.ok ? first.review.token : '');
  check('…a replay still answers while limited', limitedReplay.ok && limitedReplay.reference === w1.reference);
  await flushAfter();
  await resetLimits();
  const toOne: boolean[] = [];
  for (let i = 0; i < 6; i++) {
    currentIp = `198.51.100.${i + 10}`; // a new connection each time: only the address limit can stop it
    toOne.push((await declare(fields({ email: 'target@example.com', purchaseDescription: `to one address ${i}` }))).confirmed.ok);
  }
  check('5 receipts a day to one typed address; the 6th is refused, whatever the connection', toOne.slice(0, 5).every(Boolean) && toOne[5] === false, toOne);
  await resetLimits();
  const v6: boolean[] = [];
  for (let i = 0; i < 11; i++) {
    currentIp = `2001:db8:1:2::${(i + 1).toString(16)}`; // rotating inside one /64
    v6.push((await declare(fields({ email: `v6-${i}@example.com`, purchaseDescription: `v6 ${i}` }))).confirmed.ok);
  }
  check('IPv6: rotating addresses inside one /64 share the connection limit', v6.slice(0, 10).every(Boolean) && v6[10] === false, v6);
  await flushAfter();
  await resetLimits();
  currentIp = '203.0.113.51';
  const expiredConfirm = await confirmWithdrawal(W.signReview(draft, Date.now() - 3 * 60 * 60 * 1000));
  check('an expired, never-stored confirmation asks to confirm again (the form keeps the data)', !expiredConfirm.ok && expiredConfirm.expired === true, expiredConfirm);

  console.log('Unmatched, token and other-address declarations');
  const unmatched = await declare(fields({ email: 'someone@else.example', orderNumber: pending.number }));
  const wU = unmatched.confirmed.ok ? await byReference(unmatched.confirmed.reference) : null;
  check('a known number with a different e-mail is stored UNMATCHED, not refused', Boolean(wU) && wU!.orderId === null && wU!.verification === 'none', wU);
  const tokenOrder = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date() });
  const viaLink = await declare(fields({ email: 'other@example.net', orderNumber: tokenOrder.number }), 'order_page', tokenOrder.accessToken);
  const wT = viaLink.confirmed.ok ? await byReference(viaLink.confirmed.reference) : null;
  check('from the order page with its secret link: matched by «token», whatever e-mail is typed', wT?.orderId === tokenOrder.id && wT?.verification === 'token', wT);
  const mT = wT ? await mailsOf(wT.id) : [];
  check('…and the order\'s own address gets an owner notice', mT.some((m) => m.kind === 'owner_notice' && m.toEmail === tokenOrder.email), mT.map((m) => [m.kind, m.toEmail]));
  await flushAfter();
  const otherReceipt = outbox().find((f) => f.includes('to: other@example.net') && f.includes(wT!.reference));
  check('the receipt to another address does NOT list the order\'s products or amounts', Boolean(otherReceipt) && !otherReceipt!.includes('19,90'), otherReceipt?.slice(0, 200));
  const forged = await declare(fields({ email: 'x@example.org', orderNumber: tokenOrder.number }), 'order_page', 'withdraw-test-token-wrong-0000000');
  const wF = forged.confirmed.ok ? await byReference(forged.confirmed.reference) : null;
  check('a wrong link token is not proof: unmatched', wF?.orderId === null);
  const { customers } = await import('../src/lib/db/schema');
  const { createSession } = await import('../src/lib/auth/session');
  const [customer] = await db.insert(customers).values({ email: 'account-holder@example.com', passwordHash: 'x', emailVerifiedAt: new Date() }).returning();
  const accountOrder = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', customerId: customer.id, email: 'account-holder@example.com' });
  await createSession('customer', customer.id, customer.tokenVersion);
  const viaAccount = await declare(fields({ email: 'typed-other@example.com', orderNumber: accountOrder.number }));
  const wA = viaAccount.confirmed.ok ? await byReference(viaAccount.confirmed.reference) : null;
  check('signed in as the order\'s customer: matched by «account», whatever e-mail is typed', wA?.orderId === accountOrder.id && wA?.verification === 'account', wA);
  cookieJar.clear();
  await flushAfter();

  console.log('The hold');
  await resetLimits();
  const pay = await recordPayment(pending.id, { provider: 'test', ref: 'WD-PAY-1', amountCents: pending.totalCents });
  const paidHeld = await orderNow(pending.id);
  check('a payment landing on a held order is recorded, but the order does not move on', pay === 'held_withdrawal' && paidHeld.paymentStatus === 'paid' && paidHeld.status === 'pending' && paidHeld.paymentFlag === 'review', { pay, status: paidHeld.status, flag: paidHeld.paymentFlag });
  check('…with a ΠΡΟΣΟΧΗ line in the history', (await eventsOf(pending.id)).some((m) => m.startsWith('ΠΡΟΣΟΧΗ') && m.includes('υπαναχώρησης')));
  const unpaidHeld = await makeOrder({ status: 'pending', createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000) });
  await declare(fields({ email: unpaidHeld.email.toLowerCase(), orderNumber: unpaidHeld.number }));
  await flushAfter();
  await releaseAbandonedCardOrders();
  check('the 2-hour release does not cancel a held unpaid card order', (await orderNow(unpaidHeld.id)).status === 'pending');
  check('cancelOrder with requireUnpaid leaves it alone too', !(await cancelOrder(unpaidHeld.id, 'system', 'test', { requireUnpaid: true })) && (await orderNow(unpaidHeld.id)).status === 'pending');
  const { retryCardPayment } = await import('../src/app/(store)/checkout/actions');
  const retry = await retryCardPayment(unpaidHeld.number, unpaidHeld.accessToken);
  check('the buyer cannot start a new card payment on it', !retry.ok && retry.message.includes('υπαναχώρησης'), retry);
  const heldMailKinds = (await db.select({ kind: mailOutbox.kind }).from(mailOutbox).where(eq(mailOutbox.orderId, pending.id))).map((m) => m.kind);
  check('…the owner gets the payment alert, the buyer no «thank you» confirmation', heldMailKinds.includes('payment_alert') && !heldMailKinds.includes('order_confirmation'), heldMailKinds);
  const heldBank = await makeOrder({ status: 'pending', paymentMethod: 'bank_transfer', email: 'bank@example.com', createdAt: new Date(Date.now() - 10 * 86400_000) });
  await declare(fields({ email: 'bank@example.com', orderNumber: heldBank.number }));
  await flushAfter();
  await releaseExpiredBankTransferOrders();
  check('the bank-transfer expiry does not cancel a held order either', (await orderNow(heldBank.id)).status === 'pending' && (await orderNow(heldBank.id)).withdrawalHold === true);
  const completed = await makeOrder({ status: 'completed', paymentStatus: 'paid', receivedAt: new Date(Date.now() - 3 * 86400_000) });
  const late = await declare(fields({ email: 'buyer@example.com', orderNumber: completed.number }));
  check('a completed (received) order gets the declaration but no hold', late.confirmed.ok && (await orderNow(completed.id)).withdrawalHold === false);

  console.log('Admin');
  await resetLimits();
  const [admin] = await db.select().from(adminUsers);
  await createSession('admin', admin.id, admin.tokenVersion);
  const actions = await import('../src/app/admin/actions');
  const form = (f: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(f)) fd.append(k, v);
    return fd;
  };
  const statusForm = (o: { id: number; status: string; paymentStatus: string }, status: string, extra: Record<string, string> = {}) =>
    form({ id: String(o.id), status, loadedStatus: o.status, paymentStatus: o.paymentStatus, loadedPayment: o.paymentStatus, ...extra });
  const held = await orderNow(unpaidHeld.id);
  const refused = await actions.updateOrder(null, statusForm(held, 'confirmed'));
  check('a held order is not moved on by a plain save', refused?.ok === false && (await orderNow(held.id)).status === 'pending', refused);
  const overridden = await actions.updateOrder(null, statusForm(held, 'confirmed', { withdrawalOverride: 'on' }));
  check('…it is with the override ticked, and the history says so', overridden?.ok === true && (await orderNow(held.id)).status === 'confirmed' && (await eventsOf(held.id)).some((m) => m.includes('παρά') || m.includes('ενώ υπάρχει δήλωση')), overridden);
  const heldPaid = await orderNow(pending.id);
  const cancelled = await actions.updateOrder(null, statusForm(heldPaid, 'cancelled'));
  check('cancelling a held order needs no override', cancelled?.ok === true && (await orderNow(pending.id)).status === 'cancelled', cancelled);

  // a declaration arriving AFTER the admin page was loaded also stops the save
  const racing = await makeOrder({ status: 'confirmed', paymentStatus: 'paid' });
  const loadedBefore = await orderNow(racing.id);
  await declare(fields({ email: 'buyer@example.com', orderNumber: racing.number }));
  await flushAfter();
  const raced = await actions.updateOrder(null, statusForm(loadedBefore, 'shipped'));
  check('a declaration made while the admin page was open still stops «Απεστάλη»', raced?.ok === false && (await orderNow(racing.id)).status === 'confirmed', raced);

  const toComplete = await makeOrder({ status: 'shipped', paymentStatus: 'paid', createdAt: new Date(Date.now() - 5 * 86400_000) });
  const done = await actions.updateOrder(null, statusForm(toComplete, 'completed', { loadedReceivedAt: '', receivedAt: '' }));
  const completedNow = await orderNow(toComplete.id);
  check('«Ολοκληρώθηκε» without a receipt date fills in today', done?.ok === true && completedNow.receivedAt !== null && formatAthensDate(completedNow.receivedAt) === formatAthensDate(new Date()), [done, completedNow.receivedAt]);
  const yesterday = formatAthensDate(new Date(Date.now() - 86400_000));
  const corrected = await actions.updateOrder(null, form({ id: String(toComplete.id), status: 'completed', loadedStatus: 'completed', paymentStatus: 'paid', loadedPayment: 'paid', loadedReceivedAt: String(completedNow.receivedAt!.getTime()), receivedAt: yesterday }));
  check('the receipt date can be corrected', corrected?.ok === true && formatAthensDate((await orderNow(toComplete.id)).receivedAt) === yesterday, corrected);
  const stale = await actions.updateOrder(null, form({ id: String(toComplete.id), status: 'completed', loadedStatus: 'completed', paymentStatus: 'paid', loadedPayment: 'paid', loadedReceivedAt: String(completedNow.receivedAt!.getTime()), receivedAt: formatAthensDate(new Date(Date.now() - 3 * 86400_000)) }));
  check('…but a stale tab cannot overwrite a correction made meanwhile', stale?.ok === false && formatAthensDate((await orderNow(toComplete.id)).receivedAt) === yesterday, stale);
  const future = await actions.updateOrder(null, form({ id: String(toComplete.id), status: 'completed', loadedStatus: 'completed', paymentStatus: 'paid', loadedPayment: 'paid', receivedAt: formatAthensDate(new Date(Date.now() + 3 * 86400_000)) }));
  check('a future receipt date is refused', future?.ok === false, future);

  // resolve: the hold lifts only when no open declaration is left
  const racingNow = await orderNow(racing.id);
  check('(the racing order is held)', racingNow.withdrawalHold === true);
  const [wRacing] = await db.select().from(withdrawals).where(eq(withdrawals.orderId, racing.id));
  const noReason = await actions.resolveWithdrawal(null, form({ id: String(wRacing.id), orderId: String(racing.id), outcome: 'not_eligible' }));
  check('«not eligible» needs a note', noReason?.ok === false);
  const resolved = await actions.resolveWithdrawal(null, form({ id: String(wRacing.id), orderId: String(racing.id), outcome: 'refunded_full', resolutionNote: 'Viva refund 123' }));
  check('resolving the only declaration lifts the hold', resolved?.ok === true && (await orderNow(racing.id)).withdrawalHold === false, resolved);
  check('…and resolving twice says so', (await actions.resolveWithdrawal(null, form({ id: String(wRacing.id), outcome: 'refunded_full' })))?.ok === false);

  // two declarations on one order: the hold lifts only when BOTH are handled
  await resetLimits();
  const twice = await makeOrder({ status: 'confirmed', paymentStatus: 'pending', paymentMethod: 'cod', email: 'twice@example.com' });
  await declare(fields({ email: 'twice@example.com', orderNumber: twice.number }));
  await declare(fields({ email: 'twice@example.com', orderNumber: twice.number, note: 'δεύτερη φορά' }));
  await flushAfter();
  const [d1, d2] = await db.select().from(withdrawals).where(eq(withdrawals.orderId, twice.id)).orderBy(withdrawals.id);
  await actions.resolveWithdrawal(null, form({ id: String(d1.id), orderId: String(twice.id), outcome: 'duplicate' }));
  check('two declarations: resolving one leaves the hold', (await orderNow(twice.id)).withdrawalHold === true);
  const unpaidOutcome = await actions.resolveWithdrawal(null, form({ id: String(d2.id), orderId: String(twice.id), outcome: 'cancelled_unpaid' }));
  check('…resolving the other («cancelled without payment», no refund pretended) lifts it', unpaidOutcome?.ok === true && (await orderNow(twice.id)).withdrawalHold === false, unpaidOutcome);

  // a wrong match is undone; a declaration made with the order's own link is not
  const wrongly = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', email: 'wrongly@example.com' });
  const wrongDecl = await declare(fields({ email: 'wrongly@example.com', orderNumber: wrongly.number }));
  await flushAfter();
  const wW = wrongDecl.confirmed.ok ? await byReference(wrongDecl.confirmed.reference) : null;
  const detached = await actions.detachWithdrawal(null, form({ id: String(wW!.id), orderId: String(wrongly.id) }));
  check('a number + e-mail match can be detached: unmatched again, hold lifted', detached?.ok === true && (await byReference(wW!.reference)).orderId === null && (await orderNow(wrongly.id)).withdrawalHold === false, detached);
  const keptLink = await actions.detachWithdrawal(null, form({ id: String(wT!.id), orderId: String(tokenOrder.id) }));
  check('…one made from the order\'s secret link cannot', keptLink?.ok === false && (await byReference(wT!.reference)).orderId === tokenOrder.id);

  // attach: an unmatched declaration tied to an open order holds it
  const openForAttach = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', email: 'attach@example.com' });
  const attachResult = await actions.attachWithdrawal(null, form({ id: String(wU!.id), orderNumber: openForAttach.number.toLowerCase() }));
  check('attaching an unmatched declaration links it and holds the open order', attachResult?.ok === true && (await byReference(wU!.reference)).orderId === openForAttach.id && (await orderNow(openForAttach.id)).withdrawalHold === true, attachResult);
  check('…and it cannot be attached twice', (await actions.attachWithdrawal(null, form({ id: String(wU!.id), orderNumber: openForAttach.number })))?.ok === false);

  console.log('Refund mails to the customer');
  await resetLimits();
  /** outbox files by name: a new file need not sort last (same millisecond, address in the name) */
  const outboxFiles = () => {
    try {
      return readdirSync(path.join(dir, 'outbox'));
    } catch {
      return [];
    }
  };
  const newFiles = (mark: Set<string>) => outboxFiles().filter((f) => !mark.has(f)).map((f) => readFileSync(path.join(dir, 'outbox', f), 'utf8'));
  const outboxMark = () => new Set(outboxFiles());
  /** the refund mails written to the outbox since `mark`, as { to, html } */
  const refundFilesSince = (mark: Set<string>) =>
    newFiles(mark)
      .filter((f) => /subject: (Επιστροφή|Μερική επιστροφή) χρημάτων/.test(f))
      .map((f) => ({ to: /<!-- to: (\S+) \|/.exec(f)?.[1] ?? '', html: f }));
  const refundForm = (o: { id: number; status: string; paymentStatus: string }, extra: Record<string, string> = {}) =>
    form({ id: String(o.id), status: o.status, loadedStatus: o.status, paymentStatus: 'refunded', loadedPayment: o.paymentStatus, ...extra });
  const declareOn = async (o: { id: number; number: string; email: string }) => {
    await declare(fields({ email: o.email.toLowerCase(), orderNumber: o.number }));
    await flushAfter();
    return (await db.select().from(withdrawals).where(eq(withdrawals.orderId, o.id)).orderBy(withdrawals.id)).at(-1)!;
  };

  // the order page: «Επιστροφή χρημάτων» with «Ενημέρωση του πελάτη»
  const rf1 = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'refund1@example.com', totalCents: 4590 });
  let mark = outboxMark();
  const rf1Saved = await actions.updateOrder(null, refundForm(rf1, { notify: 'on' }));
  const rf1Mails = refundFilesSince(mark);
  check('order page: marking the payment refunded with «Ενημέρωση» mails the customer, with the amount', rf1Saved?.ok === true && rf1Mails.length === 1 && rf1Mails[0].to === 'refund1@example.com' && rf1Mails[0].html.includes('45,90') && rf1Mails[0].html.includes(rf1.number), [rf1Saved, rf1Mails.map((m) => m.to)]);
  check('…card: says the money goes back to the card', rf1Mails[0]?.html.includes('στην κάρτα'));
  check('…the history says it was sent, and the refund is marked as told', (await eventsOf(rf1.id)).some((m) => m.includes('Στάλθηκε ενημέρωση επιστροφής χρημάτων')) && (await orderNow(rf1.id)).refundNotifiedAt !== null);

  const rf2 = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'refund2@example.com' });
  mark = outboxMark();
  await actions.updateOrder(null, refundForm(rf2));
  check('…without «Ενημέρωση» nothing is sent', refundFilesSince(mark).length === 0 && (await orderNow(rf2.id)).refundNotifiedAt === null);

  const rf3 = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', email: 'refund3@example.com' });
  mark = outboxMark();
  const rf3Saved = await actions.updateOrder(null, refundForm(rf3, { status: 'cancelled', notify: 'on' }));
  const rf3All = newFiles(mark).filter((f) => f.includes('refund3@example.com'));
  check('refund + cancel in one save: ONE mail, which says both', rf3Saved?.ok === true && rf3All.length === 1 && rf3All[0].includes('ακυρώθηκε') && /subject: Επιστροφή χρημάτων/.test(rf3All[0]), rf3All.length);

  // a declaration resolved as a partial refund
  const rp = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'partial@example.com', totalCents: 3000 });
  const wP = await declareOn(rp);
  const noAmount = await actions.resolveWithdrawal(null, form({ id: String(wP.id), orderId: String(rp.id), outcome: 'refunded_partial', resolutionNote: 'ένα από τα δύο', notifyRefund: 'on' }));
  check('«μέρος των χρημάτων» needs the amount', noAmount?.ok === false && (await byReference(wP.reference)).resolvedAt === null, noAmount);
  const badAmount = await actions.resolveWithdrawal(null, form({ id: String(wP.id), orderId: String(rp.id), outcome: 'refunded_partial', resolutionNote: 'x', refundAmount: '12,5,0', notifyRefund: 'on' }));
  check('…an amount that is not one is refused', badAmount?.ok === false, badAmount);
  const tooMuch = await actions.resolveWithdrawal(null, form({ id: String(wP.id), orderId: String(rp.id), outcome: 'refunded_partial', resolutionNote: 'x', refundAmount: '30,01', notifyRefund: 'on' }));
  check('…more than the order total is refused', tooMuch?.ok === false && (await byReference(wP.reference)).resolvedAt === null, tooMuch);
  mark = outboxMark();
  const partialDone = await actions.resolveWithdrawal(null, form({ id: String(wP.id), orderId: String(rp.id), outcome: 'refunded_partial', resolutionNote: 'ένα από τα δύο', refundAmount: '12,50', notifyRefund: 'on' }));
  const partialMails = refundFilesSince(mark);
  const wPDone = await byReference(wP.reference);
  check('a partial refund is saved with its amount and mails the customer at once', partialDone?.ok === true && wPDone.refundCents === 1250 && partialMails.length === 1 && partialMails[0].to === 'partial@example.com' && partialMails[0].html.includes('12,50') && partialMails[0].html.includes('μέρος'), [partialDone, wPDone.refundCents, partialMails.length]);
  check('…the internal note is not in the mail', !partialMails[0]?.html.includes('ένα από τα δύο'));
  check('…the notice is a queued row, sent, shown with the declaration', (await mailsOf(wP.id)).some((m) => m.kind === 'refund_notice' && m.sentAt !== null && m.toEmail === 'partial@example.com'));
  check('…a part does not count as «told about the whole refund»', (await orderNow(rp.id)).refundNotifiedAt === null);
  mark = outboxMark();
  await actions.updateOrder(null, refundForm(await orderNow(rp.id), { notify: 'on' }));
  const restMail = refundFilesSince(mark);
  check('the rest refunded later from the order page: the mail says 17,50 and names the earlier 12,50', restMail.length === 1 && restMail[0].html.includes('17,50') && restMail[0].html.includes('12,50'), restMail.map((m) => m.html.length));

  // a full refund marked on the order page first, then the declaration resolved as «all»: no second mail
  const rb = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'both@example.com', totalCents: 2000 });
  const wB = await declareOn(rb);
  await actions.updateOrder(null, refundForm(await orderNow(rb.id), { notify: 'on' }));
  mark = outboxMark();
  const bothDone = await actions.resolveWithdrawal(null, form({ id: String(wB.id), orderId: String(rb.id), outcome: 'refunded_full', notifyRefund: 'on' }));
  check('order page first, declaration «all» second: no second mail, and the owner is told why', bothDone?.ok === true && refundFilesSince(mark).length === 0 && !(await mailsOf(wB.id)).some((m) => m.kind === 'refund_notice') && /ήδη ενημερωθεί/.test(bothDone?.message ?? ''), bothDone);
  check('…the amount defaults to the order total', (await byReference(wB.reference)).refundCents === 2000);

  // the other way round: the declaration first, then the order page
  const rr = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'reverse@example.com', totalCents: 2500 });
  const wR = await declareOn(rr);
  mark = outboxMark();
  await actions.resolveWithdrawal(null, form({ id: String(wR.id), orderId: String(rr.id), outcome: 'refunded_full', notifyRefund: 'on' }));
  const fullFirst = refundFilesSince(mark);
  check('declaration «all» first: one mail with the order total', fullFirst.length === 1 && fullFirst[0].to === 'reverse@example.com' && fullFirst[0].html.includes('25,00'), fullFirst.length);
  mark = outboxMark();
  await actions.updateOrder(null, refundForm(await orderNow(rr.id), { notify: 'on' }));
  check('…then «Επιστροφή χρημάτων» on the order page sends nothing more, and the history says why', refundFilesSince(mark).length === 0 && (await eventsOf(rr.id)).some((m) => m.includes('Δεν στάλθηκε δεύτερο e-mail επιστροφής')));

  // no e-mail asked; an outcome that is not a refund keeps no amount; an unmatched declaration goes to the typed address
  const rq = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'quiet@example.com' });
  const wQ = await declareOn(rq);
  await actions.resolveWithdrawal(null, form({ id: String(wQ.id), orderId: String(rq.id), outcome: 'refunded_full' }));
  check('«Ενημέρωση» unticked on the declaration: no refund notice', !(await mailsOf(wQ.id)).some((m) => m.kind === 'refund_notice') && (await orderNow(rq.id)).refundNotifiedAt === null);
  const rn = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'noteligible@example.com' });
  const wN = await declareOn(rn);
  await actions.resolveWithdrawal(null, form({ id: String(wN.id), orderId: String(rn.id), outcome: 'not_eligible', resolutionNote: 'μετά τις 14 ημέρες', refundAmount: '5', notifyRefund: 'on' }));
  check('an outcome that is not a refund keeps no amount and mails nothing', (await byReference(wN.reference)).refundCents === null && !(await mailsOf(wN.id)).some((m) => m.kind === 'refund_notice'));
  await resetLimits();
  const loose = await declare(fields({ email: 'loose@example.com', purchaseDescription: 'λάδι 4L από το κατάστημα' }));
  await flushAfter();
  const wL = loose.confirmed.ok ? await byReference(loose.confirmed.reference) : null;
  mark = outboxMark();
  await actions.resolveWithdrawal(null, form({ id: String(wL!.id), orderId: '', outcome: 'refunded_full', notifyRefund: 'on' }));
  const looseMail = refundFilesSince(mark);
  check('an unmatched declaration: the notice goes to the typed address, names the declaration, no amount invented', looseMail.length === 1 && looseMail[0].to === 'loose@example.com' && looseMail[0].html.includes(wL!.reference) && !looseMail[0].html.includes('Ποσό επιστροφής'), looseMail.length);

  // a failed order-page refund mail gives the claim back, so the declaration can still tell the buyer
  const rfail = await makeOrder({ status: 'completed', paymentStatus: 'paid', email: 'failmail@example.com' });
  const fetchBefore = globalThis.fetch;
  process.env.RESEND_API_KEY = 're_test_failing';
  process.env.MAIL_FROM = 'Oil Center <no-reply@oilcenter.gr>';
  globalThis.fetch = (async () => new Response('{"message":"service down"}', { status: 503 })) as typeof fetch;
  const failSave = await actions.updateOrder(null, refundForm(rfail, { notify: 'on' }));
  globalThis.fetch = fetchBefore;
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM;
  check('a refund mail that fails: the save still succeeds, the history says ΑΠΟΤΥΧΙΑ, the refund is not marked as told', failSave?.ok === true && (await orderNow(rfail.id)).paymentStatus === 'refunded' && (await orderNow(rfail.id)).refundNotifiedAt === null && (await eventsOf(rfail.id)).some((m) => m.includes('ΑΠΟΤΥΧΙΑ αποστολής e-mail επιστροφής')));

  console.log('Mail failures are visible at once and retried');
  await resetLimits();
  const realFetch = globalThis.fetch;
  process.env.RESEND_API_KEY = 're_test_failing';
  process.env.MAIL_FROM = 'Oil Center <no-reply@oilcenter.gr>';
  globalThis.fetch = (async () => new Response('{"message":"service down"}', { status: 503 })) as typeof fetch;
  const failingDecl = await declare(fields({ purchaseDescription: 'mail failure test' }));
  await flushAfter();
  const wM = failingDecl.confirmed.ok ? await byReference(failingDecl.confirmed.reference) : null;
  const failed = wM ? await mailsOf(wM.id) : [];
  check('a failed send is counted, kept with its reason and scheduled again', failed.length === 2 && failed.every((m) => m.sentAt === null && m.attempts === 1 && m.nextAttemptAt !== null && Boolean(m.lastError)), failed.map((m) => [m.attempts, m.lastError]));
  check('…the error does not quote the recipient', failed.every((m) => !m.lastError!.includes('buyer@example.com')));
  check('…and the dashboard counts it from the FIRST failure', (await failingWithdrawalMailCount()) >= 2);
  check('the sweep does not retry before the back-off', (await deliverPendingWithdrawalMail()) === 0);
  globalThis.fetch = realFetch;
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM;
  const [claimedRow] = await mailsOf(wM!.id);
  await db.update(withdrawalMails).set({ claimedAt: new Date() }).where(eq(withdrawalMails.id, claimedRow.id));
  const whileClaimed = await resendWithdrawalMail(wM!.id);
  const claimedAfter = (await mailsOf(wM!.id)).find((m) => m.id === claimedRow.id)!;
  check('«Αποστολή ξανά» leaves a mail another sender is working on alone, and says one is still unsent', whileClaimed.sent === 1 && whileClaimed.unsent === 1 && claimedAfter.sentAt === null && claimedAfter.attempts === 1, whileClaimed);
  await db.update(withdrawalMails).set({ claimedAt: new Date(Date.now() - 11 * 60 * 1000) }).where(eq(withdrawalMails.id, claimedRow.id));
  const resent = await resendWithdrawalMail(wM!.id);
  check('…a stale claim is taken over and sent', resent.sent === 1 && resent.unsent === 0 && (await mailsOf(wM!.id)).every((m) => m.sentAt !== null), resent);
  const failedAt = new Date(Date.now() - 40 * 86400_000);
  const [oldFail] = await db.insert(withdrawalMails).values({ withdrawalId: wM!.id, kind: 'shop_notice', toEmail: null, attempts: 27, givenUpAt: failedAt, createdAt: failedAt, lastError: 'old' }).returning();
  const failingBefore = await failingWithdrawalMailCount();
  check('a failure older than 30 days no longer keeps the dashboard red', failingBefore === 0, failingBefore);
  await db.delete(withdrawalMails).where(eq(withdrawalMails.id, oldFail.id));

  console.log('The 14 days');
  const recv = parseAthensDate('2026-12-01', 'start')!;
  const deadline = W.withdrawalDeadline(new Date(recv.getTime() + 15 * 3600_000))!;
  check('received 1 December → the period ends at the end of 15 December, Athens time', formatAthensDate(deadline) === '2026-12-15' && formatAthensDate(new Date(deadline.getTime() + 1)) === '2026-12-16', deadline.toISOString());
  const dst = athensEndOfDayAfter(parseAthensDate('2026-03-20', 'start')!, 14);
  check('…across the spring clock change too (20 March → 3 April)', formatAthensDate(dst) === '2026-04-03' && formatAthensDate(new Date(dst.getTime() + 1)) === '2026-04-04', dst.toISOString());
  const satEnd = W.withdrawalDeadline(parseAthensDate('2026-12-12', 'start')!)!;
  check('a 14th day on Saturday 26 December (also a holiday) moves to Monday 28 December', formatAthensDate(satEnd) === '2026-12-28', formatAthensDate(satEnd));
  const easterEnd = W.withdrawalDeadline(parseAthensDate('2026-03-29', 'start')!)!;
  check('…Orthodox Easter Sunday 12 April and Easter Monday move it to Tuesday 14 April', formatAthensDate(easterEnd) === '2026-04-14', formatAthensDate(easterEnd));
  check('Greek movable holidays 2026: Clean Monday 23/2, Good Friday 10/4, Whit Monday 1/6; an ordinary Tuesday is a working day', ['2026-02-23', '2026-04-10', '2026-06-01'].every(W.isGreekNonWorkingDay) && !W.isGreekNonWorkingDay('2026-12-15'));
  const { formatDateTimeSeconds } = await import('../src/lib/utils');
  check('receipt times carry the UTC offset (the repeated October hour is unambiguous)', formatDateTimeSeconds(new Date('2026-10-25T00:30:00Z')) !== formatDateTimeSeconds(new Date('2026-10-25T01:30:00Z')) && formatDateTimeSeconds(new Date('2026-10-25T00:30:00Z')).includes('GMT+03:00'));
  const recvOrder = { receivedAt: recv, status: 'completed' as const };
  check('inside on the last evening, outside the next morning', W.windowStatus(parseAthensDate('2026-12-15', 'end')!, recvOrder) === 'inside' && W.windowStatus(parseAthensDate('2026-12-16', 'start')!, recvOrder) === 'outside');
  check('an order not yet received: «before receipt», never «late»', W.windowStatus(new Date(), { receivedAt: null, status: 'confirmed' }) === 'before_receipt');
  check('a completed order without a receipt date: «unknown»', W.windowStatus(new Date(), { receivedAt: null, status: 'completed' }) === 'unknown');

  console.log('Visibility');
  check('the footer link shows whenever this visitor can order', await W.withdrawalLinkVisible(true));
  const anyReal = await W.hasRealOrders();
  check('…and with ordering closed it follows whether a real order exists', (await W.withdrawalLinkVisible(false)) === anyReal);

  console.log('Cleanup');
  await db.delete(withdrawals);
  for (const id of createdOrderIds) await db.delete(orders).where(eq(orders.id, id));
  await db.delete(customers).where(eq(customers.id, customer.id));
  check('the rows of this run are gone', (await db.select().from(withdrawals)).length === 0 && (await db.select().from(orders).where(and(eq(orders.id, createdOrderIds[0])))).length === 0);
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
