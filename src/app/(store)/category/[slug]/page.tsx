import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CategoryIcon } from '@/components/category-icon';
import { ProductListing } from '@/components/store/product-listing';
import { buttonClass } from '@/components/ui/button';
import { getBrandBySlug, getCategoryBySlug } from '@/lib/catalog';
import type { RawSearchParams } from '@/lib/listing-params';
import { getSettings } from '@/lib/settings.server';
import { telHref } from '@/lib/utils';

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<RawSearchParams> };

const accelerateLinkLabels = new Map([
  ['lipantika-epivatikon', 'Λιπαντικά accelerate για επιβατικά'],
  ['atf-cvt-dct', 'Δείτε τη σειρά λιπαντικών accelerate'],
]);

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const hit = await getCategoryBySlug(slug);
  if (!hit) return {};
  const filtered = Object.keys(sp).length > 0;
  // a category with no products yet (the sitemap leaves it out as well) is not a page for Google until the first one is added
  const empty = hit.node.productCount === 0;
  return {
    title: hit.node.name,
    description: hit.node.description ?? undefined,
    alternates: { canonical: `/category/${hit.node.slug}` },
    // spread, not `robots: undefined`: an explicit undefined would erase the store layout's demo-mode noindex
    ...(filtered || empty ? { robots: { index: false, follow: true } } : {}),
  };
}

export default async function CategoryPage({ params, searchParams }: Props) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const hit = await getCategoryBySlug(slug);
  if (!hit) notFound();
  const { node, trail } = hit;
  // only an empty category needs the shop's phone number, for the message below
  const shop = node.productCount === 0 ? (await getSettings()).shop : null;
  const parent = trail.length > 1 ? trail[trail.length - 2] : null;
  // on a leaf, show its siblings so the visitor can hop sideways
  const chips = node.children.length > 0 ? node.children : (parent?.children ?? []);
  const accelerateLinkLabel = accelerateLinkLabels.get(node.slug);
  const showAccelerateLink = accelerateLinkLabel && node.productCount > 0 && Object.keys(sp).length === 0
    && await getBrandBySlug('accelerate');

  return (
    <ProductListing
      pathname={`/category/${node.slug}`}
      searchParams={sp}
      scope={{ categorySlug: node.slug }}
      title={node.name}
      eyebrow={parent?.name}
      description={node.description}
      crumbs={trail.map((c) => ({ name: c.name, href: `/category/${c.slug}` }))}
      emptyState={
        shop && (
          <div className="rounded-3xl border border-dashed border-ink-200 bg-white px-6 py-16 text-center">
            <CategoryIcon name={node.icon} className="mx-auto h-10 w-10 text-ink-300" />
            <h2 className="display mt-4 text-2xl">Σύντομα και στην ιστοσελίδα</h2>
            <p className="mx-auto mt-2 max-w-md text-ink-600">
              Τα προϊόντα αυτής της κατηγορίας δεν έχουν ανέβει ακόμη εδώ. Για διαθεσιμότητα και τιμές καλέστε μας στο{' '}
              <a href={telHref(shop.phone)} className="tabular font-semibold whitespace-nowrap text-petrol-500 hover:text-petrol-700">{shop.phone}</a> ή περάστε από το κατάστημα.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link href="/products" className={buttonClass({ variant: 'dark' })}>Όλα τα προϊόντα</Link>
              <Link href="/contact" className={buttonClass({ variant: 'outline' })}>Επικοινωνία</Link>
            </div>
          </div>
        )
      }
    >
      {showAccelerateLink && (
        <p className="prose-oc mt-4">
          <Link href="/brand/accelerate">{accelerateLinkLabel}</Link>
        </p>
      )}
      {chips.filter((c) => c.productCount > 0).length > 1 && (
        <ul className="no-scrollbar -mx-4 mt-6 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0">
          {chips
            .filter((c) => c.productCount > 0)
            .map((c) => (
              <li key={c.id} className="shrink-0">
                <Link
                  href={`/category/${c.slug}`}
                  aria-current={c.id === node.id ? 'page' : undefined}
                  className={
                    c.id === node.id
                      ? 'flex h-11 items-center gap-2 rounded-xl bg-ink-900 px-4 text-sm font-semibold text-white'
                      : 'flex h-11 items-center gap-2 rounded-xl border border-line bg-white px-4 text-sm font-semibold text-ink-800 shadow-tile hover:border-oil-400'
                  }
                >
                  <CategoryIcon name={c.icon} className="h-4 w-4 opacity-70" />
                  {c.name}
                  <span className="tabular text-xs font-medium opacity-80">{c.productCount}</span>
                </Link>
              </li>
            ))}
        </ul>
      )}
    </ProductListing>
  );
}
