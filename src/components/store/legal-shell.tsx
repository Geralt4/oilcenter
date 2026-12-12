import Link from 'next/link';
import { Breadcrumbs } from '@/components/store/product-listing';
import { ordersOpen } from '@/lib/commerce-flag';
import { getSettings } from '@/lib/settings.server';
import { hasRealOrders } from '@/lib/withdrawals';

/**
 * First paragraph of «Αποστολές & πληρωμές» and «Επιστροφές & υπαναχώρηση» while the shop takes no online orders from the
 * public. Both pages are public at all times since 07.12.2026: the card provider requires a shop's delivery and returns
 * policy to be readable before it opens, so they can no longer wait for the day ordering opens (lib/catalogue-mode.ts).
 * Until then each one says first that it describes what will apply, and where to buy today. `covers` finishes the
 * sentence «Η σελίδα περιγράφει …».
 */
export async function OrdersNotOpenNotice({ covers }: { covers: string }) {
  const { shop, storefront } = await getSettings();
  if (ordersOpen(storefront)) return null;
  // ordering was open once (a real order exists) and is closed now: the terms still bind the purchases already made
  if (await hasRealOrders()) {
    return (
      <p>
        <strong>Οι online παραγγελίες είναι προσωρινά κλειστές.</strong> Όσα περιγράφει η σελίδα ισχύουν κανονικά για τις αγορές που έχουν ήδη γίνει μέσω του ιστοτόπου. Για νέες αγορές επισκεφθείτε το κατάστημα ή καλέστε στο <span className="tabular">{shop.phone}</span>.
      </p>
    );
  }
  return (
    <p>
      <strong>Οι online παραγγελίες δεν έχουν ανοίξει ακόμη.</strong> Η σελίδα περιγράφει {covers} όταν ανοίξουν. Προς το παρόν οι αγορές γίνονται στο κατάστημα ή τηλεφωνικά στο <span className="tabular">{shop.phone}</span>.
    </p>
  );
}

const PAGES = [
  { href: '/shipping-payments', label: 'Αποστολές & πληρωμές' },
  { href: '/returns', label: 'Επιστροφές & υπαναχώρηση' },
  { href: '/terms', label: 'Όροι χρήσης' },
  { href: '/privacy', label: 'Πολιτική απορρήτου' },
  { href: '/cookies', label: 'Cookies' },
];

/*
 * NOTE FOR THE SITE OWNER: the texts rendered inside this shell are good-faith templates written
 * around Greek / EU consumer law (N. 2251/1994, Directive 2011/83/EU, GDPR). They are NOT legal
 * advice. Have a lawyer review them, and fill in ΑΦΜ / ΔΟΥ / ΓΕΜΗ in /admin/settings, before launch.
 */
export function LegalShell({ href, title, updated, children }: { href: string; title: string; updated: string; children: React.ReactNode }) {
  return (
    <div className="container-page py-6 sm:py-8">
      <Breadcrumbs items={[{ name: title, href }]} />
      <div className="mt-6 grid gap-10 lg:grid-cols-[16rem_1fr]">
        {/* min-w-0: a grid child is as wide as its content by default, and the scrolling menu row is wider than a phone */}
        <nav aria-label="Πληροφορίες" className="min-w-0 lg:sticky lg:top-44 lg:self-start">
          <ul className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 lg:mx-0 lg:flex-col lg:px-0">
            {PAGES.map((p) => (
              <li key={p.href} className="shrink-0">
                <Link href={p.href} aria-current={p.href === href ? 'page' : undefined} className={p.href === href ? 'block rounded-xl bg-ink-900 px-4 py-2.5 text-sm font-semibold text-white' : 'block rounded-xl px-4 py-2.5 text-sm font-medium text-ink-700 hover:bg-ink-100'}>
                  {p.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <article className="max-w-3xl min-w-0">
          <h1 className="display text-4xl sm:text-5xl">{title}</h1>
          <p className="mt-2 text-sm text-ink-500">Τελευταία ενημέρωση: {updated}</p>
          <div className="prose-oc mt-6">{children}</div>
        </article>
      </div>
    </div>
  );
}
