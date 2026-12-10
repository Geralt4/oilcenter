import Link from 'next/link';
import { Banknote, Clock, CreditCard, Landmark, Mail, MapPin, Navigation, Phone, Store, Truck } from 'lucide-react';
import { Logo } from '@/components/logo';
import { SocialLinks, socialProfiles } from '@/components/store/social-links';
import { TrustBadges } from '@/components/store/trust-badges';
import type { CategoryNode } from '@/lib/catalog';
import { fullAddress, groupedHours, mapsDirectionsUrl, mapsPlaceUrl, type ShopSettings } from '@/lib/settings';
import { shopServices, type ShopService } from '@/lib/shop-services';
import { telHref } from '@/lib/utils';
import { WITHDRAW_BUTTON_LABEL, WITHDRAW_PATH } from '@/lib/withdrawal-labels';

const SERVICE_LINE: Record<ShopService, { icon: typeof Truck; label: string }> = {
  courier: { icon: Truck, label: 'Αποστολή σε όλη την Ελλάδα' },
  pickup: { icon: Store, label: 'Παραλαβή από το κατάστημα' },
  cod: { icon: Banknote, label: 'Αντικαταβολή' },
  card: { icon: CreditCard, label: 'Κάρτα' },
  bank_transfer: { icon: Landmark, label: 'Κατάθεση' },
};

/**
 * `canOrder` false = catalogue mode: nothing about orders, shipping, returns or accounts (see store-context.tsx)
 * `cardProviderConfigured`: the service line lists card only when a payment provider is set up on this deployment
 */
export function Footer({ settings, tree, canOrder, cardProviderConfigured, showWithdraw }: { settings: ShopSettings; tree: CategoryNode[]; canOrder: boolean; cardProviderConfigured: boolean; showWithdraw: boolean }) {
  const { shop } = settings;
  const services = shopServices(settings, cardProviderConfigured);
  return (
    <footer className="steel mt-20 text-ink-300 max-md:pb-[calc(--spacing(15)+1px+env(safe-area-inset-bottom))]">
      <div className="container-page grid gap-10 py-14 md:grid-cols-2 lg:grid-cols-[1.3fr_1fr_1fr_1.2fr]">
        <div>
          <Logo tone="light" since={shop.foundedYear} />
          <p className="mt-5 max-w-sm text-sm leading-relaxed">
            {shop.legalName}{shop.foundedYear > 0 ? ` — από το ${shop.foundedYear}` : ''}. Εμπορία λιπαντικών, χημικών και ανταλλακτικών αυτοκινήτου στη Θεσσαλονίκη.
          </p>
          <ul className="mt-6 space-y-3 text-sm">
            <li>
              <a href={telHref(shop.phone)} className="flex items-center gap-3 text-base font-semibold text-white hover:text-oil-300">
                <Phone className="h-4 w-4 text-oil-400" />
                <span className="tabular">{shop.phone}</span>
              </a>
            </li>
            {shop.mobile && (
              <li>
                <a href={telHref(shop.mobile)} className="flex items-center gap-3 text-base font-semibold text-white hover:text-oil-300">
                  <Phone className="h-4 w-4 text-oil-400" />
                  <span className="tabular">{shop.mobile}</span>
                </a>
              </li>
            )}
            {shop.email && (
              <li>
                <a href={`mailto:${shop.email}`} className="flex items-center gap-3 hover:text-white">
                  <Mail className="h-4 w-4 text-oil-400" />
                  {shop.email}
                </a>
              </li>
            )}
            <li>
              <a href={mapsPlaceUrl(shop)} target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 hover:text-white">
                <MapPin className="h-4 w-4 shrink-0 text-oil-400" />
                {fullAddress(shop)}
              </a>
            </li>
          </ul>
          <a href={mapsDirectionsUrl(shop)} target="_blank" rel="noopener noreferrer" className="mt-5 inline-flex h-11 items-center gap-2 rounded-xl bg-oil-500 px-5 text-sm font-semibold text-ink-950 hover:bg-oil-400">
            <Navigation className="h-4 w-4" />
            Οδηγίες προς το κατάστημα
          </a>
        </div>

        <nav aria-label="Κατηγορίες προϊόντων">
          <h2 className="eyebrow text-white">Προϊόντα</h2>
          <ul className="mt-4 space-y-2.5 text-sm">
            {tree.map((c) => (
              <li key={c.id}>
                <Link href={`/category/${c.slug}`} className="hover:text-white">{c.name}</Link>
              </li>
            ))}
            <li><Link href="/viscosity" className="hover:text-white">Ανά ιξώδες (SAE)</Link></li>
            <li><Link href="/brands" className="hover:text-white">Όλες οι μάρκες</Link></li>
          </ul>
        </nav>

        <nav aria-label="Εξυπηρέτηση">
          <h2 className="eyebrow text-white">Εξυπηρέτηση</h2>
          <ul className="mt-4 space-y-2.5 text-sm">
            <li><Link href="/find-my-oil" className="hover:text-white">Ποιο λάδι θέλει το όχημά μου;</Link></li>
            {settings.storefront.b2bPage && <li><Link href="/professionals" className="hover:text-white">Για συνεργεία & επαγγελματίες</Link></li>}
            {canOrder && <li><Link href="/order-status" className="hover:text-white">Η παραγγελία μου</Link></li>}
            {/* the two policy pages are public even while ordering is closed (OrdersNotOpenNotice, legal-shell.tsx) */}
            <li><Link href="/shipping-payments" className="hover:text-white">Αποστολές & πληρωμές</Link></li>
            <li><Link href="/returns" className="hover:text-white">Επιστροφές & υπαναχώρηση</Link></li>
            {/* the withdrawal function: shown whenever buying is possible, and from the first real order on whatever the switches say (lib/withdrawals.ts) */}
            {showWithdraw && <li><Link href={WITHDRAW_PATH} className="font-semibold text-white hover:text-oil-300">{WITHDRAW_BUTTON_LABEL}</Link></li>}
            <li><Link href="/about" className="hover:text-white">Το κατάστημα</Link></li>
            <li><Link href="/contact" className="hover:text-white">Επικοινωνία</Link></li>
            {canOrder && <li><Link href="/account" className="hover:text-white">Ο λογαριασμός μου</Link></li>}
          </ul>
        </nav>

        <div>
          <h2 className="eyebrow flex items-center gap-2 text-white">
            <Clock className="h-3.5 w-3.5 text-oil-400" />
            Ωράριο
          </h2>
          <dl className="mt-4 space-y-2 text-sm">
            {groupedHours(shop.hours).map((g) => (
              <div key={g.label} className="flex justify-between gap-4">
                <dt>{g.label}</dt>
                <dd className="tabular text-right font-medium text-white">{g.hours}</dd>
              </div>
            ))}
          </dl>
          {socialProfiles(shop).length > 0 && (
            <>
              <h2 className="eyebrow mt-8 text-white">Βρείτε μας και εδώ</h2>
              <SocialLinks shop={shop} tone="dark" className="mt-4" />
            </>
          )}
          <TrustBadges shop={shop} reviews={settings.reviews} tone="dark" className="mt-6" />
        </div>
      </div>

      {canOrder && services.length > 0 && (
      <div className="border-t border-white/10">
        <div className="container-page flex flex-col gap-4 py-6 text-xs md:flex-row md:items-center md:justify-between">
          <ul className="flex flex-wrap items-center gap-x-5 gap-y-2 text-ink-300">
            {services.map((key) => {
              const { icon: Icon, label } = SERVICE_LINE[key];
              return <li key={key} className="flex items-center gap-1.5"><Icon className="h-4 w-4 text-oil-400" />{label}</li>;
            })}
          </ul>
        </div>
      </div>
      )}

      <div className="border-t border-white/10 bg-ink-950/60">
        <div className="container-page flex flex-col gap-3 py-5 text-xs text-ink-400 md:flex-row md:items-center md:justify-between">
          <p>
            © {new Date().getFullYear()} {shop.name} · {shop.legalName}
            {shop.vatNumber && <> · ΑΦΜ {shop.vatNumber}</>}
            {shop.taxOffice && <> · ΔΟΥ {shop.taxOffice}</>}
            {shop.gemi && <> · Αρ. ΓΕΜΗ {shop.gemi}</>}
          </p>
          <ul className="flex flex-wrap gap-x-5 gap-y-1">
            <li><Link href="/terms" className="hover:text-white">Όροι χρήσης</Link></li>
            <li><Link href="/privacy" className="hover:text-white">Απόρρητο</Link></li>
            <li><Link href="/cookies" className="hover:text-white">Cookies</Link></li>
          </ul>
        </div>
      </div>
    </footer>
  );
}
