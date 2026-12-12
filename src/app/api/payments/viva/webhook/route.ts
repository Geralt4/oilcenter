import { NextResponse } from 'next/server';
import { commerceEnabled } from '@/lib/commerce-flag';
import { readTextLimited } from '@/lib/form-size';
import { addOrderEvent } from '@/lib/orders';
import { findOrderByPayment, setAttemptStatus } from '@/lib/payments/attempts';
import { reportUnmatchedPayment, settleCardPayment } from '@/lib/payments/settle';
import { vivaRetrieveTransaction, vivaTransactionIsOurs, vivaWebhookIpAllowed, vivaWebhookVerificationKeyCached } from '@/lib/payments/viva';
import { clientIp, rateLimit } from '@/lib/rate-limit';

const EVENT_PAYMENT_CREATED = 1796;
const EVENT_PAYMENT_FAILED = 1798;

/**
 * Viva verifies the endpoint once with a GET that must answer {"Key": "<verification key>"}. It has to stay open (Viva cannot log in),
 * so it is limited per address and the key is kept for a few minutes: the URL cannot be used to make the shop call Viva over and over.
 * The webhook IP allow-list applies to the POST only: a wrong list must not stop the webhook from being registered.
 */
export async function GET() {
  if (!commerceEnabled()) return NextResponse.json({ error: 'commerce_disabled' }, { status: 503 });
  const limited = await rateLimit(`viva-webhook-verify:${await clientIp()}`, 10, 60 * 1000);
  if (!limited.ok) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': String(limited.retryAfterSec) } });
  try {
    return NextResponse.json({ Key: await vivaWebhookVerificationKeyCached() });
  } catch (err) {
    console.error('[viva] webhook verification failed', err);
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }
}

/**
 * "Transaction Payment Created" (EventTypeId 1796) and "Transaction Failed" (1798). The payload is treated as a hint only:
 * the transaction is re-read from Viva's API before anything is recorded, which also makes a forged webhook harmless.
 * Viva retries any non-2xx answer once an hour for a day, so every outcome here is safe to repeat.
 */
export async function POST(request: Request) {
  if (!commerceEnabled()) return NextResponse.json({ error: 'commerce_disabled' }, { status: 503 });
  // Viva webhook events are small JSON payloads; keep the raw text (for the 16-digit OrderCode regex) under a streaming 64 KB cap.
  const body = await readTextLimited(request, 64 * 1024);
  if (!body.ok) return NextResponse.json({ error: body.tooLarge ? 'too_large' : 'bad_json' }, { status: body.tooLarge ? 413 : 400 });
  const text = body.text;
  let payload: { EventTypeId?: number; EventData?: { TransactionId?: string; StatusId?: string } };
  try {
    const parsed: unknown = JSON.parse(text);
    // "null", a number or an array parse fine but are not an event
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NextResponse.json({ error: 'bad_json' }, { status: 400 });
    payload = parsed;
  } catch {
    return NextResponse.json({ error: 'bad_json' }, { status: 400 });
  }
  const ip = await clientIp();
  if (!vivaWebhookIpAllowed(ip)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const eventType = payload.EventTypeId;
  if (eventType !== EVENT_PAYMENT_CREATED && eventType !== EVENT_PAYMENT_FAILED) return NextResponse.json({ ok: true, ignored: true });

  const transactionId = typeof payload.EventData?.TransactionId === 'string' ? payload.EventData.TransactionId : '';
  // OrderCode exceeds Number.MAX_SAFE_INTEGER: take it from the raw text, never from the parsed number.
  const orderCode = text.match(/"OrderCode"\s*:\s*"?(\d{10,20})"?/)?.[1] ?? '';
  if (!transactionId || !orderCode) return NextResponse.json({ error: 'missing_fields' }, { status: 400 });

  // Every accepted event costs a call to Viva's API: a flood of well-formed ones must not turn into a flood of calls.
  const limited = await rateLimit(`viva-webhook:${ip}`, 60, 60 * 1000);
  if (!limited.ok) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': String(limited.retryAfterSec) } });

  try {
    const tx = await vivaRetrieveTransaction(transactionId);
    // Money taken through another channel of the same Viva account is reported here too: it is not ours.
    if (!vivaTransactionIsOurs(tx)) {
      console.warn(`[viva] transaction ${transactionId} belongs to payment source ${tx.sourceCode}, not ours: ignored`);
      return NextResponse.json({ ok: true, ignored: true });
    }
    // Viva says the payment finished but the read-back does not: Viva's own data lags for a moment. Answering 200 would end
    // the retries and could lose the payment (a buyer who closed the tab is never settled), so ask for another delivery.
    if (eventType === EVENT_PAYMENT_CREATED && !tx.paid && payload.EventData?.StatusId === 'F') {
      console.warn(`[viva] webhook ${transactionId} reports a finished payment but the read-back says ${tx.statusId || 'nothing'}: asking Viva to retry`);
      return NextResponse.json({ error: 'retry' }, { status: 500 });
    }
    if (tx.orderCode !== orderCode) return NextResponse.json({ ok: true });
    const order = await findOrderByPayment('viva', orderCode, tx.merchantTrns);
    if (!order) {
      // Money for a checkout we cannot match to an order is kept and the shop is told; a failed one is only a log line.
      if (tx.paid) await reportUnmatchedPayment({ provider: 'viva', orderCode, transactionId, merchantTrns: tx.merchantTrns, amountCents: tx.amountCents, currency: tx.currency });
      else console.warn(`[viva] failed transaction ${transactionId} for order code ${orderCode} matches no order`);
      return NextResponse.json({ ok: true });
    }

    if (eventType === EVENT_PAYMENT_CREATED) {
      if (tx.paid) {
        await settleCardPayment(order, { provider: 'viva', ref: transactionId, amountCents: tx.amountCents, currency: tx.currency, attemptRef: orderCode });
      } else if (tx.statusId === 'A' && (await setAttemptStatus('viva', orderCode, 'processing', transactionId, ['created', 'failed']))) {
        // Delayed payment still settling (e.g. IRIS, including after an earlier declined card on the same checkout):
        // mark processing so retryCardPayment and the 2-hour sweep leave it alone.
        await addOrderEvent(order.id, 'payment', `Η πληρωμή είναι σε επεξεργασία: δεν έχει εισπραχθεί ακόμη (viva, αναφορά ${transactionId}).`);
      }
    } else if (!tx.paid && tx.statusId === 'A') {
      // "Failed", but Viva's own read-back still says pending (e.g. IRIS still settling): the event is forged or Viva's data
      // lags. Failing the attempt now would unlock a second payment and the 2-hour cancel while the first can still settle,
      // so nothing changes and Viva is asked for another delivery, as for the lagging 1796 above.
      console.warn(`[viva] webhook 1798 for ${transactionId}, but the read-back still says pending: asking Viva to retry`);
      return NextResponse.json({ error: 'retry' }, { status: 500 });
    } else if (!tx.paid && order.paymentStatus !== 'paid') {
      // One event per transition: a created attempt fails directly, while a processing attempt (e.g. IRIS) is only released
      // by its OWN failure — a late 1798 for an earlier declined card on the same checkout must not undo a pending IRIS payment.
      const moved =
        (await setAttemptStatus('viva', orderCode, 'failed', transactionId, ['created'])) ||
        (await setAttemptStatus('viva', orderCode, 'failed', transactionId, ['processing'], undefined, transactionId));
      if (moved) {
        await addOrderEvent(order.id, 'payment', `Η πληρωμή με κάρτα απέτυχε (viva, αναφορά ${transactionId}).`);
      }
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[viva] webhook processing failed', err);
    return NextResponse.json({ error: 'retry' }, { status: 500 }); // Viva retries on non-2xx
  }
}
