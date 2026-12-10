import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ProductListing } from '@/components/store/product-listing';
import { getBrandBySlug } from '@/lib/catalog';
import type { RawSearchParams } from '@/lib/listing-params';
import { getSettings } from '@/lib/settings.server';

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<RawSearchParams> };

const accelerateIntro = 'Στον κατάλογό μας θα βρείτε λάδια κινητήρα για επιβατικά, λιπαντικά για φορτηγά και αγροτικά μηχανήματα, βαλβολίνες και υγρά αυτόματων κιβωτίων ATF. '
  + 'Για να επιλέξετε το κατάλληλο λιπαντικό, ελέγξτε το ιξώδες και τις προδιαγραφές που ορίζει ο κατασκευαστής του οχήματός σας. '
  + 'Αν χρειάζεστε βοήθεια, επικοινωνήστε μαζί μας.';

const accelerateMetaDescription = 'Λιπαντικά accelerate στο Oil Center στη Θεσσαλονίκη. Δείτε λάδια κινητήρα 5W-30 και 5W-40, βαλβολίνες, υγρά ATF και λιπαντικά για φορτηγά και αγροτικά μηχανήματα.';

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const brand = await getBrandBySlug(slug);
  if (!brand) return {};
  return {
    title: `${brand.name} — λιπαντικά & προϊόντα`,
    description: brand.slug === 'accelerate'
      ? accelerateMetaDescription
      : (brand.description ?? `Όλα τα προϊόντα ${brand.name} στο Oil Center.`),
    alternates: { canonical: `/brand/${brand.slug}` },
    // spread, not `robots: undefined`: an explicit undefined would erase the store layout's demo-mode noindex
    ...(Object.keys(sp).length > 0 ? { robots: { index: false, follow: true } } : {}),
  };
}

export default async function BrandPage({ params, searchParams }: Props) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const brand = await getBrandBySlug(slug);
  if (!brand) notFound();

  let description = brand.description;
  if (brand.slug === 'accelerate') {
    const { shop } = await getSettings();
    description = shop.accelerateDealer
      ? `Το Oil Center στη Θεσσαλονίκη είναι εξουσιοδοτημένος αντιπρόσωπος της accelerate. ${accelerateIntro}`
      : accelerateIntro;
  }

  return (
    <ProductListing
      pathname={`/brand/${brand.slug}`}
      searchParams={sp}
      scope={{ brandSlug: brand.slug }}
      title={brand.name}
      eyebrow={brand.country ? `Μάρκα · ${brand.country}` : 'Μάρκα'}
      description={description}
      crumbs={[
        { name: 'Μάρκες', href: '/brands' },
        { name: brand.name, href: `/brand/${brand.slug}` },
      ]}
    />
  );
}
