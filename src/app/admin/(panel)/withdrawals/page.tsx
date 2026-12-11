import Link from 'next/link';
import { asc, count, desc, inArray, isNotNull, isNull } from 'drizzle-orm';
import { PageHeader } from '@/components/admin/ui';
import { WithdrawalCard } from '@/components/admin/withdrawal-card';
import { requireAdmin } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { orders, withdrawalMails, withdrawals } from '@/lib/db/schema';
import { cn } from '@/lib/utils';
import { withdrawalIdsWithFailingMail } from '@/lib/withdrawal-mail';

export const metadata = { title: 'Υπαναχωρήσεις' };

const PER_PAGE = 20;

/** Every withdrawal declaration: the open ones first (oldest first, the 14 days run), then the handled ones, newest first. */
export default async function AdminWithdrawalsPage({ searchParams }: { searchParams: Promise<{ view?: string; page?: string }> }) {
  await requireAdmin();
  const sp = await searchParams;
  const view = sp.view === 'done' ? 'done' : sp.view === 'failing' ? 'failing' : 'open';
  const page = Math.max(1, Number(sp.page) || 1);
  // «Δεν στάλθηκαν»: declarations, open or handled, with a withdrawal mail that failed in the last 30 days
  const failingIds = await withdrawalIdsWithFailingMail();
  const where = view === 'open' ? isNull(withdrawals.resolvedAt) : view === 'done' ? isNotNull(withdrawals.resolvedAt) : inArray(withdrawals.id, failingIds.length ? failingIds : [-1]);

  const [[{ n: openCount }], [{ n: doneCount }], rows] = await Promise.all([
    db.select({ n: count() }).from(withdrawals).where(isNull(withdrawals.resolvedAt)),
    db.select({ n: count() }).from(withdrawals).where(isNotNull(withdrawals.resolvedAt)),
    db.select().from(withdrawals).where(where).orderBy(view === 'done' ? desc(withdrawals.resolvedAt) : asc(withdrawals.id)).limit(PER_PAGE).offset((page - 1) * PER_PAGE),
  ]);
  const orderIds = [...new Set(rows.map((w) => w.orderId).filter((id): id is number => id !== null))];
  const [orderRows, mailRows] = await Promise.all([
    orderIds.length ? db.select({ id: orders.id, number: orders.number, status: orders.status, receivedAt: orders.receivedAt, totalCents: orders.totalCents }).from(orders).where(inArray(orders.id, orderIds)) : [],
    rows.length ? db.select().from(withdrawalMails).where(inArray(withdrawalMails.withdrawalId, rows.map((w) => w.id))).orderBy(asc(withdrawalMails.id)) : [],
  ]);
  const total = view === 'open' ? openCount : view === 'done' ? doneCount : failingIds.length;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const tab = (key: 'open' | 'done' | 'failing', label: string, n: number) => (
    <Link href={`/admin/withdrawals${key === 'open' ? '' : `?view=${key}`}`} aria-current={view === key ? 'page' : undefined} className={cn('rounded-xl px-3.5 py-2 text-sm font-semibold', view === key ? 'bg-ink-900 text-white' : 'bg-white text-ink-800 hover:bg-ink-50')}>
      {label} <span className="tabular">({n})</span>
    </Link>
  );
  const href = (p: number) => `/admin/withdrawals?${new URLSearchParams({ ...(view !== 'open' ? { view } : {}), page: String(p) })}`;

  return (
    <>
      <PageHeader title="Υπαναχωρήσεις" description="Οι δηλώσεις υπαναχώρησης που υπέβαλαν πελάτες από το site. Επιστρέψτε τα χρήματα μέσα σε 14 ημέρες από τη δήλωση (μπορείτε να περιμένετε πρώτα τα προϊόντα) και σημειώστε τι έγινε." />
      <div className="mb-5 flex flex-wrap gap-2">
        {tab('open', 'Εκκρεμούν', openCount)}
        {tab('done', 'Διεκπεραιωμένες', doneCount)}
        {failingIds.length > 0 && tab('failing', 'Δεν στάλθηκαν e-mail', failingIds.length)}
      </div>
      {rows.length === 0 ? (
        <p className="rounded-2xl border border-line bg-white p-6 text-sm text-ink-600">{view === 'open' ? 'Καμία δήλωση σε εκκρεμότητα.' : view === 'done' ? 'Καμία διεκπεραιωμένη δήλωση ακόμη.' : 'Κανένα e-mail υπαναχώρησης δεν απέτυχε τις τελευταίες 30 ημέρες.'}</p>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {rows.map((w) => (
            <WithdrawalCard key={w.id} withdrawal={w} order={orderRows.find((o) => o.id === w.orderId) ?? null} mails={mailRows.filter((m) => m.withdrawalId === w.id)} />
          ))}
        </div>
      )}
      {pages > 1 && (
        <nav className="mt-6 flex items-center justify-between text-sm">
          {page > 1 ? <Link href={href(page - 1)} className="font-semibold text-petrol-500 hover:underline">← Προηγούμενες</Link> : <span />}
          <span className="tabular text-ink-500">Σελίδα {page} / {pages}</span>
          {page < pages ? <Link href={href(page + 1)} className="font-semibold text-petrol-500 hover:underline">Επόμενες →</Link> : <span />}
        </nav>
      )}
    </>
  );
}
