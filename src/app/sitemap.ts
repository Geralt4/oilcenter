import type { MetadataRoute } from 'next';
import { notFound } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { getBrands, getCategoryTree, getViscosities, type CategoryNode } from '@/lib/catalog';
import { db } from '@/lib/db';
import { products, variants } from '@/lib/db/schema';
import { siteUrl } from '@/lib/seo';
import { getSettings } from '@/lib/settings.server';

export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const settings = await getSettings();
  // demo mode: no sitemap at all (a 404, not an empty <urlset>, which the sitemap schema does not allow); robots.ts lists none then either
  if (settings.storefront.demoMode) notFound();

  const base = siteUrl();
  const [tree, brands, viscosities, productRows] = await Promise.all([getCategoryTree(), getBrands(), getViscosities(), db.select({ id: products.id, slug: products.slug, updatedAt: products.updatedAt }).from(products).where(eq(products.isActive, true))]);
  const sellable = new Set((await db.selectDistinct({ productId: variants.productId }).from(variants).where(eq(variants.isActive, true))).map((v) => v.productId));
  const flat = (nodes: CategoryNode[]): CategoryNode[] => nodes.flatMap((n) => [n, ...flat(n.children)]);

  return [
    { url: `${base}/`, changeFrequency: 'weekly', priority: 1 },
    { url: `${base}/products`, changeFrequency: 'daily', priority: 0.9 },
    { url: `${base}/brands`, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${base}/find-my-oil`, changeFrequency: 'yearly', priority: 0.7 },
    ...(settings.storefront.b2bPage ? [{ url: `${base}/professionals`, changeFrequency: 'yearly' as const, priority: 0.6 }] : []),
    { url: `${base}/contact`, changeFrequency: 'yearly', priority: 0.7 },
    { url: `${base}/about`, changeFrequency: 'yearly', priority: 0.6 },
    // the shipping and returns pages are public in catalogue mode too: they say first that ordering is not open yet
    ...['shipping-payments', 'returns', 'terms', 'privacy', 'cookies'].map((p) => ({ url: `${base}/${p}`, changeFrequency: 'yearly' as const, priority: 0.2 })),
    ...flat(tree).filter((c) => c.productCount > 0).map((c) => ({ url: `${base}/category/${c.slug}`, changeFrequency: 'weekly' as const, priority: 0.8 })),
    ...brands.map((b) => ({ url: `${base}/brand/${b.slug}`, changeFrequency: 'weekly' as const, priority: 0.6 })),
    { url: `${base}/viscosity`, changeFrequency: 'monthly', priority: 0.5 },
    // a grade with a single product is that product's page all over again
    ...viscosities.filter((v) => v.count >= 2).map((v) => ({ url: `${base}/viscosity/${v.slug}`, changeFrequency: 'weekly' as const, priority: 0.7 })),
    // a product whose every size is switched off is hidden from the shop and its page is a 404
    ...productRows.filter((p) => sellable.has(p.id)).map((p) => ({ url: `${base}/product/${p.slug}`, lastModified: p.updatedAt, changeFrequency: 'weekly' as const, priority: 0.7 })),
  ];
}
