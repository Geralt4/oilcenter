import type { Metadata } from 'next';
import { BottomBar } from '@/components/store/bottom-bar';
import { CartDrawer } from '@/components/store/cart-drawer';
import { CookieNotice } from '@/components/store/cookie-notice';
import { Footer } from '@/components/store/footer';
import { Header } from '@/components/store/header';
import { StoreProvider, type PublicStoreConfig } from '@/components/store/store-context';
import { Tracker } from '@/components/store/tracker';
import { getAdmin, getCustomer } from '@/lib/auth/session';
import { getBrands, getCategoryTree } from '@/lib/catalog';
import { commerceEnabled, ordersOpen } from '@/lib/commerce-flag';
import { cardProvider } from '@/lib/payments';
import { mapsDirectionsUrl } from '@/lib/settings';
import { getSettings } from '@/lib/settings.server';
import { telHref } from '@/lib/utils';
import { withdrawalLinkVisible } from '@/lib/withdrawals';

// Every storefront page reads live prices / stock from the database.
export const dynamic = 'force-dynamic';

/** Demo mode = placeholder prices. Tell search engines to stay away until the owner switches it off. */
export async function generateMetadata(): Promise<Metadata> {
  const { storefront } = await getSettings();
  return {
    ...(storefront.demoMode ? { robots: { index: false, follow: false } } : {}),
    // the promise of delivery belongs to the site only while it really takes orders (catalogue mode otherwise)
    ...(ordersOpen(storefront) ? { description: 'Λιπαντικά κινητήρα, βαλβολίνες, αντιψυκτικά, χημικά και ανταλλακτικά από Castrol, Motul, Mobil, Valvoline, Shell, Liqui Moly και accelerate. Αποστολή σε όλη την Ελλάδα, παραλαβή από το κατάστημα στη Θεσσαλονίκη.' } : {}),
  };
}

export default async function StoreLayout({ children }: { children: React.ReactNode }) {
  const [settings, tree, brands, customer, admin] = await Promise.all([getSettings(), getCategoryTree(), getBrands(), getCustomer(), getAdmin()]);

  const { bankAccounts: _bankAccounts, ...payments } = settings.payments;
  const { ordersEnabled } = settings.storefront;
  // The deployment switch wins over both the database toggle and an admin session (lib/commerce-flag.ts).
  const canOrder = commerceEnabled() && (ordersEnabled || admin !== null);
  // the way out of a purchase outlives the checkout: once a real order exists the link stays, whatever the switches say
  const showWithdraw = await withdrawalLinkVisible(canOrder);
  const config: PublicStoreConfig = {
    shipping: settings.shipping,
    payments,
    vatRate: settings.tax.vatRate,
    cardProviderConfigured: cardProvider() !== null,
    cardProvider: cardProvider(),
    demoMode: settings.storefront.demoMode,
    canOrder,
    adminTestOrders: commerceEnabled() && !ordersEnabled && admin !== null,
    lowStockThreshold: settings.storefront.lowStockThreshold,
    phone: settings.shop.phone,
    address: [settings.shop.street, settings.shop.city].filter(Boolean).join(', '),
  };

  return (
    <StoreProvider config={config}>
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60] focus:rounded-lg focus:bg-oil-500 focus:px-4 focus:py-2 focus:font-semibold focus:text-ink-950">
        Μετάβαση στο περιεχόμενο
      </a>
      <Header settings={settings} tree={tree} brands={brands} customerName={customer ? customer.firstName || 'Λογαριασμός' : null} canOrder={config.canOrder} adminPreview={config.adminTestOrders} />
      <main id="main">
        {children}
      </main>
      <Footer settings={settings} tree={tree} canOrder={config.canOrder} cardProviderConfigured={config.cardProviderConfigured} showWithdraw={showWithdraw} />
      <BottomBar phoneHref={telHref(settings.shop.phone)} directionsHref={mapsDirectionsUrl(settings.shop)} />
      {config.canOrder && <CartDrawer />}
      <CookieNotice />
      <Tracker />
    </StoreProvider>
  );
}
