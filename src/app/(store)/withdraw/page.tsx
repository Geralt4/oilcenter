import type { Metadata } from 'next';
import Link from 'next/link';
import { Breadcrumbs } from '@/components/store/product-listing';
import { WithdrawalForm } from '@/components/store/withdrawal-form';
import { getSettings } from '@/lib/settings.server';
import { WITHDRAW_LINK_LABEL, WITHDRAW_PATH, WITHDRAWAL_WINDOW_DAYS } from '@/lib/withdrawal-labels';

export const metadata: Metadata = {
  title: WITHDRAW_LINK_LABEL,
  description: `Υπαναχωρήστε online από μια αγορά στο Oil Center, μέσα σε ${WITHDRAWAL_WINDOW_DAYS} ημέρες από την παραλαβή, χωρίς να αναφέρετε λόγο.`,
  alternates: { canonical: WITHDRAW_PATH },
};

/*
 * The public withdrawal function (lib/withdrawals.ts). Reachable by everyone, logged in or not, whatever COMMERCE_ENABLED
 * and the «online παραγγελίες» box say: it never redirects. Its address never carries an order's secret link.
 */
export default async function WithdrawPage() {
  const { shop } = await getSettings();
  return (
    <div className="container-page max-w-3xl py-6 sm:py-8">
      <Breadcrumbs items={[{ name: WITHDRAW_LINK_LABEL, href: WITHDRAW_PATH }]} />
      <h1 className="display mt-5 text-4xl sm:text-5xl">{WITHDRAW_LINK_LABEL}</h1>
      <p className="mt-3 text-ink-700">
        Αν αγοράσατε ως καταναλωτής από το ηλεκτρονικό μας κατάστημα, μπορείτε να υπαναχωρήσετε από την αγορά μέσα σε {WITHDRAWAL_WINDOW_DAYS} ημέρες από την παραλαβή, χωρίς να αναφέρετε λόγο. Συμπληρώστε τα στοιχεία, ελέγξτε τα και επιβεβαιώστε: θα λάβετε αμέσως απόδειξη με e-mail. Οι προϋποθέσεις και ο τρόπος επιστροφής των προϊόντων βρίσκονται στη σελίδα <Link href="/returns" className="font-semibold underline">Επιστροφές & υπαναχώρηση</Link>.
      </p>
      <noscript>
        <p className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
          Η φόρμα χρειάζεται JavaScript. Μπορείτε να μας στείλετε τη δήλωση υπαναχώρησης {shop.email ? <>με e-mail στο <a href={`mailto:${shop.email}`} className="font-semibold underline">{shop.email}</a> ή </> : null}τηλεφωνικά στο <span className="tabular font-semibold">{shop.phone}</span>, αναφέροντας τον αριθμό της παραγγελίας.
        </p>
      </noscript>
      <div className="mt-7 rounded-3xl border border-line bg-white p-5 shadow-tile sm:p-7">
        <WithdrawalForm source="public_form" shopPhone={shop.phone} shopEmail={shop.email} />
      </div>
    </div>
  );
}
