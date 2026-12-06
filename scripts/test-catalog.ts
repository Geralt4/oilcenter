/*
 * Storefront read-model regression test. Runs against a throwaway COPY of the local database:
 *   npm run test:catalog
 * Covers what a visitor (or Google) would notice: a viscosity page that lists the wrong oils or the wrong count,
 * a facet whose numbers do not add up, a grade missing from the pages the sitemap advertises.
 */
import { cloneDatabase, removeClone } from './test-db';

let dir = '';
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function main() {
  dir = await cloneDatabase('oc-catalog-');
  const { eq } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db');
  const { categories, products, variants } = await import('../src/lib/db/schema');
  const { getViscosities, getViscosityBySlug, listProducts, matchCode, suggestProducts, viscosityLabel, viscositySlug } = await import('../src/lib/catalog');
  const { activeFilterCount, parseListingParams } = await import('../src/lib/listing-params');
  const { parseVolumeMl } = await import('../src/lib/utils');

  // what the shop window holds, counted without the read model: active products with at least one active size
  const rows = await db.select({ id: products.id, viscosity: products.viscosity, categoryId: products.categoryId }).from(products).innerJoin(variants, eq(variants.productId, products.id)).where(eq(products.isActive, true));
  const activeSizes = await db.select({ productId: variants.productId }).from(variants).where(eq(variants.isActive, true));
  const sellable = new Set(activeSizes.map((v) => v.productId));
  const shown = new Map(rows.filter((r) => sellable.has(r.id)).map((r) => [r.id, r]));
  const expected = new Map<string, number>();
  for (const p of shown.values()) if (p.viscosity) expected.set(p.viscosity, (expected.get(p.viscosity) ?? 0) + 1);

  console.log('Viscosity pages');
  const grades = await getViscosities();
  check('there is something to test with', grades.length > 5, grades.length);
  check('every grade in the shop has a page, and nothing else', grades.length === expected.size && grades.every((g) => expected.get(g.grade) === g.count), { pages: grades.length, grades: expected.size });
  check('slugs are lower-case and unique', grades.every((g) => g.slug === g.slug.toLowerCase()) && new Set(grades.map((g) => g.slug)).size === grades.length);
  check('"5W-30" and "5w-30" are the same page', viscositySlug('5W-30') === '5w-30' && (await getViscosityBySlug('5W-30'))?.grade === (await getViscosityBySlug('5w-30'))?.grade);
  check('an unknown grade has no page', (await getViscosityBySlug('nope')) === null);
  check('a bare number reads as "SAE 90", a multigrade stays as it is', viscosityLabel('90') === 'SAE 90' && viscosityLabel('5W-30') === '5W-30' && viscosityLabel('75W') === '75W');
  const kinds = new Map(grades.map((g) => [g.grade, g.kind]));
  check('5W-30 is engine oil, 75W-90 is gear oil', (!kinds.has('5W-30') || kinds.get('5W-30') === 'engine') && (!kinds.has('75W-90') || kinds.get('75W-90') === 'gear'), Object.fromEntries(kinds));
  check('grades are in numeric order (0W-20 before 5W-30 before 10W-40)', grades.every((g, i) => i === 0 || (grades[i - 1].grade.match(/\d+/g) ?? []).map(Number)[0] <= (g.grade.match(/\d+/g) ?? []).map(Number)[0]));

  let wrong: unknown = null;
  for (const g of grades) {
    const listing = await listProducts({ viscosity: g.grade, perPage: 500 });
    if (listing.total !== g.count || listing.products.some((p) => p.viscosity !== g.grade)) wrong ??= { grade: g.grade, page: g.count, listing: listing.total };
    const cheapest = listing.products.filter((p) => p.hasPrice).map((p) => p.minPriceCents);
    if ((cheapest.length ? Math.min(...cheapest) : null) !== g.minPriceCents) wrong ??= { grade: g.grade, minPrice: g.minPriceCents };
  }
  check('each page lists exactly the oils of its grade, and its "from" price is the cheapest of them', wrong === null, wrong);

  console.log('Category facet');
  const everything = await listProducts({ perPage: 500 });
  const withCategory = [...shown.values()].filter((p) => p.categoryId !== null).length;
  const facetSum = everything.facets.categories.reduce((n, c) => n + c.count, 0);
  check('all products are listed', everything.total === shown.size, { listing: everything.total, shown: shown.size });
  check('category counts add up to the products that have a category', facetSum === withCategory, { facetSum, withCategory });
  const pick = everything.facets.categories[0];
  const narrowed = await listProducts({ categories: [pick.value], perPage: 500 });
  check('ticking a category lists exactly its count', narrowed.total === pick.count, { total: narrowed.total, count: pick.count });
  check('ticking one category does not zero the others', narrowed.facets.categories.length === everything.facets.categories.length && narrowed.facets.categories.every((c, i) => c.count === everything.facets.categories[i].count));
  const busiest = [...grades].sort((a, b) => b.count - a.count)[0];
  const onPage = await listProducts({ viscosity: busiest.grade, perPage: 500 });
  check('on a viscosity page the category counts add up to that page', onPage.facets.categories.reduce((n, c) => n + c.count, 0) === onPage.products.filter((p) => p.categoryId !== null).length);

  console.log('Price filter');
  // a product whose sizes straddle a range without one inside it (1 L at 5 €, 5 L at 50 €) must not match 10–20 €
  const straddler = everything.products.find((p) => {
    const prices = p.variants.filter((v) => v.priced).map((v) => v.priceCents).sort((a, b) => a - b);
    return prices.some((x, i) => i > 0 && x - prices[i - 1] > 200);
  });
  if (straddler) {
    const prices = straddler.variants.filter((v) => v.priced).map((v) => v.priceCents).sort((a, b) => a - b);
    const gap = prices.findIndex((x, i) => i > 0 && x - prices[i - 1] > 200);
    const [low, high] = [prices[gap - 1] + 50, prices[gap] - 50];
    const between = await listProducts({ minPriceCents: low, maxPriceCents: high, perPage: 500 });
    check('the price filter does not list a product with no size inside the range', !between.products.some((p) => p.id === straddler.id), { product: straddler.slug, low, high });
    check('…and every product it lists has a size inside it', between.products.every((p) => p.variants.some((v) => v.priced && v.priceCents >= low && v.priceCents <= high)));
  } else check('(a product with a price gap exists in the catalogue)', false);

  console.log('Search by code');
  // give one size a manufacturer code and a barcode the way the owner would (Admin → Skroutz never touches products.search_text)
  const target = everything.products.find((p) => p.variants.length > 1) ?? everything.products[0];
  const size = target.variants[target.variants.length - 1];
  await db.update(variants).set({ mpn: 'ZQ-7501/4', barcode: '4006381333931' }).where(eq(variants.id, size.id));
  const find = async (q: string) => (await suggestProducts(q, 10)).map((p) => p.id);
  check('a manufacturer code finds its product', (await find('ZQ-7501/4')).includes(target.id));
  check('…also typed without the dash and the slash', (await find('zq75014')).includes(target.id));
  check('a barcode finds its product', (await find('4006381333931')).join() === String(target.id));
  check('our own SKU finds its product', (await find(size.sku)).includes(target.id));
  const hit = (await suggestProducts('ZQ-7501', 10)).find((p) => p.id === target.id);
  check('the suggestion names the code and the size it belongs to', hit !== undefined && matchCode(hit, 'ZQ-7501')?.code === 'ZQ-7501/4' && matchCode(hit, 'ZQ-7501')?.label === size.label);
  check('a name search is not reported as a code match', hit !== undefined && matchCode(hit, target.name) === null && matchCode(hit, 'zq') === null);
  check('the full listing search finds it too', (await listProducts({ q: '4006381333931', perPage: 10 })).total === 1);
  check('a code that does not exist finds nothing', (await find('ZQ-9999')).length === 0);

  console.log('Forms and badges');
  const { isValidAfm } = await import('../src/lib/utils');
  const { looksLikePhone } = await import('../src/lib/enquiries');
  const { trustItems } = await import('../src/components/store/trust-badges');
  const { DEFAULT_SETTINGS } = await import('../src/lib/settings');
  check('a VAT number with the right check digit passes, with or without EL', isValidAfm('123456783') && isValidAfm('EL 123456783'));
  check('one wrong digit, a short number and all zeros are refused', !isValidAfm('123456784') && !isValidAfm('12345678') && !isValidAfm('000000000') && !isValidAfm(''));
  check('spaces, dots and dashes between the digits are fine', isValidAfm('123 456 783') && isValidAfm('123.456.783') && isValidAfm('123-456-783') && isValidAfm(' el123456783 '));
  check('a letter inside, ten digits and a second prefix are refused (the checkout used to strip every non-digit)', !isValidAfm('12a3456783') && !isValidAfm('1234567830') && !isValidAfm('ELEL123456783') && !isValidAfm('EL'));
  check('phones: 10 digits, +30 and spaces are fine; too short or with letters is not', looksLikePhone('2310 850778') && looksLikePhone('+30 697 744 0388') && !looksLikePhone('123') && !looksLikePhone('call me 2310850778'));
  check('no rating and no founding year entered → no badge at all', trustItems({ ...DEFAULT_SETTINGS.shop, foundedYear: 0 }, DEFAULT_SETTINGS.reviews).length === 0);
  const badges = trustItems({ ...DEFAULT_SETTINGS.shop, foundedYear: 1992 }, { googleUrl: 'https://maps.app.goo.gl/x', googleRating: 4.8, googleCount: 132, skroutzRating: 0, skroutzCount: 57 });
  check('only what was entered is shown, each rating linked to its own platform', badges.map((b) => b.key).join() === 'google,since' && badges[0].href === 'https://maps.app.goo.gl/x' && badges[0].text.includes('132 κριτικές') && badges[1].text === 'Από το 1992', badges);

  console.log('Hazard labelling');
  const { buildHazard, hazardPriorityCategoryIds, needsHazardCheck, parseStatement, publicHazard, unknownCodes } = await import('../src/lib/ghs');
  const form = { none: false, confirmed: false, signalWord: 'warning', pictograms: ['GHS07', 'GHS99', 'GHS08'], statements: 'H302 Επιβλαβές σε περίπτωση κατάποσης.\n\n  H373  \nEUH208 Περιέχει X. Μπορεί να προκαλέσει αλλεργική αντίδραση.', precautions: 'P102 Μακριά από παιδιά.\nP301+P312', sdsUrl: ' https://example.com/sds.pdf ' };
  const built = buildHazard(form);
  check('the form is stored as typed: known pictograms only, empty lines dropped', built?.pictograms?.join() === 'GHS07,GHS08' && built?.statements?.length === 3 && built?.precautions?.length === 2 && built?.sdsUrl === 'https://example.com/sds.pdf' && built?.signalWord === 'warning');
  check('an empty card stores nothing', buildHazard({ ...form, signalWord: '', pictograms: [], statements: ' ', precautions: '', sdsUrl: '' }) === null);
  check('unchecked data is never public', publicHazard(built) === null && publicHazard(null) === null);
  check('checked data is public', publicHazard({ ...built!, confirmed: true })?.statements?.length === 3);
  check('«no hazard labelling» publishes nothing but a data sheet link', publicHazard({ none: true, confirmed: true }) === null && publicHazard(buildHazard({ ...form, none: true, confirmed: true }))?.sdsUrl === 'https://example.com/sds.pdf' && publicHazard(buildHazard({ ...form, none: true, confirmed: true }))?.statements === undefined);
  const s1 = parseStatement('H302 Επιβλαβές σε περίπτωση κατάποσης.');
  const s2 = parseStatement('p301 + p312', { 'P301+P312': 'ΕΠΙΣΗΜΟ ΚΕΙΜΕΝΟ' });
  const s3 = parseStatement('Περιέχει ισοθειαζολινόνη.');
  check('a code with its wording keeps the wording as typed', s1.code === 'H302' && s1.text === 'Επιβλαβές σε περίπτωση κατάποσης.');
  check('a bare code is completed from the table, combined codes included', s2.code === 'P301+P312' && s2.text === 'ΕΠΙΣΗΜΟ ΚΕΙΜΕΝΟ');
  check('free text stays free text', s3.code === null && s3.text === 'Περιέχει ισοθειαζολινόνη.');
  check('a bare code the table does not know is reported, not guessed', unknownCodes(built!, {}).join() === 'H373,P301+P312' && parseStatement('H373', {}).text === null);
  const { GHS_STATEMENTS_EL } = await import('../src/lib/ghs-statements-el');
  const official = Object.entries(GHS_STATEMENTS_EL);
  check('the official table is complete and well-formed (245 statements of the regulation)', official.length === 245 && official.every(([k, v]) => /^(EUH|H|P)\d{3}[A-Z]{0,2}(\+(EUH|H|P)\d{3}[A-Z]{0,2})*$/.test(k) && v.length > 5 && !/[►◄▼]/.test(v)), official.length);
  check('a bare code is completed with the regulation’s own words', parseStatement('H302').text === 'Επιβλαβές σε περίπτωση κατάποσης.' && parseStatement('p102').text === 'Μακριά από παιδιά.' && parseStatement('H361d').text === 'Ύποπτο για πρόκληση βλάβης στο έμβρυο.' && parseStatement('H361d').code === 'H361d' && parseStatement('EUH210').text === 'Δελτίο δεδομένων ασφαλείας παρέχεται εφόσον ζητηθεί.');
  check('a statement the label has to complete is never filled in for it', parseStatement('H373').text === null && parseStatement('EUH208').text === null && parseStatement('P501').text === null && parseStatement('P501 Διάθεση του περιεχομένου σε εγκεκριμένο χώρο απόρριψης.').text === 'Διάθεση του περιεχομένου σε εγκεκριμένο χώρο απόρριψης.');
  check('with the real table only the templates are still reported (H373 names organs, P301+P312 ends in «/…»)', unknownCodes(built!).join() === 'H373,P301+P312' && unknownCodes({ statements: ['H302', 'H412'], precautions: ['P102', 'P273'] }).length === 0);
  const cats = [{ id: 1, slug: 'chimika-prostheta', parentId: null }, { id: 2, slug: 'prostheta-kafsimou', parentId: 1 }, { id: 3, slug: 'lipantika-kinitira', parentId: null }, { id: 4, slug: 'lipantika-2t', parentId: 3 }, { id: 5, slug: 'lipantika-epivatikon', parentId: 3 }];
  const ids = hazardPriorityCategoryIds(cats);
  check('the worklist covers chemicals with their sub-categories and 2-stroke oils, not car engine oils', [...ids].sort().join() === '1,2,4');
  check('a product leaves the worklist once confirmed — with labelling or as «none»', needsHazardCheck({ isActive: true, categoryId: 2, hazard: null }, ids) && needsHazardCheck({ isActive: true, categoryId: 2, hazard: built }, ids) && !needsHazardCheck({ isActive: true, categoryId: 2, hazard: { none: true, confirmed: true } }, ids) && !needsHazardCheck({ isActive: true, categoryId: 5, hazard: null }, ids) && !needsHazardCheck({ isActive: false, categoryId: 2, hazard: null }, ids));

  console.log('Manufacturer data (catalog/manufacturer-specs.json, catalog/hazard-labels.json)');
  const { applyHazardLabels, applyManufacturerSpecs, hazardFromEntry, loadHazardLabels, loadManufacturerSpecs } = await import('./manufacturer-data');
  const { readFileSync } = await import('node:fs');
  const { parseSpecLine: specLine } = await import('../src/lib/approvals');
  const seedCatalog = JSON.parse(readFileSync('catalog/catalog.json', 'utf8')) as { products: Array<{ slug: string; specs: string[] }> };
  const seedBySlug = new Map(seedCatalog.products.map((p) => [p.slug, p]));
  const specEntries = [...loadManufacturerSpecs().values()];
  const hazardEntries = [...loadHazardLabels().values()];
  check('both files hold something', specEntries.length >= 20 && hazardEntries.length >= 10, { specs: specEntries.length, hazard: hazardEntries.length });
  check('every spec entry names a catalogue product that had no specs, and says where it comes from', specEntries.every((e) => seedBySlug.get(e.slug)?.specs.length === 0 && e.source.length > 10 && e.url.startsWith('https://')), specEntries.filter((e) => !seedBySlug.has(e.slug) || seedBySlug.get(e.slug)!.specs.length > 0).map((e) => e.slug));
  check('every spec line is something the label could print — no empty or duplicated lines', specEntries.every((e) => e.specs.every((s) => s.trim() === s && s.length > 2) && new Set(e.specs).size === e.specs.length));
  check('the approval filter understands at least one line of every entry', specEntries.every((e) => e.specs.some((s) => specLine(s).length > 0)), specEntries.filter((e) => !e.specs.some((s) => specLine(s).length > 0)).map((e) => e.slug));
  check('every hazard entry names a catalogue product and its data sheet', hazardEntries.every((e) => seedBySlug.has(e.slug) && e.source.startsWith('SDS ') && e.url.startsWith('https://') && e.hazard.sdsUrl === e.url), hazardEntries.filter((e) => !seedBySlug.has(e.slug)).map((e) => e.slug));
  const builtEntries = hazardEntries.map((e) => [e.slug, hazardFromEntry(e)] as const);
  check('every hazard entry builds a card, and never a confirmed one', builtEntries.every(([, h]) => h !== null && h.confirmed === false), builtEntries.filter(([, h]) => !h).map(([s]) => s));
  check('a card with statements has pictograms only from the official set and a valid signal word', builtEntries.every(([, h]) => h!.none || ((h!.pictograms ?? []).every((p) => /^GHS0[1-9]$/.test(p)) && (h!.signalWord === undefined || h!.signalWord === 'danger' || h!.signalWord === 'warning'))));
  check('every code has wording: bare codes are in the table, template statements carry their sentence', builtEntries.every(([, h]) => h!.none || unknownCodes(h!).length === 0), builtEntries.filter(([, h]) => !h!.none && unknownCodes(h!).length).map(([s, h]) => `${s}: ${unknownCodes(h!).join(',')}`));
  check('every statement starts with a code the regulation knows', builtEntries.every(([, h]) => [...(h!.statements ?? []), ...(h!.precautions ?? [])].every((line) => { const c = parseStatement(line).code; return c !== null && c.toUpperCase() in GHS_STATEMENTS_EL; })));
  check('a hazard statement always comes with a signal word (EUH-only labels excepted)', builtEntries.every(([, h]) => h!.none || !(h!.statements ?? []).some((s) => /^H\d/.test(s)) || h!.signalWord !== undefined));
  check('nothing pre-filled is public', builtEntries.every(([, h]) => publicHazard(h) === null));
  // the copy under test may already carry the data (npm run db:patch): start the apply checks from a blank slate
  const { inArray } = await import('drizzle-orm');
  await db.update(products).set({ hazard: null }).where(inArray(products.slug, hazardEntries.map((e) => e.slug)));
  await db.update(products).set({ specs: [] }).where(inArray(products.slug, specEntries.map((e) => e.slug)));
  const dryHazard = await applyHazardLabels({ dry: true, verbose: false });
  const dryHazardCount = Number(/^\[dry run\] (\d+) hazard/.exec(dryHazard)?.[1]);
  check('a dry run touches nothing and reports the same number of cards as the file (no unknown slugs)', dryHazardCount === hazardEntries.length && !dryHazard.includes('not in this database'), dryHazard);
  const applied = await applyHazardLabels({ verbose: false });
  const again = await applyHazardLabels({ verbose: false });
  const [sample] = hazardEntries;
  const [row] = await db.select({ hazard: products.hazard, internalNotes: products.internalNotes, categoryId: products.categoryId, isActive: products.isActive }).from(products).where(eq(products.slug, sample.slug));
  check('applying fills the cards once, then keeps them', applied.startsWith(`${hazardEntries.length} hazard cards pre-filled`) && again.startsWith('0 hazard cards pre-filled') && again.includes(`${hazardEntries.length} already had a card`), { applied, again });
  check('the card lands unconfirmed, the product stays on the worklist and the note says so', row?.hazard?.confirmed === false && needsHazardCheck(row!, hazardPriorityCategoryIds(await db.select({ id: categories.id, slug: categories.slug, parentId: categories.parentId }).from(categories))) && (row?.internalNotes ?? '').includes('ΔΕΝ εμφανίζεται'));
  const dbSpecs = await applyManufacturerSpecs({ verbose: false });
  const [specRow] = await db.select({ specs: products.specs, searchText: products.searchText, internalNotes: products.internalNotes }).from(products).where(eq(products.slug, specEntries[0].slug));
  check('specs are filled only where empty and become searchable', dbSpecs.startsWith(`${specEntries.length} products got specs`) && (await applyManufacturerSpecs({ verbose: false })).startsWith('0 products got specs') && specRow?.specs.join() === specEntries[0].specs.join() && specRow.searchText.includes(specEntries[0].specs[0].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()) && (specRow.internalNotes ?? '').includes('Προδιαγραφές από'));

  console.log('Approvals');
  const { parseApprovals, parseSpecLine } = await import('../src/lib/approvals');
  const keysOf = (line: string) => parseSpecLine(line).map((a) => a.key).join(' ');
  const same = (a: string, b: string) => keysOf(a) !== '' && keysOf(a) === keysOf(b);
  check('spellings of the same approval meet', same('BMW Longlife-04', 'BMW LL-04') && same('FIAT 955535-S2', 'Fiat 9.55535-S2') && same('RENAULT RN0700', 'Renault RN 0700') && same('JASO MA-2', 'JASO MA2') && same('MB-Approval 229.51', 'MB 229.51') && same('Porsche A40', 'PORSCHE A40') && same('GM dexos1 GEN3', 'dexos1 Gen 3'));
  const distinct = ['MB 229.5', 'MB 229.51', 'MB 229.52', 'VW 502 00', 'VW 504 00', 'API SN', 'API SN PLUS', 'API SP', 'ACEA C2', 'ACEA C3', 'ACEA A3/B4', 'ACEA A5/B5', 'BMW LL-01', 'BMW LL-04', 'dexos1', 'dexos1 Gen 2', 'dexos2', 'G12+', 'G12++', 'G13'].map(keysOf);
  check('approvals that differ stay apart (229.5 ≠ 229.51, SN ≠ SN PLUS, C2 ≠ C3, G12+ ≠ G12++)', new Set(distinct).size === distinct.length && distinct.every(Boolean), distinct);
  check('a line that names several approvals yields each of them', keysOf('VW 502 00 / 505 00 / 505 01') === 'vw-502-00 vw-505-00 vw-505-01' && keysOf('ACEA C2, C3') === 'acea-c2 acea-c3' && keysOf('API CI-4/SL') === 'api-ci-4 api-sl' && keysOf('MB 228.3 & 229.1') === 'mb-228.3 mb-229.1' && keysOf('FIAT 955535-GSY/CR1') === 'fiat-9.55535-gsy fiat-9.55535-cr1' && keysOf('Renault RN 0700 / 0710') === 'renault-rn0700 renault-rn0710');
  check('ACEA A3/B4 is one category, E7/B4/A3 is three', keysOf('ACEA A3/B4') === 'acea-a3-b4' && keysOf('ACEA E7/B4/A3') === 'acea-e7 acea-b4 acea-a3');
  check('Ford shorthand is spelled out', keysOf('FORD WSS-M2C947-A / -B1 / 962-A1') === 'ford-wss-m2c947-a ford-wss-m2c947-b1 ford-wss-m2c962-a1' && same('FORD WSS M2C913-D', 'Ford WSS-M2C913-D'));
  check('nothing is inferred and nothing is guessed', keysOf('API SP') === 'api-sp' && keysOf('Arvin Meritor Axles (LS)') === '' && keysOf('P-OAT') === '' && keysOf('Κατάλληλο για VW') === '');
  check('keys are safe in a URL list (no comma, space or plus)', ['BMW LL-17 FE+', 'G12++', 'JAGUAR LAND ROVER STJLR.03.5006', 'OPEL-VAUXHALL OV 040 1547-G40 / D40'].flatMap((l) => parseSpecLine(l)).every((a) => /^[a-z0-9.-]+$/.test(a.key)));

  const lines = [...new Set(seedCatalog.products.flatMap((p) => p.specs ?? []))];
  const unmapped = lines.filter((l) => parseSpecLine(l).length === 0).sort();
  // lines the parser is MEANT to leave alone: not approvals one would filter by, or too unclear to key
  const leftAlone = ['AG13', 'Arvin Meritor Axles (LS)', 'DIN 51524 Teil 2 HLP', 'HVLP', 'P-OAT'];
  check(`every other spec line of the catalogue is understood (${lines.length - unmapped.length} of ${lines.length})`, unmapped.join('|') === leftAlone.join('|'), unmapped);

  const c3 = await listProducts({ approvals: ['acea-c3'], perPage: 500 });
  const c3vw = await listProducts({ approvals: ['acea-c3', 'vw-504-00'], perPage: 500 });
  const specsById = new Map((await db.select({ id: products.id, specs: products.specs }).from(products)).map((p) => [p.id, p.specs]));
  const carries = (id: number, key: string) => parseApprovals(specsById.get(id) ?? []).some((a) => a.key === key);
  check('?spec= lists exactly the products whose label prints it', c3.total > 0 && c3.products.every((p) => carries(p.id, 'acea-c3')) && [...shown.keys()].filter((id) => carries(id, 'acea-c3')).length === c3.total, c3.total);
  check('two approvals narrow the list (both, not either)', c3vw.total > 0 && c3vw.total < c3.total && c3vw.products.every((p) => carries(p.id, 'acea-c3') && carries(p.id, 'vw-504-00')), { c3: c3.total, both: c3vw.total });
  const vwOption = c3.facets.approvals.oem.find((o) => o.value === 'vw-504-00');
  check('an option’s count is what ticking it leads to', vwOption?.count === c3vw.total, { option: vwOption?.count, listing: c3vw.total });
  check('the three groups hold what they should', everything.facets.approvals.standard.some((o) => o.label === 'ACEA C3') && everything.facets.approvals.oem.some((o) => o.label === 'MB 229.51') && everything.facets.approvals.other.some((o) => o.label === 'G12+') && !everything.facets.approvals.oem.some((o) => o.label.startsWith('ACEA')));
  check('standards come in the order ACEA, API, ILSAC, JASO', ((labels) => labels.findIndex((l) => l.startsWith('API')) > labels.findIndex((l) => l.startsWith('ACEA')) && labels.findIndex((l) => l.startsWith('JASO')) > labels.findIndex((l) => l.startsWith('API')))(everything.facets.approvals.standard.map((o) => o.label)));
  check('approvals never travel to the browser with the product cards', everything.products.every((p) => !('approvals' in p) && !('searchText' in p)));

  console.log('How people type');
  const total = async (q: string) => (await listProducts({ q, perPage: 1 })).total;
  const grade = await Promise.all(['5w30', '5w-30', '5W-30', '5 w 30', '5w 30'].map(total));
  check('"5w30", "5w-30", "5 w 30" and "5w 30" are the same search', grade[0] > 0 && grade.every((n) => n === grade[0]), grade);
  const strays = (await listProducts({ q: '5 w 30', perPage: 500 })).products.filter((p) => ['5W-40', '15W-40', '15W-50', '10W-30'].includes(p.viscosity ?? '')).map((p) => p.slug);
  check('…and still not 5W-40 or 15W-40', strays.length === 0, strays);
  check('a brand in Greek letters: «καστρολ» = "castrol"', (await total('καστρολ')) === (await total('castrol')) && (await total('castrol')) > 0, [await total('καστρολ'), await total('castrol')]);
  check('«καστρολ 5w30» finds Castrol 5W-30', (await total('καστρολ 5w30')) > 0 && (await total('καστρολ 5w30')) === (await total('castrol 5w-30')), [await total('καστρολ 5w30'), await total('castrol 5w-30')]);
  check('Greek in Latin letters: «ladi» finds oils', (await total('ladi')) > 0 && (await total('ladi')) === (await total('λάδι')), [await total('ladi'), await total('λάδι')]);
  const coolant = await Promise.all(['αντιψυκτικό', 'antipsiktiko', 'antipsyktiko', 'ANTIPSIKTIKO'].map(total));
  check('«antipsiktiko» and «antipsyktiko» both find the antifreeze', coolant[0] > 0 && coolant.every((n) => n === coolant[0]), coolant);
  check('«valvolini» finds gear oil, «μοτουλ» finds Motul', (await total('valvolini')) > 0 && (await total('μοτουλ')) === (await total('motul')) && (await total('motul')) > 0);
  check('nonsense still finds nothing', (await total('zzzqqq')) === 0 && (await total('ζζζξξξ')) === 0);

  console.log('Approximate spellings do not drown the exact ones');
  const hits = async (q: string) => (await listProducts({ q, perPage: 500 })).products;
  const brandTotal = async (slug: string) => (await listProducts({ brandSlug: slug, perPage: 1 })).total;
  const valvoline = await hits('valvoline');
  check('"valvoline" is the brand, not every gear oil («βαλβολίνες» spells "valvolines")', valvoline.length === (await brandTotal('valvoline')) && valvoline.every((p) => p.brand?.slug === 'valvoline'), { found: valvoline.length, brand: await brandTotal('valvoline'), others: [...new Set(valvoline.filter((p) => p.brand?.slug !== 'valvoline').map((p) => p.brand?.slug))] });
  check('…and so is the half-typed "valvol"', (await hits('valvol')).every((p) => p.brand?.slug === 'valvoline'));
  const gear = await hits('valvolini');
  check('"valvolini" (Greek in Latin letters) still finds gear oils of every brand', gear.length > 0 && gear.some((p) => p.brand?.slug !== 'valvoline'), gear.length);
  for (const b of ['motul', 'castrol', 'mobil', 'shell', 'aral']) check(`"${b}" finds exactly the ${b} products`, (await total(b)) === (await brandTotal(b)), [await total(b), await brandTotal(b)]);
  const sel = await hits('σελ');
  check('«σελ» finds Shell and Selenia, not accelerate (whose Greek spelling merely contains it)', sel.length > 0 && sel.every((p) => ['shell', 'selenia'].includes(p.brand?.slug ?? '')), [...new Set(sel.map((p) => p.brand?.slug))]);
  const anti = await hits('anti');
  check('"anti" does not match every «λιπαντικό» ("lipantiko")', anti.length > 0 && anti.length < (await total('λιπαντικ')) / 2 && anti.length <= (await total('αντιψυκτικ')) + (await total('antifreeze')) + 12, { anti: anti.length, lipantika: await total('λιπαντικ') });
  const ownText = new Map((await db.select({ slug: products.slug, searchText: products.searchText }).from(products)).map((p) => [p.slug, p.searchText]));
  const strayMotul = (await hits('moto')).filter((p) => p.brand?.slug === 'motul' && !/moto|μοτο/.test(ownText.get(p.slug) ?? '')).map((p) => p.slug);
  check('"moto" does not pull in Motul products through the brand\'s Greek spelling', strayMotul.length === 0, strayMotul.slice(0, 5));

  // a product that carries its grade in the name only (the viscosity field is optional in the admin)
  const { buildSearchText } = await import('../src/lib/search-keywords');
  const named = [...shown.values()].length ? (await db.select().from(products).where(eq(products.viscosity, '5W-30'))).find((p) => /5W-30/i.test(p.name)) : undefined;
  if (named) {
    await db.update(products).set({ viscosity: null, searchText: buildSearchText({ name: named.name, keywords: named.keywords }) }).where(eq(products.id, named.id));
    const found = async (q: string) => (await hits(q)).some((p) => p.slug === named.slug);
    check('a grade written only in the product name is found: "5w-30", "5w30", "5 w 30"', (await found('5w-30')) && (await found('5w30')) && (await found('5 w 30')), named.slug);
    check('…and still not by "15w-30" or "5w-40"', !(await found('15w-30')) && !(await found('5w-40')));
  } else check('there is a 5W-30 product named after its grade to test with', false);

  console.log('URL');
  check('?spec= is read as a list, lower-cased', parseListingParams({ spec: 'VW-504-00,mb-229.51' }).approvals?.join('|') === 'vw-504-00|mb-229.51');
  const parsed = parseListingParams({ cat: 'valvolines,atf-cvt-dct', visc: '5W-30' });
  check('?cat= is read as a list and counts as active filters', parsed.categories?.join('|') === 'valvolines|atf-cvt-dct' && activeFilterCount(parsed) === 3);

  console.log('Pack size and price together');
  {
    const [pp] = await db.insert(products).values({ slug: 'test-pack-price', name: 'Δοκιμή συσκευασίας και τιμής', searchText: 'dokimi packprice', isActive: true }).returning();
    await db.insert(variants).values([
      { productId: pp.id, label: '1L', sku: 'TEST-PACKPRICE-1L', volumeMl: 1000, priceCents: 500, priceVerified: true, isActive: true, sort: 0 },
      { productId: pp.id, label: '5L', sku: 'TEST-PACKPRICE-5L', volumeMl: 5000, priceCents: 5000, priceVerified: true, isActive: true, sort: 1 },
    ]);
    const has = async (filters: Parameters<typeof listProducts>[0]) => (await listProducts({ q: 'packprice', perPage: 100, ...filters })).products.some((p) => p.id === pp.id);
    check('5 L alone finds it', await has({ packs: [5000] }));
    check('up to €10 alone finds it (the 1 L is that cheap)', await has({ maxPriceCents: 1000 }));
    check('5 L up to €10 does NOT find it: no single size is both 5 L and under €10', !(await has({ packs: [5000], maxPriceCents: 1000 })));
    check('1 L up to €10 finds it', await has({ packs: [1000], maxPriceCents: 1000 }));
    check('5 L up to €60 finds it', await has({ packs: [5000], maxPriceCents: 6000 }));
    check('5 L from €40 finds it, 1 L from €40 does not', (await has({ packs: [5000], minPriceCents: 4000 })) && !(await has({ packs: [1000], minPriceCents: 4000 })));
    const facets = (await listProducts({ q: 'packprice', packs: [5000], maxPriceCents: 1000 })).facets.packs.map((f) => f.value);
    check('the pack list still offers 1 L, so the visitor can switch (counts ignore the pack choice itself)', facets.includes('1000'), facets);
    await db.delete(variants).where(eq(variants.productId, pp.id));
    await db.delete(products).where(eq(products.id, pp.id));
  }

  console.log('Product title for Google (the layout adds «| Oil Center» to every title)');
  {
    const { withoutShopName } = await import('../src/lib/seo');
    check('a saved title that ends in «| Oilcenter.gr» loses that ending', withoutShopName('Accelerate GF 0W-20 1Lt (Made in Germany) | Oilcenter.gr') === 'Accelerate GF 0W-20 1Lt (Made in Germany)');
    const endings = ['Castrol EDGE 5W-30 | Oil Center', 'Castrol EDGE 5W-30 · OILCENTER.GR ', 'Castrol EDGE 5W-30 - Oilcenter', 'Castrol EDGE 5W-30 – oilcenter.gr | Oil Center'].map(withoutShopName);
    check('…in each way it is written, also twice', endings.every((t) => t === 'Castrol EDGE 5W-30'), endings);
    const kept = ['Motul 8100 X-clean 5W-30 | 5L', 'Oilcenter Special 10W-40', 'Liqui Moly Top Tec 4200 5W-30'];
    check('a title without the shop at its end stays as typed: a pack after «|», a hyphen inside a name', kept.every((t) => withoutShopName(t) === t), kept.map(withoutShopName));
    check('a title that is nothing but the shop, or empty, counts as no saved title', [' | Oilcenter.gr', '', null, undefined].every((t) => withoutShopName(t) === ''));
  }

  console.log('Product description for Google (a saved one is sales text: used only while orders are open)');
  {
    const { productGoogleDescription } = await import('../src/lib/seo');
    const saved = { fullName: 'Castrol EDGE 5W-30 LL', shortDescription: 'Συνθετικό λάδι κινητήρα.', metaDescription: ' Αγοράστε online Castrol EDGE 5W-30 LL. Άμεση αποστολή από το Oilcenter.gr. ' };
    const none = { ...saved, metaDescription: null };
    check('orders open: the saved description, trimmed', productGoogleDescription(saved, true) === 'Αγοράστε online Castrol EDGE 5W-30 LL. Άμεση αποστολή από το Oilcenter.gr.', productGoogleDescription(saved, true));
    check('orders closed: the saved description is not used; the site builds its own sentence', productGoogleDescription(saved, false) === 'Castrol EDGE 5W-30 LL: Συνθετικό λάδι κινητήρα. Στο Oil Center, Θεσσαλονίκη.', productGoogleDescription(saved, false));
    check('…and that sentence promises neither a purchase nor a delivery', !/αγορ|αποστολ|online/i.test(productGoogleDescription(saved, false)));
    check('no saved description, orders open: the built sentence with the online purchase', productGoogleDescription(none, true) === 'Castrol EDGE 5W-30 LL: Συνθετικό λάδι κινητήρα. Αγορά online ή παραλαβή από το Oil Center στη Θεσσαλονίκη.', productGoogleDescription(none, true));
    check('a saved description of spaces counts as none; a product with no short description still gets a sentence', productGoogleDescription({ fullName: 'Motul 300V', shortDescription: null, metaDescription: '  ' }, true).startsWith('Motul 300V:') && productGoogleDescription({ fullName: 'Motul 300V', shortDescription: null, metaDescription: null }, false).endsWith('Στο Oil Center, Θεσσαλονίκη.'));
  }

  console.log('Unconfirmed prices on the product page');
  {
    const { sales } = await import('../src/lib/db/schema');
    const { getProductBySlug } = await import('../src/lib/catalog');
    const { productJsonLd } = await import('../src/lib/seo');
    type Settings = Parameters<typeof productJsonLd>[1];
    const asSettings = (demoMode: boolean, ordersEnabled: boolean) => ({ storefront: { demoMode, ordersEnabled } }) as unknown as Settings;

    const [up] = await db.insert(products).values({ slug: 'test-unconfirmed-price', name: 'Δοκιμή ανεπιβεβαίωτης τιμής', searchText: 'dokimi unconfirmedprice', isActive: true }).returning();
    const inserted = await db
      .insert(variants)
      .values([
        { productId: up.id, label: '1L', sku: 'TEST-UNCONF-1L', volumeMl: 1000, priceCents: 1000, priceVerified: true, isActive: true, sort: 0 },
        { productId: up.id, label: '5L', sku: 'TEST-UNCONF-5L', volumeMl: 5000, priceCents: 4500, compareAtCents: 5200, priceVerified: false, isActive: true, sort: 1 },
      ])
      .returning();
    const confirmedId = inserted.find((v) => v.sku === 'TEST-UNCONF-1L')!.id;
    const unconfirmedId = inserted.find((v) => v.sku === 'TEST-UNCONF-5L')!.id;
    const sizes = async () => {
      const detail = await getProductBySlug(up.slug);
      return { detail, confirmed: detail?.variants.find((v) => v.id === confirmedId), unconfirmed: detail?.variants.find((v) => v.id === unconfirmedId) };
    };

    let s = await sizes();
    check('an unconfirmed size has every price field at 0 and stays unconfirmed', s.unconfirmed?.priceCents === 0 && s.unconfirmed.compareAtCents === null && s.unconfirmed.saleId === null && s.unconfirmed.priceVerified === false, s.unconfirmed);
    check('a confirmed size keeps its real price', s.confirmed?.priceCents === 1000 && s.confirmed.compareAtCents === null && s.confirmed.priceVerified === true, s.confirmed);
    const offers = (detail: NonNullable<typeof s.detail>) => productJsonLd(detail, asSettings(false, true)).offers;
    check('structured data offers only the confirmed size', offers(s.detail!)?.lowPrice === '10.00' && offers(s.detail!)?.highPrice === '10.00' && offers(s.detail!)?.offerCount === 1, offers(s.detail!));

    // The owner's «online παραγγελίες» box counts only together with the deployment switch (lib/commerce-flag.ts: ordersOpen).
    {
      const { ordersOpen } = await import('../src/lib/commerce-flag');
      const savedCommerce = process.env.COMMERCE_ENABLED;
      const withCommerce = <T,>(value: string | undefined, run: () => T): T => {
        if (value === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = value;
        try {
          return run();
        } finally {
          if (savedCommerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = savedCommerce;
        }
      };
      check('ordersOpen: box ticked, commerce unset → open', withCommerce(undefined, () => ordersOpen({ ordersEnabled: true })) === true);
      check('ordersOpen: box ticked, COMMERCE_ENABLED=true → open', withCommerce('true', () => ordersOpen({ ordersEnabled: true })) === true);
      check('ordersOpen: box ticked, COMMERCE_ENABLED=false → closed', withCommerce('false', () => ordersOpen({ ordersEnabled: true })) === false);
      check('ordersOpen: box unticked, commerce unset → closed', withCommerce(undefined, () => ordersOpen({ ordersEnabled: false })) === false);
      check('ordersOpen: box unticked, COMMERCE_ENABLED=false → closed', withCommerce('false', () => ordersOpen({ ordersEnabled: false })) === false);
      const ticked = withCommerce('false', () => productJsonLd(s.detail!, asSettings(false, true)));
      check('COMMERCE_ENABLED=false with the box ticked: structured data has no offer, and no price anywhere in it', ticked.offers === undefined && !/"price"|lowPrice|highPrice|10\.00/.test(JSON.stringify(ticked)), ticked);
      check('…with commerce on the same product and settings offer the confirmed size as before', withCommerce(undefined, () => productJsonLd(s.detail!, asSettings(false, true)).offers?.lowPrice) === '10.00');
      check('…and with the box unticked there is no offer with commerce on either', withCommerce(undefined, () => productJsonLd(s.detail!, asSettings(false, false)).offers) === undefined);
    }

    const [sale] = await db.insert(sales).values({ name: 'Τεστ έκπτωση τιμής', type: 'percent', value: 20, productIds: [up.id], isActive: true }).returning();
    s = await sizes();
    check('a running sale lowers the confirmed size and shows its regular price as «was»', s.confirmed?.priceCents === 800 && s.confirmed.compareAtCents === 1000, s.confirmed);
    check('…and leaks no sale price for the unconfirmed one', s.unconfirmed?.priceCents === 0 && s.unconfirmed.compareAtCents === null && s.unconfirmed.saleId === null, s.unconfirmed);
    const ld = JSON.stringify(productJsonLd(s.detail!, asSettings(false, true)));
    check('structured data carries the sale price of the confirmed size only: no 45.00, 52.00 or 36.00', ld.includes('"lowPrice":"8.00"') && !/45\.00|52\.00|36\.00|4500|5200|3600/.test(ld), ld);

    const listed = (await listProducts({ q: 'unconfirmedprice', perPage: 100 })).products.find((p) => p.id === up.id);
    const listedUnconfirmed = listed?.variants.find((v) => v.id === unconfirmedId);
    check('the listing agrees: the unconfirmed size is not priced and shows 0', !!listedUnconfirmed && listedUnconfirmed.priced === false && listedUnconfirmed.priceCents === 0 && listedUnconfirmed.compareAtCents === null, listedUnconfirmed);
    check('…and the confirmed one carries the sale', listed?.variants.find((v) => v.id === confirmedId)?.priceCents === 800);

    await db.delete(sales).where(eq(sales.id, sale.id));
    await db.update(variants).set({ isActive: false }).where(eq(variants.id, confirmedId));
    s = await sizes();
    check('a product with only unconfirmed sizes has no offer in its structured data', !!s.detail && productJsonLd(s.detail, asSettings(false, true)).offers === undefined && s.unconfirmed?.priceCents === 0, s.detail ? productJsonLd(s.detail, asSettings(false, true)).offers : null);

    await db.delete(variants).where(eq(variants.productId, up.id));
    await db.delete(products).where(eq(products.id, up.id));
  }

  console.log('Checkout draft (what was typed, kept in sessionStorage)');
  {
    const { DRAFT_KEY, clearDraft, readDraft, sanitizeDraft, writeDraft } = await import('../src/lib/checkout-draft');
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    writeDraft({ form: { firstName: 'Ελένη', email: 'e@example.gr', notes: 'μετά τις 5' }, shippingMethod: 'pickup', paymentMethod: 'card', docType: 'invoice' }, store);
    const back = readDraft(store);
    check('what was typed and chosen comes back as it was', back?.form.firstName === 'Ελένη' && back.form.email === 'e@example.gr' && back.form.notes === 'μετά τις 5' && back.shippingMethod === 'pickup' && back.paymentMethod === 'card' && back.docType === 'invoice', back);
    writeDraft({ form: { firstName: 'Α' }, acceptTerms: true, cardNumber: '4111111111111111', extra: 1 } as never, store);
    const stored = mem.get(DRAFT_KEY) ?? '';
    check('only the form\'s own fields are written: no consent flag, nothing that looks like a card, no stray property', !/acceptTerms|cardNumber|4111|extra/.test(stored), stored);
    check('a draft that is damaged or foreign reads as nothing (not an error)', readDraft({ getItem: () => '{not json' }) === null && readDraft({ getItem: () => '[1,2]' }) === null && readDraft({ getItem: () => null }) === null && readDraft(null) === null);
    const odd = sanitizeDraft({ form: { firstName: 5, city: 'Θεσσαλονίκη', notes: 'x'.repeat(5000), unknown: 'y' }, shippingMethod: 'drone', paymentMethod: 'bitcoin', docType: 'invoice' });
    check('wrong types and unknown choices are dropped, an over-long text is cut to the longest field', odd?.form.firstName === undefined && odd?.form.city === 'Θεσσαλονίκη' && odd?.form.notes?.length === 1000 && !('unknown' in (odd?.form ?? {})) && odd?.shippingMethod === undefined && odd?.paymentMethod === undefined && odd?.docType === 'invoice', odd);
    clearDraft(store);
    check('clearing removes it', readDraft(store) === null && !mem.has(DRAFT_KEY));
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('blocked'); } };
    let threw = false;
    try {
      writeDraft({ form: { firstName: 'Α' } }, blocked);
      readDraft(blocked);
      clearDraft(blocked);
      writeDraft({ form: {} }, null);
      clearDraft(null);
    } catch {
      threw = true;
    }
    check('storage that throws (blocked, full) or is missing never throws out of the helpers', !threw);
  }

  console.log('Cart and favourites across browser tabs');
  {
    // Two tabs of one browser: the same localStorage, a separate copy of the store in each, and the browser's `storage` event
    // delivered to the OTHER tab after a write (it is never sent to the tab that wrote).
    const shared = new Map<string, string>();
    const session = new Map<string, string>(); // this tab's sessionStorage
    const listeners: Array<{ tab: number; fn: (event: { key: string | null }) => void }> = [];
    let loading = 0;
    const g = globalThis as unknown as { window?: unknown };
    g.window = {
      localStorage: { getItem: (k: string) => shared.get(k) ?? null, setItem: (k: string, v: string) => void shared.set(k, v), removeItem: (k: string) => void shared.delete(k) },
      sessionStorage: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => void session.set(k, v), removeItem: (k: string) => void session.delete(k) },
      addEventListener: (type: string, fn: (event: { key: string | null }) => void) => { if (type === 'storage') listeners.push({ tab: loading, fn }); },
      removeEventListener: () => undefined,
    };
    const loadTab = (tab: number) => {
      loading = tab;
      const file = require.resolve('../src/lib/cart-store');
      delete require.cache[file];
      // a second copy of the module is the point: it plays the other tab
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('../src/lib/cart-store') as typeof import('../src/lib/cart-store');
    };
    const deliver = (toTab: number, key: string) => listeners.filter((l) => l.tab === toTab).forEach((l) => l.fn({ key }));
    const tab1 = loadTab(1);
    const tab2 = loadTab(2);
    const snapshot = (name: string) => ({ productId: 1, slug: name, name, brandName: null, variantLabel: '1L', imageUrl: null, unitPriceCents: 1000, weightGrams: 1000, maxQuantity: null });
    const persisted = (key: string) => JSON.parse(shared.get(key) ?? '{"state":{}}').state;

    tab1.useCart.getState().add(11, snapshot('a'), 1);
    deliver(2, 'oilcenter-cart');
    tab2.useCart.getState().add(22, snapshot('b'), 1);
    deliver(1, 'oilcenter-cart');
    const lines = (persisted('oilcenter-cart').lines ?? []).map((l: { variantId: number }) => l.variantId).sort();
    check('product A added in one tab and B in the other: both are in the saved cart', lines.join() === '11,22', lines);
    check('…and both tabs show both', tab1.useCart.getState().lines.length === 2 && tab2.useCart.getState().lines.length === 2, [tab1.useCart.getState().lines.length, tab2.useCart.getState().lines.length]);

    tab1.useWishlist.getState().toggle(101);
    deliver(2, 'oilcenter-wishlist');
    tab2.useWishlist.getState().toggle(202);
    deliver(1, 'oilcenter-wishlist');
    const ids = [...(persisted('oilcenter-wishlist').ids ?? [])].sort();
    check('favourites added in two tabs are both kept', ids.join() === '101,202', ids);

    // a write to some other key is none of the cart\'s business
    tab1.useCart.getState().clear();
    deliver(2, 'something-else');
    check('an unrelated storage event changes nothing in the other tab', tab2.useCart.getState().lines.length === 2, tab2.useCart.getState().lines.length);
    deliver(2, 'oilcenter-cart');
    check('the cart emptied in one tab is empty in the other after the event', tab2.useCart.getState().lines.length === 0, tab2.useCart.getState().lines.length);

    // a cart saved under an older version: the persist middleware calls migrate; the well-formed lines survive, the rest does not
    shared.set('oilcenter-cart', JSON.stringify({ version: 0, state: { couponCode: 'WELCOME5', lines: [
      { variantId: 31, quantity: 2, snapshot: snapshot('keep') },
      { variantId: 32, quantity: 0, snapshot: snapshot('zero-quantity') },
      { variantId: '33', quantity: 1, snapshot: snapshot('text-id') },
      { variantId: 34, quantity: 1 },
      { variantId: 31, quantity: 5, snapshot: snapshot('same-size-twice') },
      'junk',
    ] } }));
    shared.set('oilcenter-wishlist', JSON.stringify({ version: 0, state: { ids: [5, '6', 7, 7, -1, 2.5, null] } }));
    const tab3 = loadTab(3);
    const migrated = tab3.useCart.getState();
    check('an older saved cart keeps its well-formed lines (once each) and drops the rest', migrated.lines.length === 1 && migrated.lines[0].variantId === 31 && migrated.lines[0].quantity === 2, migrated.lines.map((l) => [l.variantId, l.quantity]));
    check('…and keeps its coupon code', migrated.couponCode === 'WELCOME5', migrated.couponCode);
    check('an older saved favourites list keeps whole product ids, each once', tab3.useWishlist.getState().ids.join() === '5,7', tab3.useWishlist.getState().ids);
    check('sanitizing nonsense gives an empty cart, not an error', tab3.sanitizeCartState(null).lines.length === 0 && tab3.sanitizeCartState('x').couponCode === null && tab3.sanitizeWishlistState(42).ids.length === 0);

    // the checkout draft goes with the cart when the cart is emptied, not while something is still in it
    const { writeDraft, readDraft } = await import('../src/lib/checkout-draft');
    const draftThere = () => readDraft() !== null;
    tab1.useCart.getState().add(55, snapshot('z1'), 1);
    tab1.useCart.getState().add(56, snapshot('z2'), 1);
    writeDraft({ form: { firstName: 'Ελένη' } });
    tab1.useCart.getState().remove(55);
    check('removing one of two items keeps the checkout draft', draftThere());
    tab1.useCart.getState().remove(56);
    check('removing the last item deletes it', !draftThere());
    tab1.useCart.getState().add(57, snapshot('z3'), 1);
    writeDraft({ form: { firstName: 'Ελένη' } });
    tab1.useCart.getState().clear();
    check('emptying the cart (clear) deletes it', !draftThere());
    writeDraft({ form: { firstName: 'Ελένη' } });
    tab1.useCart.getState().clear();
    check('clearing an already empty cart leaves a draft alone (nothing was emptied)', draftThere());
    delete g.window;
  }

  console.log('Pack sizes');
  const ml = (label: string) => parseVolumeMl(label);
  check('«5 λίτρα» and «4 Λίτρα» read as litres', ml('5 λίτρα') === 5000 && ml('4 Λίτρα') === 4000);
  check('latin units still read: 5L, 1 lt, 300 ml, 1,5L, 20 Liter', ml('5L') === 5000 && ml('1 lt') === 1000 && ml('300 ml') === 300 && ml('1,5L') === 1500 && ml('20 Liter') === 20000);
  check('a label with no unit is not a size', ml('Τεμάχιο') === null);
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(async () => {
    if (dir) await removeClone(dir);
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
  });
