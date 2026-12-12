import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Check, CircleAlert, CircleCheck, Navigation, Phone } from 'lucide-react';
import { AvailabilityTag } from '@/components/store/availability';
import { ClearCart, ClearCheckoutDraft } from '@/components/store/clear-cart';
import { RetryPayment } from '@/components/store/retry-payment';
import { VivaLogo } from '@/components/store/viva-logo';
import { WithdrawalForm } from '@/components/store/withdrawal-form';
import { buttonClass } from '@/components/ui/button';
import { getCustomer } from '@/lib/auth/session';
import { commerceEnabled } from '@/lib/commerce-flag';
import type { OrderStatus } from '@/lib/db/schema';
import { getOrderByNumber, ORDER_STATUS_LABELS, PAYMENT_STATUS_LABELS } from '@/lib/orders';
import { safeEqual } from '@/lib/secure-compare';
import { confirmationMailState, type ConfirmationMailState } from '@/lib/payments/mail-delivery';
import { formatIban } from '@/lib/iban';
import { cardProvider } from '@/lib/payments';
import { hasProcessingPayment } from '@/lib/payments/attempts';
import { PAYMENT_LABELS, SHIPPING_LABELS } from '@/lib/pricing';
import { fullAddress, mapsDirectionsUrl } from '@/lib/settings';
import { getSettings } from '@/lib/settings.server';
import { cn, formatDate, formatDateTime, formatPrice, telHref } from '@/lib/utils';
import { bankTransferExpiryNotice } from '@/lib/order-ageing';
import { WITHDRAW_LINK_LABEL, WITHDRAWAL_WINDOW_DAYS } from '@/lib/withdrawal-labels';
import { withdrawalsOfOrders } from '@/lib/withdrawals';

// the address carries the secret access token: nothing this page links to or loads may receive it as a Referer (next.config.ts sends the same header)
export const metadata: Metadata = { title: 'Η παραγγελία σας', robots: { index: false, follow: false }, referrer: 'no-referrer' };

type Props = { params: Promise<{ number: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function OrderPage({ params, searchParams }: Props) {
  if (!commerceEnabled()) redirect('/');
  const [{ number }, sp] = await Promise.all([params, searchParams]);
  const token = typeof sp.t === 'string' ? sp.t : '';
  const [order, settings, customer] = await Promise.all([getOrderByNumber(number.toUpperCase()), getSettings(), getCustomer()]);

  // Knowing an order number is not enough: either hold its secret link or be its logged-in owner.
  const byToken = Boolean(order && token.length > 10 && safeEqual(token, order.accessToken));
  const allowed = order && (byToken || (customer && order.customerId === customer.id));
  if (!order || !allowed) notFound();
  const declarations = await withdrawalsOfOrders([order.id]);

  const { shop, payments } = settings;
  const pickup = order.shippingMethod === 'pickup';
  const steps: Array<{ key: OrderStatus; label: string }> = [
    { key: 'pending', label: 'Καταχωρήθηκε' },
    { key: 'confirmed', label: 'Επιβεβαιώθηκε' },
    pickup ? { key: 'ready_for_pickup', label: 'Έτοιμη για παραλαβή' } : { key: 'shipped', label: 'Απεστάλη' },
    { key: 'completed', label: 'Ολοκληρώθηκε' },
  ];
  const rank: Record<OrderStatus, number> = { pending: 0, confirmed: 1, processing: 1, shipped: 2, ready_for_pickup: 2, completed: 3, cancelled: -1 };
  const current = rank[order.status];

  const justPlaced = sp.placed === '1' || sp.payment === 'success';
  // What the thank-you box may say about the confirmation e-mail. A card order's mail is queued with the payment (so ask the queue);
  // any other order's was sent while placing it, and a failure comes back as mail=0.
  const mailState: ConfirmationMailState = !justPlaced ? 'none' : order.paymentMethod === 'card' ? await confirmationMailState(order.id) : sp.mail === '0' ? 'failed' : 'sent';
  const paymentProblem = sp.payment === 'failed' || sp.payment === 'cancelled';
  // placeOrder cancelled the order because the card payment could not even be started (nothing was charged): it says so
  // and sends the buyer back to the checkout, where the cart is still filled. No retry button: the order is cancelled.
  const cardUnavailable = sp.payment === 'unavailable' && order.paymentMethod === 'card' && order.status === 'cancelled' && order.paymentStatus === 'pending';
  // the gateway took the payment but has not settled it yet (e.g. IRIS): no retry button, or the buyer pays twice. Read from the
  // stored attempt: the return routes send the buyer to /order-status, so this page never gets a ?payment=pending of its own.
  const paymentProcessing = order.paymentMethod === 'card' && (await hasProcessingPayment(order.id));
  // only a payment that is still open asks for a card: a REFUNDED order must not offer to be paid again
  const unpaidCard = order.paymentMethod === 'card' && (order.paymentStatus === 'pending' || order.paymentStatus === 'failed') && order.status !== 'cancelled';
  // a flagged unpaid order may already have been charged (wrong amount / currency): it waits for the owner, never for a new payment
  const paymentUnderReview = unpaidCard && order.paymentFlag !== null && !order.withdrawalHold;
  // the buyer withdrew before paying: no «pay again» anywhere (retryCardPayment refuses it too), the shop gets in touch
  const heldForWithdrawal = order.withdrawalHold;
  const awaitingCard = unpaidCard && !paymentUnderReview && !paymentProcessing && !heldForWithdrawal;

  // The cart is emptied here, not in the checkout form: only when the order is shown as placed or paid, or paid and still settling.
  const clearCart = !heldForWithdrawal && ((justPlaced && !unpaidCard) || (paymentProcessing && unpaidCard));

  return (
    <div className="container-page max-w-4xl py-8 sm:py-12">
      {/* what the buyer typed stays when the card payment could not start: «Ολοκλήρωση παραγγελίας» opens a filled form */}
      {!cardUnavailable && <ClearCheckoutDraft />}
      {clearCart && <ClearCart />}
      {justPlaced && !unpaidCard && !heldForWithdrawal && (
        // green for «all went well»; amber when the confirmation mail could not be sent (the order itself is fine, the buyer needs to keep its number)
        <div id="order-thanks" role="status" className={cn('mb-8 rounded-3xl p-6 text-center sm:p-8', mailState === 'failed' ? 'border border-amber-200 bg-amber-50' : 'bg-emerald-50')}>
          {mailState === 'failed' ? <CircleAlert className="mx-auto h-12 w-12 text-amber-600" /> : <CircleCheck className="mx-auto h-12 w-12 text-emerald-600" />}
          <h1 className={cn('display mt-3 text-3xl sm:text-4xl', mailState === 'failed' ? 'text-amber-950' : 'text-emerald-950')}>Ευχαριστούμε, {order.firstName}!</h1>
          <p className={cn('mx-auto mt-2 max-w-xl', mailState === 'failed' ? 'text-amber-900' : 'text-emerald-900')}>
            {mailState === 'sent' && <>Λάβαμε την παραγγελία σας και στείλαμε επιβεβαίωση στο <strong>{order.email}</strong>.</>}
            {mailState === 'pending' && <>Λάβαμε την παραγγελία σας. Θα σας στείλουμε επιβεβαίωση σύντομα στο <strong>{order.email}</strong>. Κρατήστε τον αριθμό της παραγγελίας: <strong className="tabular">{order.number}</strong>.</>}
            {mailState === 'failed' && <>Λάβαμε την παραγγελία σας, αλλά δεν μπορέσαμε να στείλουμε e-mail επιβεβαίωσης στο <strong>{order.email}</strong>. Κρατήστε τον αριθμό της παραγγελίας (<strong className="tabular">{order.number}</strong>) ή αποθηκεύστε αυτή τη σελίδα. Για οτιδήποτε καλέστε μας στο <a href={telHref(shop.phone)} className="tabular font-semibold underline">{shop.phone}</a>.</>}
            {mailState === 'none' && <>Λάβαμε την παραγγελία σας. Κρατήστε τον αριθμό της παραγγελίας: <strong className="tabular">{order.number}</strong>.</>}
          </p>
        </div>
      )}

      {cardUnavailable && (
        <div role="alert" className="mb-8 rounded-3xl border border-amber-200 bg-amber-50 p-6">
          <h2 className="flex items-center gap-2 font-bold text-amber-950"><CircleAlert className="h-5 w-5" />Η πληρωμή με κάρτα δεν μπόρεσε να ξεκινήσει</h2>
          <p className="mt-1.5 text-sm text-amber-900">Δεν μπορέσαμε να συνδεθούμε με την υπηρεσία πληρωμών και η παραγγελία <strong className="tabular">{order.number}</strong> ακυρώθηκε. Δεν έγινε καμία χρέωση. Τα προϊόντα είναι ακόμη στο καλάθι σας: ολοκληρώστε ξανά την παραγγελία με κάρτα ή με άλλον τρόπο πληρωμής ή καλέστε μας.</p>
          <div className="mt-4 flex flex-wrap items-start gap-3">
            <Link href="/checkout" className={buttonClass()}>Ολοκλήρωση παραγγελίας</Link>
            <a href={telHref(shop.phone)} className={buttonClass({ variant: 'outline', className: 'tabular' })}><Phone className="h-4 w-4" />{shop.phone}</a>
          </div>
        </div>
      )}
      {order.status === 'cancelled' && !cardUnavailable && (
        <p className="mb-6 rounded-2xl bg-ink-50 p-4 text-sm text-ink-800">
          Η παραγγελία ακυρώθηκε.
          {order.paymentStatus === 'paid' ? ' Η πληρωμή σας θα επιστραφεί: θα επικοινωνήσουμε μαζί σας.' : order.paymentStatus === 'refunded' ? ' Η πληρωμή σας έχει επιστραφεί.' : ' Δεν υπάρχει οφειλή.'}
        </p>
      )}
      {unpaidCard && !paymentUnderReview && paymentProcessing && (
        <div role="status" className="mb-8 rounded-3xl border border-amber-200 bg-amber-50 p-6">
          <h2 className="flex items-center gap-2 font-bold text-amber-950"><CircleAlert className="h-5 w-5" />Η πληρωμή σας βρίσκεται σε επεξεργασία</h2>
          <p className="mt-1.5 text-sm text-amber-900">Μην πληρώσετε ξανά: η παραγγελία θα ενημερωθεί μόλις ολοκληρωθεί η πληρωμή. Για οτιδήποτε καλέστε μας.</p>
          <div className="mt-4">
            <a href={telHref(shop.phone)} className={buttonClass({ variant: 'outline', className: 'tabular' })}><Phone className="h-4 w-4" />{shop.phone}</a>
          </div>
        </div>
      )}
      {paymentUnderReview && (
        <div role="status" className="mb-8 rounded-3xl border border-amber-200 bg-amber-50 p-6">
          <h2 className="flex items-center gap-2 font-bold text-amber-950"><CircleAlert className="h-5 w-5" />Η πληρωμή σας ελέγχεται</h2>
          <p className="mt-1.5 text-sm text-amber-900">Λάβαμε μια πληρωμή για την παραγγελία που χρειάζεται έλεγχο από το κατάστημα. Μην πληρώσετε ξανά· θα επικοινωνήσουμε μαζί σας.</p>
          <div className="mt-4">
            <a href={telHref(shop.phone)} className={buttonClass({ variant: 'outline', className: 'tabular' })}><Phone className="h-4 w-4" />{shop.phone}</a>
          </div>
        </div>
      )}
      {heldForWithdrawal && (
        <div role="status" className="mb-8 rounded-3xl border border-amber-200 bg-amber-50 p-6">
          <h2 className="flex items-center gap-2 font-bold text-amber-950"><CircleAlert className="h-5 w-5" />Λάβαμε τη δήλωση υπαναχώρησής σας</h2>
          <p className="mt-1.5 text-sm text-amber-900">Η παραγγελία δεν προχωρά μέχρι να τη χειριστούμε{order.paymentStatus === 'pending' || order.paymentStatus === 'failed' ? ' και δεν χρειάζεται να πληρώσετε' : ''}. Θα επικοινωνήσουμε μαζί σας για τα επόμενα βήματα.</p>
          <div className="mt-4">
            <a href={telHref(shop.phone)} className={buttonClass({ variant: 'outline', className: 'tabular' })}><Phone className="h-4 w-4" />{shop.phone}</a>
          </div>
        </div>
      )}
      {awaitingCard && (
        <div role="alert" className="mb-8 rounded-3xl border border-amber-200 bg-amber-50 p-6">
          <h2 className="flex items-center gap-2 font-bold text-amber-950"><CircleAlert className="h-5 w-5" />{paymentProblem ? 'Η πληρωμή δεν ολοκληρώθηκε' : 'Εκκρεμεί η πληρωμή με κάρτα'}</h2>
          <p className="mt-1.5 text-sm text-amber-900">Η παραγγελία σας έχει καταχωρηθεί αλλά δεν έχει εξοφληθεί. Δοκιμάστε ξανά ή καλέστε μας για να την ολοκληρώσουμε με άλλο τρόπο.</p>
          <div className="mt-4 flex flex-wrap items-start gap-3">
            {cardProvider() && <RetryPayment number={order.number} token={order.accessToken} />}
            <a href={telHref(shop.phone)} className={buttonClass({ variant: 'outline', className: 'tabular' })}><Phone className="h-4 w-4" />{shop.phone}</a>
            {cardProvider() === 'viva' && <VivaLogo className="self-center" />}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="eyebrow text-ink-500">Παραγγελία</p>
          <h2 className="tabular font-display text-4xl font-extrabold tracking-tight">{order.number}</h2>
          <p className="mt-1 text-sm text-ink-500">{formatDateTime(order.createdAt)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {order.isTest && <span className="rounded-full bg-petrol-100 px-3 py-1.5 text-xs font-semibold text-petrol-700">Δοκιμαστική</span>}
          <span className={cn('rounded-full px-3 py-1.5 text-xs font-semibold', order.status === 'cancelled' ? 'bg-red-100 text-red-800' : 'bg-ink-900 text-white')}>{ORDER_STATUS_LABELS[order.status]}</span>
          <span className={cn('rounded-full px-3 py-1.5 text-xs font-semibold', order.paymentStatus === 'paid' ? 'bg-emerald-100 text-emerald-800' : 'bg-ink-100 text-ink-700')}>Πληρωμή: {PAYMENT_STATUS_LABELS[order.paymentStatus]}</span>
        </div>
      </div>

      {order.status !== 'cancelled' && (
        <ol className="mt-8 grid grid-cols-4 gap-2" aria-label="Πορεία παραγγελίας">
          {steps.map((step, i) => {
            const done = current >= i;
            return (
              <li key={step.key} className="text-center">
                <div className="flex items-center">
                  <span className={cn('h-1 flex-1 rounded-full', i === 0 ? 'opacity-0' : done ? 'bg-oil-500' : 'bg-ink-200')} />
                  <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-bold', done ? 'bg-oil-500 text-ink-950' : 'bg-ink-200 text-ink-500')}>{done ? <Check className="h-4 w-4" /> : i + 1}</span>
                  <span className={cn('h-1 flex-1 rounded-full', i === steps.length - 1 ? 'opacity-0' : current > i ? 'bg-oil-500' : 'bg-ink-200')} />
                </div>
                <p className={cn('mt-2 text-xs sm:text-sm', done ? 'font-semibold text-ink-950' : 'text-ink-500')}>{step.label}</p>
              </li>
            );
          })}
        </ol>
      )}

      {order.trackingNumber && (
        <p className="mt-6 rounded-2xl bg-ink-900 p-4 text-sm text-white">Αριθμός αποστολής{order.trackingCarrier ? ` (${order.trackingCarrier})` : ''}: <strong className="tabular text-oil-300">{order.trackingNumber}</strong></p>
      )}

      {order.paymentMethod === 'bank_transfer' && order.paymentStatus === 'pending' && order.status !== 'cancelled' && !heldForWithdrawal && (
        <section className="mt-6 rounded-3xl border border-oil-200 bg-oil-50 p-6">
          <h3 className="font-bold text-ink-950">Πληρωμή με τραπεζική κατάθεση</h3>
          <p className="mt-1 text-sm text-ink-700">Καταθέστε <strong className="tabular">{formatPrice(order.totalCents)}</strong> με αιτιολογία <strong className="tabular">{order.number}</strong>. Η παραγγελία αποστέλλεται μόλις επιβεβαιωθεί η κατάθεση.</p>
          <p className="mt-1 text-sm font-medium text-ink-800">{bankTransferExpiryNotice(order.createdAt, formatDate)}</p>
          {payments.bankAccounts.length > 0 ? (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">
              {payments.bankAccounts.map((a) => (
                <li key={a.iban} className="rounded-2xl bg-white p-4 text-sm">
                  <p className="font-semibold text-ink-950">{a.bank}</p>
                  <p className="tabular mt-1 break-all text-ink-800">{formatIban(a.iban)}</p>
                  <p className="text-ink-500">{a.holder}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-ink-700">Θα επικοινωνήσουμε μαζί σας με τα στοιχεία του λογαριασμού.</p>
          )}
        </section>
      )}

      <div className="mt-8 grid gap-6 md:grid-cols-[1.4fr_1fr]">
        <section className="overflow-hidden rounded-3xl border border-line bg-white shadow-tile">
          <ul className="divide-y divide-line">
            {order.items.map((item) => (
              <li key={item.id} className="flex items-center gap-4 p-4">
                <span className="relative h-16 w-16 shrink-0 overflow-hidden rounded-xl border border-line bg-white">{item.imageUrl && <Image src={item.imageUrl} alt="" fill sizes="64px" className="object-contain p-1" />}</span>
                <span className="min-w-0 flex-1 text-sm">
                  {item.slug ? <Link href={`/product/${item.slug}`} className="font-semibold text-ink-950 hover:text-oil-700">{item.name}</Link> : <span className="font-semibold text-ink-950">{item.name}</span>}
                  <span className="block text-ink-500">{item.variantLabel} · {item.quantity} × <span className="tabular">{formatPrice(item.unitPriceCents)}</span></span>
                  <AvailabilityTag availability={item.availability} />
                </span>
                <span className="tabular shrink-0 font-semibold text-ink-950">{formatPrice(item.lineTotalCents)}</span>
              </li>
            ))}
          </ul>
          <dl className="space-y-2 border-t border-line bg-ink-50 p-5 text-[0.9375rem]">
            <div className="flex justify-between"><dt className="text-ink-600">Υποσύνολο</dt><dd className="tabular">{formatPrice(order.subtotalCents)}</dd></div>
            {order.discountCents > 0 && <div className="flex justify-between text-emerald-700"><dt>Έκπτωση{order.couponCode ? ` (${order.couponCode})` : ''}</dt><dd className="tabular">−{formatPrice(order.discountCents)}</dd></div>}
            <div className="flex justify-between"><dt className="text-ink-600">Μεταφορικά</dt><dd className="tabular">{pickup ? 'Παραλαβή' : order.shippingCents ? formatPrice(order.shippingCents) : 'Δωρεάν'}</dd></div>
            {order.codFeeCents > 0 && <div className="flex justify-between"><dt className="text-ink-600">Αντικαταβολή</dt><dd className="tabular">{formatPrice(order.codFeeCents)}</dd></div>}
            <div className="flex items-baseline justify-between border-t border-line pt-3"><dt className="font-bold">Σύνολο με ΦΠΑ</dt><dd className="tabular text-2xl font-bold">{formatPrice(order.totalCents)}</dd></div>
          </dl>
        </section>

        <div className="space-y-4 text-sm">
          <section className="rounded-3xl border border-line bg-white p-5 shadow-tile">
            <h3 className="eyebrow text-ink-500">{SHIPPING_LABELS[order.shippingMethod]}</h3>
            <p className="mt-2 leading-relaxed text-ink-800">
              {order.firstName} {order.lastName}<br />
              {pickup ? <>{fullAddress(shop)}</> : <>{order.street}<br />{order.postalCode} {order.city}{order.region ? `, ${order.region}` : ''}</>}<br />
              <span className="tabular">{order.phone}</span>
            </p>
            {pickup && <a href={mapsDirectionsUrl(shop)} target="_blank" rel="noopener noreferrer" className={buttonClass({ variant: 'dark', size: 'sm', className: 'mt-3' })}><Navigation className="h-4 w-4" />Οδηγίες προς το κατάστημα</a>}
          </section>
          <section className="rounded-3xl border border-line bg-white p-5 shadow-tile">
            <h3 className="eyebrow text-ink-500">Πληρωμή & παραστατικό</h3>
            <p className="mt-2 leading-relaxed text-ink-800">{PAYMENT_LABELS[order.paymentMethod]}<br />{order.docType === 'invoice' ? <>Τιμολόγιο: {order.companyName} · ΑΦΜ <span className="tabular">{order.vatNumber}</span> · ΔΟΥ {order.taxOffice}</> : 'Απόδειξη λιανικής'}</p>
            {order.notes && <p className="mt-3 border-t border-line pt-3 text-ink-600"><strong className="text-ink-800">Σχόλια:</strong> {order.notes}</p>}
          </section>
          <a href={telHref(shop.phone)} className="flex items-center gap-3 rounded-3xl bg-ink-900 p-5 text-white hover:bg-ink-800">
            <Phone className="h-5 w-5 text-oil-400" />
            <span>Ερώτηση για την παραγγελία; <strong className="tabular text-oil-300">{shop.phone}</strong></span>
          </a>
        </div>
      </div>

      {/* The withdrawal function (lib/withdrawals.ts): on every order that is not cancelled, also after it is completed.
          The secret link goes along only when the page was opened with it (then it is already in the address bar). */}
      {(order.status !== 'cancelled' || declarations.length > 0) && (
        <section id="withdrawal" className="mt-8 rounded-3xl border border-line bg-white p-5 shadow-tile sm:p-7">
          <h3 className="text-lg font-bold text-ink-950">{WITHDRAW_LINK_LABEL}</h3>
          {declarations.length > 0 && (
            <ul className="mt-3 space-y-1 text-sm text-ink-800">
              {declarations.map((w) => (
                <li key={w.id}>Δήλωση <strong className="tabular">{w.reference}</strong>, {formatDateTime(w.submittedAt)}{w.resolvedAt ? ' · έχει διεκπεραιωθεί' : ' · σε εξέλιξη'}</li>
              ))}
            </ul>
          )}
          {order.status !== 'cancelled' && (
            <>
              <p className="mt-2 mb-4 text-sm text-ink-600">Μπορείτε να υπαναχωρήσετε από την αγορά μέσα σε {WITHDRAWAL_WINDOW_DAYS} ημέρες από την παραλαβή, χωρίς να αναφέρετε λόγο. Οι προϋποθέσεις στη σελίδα <Link href="/returns" className="font-semibold underline">Επιστροφές & υπαναχώρηση</Link>.</p>
              <WithdrawalForm
                source="order_page"
                token={byToken ? token : null}
                initial={{ fullName: `${order.firstName} ${order.lastName}`.trim(), email: order.email, orderNumber: order.number }}
                lockOrderNumber
                collapsed
                shopPhone={shop.phone}
                shopEmail={shop.email}
              />
            </>
          )}
        </section>
      )}
    </div>
  );
}
