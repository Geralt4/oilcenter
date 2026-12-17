/*
 * What the owner does in the admin, without a browser. Runs against a throwaway COPY of the local database:
 *   npm run test:admin
 * Covers the mistakes that would change what the public sees: a price list that comes back different from how it
 * left, a price read ten times too small, a product that stops answering to «λαδι» after it is saved.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cloneDatabase, removeClone, TSX } from './test-db';

// There is no built-in session secret (lib/auth/secret.ts): this script signs admin sessions, so it brings its own.
process.env.AUTH_SECRET = 'admin-test-only-secret-not-used-anywhere-0123456789';

let dir = '';
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function main() {
  dir = await cloneDatabase('oc-admin-');
  // Admin sessions without a request: next/headers' cookies() is replaced by an in-memory jar before anything imports it.
  const cookieJar = new Map<string, string>();
  let currentIp = '203.0.113.1'; // the address clientIp() sees; the login tests change it per attempt
  const headersPath = require.resolve('next/headers');
  require.cache[headersPath] = {
    id: headersPath, filename: headersPath, loaded: true,
    exports: {
      headers: async () => new Headers({ 'x-forwarded-for': currentIp }),
      cookies: async () => ({
        get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
        set: (name: string, value: string) => void cookieJar.set(name, value),
        delete: (name: string) => void cookieJar.delete(name),
      }),
    },
  } as unknown as NodeJS.Module;
  // revalidatePath needs a request's cache store; outside a request there is nothing to revalidate.
  // after(): the account actions send their mails after the reply; here the work is collected and awaited by the test
  const afterTasks: Promise<unknown>[] = [];
  await import('next/server');
  (require.cache[require.resolve('next/server')]!.exports as { after: unknown }).after = (task: () => unknown) => void afterTasks.push(Promise.resolve().then(task));
  const flushAfter = async () => {
    while (afterTasks.length) await afterTasks.shift();
  };
  const cachePath = require.resolve('next/cache');
  require.cache[cachePath] = { id: cachePath, filename: cachePath, loaded: true, exports: { revalidatePath: () => undefined, revalidateTag: () => undefined } } as unknown as NodeJS.Module;
  const { asc, eq, inArray } = await import('drizzle-orm');
  const { migrate } = await import('drizzle-orm/libsql/migrator');
  const { db } = await import('../src/lib/db');
  const { brands, products, variants } = await import('../src/lib/db/schema');
  const { parsePriceToCents, normalizeText } = await import('../src/lib/utils');
  const { buildPriceCsv, describePriceImport, parseCsv, planPriceImport } = await import('../src/lib/price-csv');
  const { buildSearchText, extraKeywords } = await import('../src/lib/search-keywords');
  const { applySearchKeywords } = await import('./search-keywords');
  const { listProducts } = await import('../src/lib/catalog');
  await migrate(db, { migrationsFolder: './drizzle' });

  console.log('Typed prices');
  const cents = (s: string) => parsePriceToCents(s);
  check('"12,90", "12.90", "12" and "12,9 €"', cents('12,90') === 1290 && cents('12.90') === 1290 && cents('12') === 1200 && cents('12,9 €') === 1290);
  check('"1.250", "12.500" and "12,500" could be thousands or decimals: refused, not guessed', cents('1.250') === null && cents('12.500') === null && cents('12,500') === null, [cents('1.250'), cents('12.500'), cents('12,500')]);
  check('unmistakable thousands are read: "1.250,00", "1,250.00", "1.250.000"', cents('1.250,00') === 125000 && cents('1,250.00') === 125000 && cents('1.250.000') === 125000000 && cents('1.234,56') === 123456, [cents('1.250,00'), cents('1,250.00'), cents('1.250.000')]);
  check('"12.5" is twelve fifty; three decimals are refused', cents('12.5') === 1250 && cents('0.125') === null && cents('12,905') === null);
  check('a stray mark is refused, not folded into the amount: "12,90." "12." "12,90.5" ",5"', cents('12,90.') === null && cents('12.') === null && cents('12,90.5') === null && cents(',5') === null, [cents('12,90.'), cents('12.'), cents('12,90.5')]);
  check('nonsense is refused, not guessed', cents('abc') === null && cents('') === null && cents('-5') === null && cents('1e3') === null && cents('12,90,1') === null);

  console.log('Reading a CSV file');
  const semi = parseCsv(String.fromCharCode(0xfeff) + 'sku;Price;stock\r\nA-1;"12,90";\r\n\r\nB-2;"He said ""hi""; twice";3\r\n');
  check('semicolon file with a BOM, quotes and a blank line', semi.sep === ';' && semi.header.join('|') === 'sku|price|stock' && semi.rows.length === 2 && semi.rows[0].cells[1] === '12,90' && semi.rows[1].cells[1] === 'He said "hi"; twice', semi);
  check('rows remember their line in the file', semi.rows[0].line === 2 && semi.rows[1].line === 4, semi.rows.map((r) => r.line));
  const comma = parseCsv('sku,price,stock\nA-1,"12,90",\n');
  check('comma file: a quoted "12,90" stays one cell', comma.sep === ',' && comma.rows[0].cells.join('|') === 'A-1|12,90|', comma.rows[0]);

  console.log('Price list: what an upload would change');
  const shop = () => new Map([
    ['A-1', { id: 1, priceCents: 1290, priceVerified: false, stock: 0, trackStock: false, availability: 'in_stock' as const }],
    ['B-2', { id: 2, priceCents: 4500, priceVerified: true, stock: 7, trackStock: true, availability: 'days_1_3' as const }],
  ]);
  const plan = (text: string) => {
    const p = planPriceImport(text, shop());
    if (p.error !== undefined) throw new Error(p.error);
    return p;
  };
  const same = plan('sku;price;stock;verified;availability\nA-1;12,90;;no;in_stock\nB-2;45,00;7;yes;days_1_3\n');
  check('the same file back changes nothing', same.changes.length === 0 && same.unchanged === 2 && same.skipped.length === 0, same);
  const blankStock = plan('sku;price;stock\nA-1;13,50;\n');
  check('an empty stock cell does not start counting stock at zero', blankStock.changes.length === 1 && blankStock.changes[0].patch.stock === undefined && blankStock.changes[0].patch.trackStock === undefined, blankStock.changes);
  check('a new price is saved and counts as confirmed', blankStock.changes[0].patch.priceCents === 1350 && blankStock.changes[0].patch.priceVerified === true && blankStock.changes[0].oldCents === 1290);
  check('an unchanged price is NOT confirmed by being in the file', plan('sku;price\nA-1;12,90\n').changes.length === 0);
  const confirm = plan('sku;price;verified\nA-1;12,90;yes\n');
  check('"verified = yes" confirms a price', confirm.changes.length === 1 && confirm.changes[0].patch.priceVerified === true && confirm.changes[0].patch.priceCents === undefined, confirm.changes);
  check('"verified = no" never un-confirms one', plan('sku;price;verified\nB-2;45,00;no\n').changes.length === 0);
  const stock = plan('sku;price;stock\nA-1;12,90;4\nB-2;45,00;7\n');
  check('a typed stock number starts counting; the same number changes nothing', stock.changes.length === 1 && stock.changes[0].patch.stock === 4 && stock.changes[0].patch.trackStock === true && stock.unchanged === 1, stock);
  const quoted = plan('sku,price,stock\nA-1,"13,90",\n');
  check('comma file from Sheets/Numbers keeps the cents and leaves stock alone', quoted.changes.length === 1 && quoted.changes[0].patch.priceCents === 1390 && quoted.changes[0].patch.stock === undefined, quoted);
  const unquoted = plan('sku,price,stock\nA-1,13,90,\n');
  check('comma file with an unquoted decimal comma is refused, not misread', unquoted.changes.length === 0 && unquoted.skipped.length === 1, unquoted);
  const mixed = plan('sku;price;stock\nA-1;abc;\nZZ-9;10,00;\nB-2;45,00;x\n;5,00;\n');
  check('bad price, unknown code, bad stock and a missing code are each reported', mixed.changes.length === 0 && mixed.unknown.join() === 'ZZ-9' && mixed.skipped.map((s) => s.line).join() === '2,4,5', mixed);
  check('…and the message says so', /γραμμή 2/.test(describePriceImport(mixed)) && /ZZ-9/.test(describePriceImport(mixed)), describePriceImport(mixed));
  const twice = plan('sku;price\nA-1;13,00\nA-1;14,00\n');
  check('a code listed twice: one change, the last line wins, measured from the original price', twice.changes.length === 1 && twice.changes[0].newCents === 1400 && twice.changes[0].oldCents === 1290, twice.changes);
  check('a file without sku/price columns is refused', planPriceImport('code;amount\nA-1;5\n', shop()).error !== undefined);
  // B-2 was exported at 7 (exported_stock); by the upload orders have taken 3, so the shop holds 4
  const later = () => new Map([...shop()].map(([sku, v]) => [sku, sku === 'B-2' ? { ...v, stock: 4 } : v]));
  const planLater = (text: string) => {
    const p = planPriceImport(text, later());
    if (p.error !== undefined) throw new Error(p.error);
    return p;
  };
  check('an exported file uploaded later leaves the stock alone when its cell was not edited', planLater('sku;price;stock;exported_stock\nB-2;45,00;7;7\n').changes.length === 0);
  const editedStock = planLater('sku;price;stock;exported_stock\nB-2;45,00;9;7\n');
  check('…and an edited cell (+2) is kept as an ADJUSTMENT of +2, applied to the stock as it is when saved', editedStock.changes.length === 1 && editedStock.changes[0].patch.stockDelta === 2 && editedStock.changes[0].patch.stock === undefined && editedStock.changes[0].patch.trackStock === true, editedStock.changes);
  // the same row twice: the adjustment is worked out once, from the stock the shop held before the upload (10 → 12, not 14)
  const tenShop = () => new Map([['B-2', { id: 2, priceCents: 4500, priceVerified: true, stock: 10, trackStock: true, availability: 'in_stock' as const }]]);
  const doubled = planPriceImport('sku;price;stock;exported_stock\nB-2;45,00;12;10\nB-2;45,00;12;10\n', tenShop());
  if (doubled.error !== undefined) throw new Error(doubled.error);
  check('the same row twice applies its adjustment once (+2, not +4)', doubled.changes.length === 1 && doubled.changes[0].patch.stockDelta === 2, doubled.changes);
  const replaced = planPriceImport('sku;price;stock;exported_stock\nB-2;45,00;12;10\nB-2;45,00;11;10\n', tenShop());
  if (replaced.error !== undefined) throw new Error(replaced.error);
  check('two different rows for one code: the later one wins (+1)', replaced.changes.length === 1 && replaced.changes[0].patch.stockDelta === 1, replaced.changes);
  const mixedKinds = planPriceImport('sku;price;stock\nB-2;45,00;20\n', tenShop());
  if (mixedKinds.error !== undefined) throw new Error(mixedKinds.error);
  check('a hand-made row (no exported_stock) still sets the absolute number', mixedKinds.changes[0].patch.stock === 20 && mixedKinds.changes[0].patch.stockDelta === undefined, mixedKinds.changes);
  const handMade = planLater('sku;price;stock\nB-2;45,00;9\n');
  check('a file without exported_stock still sets the number typed', handMade.changes.length === 1 && handMade.changes[0].patch.stock === 9, handMade.changes);

  console.log('Price list: the real catalogue, exported and uploaded back');
  const rows = await db.select({ v: variants, productName: products.name, brandName: brands.name }).from(variants).innerJoin(products, eq(variants.productId, products.id)).leftJoin(brands, eq(products.brandId, brands.id)).orderBy(asc(variants.id));
  const csv = buildPriceCsv(rows.map(({ v, productName, brandName }) => ({ sku: v.sku, brand: brandName, product: productName, pack: v.label, priceCents: v.priceCents, stock: v.stock, trackStock: v.trackStock, priceVerified: v.priceVerified, availability: v.availability })));
  const current = new Map(rows.map(({ v }) => [v.sku, { id: v.id, priceCents: v.priceCents, priceVerified: v.priceVerified, stock: v.stock, trackStock: v.trackStock, availability: v.availability }]));
  const round = planPriceImport(csv, current);
  check('there is a catalogue to test with', rows.length > 50, rows.length);
  check('unchanged file → no size changes', round.error === undefined && round.changes.length === 0 && round.unchanged === rows.length && round.skipped.length === 0 && round.unknown.length === 0, round.error ?? { changes: round.changes.length, unchanged: round.unchanged, skipped: round.skipped.slice(0, 3), unknown: round.unknown.slice(0, 3) });

  console.log('Search words survive a save');
  check('synonyms are part of the haystack', buildSearchText({ brand: 'AISIN', name: 'Coolant', category: 'Αντιψυκτικά', keywords: 'παραφλου ψυκτικο', labels: ['5L'] }) === 'aisin coolant αντιψυκτικα παραφλου ψυκτικο 5l');
  check('extraKeywords finds only the words nothing else explains', extraKeywords('aisin aisin coolant αντιψυκτικα παραφλου παραφλου μηχανησ 5l', { brand: 'AISIN', name: 'Coolant', category: 'Αντιψυκτικά', labels: ['5L'] }) === 'παραφλου μηχανης');

  const seed = JSON.parse(readFileSync('catalog/catalog.json', 'utf8')) as { products: Array<{ slug: string; searchText: string }> };
  const coolant = seed.products.find((p) => p.searchText.includes('παραφλου'))!;
  const [victim] = await db.select().from(products).where(eq(products.slug, coolant.slug));
  const [mine] = await db.select().from(products).where(eq(products.slug, seed.products.find((p) => p.slug !== coolant.slug)!.slug));
  // what the product editor used to leave behind: a haystack without the synonyms, and nowhere to get them from
  await db.update(products).set({ keywords: '', searchText: buildSearchText({ name: victim.name }) }).where(eq(products.id, victim.id));
  await db.update(products).set({ keywords: 'λεξητουιδιοκτητη' }).where(eq(products.id, mine.id));
  const found = async (q: string, slug: string) => (await listProducts({ q, perPage: 500 })).products.some((p) => p.slug === slug);
  check('(a stripped product really is unfindable by its synonym)', !(await found('παραφλου', coolant.slug)));
  await applySearchKeywords();
  const [repaired] = await db.select().from(products).where(eq(products.id, victim.id));
  check('the repair gives it its keywords back', repaired.keywords.includes('παραφλου'), repaired.keywords);
  check('…and it answers to them again', await found('παραφλου', coolant.slug));
  const [kept] = await db.select().from(products).where(eq(products.id, mine.id));
  check('keywords the owner typed are kept and searchable', kept.keywords === 'λεξητουιδιοκτητη' && (await found('λεξητουιδιοκτητη', mine.slug)), kept.keywords);

  const all = new Map((await db.select({ slug: products.slug, searchText: products.searchText }).from(products)).map((p) => [p.slug, new Set(p.searchText.split(' '))]));
  const lost = seed.products.filter((p) => p.slug !== mine.slug && all.has(p.slug)).flatMap((p) => normalizeText(p.searchText).split(' ').filter((w) => w && !all.get(p.slug)!.has(w)).map((w) => `${p.slug}: ${w}`));
  check('no seeded product lost a single search word', lost.length === 0, lost.slice(0, 8));
  const snapshot = async () => (await db.select({ id: products.id, keywords: products.keywords, searchText: products.searchText }).from(products).orderBy(asc(products.id))).map((p) => `${p.id}|${p.keywords}|${p.searchText}`).join('\n');
  const before = await snapshot();
  await applySearchKeywords();
  check('running the repair twice changes nothing', before === (await snapshot()));

  console.log('Sales and coupons (admin actions)');
  const { adminUsers, coupons, sales } = await import('../src/lib/db/schema');
  const { createSession } = await import('../src/lib/auth/session');
  const { saveSale, deleteSale, searchAdminProducts, saveCoupon } = await import('../src/app/admin/actions');
  const { formatAthensDate, parseAthensDate } = await import('../src/lib/utils');
  const form = (fields: Record<string, string | string[]>) => {
    const fd = new FormData();
    for (const [key, value] of Object.entries(fields)) for (const v of [value].flat()) fd.append(key, v);
    return fd;
  };
  const [admin] = await db.select().from(adminUsers);
  await createSession('admin', admin.id, admin.tokenVersion);
  const [anyBrand] = await db.select().from(brands).limit(1);
  const brandId = String(anyBrand.id);

  // the actions answer null only before the first submit; every call here is a submit
  const runSale = async (fd: FormData) => (await saveSale(null, fd))!;
  const runCoupon = async (fd: FormData) => (await saveCoupon(null, fd))!;
  const badSale = async (fields: Record<string, string | string[]>) => runSale(form({ name: 'Δοκιμή έκπτωσης', type: 'percent', value: '20', brandIds: brandId, ...fields }));
  const missingName = await runSale(form({ type: 'percent', value: '20', brandIds: brandId }));
  check('a sale without a name is refused', missingName.ok === false, missingName);
  const tooBig = await badSale({ value: '91' });
  check('a percent sale above 90 is refused', tooBig.ok === false && tooBig.message === 'Μέγιστο 90%.', tooBig);
  const zero = await badSale({ value: '0' });
  check('a zero value is refused', zero.ok === false, zero);
  const noTargets = await badSale({ brandIds: [] });
  check('a sale with no targets is refused', noTargets.ok === false && noTargets.message === 'Επιλέξτε τουλάχιστον ένα προϊόν, μάρκα ή κατηγορία.', noTargets);
  const reversed = await badSale({ startsAt: '2026-10-20', endsAt: '2026-10-10' });
  check('an end date before the start date is refused', reversed.ok === false, reversed);
  const notADate = await badSale({ startsAt: 'x' });
  check('an invalid date is refused', notADate.ok === false && notADate.message === 'Μη έγκυρη ημερομηνία.', notADate);

  const salesBefore = (await db.select().from(sales)).length;
  const valid = await badSale({});
  check('a valid percent sale for a real brand is saved', valid.ok === true, valid);
  const [saved] = await db.select().from(sales).where(eq(sales.name, 'Δοκιμή έκπτωσης'));
  check('…and its row targets that brand', saved !== undefined && JSON.stringify(saved.brandIds) === JSON.stringify([anyBrand.id]) && saved.value === 20, saved);
  const droppedIds = await badSale({ name: 'Δοκιμή με άκυρα', brandIds: ['999999', brandId] });
  const [withDropped] = await db.select().from(sales).where(eq(sales.name, 'Δοκιμή με άκυρα'));
  check('nonexistent ids are dropped while a valid one stays', droppedIds.ok === true && JSON.stringify(withDropped?.brandIds) === JSON.stringify([anyBrand.id]), withDropped);
  const allMissing = await badSale({ name: 'Δοκιμή χωρίς στόχους', brandIds: ['999999'] });
  check('a target list of only nonexistent ids counts as no targets', allMissing.ok === false && allMissing.message === 'Επιλέξτε τουλάχιστον ένα προϊόν, μάρκα ή κατηγορία.', allMissing);

  const fixed = await badSale({ name: 'Δοκιμή σταθερή', type: 'fixed', value: '2,50' });
  const [fixedRow] = await db.select().from(sales).where(eq(sales.name, 'Δοκιμή σταθερή'));
  check('a fixed amount "2,50" is stored as 250 cents', fixed.ok === true && fixedRow?.value === 250, fixedRow);

  const countBeforeEdit = (await db.select().from(sales)).length;
  const edited = await badSale({ id: String(saved.id), value: '25' });
  const [editedRow] = await db.select().from(sales).where(eq(sales.id, saved.id));
  check('saving with an id updates that row, not a new one', edited.ok === true && (await db.select().from(sales)).length === countBeforeEdit && editedRow?.value === 25, editedRow);
  check('the sale count grew only by the new rows', countBeforeEdit === salesBefore + 3, { salesBefore, countBeforeEdit });

  await deleteSale(form({ id: String(saved.id) }));
  check('deleteSale removes the row', (await db.select().from(sales).where(eq(sales.id, saved.id))).length === 0);

  console.log('Coupons: targets, exclusions and Athens dates');
  const targeted = await runCoupon(form({ code: 'TESTBRAND', type: 'percent', value: '10', brandIds: brandId, excludeSaleItems: 'on', isActive: 'on' }));
  const [brandCoupon] = await db.select().from(coupons).where(eq(coupons.code, 'TESTBRAND'));
  check('a targeted coupon saves with its brand and the exclusion flag', targeted.ok === true && JSON.stringify(brandCoupon?.brandIds) === JSON.stringify([anyBrand.id]) && brandCoupon?.excludeSaleItems === true, brandCoupon);
  const untargeted = await runCoupon(form({ code: 'TESTFREE', type: 'free_shipping' }));
  const [freeCoupon] = await db.select().from(coupons).where(eq(coupons.code, 'TESTFREE'));
  check('an untargeted coupon saves with empty arrays', untargeted.ok === true && freeCoupon?.productIds.length === 0 && freeCoupon?.brandIds.length === 0 && freeCoupon?.categoryIds.length === 0, freeCoupon);
  const dated = await runCoupon(form({ code: 'TESTDATES', type: 'percent', value: '5', startsAt: '2026-10-31', endsAt: '2026-10-31' }));
  const [datedCoupon] = await db.select().from(coupons).where(eq(coupons.code, 'TESTDATES'));
  check('a coupon starting on Athens day 2026-10-31 starts at its local midnight', dated.ok === true && datedCoupon?.startsAt?.toISOString() === '2026-10-30T22:00:00.000Z', datedCoupon?.startsAt?.toISOString());
  check('…and ends at the last millisecond of that Athens day', datedCoupon?.endsAt?.toISOString() === '2026-10-31T21:59:59.999Z', datedCoupon?.endsAt?.toISOString());
  const duplicate = await runCoupon(form({ code: 'TESTBRAND', type: 'percent', value: '10' }));
  check('a duplicate code is refused', duplicate.ok === false && duplicate.message === 'Υπάρχει ήδη κουπόνι με αυτόν τον κωδικό.', duplicate);

  console.log('Athens dates survive a round trip');
  const days = ['2026-01-15', '2026-03-28', '2026-03-29', '2026-03-30', '2026-10-24', '2026-10-25', '2026-10-26', '2026-07-01'];
  const trips = days.flatMap((d) => [
    [d, 'start', formatAthensDate(parseAthensDate(d, 'start'))] as const,
    [d, 'end', formatAthensDate(parseAthensDate(d, 'end'))] as const,
  ]).filter(([d, , out]) => out !== d);
  check('every listed day comes back unchanged from both edges', trips.length === 0, trips);
  check('a day that does not exist is refused', parseAthensDate('2026-02-30', 'start') === null);
  check('text that is not a date is refused', parseAthensDate('x', 'end') === null);

  console.log('Admin product search');
  const [sample] = await db.select({ name: products.name, brand: brands.name }).from(products).innerJoin(brands, eq(products.brandId, brands.id)).limit(1);
  const oneLetter = await searchAdminProducts('a');
  check('a single letter finds nothing', oneLetter.length === 0, oneLetter.length);
  const fragment = `${sample.brand} ${sample.name.split(' ')[0]}`;
  const hits = await searchAdminProducts(fragment);
  check('a brand plus a name fragment finds the product', hits.some((h) => h.name === `${sample.brand} ${sample.name}`), { fragment, hits: hits.slice(0, 3) });
  const broad = await searchAdminProducts('λαδι');
  check('a broad query never returns more than 50', broad.length <= 50, broad.length);

  console.log('Payment status rules (updateOrder)');
  const { orders, orderEvents, unmatchedPayments } = await import('../src/lib/db/schema');
  const { updateOrder, resolvePaymentReview, resolveUnmatchedPayment } = await import('../src/app/admin/actions');
  let madeOrders = 0;
  const createdOrderIds: number[] = [];
  const makeOrder = async (over: Partial<typeof orders.$inferInsert> = {}) => {
    madeOrders++;
    const [row] = await db
      .insert(orders)
      .values({
        number: `OC-ADMIN-T${madeOrders}`,
        accessToken: `at-admin-t${madeOrders}`,
        paymentMethod: 'card',
        shippingMethod: 'courier',
        email: 'buyer@example.com',
        phone: '6900000000',
        firstName: 'Τεστ',
        lastName: 'Αγοραστής',
        subtotalCents: 1999,
        totalCents: 1999,
        ...over,
      })
      .returning();
    createdOrderIds.push(row.id);
    return row;
  };
  const orderNow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
  const eventsNow = async (id: number) => (await db.select().from(orderEvents).where(eq(orderEvents.orderId, id))).map((e) => e.message);
  // the form the admin page sends: id and status (kept as it is unless the test changes it) and paymentStatus
  const statusForm = (order: { id: number; status: string }, paymentStatus: string) => form({ id: String(order.id), status: order.status, paymentStatus });

  const cardPaid = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-1', paymentProvider: 'viva' });
  const cardPaidBefore = await orderNow(cardPaid.id);
  const r1 = await updateOrder(null, statusForm(cardPaid, 'pending'));
  check('a card payment with a Viva reference cannot be set back to pending', r1?.ok === false && (r1?.message ?? '').includes('TX-ADM-1'), r1);
  const cardPaidAfterPending = await orderNow(cardPaid.id);
  check('…and the order is unchanged', cardPaidAfterPending.paymentStatus === 'paid' && cardPaidAfterPending.paymentTransactionId === 'TX-ADM-1' && cardPaidAfterPending.paidAt?.getTime() === cardPaidBefore.paidAt?.getTime(), cardPaidAfterPending);

  await db.update(orders).set({ paymentFlag: 'review' }).where(eq(orders.id, cardPaid.id));
  const r2 = await updateOrder(null, statusForm(cardPaid, 'refunded'));
  check('paid → refunded is accepted', r2?.ok === true, r2);
  const cardRefunded = await orderNow(cardPaid.id);
  check('…the payment is refunded and the review flag is cleared', cardRefunded.paymentStatus === 'refunded' && cardRefunded.paymentFlag === null, cardRefunded);
  check('…with one «επιστραφείσα» event', (await eventsNow(cardPaid.id)).filter((m) => m.includes('επιστραφείσα')).length === 1, await eventsNow(cardPaid.id));
  const r3 = await updateOrder(null, statusForm(cardRefunded, 'paid'));
  const r4 = await updateOrder(null, statusForm(cardRefunded, 'pending'));
  check('after refunded, any further change is refused', r3?.ok === false && r4?.ok === false, [r3, r4]);
  check('…and the refunded order stays refunded', (await orderNow(cardPaid.id)).paymentStatus === 'refunded');

  const pendingCard = await makeOrder({ status: 'pending' });
  const r5 = await updateOrder(null, statusForm(pendingCard, 'refunded'));
  check('refunded from pending is refused', r5?.ok === false && (await orderNow(pendingCard.id)).paymentStatus === 'pending', r5);

  const paidFail = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-2', paymentProvider: 'viva' });
  const r6 = await updateOrder(null, statusForm(paidFail, 'failed'));
  check('paid → failed is refused', r6?.ok === false && (await orderNow(paidFail.id)).paymentStatus === 'paid', r6);

  const cod = await makeOrder({ paymentMethod: 'cod', status: 'confirmed', paymentStatus: 'paid', paidAt: new Date() });
  const r7 = await updateOrder(null, statusForm(cod, 'pending'));
  check('a cash-on-delivery payment can be set back to pending', r7?.ok === true && (await orderNow(cod.id)).paymentStatus === 'pending', r7);

  const pendingBank = await makeOrder({ paymentMethod: 'bank_transfer', status: 'pending' });
  const r8 = await updateOrder(null, statusForm(pendingBank, 'paid'));
  const pendingBankAfter = await orderNow(pendingBank.id);
  check('pending → paid is accepted, with paidAt set', r8?.ok === true && pendingBankAfter.paymentStatus === 'paid' && pendingBankAfter.paidAt !== null, [r8, pendingBankAfter.paymentStatus, pendingBankAfter.paidAt]);
  check('…and the timeline says so', (await eventsNow(pendingBank.id)).some((m) => m.includes('Σημειώθηκε ως εξοφλημένη.')));

  const cancelPaid = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-3', paymentProvider: 'viva' });
  const r9 = await updateOrder(null, form({ id: String(cancelPaid.id), status: 'cancelled', paymentStatus: 'paid' }));
  const cancelPaidAfter = await orderNow(cancelPaid.id);
  check('cancelling a paid order is accepted and flagged for review', r9?.ok === true && cancelPaidAfter.status === 'cancelled' && cancelPaidAfter.paymentFlag === 'review', [r9, cancelPaidAfter.status, cancelPaidAfter.paymentFlag]);
  check('…with a «ΠΡΟΣΟΧΗ» event', (await eventsNow(cancelPaid.id)).some((m) => m.includes('ΠΡΟΣΟΧΗ')));

  const cancelRefund = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-4', paymentProvider: 'viva' });
  const r10 = await updateOrder(null, form({ id: String(cancelRefund.id), status: 'cancelled', paymentStatus: 'refunded' }));
  const cancelRefundAfter = await orderNow(cancelRefund.id);
  check('cancelling together with refunded is accepted', r10?.ok === true && cancelRefundAfter.status === 'cancelled' && cancelRefundAfter.paymentStatus === 'refunded', [r10, cancelRefundAfter.status, cancelRefundAfter.paymentStatus]);
  check('…and leaves no review flag', cancelRefundAfter.paymentFlag === null, cancelRefundAfter.paymentFlag);

  console.log('Order editor: stale tabs and one transaction');
  {
    // the form the order page sends, with the «loaded…» copies of what it showed
    const pageForm = (order: { id: number; status: string; paymentStatus: string; trackingCarrier?: string | null; trackingNumber?: string | null; adminNotes?: string | null }, asked: Record<string, string> = {}) =>
      form({
        id: String(order.id),
        status: order.status,
        paymentStatus: order.paymentStatus,
        loadedStatus: order.status,
        loadedPayment: order.paymentStatus,
        loadedTrackingCarrier: order.trackingCarrier ?? '',
        loadedTrackingNumber: order.trackingNumber ?? '',
        loadedAdminNotes: order.adminNotes ?? '',
        trackingCarrier: order.trackingCarrier ?? '',
        trackingNumber: order.trackingNumber ?? '',
        adminNotes: order.adminNotes ?? '',
        ...asked,
      });
    const o = await makeOrder({ paymentMethod: 'cod', status: 'confirmed', paymentStatus: 'pending' });
    const tabA = pageForm(await orderNow(o.id), { trackingNumber: 'AAA-111' });
    const tabB = pageForm(await orderNow(o.id), { trackingNumber: 'BBB-222', trackingCarrier: 'ACS' });
    const rB = await updateOrder(null, tabB);
    check('tab B saves a tracking number', rB?.ok === true && (await orderNow(o.id)).trackingNumber === 'BBB-222' && (await orderNow(o.id)).trackingCarrier === 'ACS', rB);
    const rA = await updateOrder(null, tabA);
    check('tab A, opened before B saved, is refused as stale', rA?.ok === false && String(rA.message).includes('άλλαξε στο μεταξύ'), rA);
    check('…and does not overwrite B', (await orderNow(o.id)).trackingNumber === 'BBB-222', (await orderNow(o.id)).trackingNumber);

    const tabC = pageForm(await orderNow(o.id), { adminNotes: 'σημείωση C' });
    const tabD = pageForm(await orderNow(o.id), { adminNotes: 'σημείωση D' });
    await updateOrder(null, tabD);
    const rC = await updateOrder(null, tabC);
    check('the same for notes: the stale tab is refused and D stays', rC?.ok === false && (await orderNow(o.id)).adminNotes === 'σημείωση D', [rC, (await orderNow(o.id)).adminNotes]);

    // a stale tab that does not touch tracking or notes still works: it only applies what it changed
    const tabE = pageForm({ ...(await orderNow(o.id)), trackingNumber: '', trackingCarrier: '', adminNotes: '' }, { status: 'shipped' });
    const rE = await updateOrder(null, tabE);
    const afterE = await orderNow(o.id);
    check('a stale tab that only changes the status succeeds', rE?.ok === true && afterE.status === 'shipped', rE);
    check('…and leaves the tracking and notes saved meanwhile alone', afterE.trackingNumber === 'BBB-222' && afterE.adminNotes === 'σημείωση D', [afterE.trackingNumber, afterE.adminNotes]);

    // nothing is half-saved: a payment change in the same save is undone when the tracking step finds the row has moved
    const o2 = await makeOrder({ paymentMethod: 'cod', status: 'confirmed', paymentStatus: 'pending', trackingNumber: 'NEW-1' });
    const staleTab = pageForm({ ...(await orderNow(o2.id)), trackingNumber: 'OLD-0' }, { paymentStatus: 'paid', trackingNumber: 'MINE-9' });
    const events2Before = (await eventsNow(o2.id)).length;
    const rRoll = await updateOrder(null, staleTab);
    const o2After = await orderNow(o2.id);
    check('a save whose tracking step is stale is refused', rRoll?.ok === false, rRoll);
    check('…and its payment change is rolled back with it', o2After.paymentStatus === 'pending' && o2After.paidAt === null && o2After.trackingNumber === 'NEW-1', [o2After.paymentStatus, o2After.trackingNumber]);
    check('…and leaves no event behind', (await eventsNow(o2.id)).length === events2Before, await eventsNow(o2.id));

    // browsers send line breaks as CRLF: an unchanged note must not look stale, and a changed one saves
    const o3 = await makeOrder({ paymentMethod: 'cod', status: 'confirmed', paymentStatus: 'pending', adminNotes: 'γραμμή 1\nγραμμή 2' });
    const crlf = pageForm({ ...(await orderNow(o3.id)) }, { loadedAdminNotes: 'γραμμή 1\r\nγραμμή 2', adminNotes: 'γραμμή 1\r\nγραμμή 2\r\nγραμμή 3' });
    const rCr = await updateOrder(null, crlf);
    check('a note with line breaks saves from a CRLF form', rCr?.ok === true && (await orderNow(o3.id)).adminNotes?.includes('γραμμή 3') === true, rCr);

    // cancelling through the editor still restocks and flags, in the same transaction
    const o4 = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-TXN', paymentProvider: 'viva' });
    const rCancel = await updateOrder(null, pageForm(await orderNow(o4.id), { status: 'cancelled' }));
    const o4After = await orderNow(o4.id);
    check('cancelling a paid order from the editor still works as one save', rCancel?.ok === true && o4After.status === 'cancelled' && o4After.paymentFlag === 'review', [rCancel, o4After.status, o4After.paymentFlag]);

    // marking an ALREADY cancelled order as paid (a transfer that arrived after the order expired): flagged, nothing else moves
    const { orderItems } = await import('../src/lib/db/schema');
    const [stockSize] = await db.select().from(variants).limit(1);
    await db.update(variants).set({ trackStock: true, stock: 7 }).where(eq(variants.id, stockSize.id));
    const late = await makeOrder({ paymentMethod: 'bank_transfer', status: 'cancelled', paymentStatus: 'pending' });
    await db.insert(orderItems).values({ orderId: late.id, variantId: stockSize.id, name: 'Δοκιμή', variantLabel: '1L', sku: 'LATE-1', unitPriceCents: 1000, quantity: 2, lineTotalCents: 2000, stockReserved: true });
    const stockOf = async () => (await db.select({ s: variants.stock }).from(variants).where(eq(variants.id, stockSize.id)))[0]!.s;
    const rLate = await updateOrder(null, pageForm(await orderNow(late.id), { paymentStatus: 'paid' }));
    const lateAfter = await orderNow(late.id);
    check('marking a cancelled order as paid is accepted', rLate?.ok === true && lateAfter.paymentStatus === 'paid', rLate);
    check('…it gets the payment flag, so it shows in «Πληρωμές που θέλουν έλεγχο»', lateAfter.paymentFlag === 'review', lateAfter.paymentFlag);
    check('…the status stays «cancelled» and the stock is not reserved again', lateAfter.status === 'cancelled' && (await stockOf()) === 7, [lateAfter.status, await stockOf()]);
    const lateEvents = await eventsNow(late.id);
    check('…the history says so in a «ΠΡΟΣΟΧΗ» line (the dashboard shows the latest one)', lateEvents.some((m) => m.startsWith('ΠΡΟΣΟΧΗ: σημειώθηκε εξοφλημένη μια παραγγελία που είναι ήδη ακυρωμένη')) && lateEvents.includes('Σημειώθηκε ως εξοφλημένη.'), lateEvents);
    // handled by refunding: the flag goes (as for every refund) and the order stays cancelled
    const rRefund = await updateOrder(null, pageForm(await orderNow(late.id), { paymentStatus: 'refunded' }));
    check('refunding it clears the flag and still changes nothing else', rRefund?.ok === true && (await orderNow(late.id)).paymentFlag === null && (await orderNow(late.id)).status === 'cancelled' && (await stockOf()) === 7, rRefund);

    // the cases that must NOT flag: a live order marked paid, and a note saved on a cancelled order that was already paid
    const live = await makeOrder({ paymentMethod: 'bank_transfer', status: 'pending', paymentStatus: 'pending' });
    await updateOrder(null, pageForm(await orderNow(live.id), { paymentStatus: 'paid' }));
    check('a live order marked paid is not flagged', (await orderNow(live.id)).paymentFlag === null);
    const settled = await makeOrder({ paymentMethod: 'bank_transfer', status: 'cancelled', paymentStatus: 'paid', paidAt: new Date() });
    await updateOrder(null, pageForm(await orderNow(settled.id), { adminNotes: 'σημείωση' }));
    check('saving a note on a cancelled order that is already paid raises no new flag', (await orderNow(settled.id)).paymentFlag === null);
  }

  console.log('Payment review and unmatched payments (admin actions)');
  const flagged = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-5', paymentProvider: 'viva', paymentFlag: 'review' });
  const eventsFlaggedBefore = (await eventsNow(flagged.id)).length;
  await resolvePaymentReview(form({ id: String(flagged.id) }));
  const flaggedAfter = await orderNow(flagged.id);
  check('resolvePaymentReview clears the flag', flaggedAfter.paymentFlag === null, flaggedAfter.paymentFlag);
  const eventsFlaggedAfter = await eventsNow(flagged.id);
  check('…and adds exactly one «ολοκληρώθηκε» event', eventsFlaggedAfter.length === eventsFlaggedBefore + 1 && eventsFlaggedAfter.filter((m) => m.includes('Έλεγχος πληρωμής: ολοκληρώθηκε.')).length === 1, eventsFlaggedAfter);
  await resolvePaymentReview(form({ id: String(flagged.id) }));
  check('calling it again adds nothing', (await eventsNow(flagged.id)).length === eventsFlaggedAfter.length, await eventsNow(flagged.id));

  const [um] = await db.insert(unmatchedPayments).values({ provider: 'viva', orderCode: '9515982136486001', transactionId: 'TX-ADM-UM-1', amountCents: 1999, currency: 'EUR' }).returning();
  const umRow = async () => (await db.select().from(unmatchedPayments).where(eq(unmatchedPayments.id, um.id)))[0];
  await resolveUnmatchedPayment(form({ id: String(um.id), note: 'επιστράφηκε' }));
  const um1 = await umRow();
  check('resolveUnmatchedPayment sets resolvedAt and the note', um1.resolvedAt !== null && um1.note === 'επιστράφηκε', um1);
  await resolveUnmatchedPayment(form({ id: String(um.id), note: 'άλλη σημείωση' }));
  const um2 = await umRow();
  check('a second call does not overwrite the note or resolvedAt', um2.note === 'επιστράφηκε' && um2.resolvedAt?.getTime() === um1.resolvedAt?.getTime(), um2);

  console.log('Sales and coupons refuse without an administrator');
  cookieJar.clear();
  const refusedWithoutSession = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return false;
    } catch (err) {
      return String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT');
    }
  };
  check('saveSale redirects to login without a session', await refusedWithoutSession(() => saveSale(null, form({ name: 'Χωρίς σύνδεση', type: 'percent', value: '20', brandIds: brandId }))));
  check('deleteSale redirects to login without a session', await refusedWithoutSession(() => deleteSale(form({ id: '1' }))));
  check('searchAdminProducts redirects to login without a session', await refusedWithoutSession(() => searchAdminProducts('λαδι')));

  console.log('Payment actions refuse without an administrator');
  cookieJar.clear();
  const flagForNoSession = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-ADM-6', paymentProvider: 'viva', paymentFlag: 'review' });
  check('resolvePaymentReview redirects to login without a session', await refusedWithoutSession(() => resolvePaymentReview(form({ id: String(flagForNoSession.id) }))));
  check('resolveUnmatchedPayment redirects to login without a session', await refusedWithoutSession(() => resolveUnmatchedPayment(form({ id: String(um.id), note: 'χωρίς σύνδεση' }))));
  check('updateOrder redirects to login without a session', await refusedWithoutSession(() => updateOrder(null, statusForm(flagForNoSession, 'failed'))));
  check('…and the refused calls changed nothing', (await orderNow(flagForNoSession.id)).paymentFlag === 'review' && (await umRow()).note === 'επιστράφηκε');

  console.log('Fixes from the bug hunt');
  // the section above emptied the cookie jar to test refusals, so this section signs in again
  await createSession('admin', admin.id, admin.tokenVersion);
  const { deleteProduct, deleteTaxon } = await import('../src/app/admin/actions');
  const { categories } = await import('../src/lib/db/schema');
  // every coupon and sale this section writes, by its unique code or name, so the cleanup can remove them
  const fixCodes = ['FIXSOLO', 'FIXPAIR', 'FIXFREE', 'FIXCAT', 'FIXPROD', 'FIXP12', 'FIXP100', 'FIXREFUSE'];
  const fixSaleNames = ['Δοκιμή μόνο Β2', 'Δοκιμή 90', 'Δοκιμή ποσοστού'];
  // deleteProduct ends in redirect(), which throws NEXT_REDIRECT: that throw is the expected outcome here
  const redirected = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return false;
    } catch (err) {
      return String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT');
    }
  };
  const addCoupon = async (code: string, over: Partial<typeof coupons.$inferInsert> = {}) => {
    const [row] = await db
      .insert(coupons)
      .values({ code, type: 'percent', value: 10, productIds: [], brandIds: [], categoryIds: [], isActive: true, ...over })
      .returning();
    return row;
  };
  const addSale = async (name: string, over: Partial<typeof sales.$inferInsert> = {}) => {
    const [row] = await db
      .insert(sales)
      .values({ name, type: 'percent', value: 10, productIds: [], brandIds: [], categoryIds: [], isActive: true, ...over })
      .returning();
    return row;
  };
  const couponNow = async (id: number) => (await db.select().from(coupons).where(eq(coupons.id, id)))[0];
  const saleNow = async (id: number) => (await db.select().from(sales).where(eq(sales.id, id)))[0];
  const isEmptyTargets = (row: { productIds: number[]; brandIds: number[]; categoryIds: number[] }) => row.productIds.length === 0 && row.brandIds.length === 0 && row.categoryIds.length === 0;

  const [b2] = await db.insert(brands).values({ slug: 'e2e-fix-b2', name: 'Τεστ Β2' }).returning();
  const soloB = await addCoupon('FIXSOLO', { brandIds: [b2.id] });
  const pairB = await addCoupon('FIXPAIR', { brandIds: [b2.id, anyBrand.id] });
  const freeC = await addCoupon('FIXFREE');
  const soloSale = await addSale('Δοκιμή μόνο Β2', { brandIds: [b2.id] });
  await deleteTaxon(form({ id: String(b2.id), kind: 'brand' }));
  const soloBAfter = await couponNow(soloB.id);
  check('a coupon limited only to the deleted brand is switched off, not widened to the whole shop', soloBAfter.brandIds.length === 0 && soloBAfter.isActive === false, soloBAfter);
  const pairBAfter = await couponNow(pairB.id);
  check('a coupon limited to the deleted brand and another loses only the deleted one and stays on', JSON.stringify(pairBAfter.brandIds) === JSON.stringify([anyBrand.id]) && pairBAfter.isActive === true, pairBAfter);
  const soloSaleAfter = await saleNow(soloSale.id);
  check('a sale limited only to the deleted brand is switched off with empty lists', isEmptyTargets(soloSaleAfter) && soloSaleAfter.isActive === false, soloSaleAfter);
  const freeAfter = await couponNow(freeC.id);
  check('a coupon with no targets at all is untouched', freeAfter.isActive === true && isEmptyTargets(freeAfter), freeAfter);

  const [cat] = await db.insert(categories).values({ slug: 'e2e-fix-cat', name: 'Τεστ κατηγορία' }).returning();
  const catCoupon = await addCoupon('FIXCAT', { categoryIds: [cat.id] });
  await deleteTaxon(form({ id: String(cat.id), kind: 'category' }));
  const catAfter = await couponNow(catCoupon.id);
  check('the same holds for a deleted category', catAfter.categoryIds.length === 0 && catAfter.isActive === false, catAfter);

  const [fixProduct] = await db.insert(products).values({ slug: 'e2e-fix-product', name: 'Τεστ προϊόν διαγραφής' }).returning();
  await db.insert(variants).values({ productId: fixProduct.id, sku: 'E2E-FIX-DEL', label: '1L', volumeMl: 1000, priceCents: 1000 });
  const prodCoupon = await addCoupon('FIXPROD', { productIds: [fixProduct.id] });
  const productRedirected = await redirected(() => deleteProduct(null, form({ id: String(fixProduct.id) })));
  check('deleteProduct redirects back to the product list', productRedirected);
  const prodAfter = await couponNow(prodCoupon.id);
  check('the same holds for a deleted product', prodAfter.productIds.length === 0 && prodAfter.isActive === false, prodAfter);
  const [gone] = await db.select().from(products).where(eq(products.id, fixProduct.id));
  check('the deleted product row is gone', gone === undefined);

  console.log('A product with order or price history is not deleted');
  {
    const { orderItems, priceChanges, productImages } = await import('../src/lib/db/schema');
    const HAS_HISTORY = 'Το προϊόν έχει ιστορικό παραγγελιών ή τιμών και δεν διαγράφεται. Απενεργοποιήστε το για να μην εμφανίζεται στο κατάστημα.';
    const line = { orderId: createdOrderIds[0], name: 'x', variantLabel: 'x', sku: 'x', imageUrl: null, unitPriceCents: 100, quantity: 1, lineTotalCents: 100, weightGrams: 0 };
    const makeProduct = async (key: string, sizes: Array<{ archived?: boolean }> = [{}]) => {
      const [p] = await db.insert(products).values({ slug: `e2e-hist-${key}`, name: `Τεστ ιστορικού ${key}` }).returning();
      const vs = [];
      for (const [i, s] of sizes.entries()) {
        const [v] = await db.insert(variants).values({ productId: p.id, sku: `E2E-HIST-${key}-${i}`, label: `${i + 1}L`, volumeMl: 1000 * (i + 1), priceCents: 1000, ...(s.archived ? { isActive: false, archivedAt: new Date() } : {}) }).returning();
        vs.push(v);
      }
      await db.insert(productImages).values({ productId: p.id, url: `/catalog/e2e-hist-${key}.webp`, alt: 'x', sort: 0 });
      const coupon = await addCoupon(`FIXHIST${key.toUpperCase()}`, { productIds: [p.id] });
      return { p, vs, coupon };
    };
    const tryDelete = async (id: number) => {
      try {
        return await deleteProduct(null, form({ id: String(id) }));
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return 'deleted' as const;
        throw err;
      }
    };
    const untouched = async (fx: Awaited<ReturnType<typeof makeProduct>>) => {
      const [p] = await db.select().from(products).where(eq(products.id, fx.p.id));
      const vs = await db.select().from(variants).where(eq(variants.productId, fx.p.id));
      const imgs = await db.select().from(productImages).where(eq(productImages.productId, fx.p.id));
      const coupon = await couponNow(fx.coupon.id);
      return !!p && vs.length === fx.vs.length && imgs.length === 1 && coupon.isActive === true && JSON.stringify(coupon.productIds) === JSON.stringify([fx.p.id]);
    };
    const refusedWith = (r: unknown) => typeof r === 'object' && r !== null && (r as { ok: boolean }).ok === false && (r as { message: string }).message === HAS_HISTORY;

    const byProduct = await makeProduct('order');
    await db.insert(orderItems).values({ ...line, productId: byProduct.p.id, variantId: null });
    const r1 = await tryDelete(byProduct.p.id);
    check('a product with an order line pointing at it is refused with the message', refusedWith(r1), r1);
    check('…and nothing of it is deleted (product, sizes, photos, coupon target)', await untouched(byProduct));

    const bySize = await makeProduct('ordersize');
    await db.insert(orderItems).values({ ...line, productId: null, variantId: bySize.vs[0].id });
    const r2 = await tryDelete(bySize.p.id);
    check('a product whose size appears in an order line (no product id on the line) is refused', refusedWith(r2) && (await untouched(bySize)), r2);

    const byPrice = await makeProduct('price');
    await db.insert(priceChanges).values({ variantId: byPrice.vs[0].id, oldCents: 900, newCents: 1000, source: 'editor' });
    const r3 = await tryDelete(byPrice.p.id);
    const pricesKept = await db.select().from(priceChanges).where(eq(priceChanges.variantId, byPrice.vs[0].id));
    check('a product with price history only is refused', refusedWith(r3), r3);
    check('…and its price history and sizes stay', pricesKept.length === 1 && (await untouched(byPrice)), pricesKept.length);

    const byArchived = await makeProduct('archived', [{}, { archived: true }]);
    await db.insert(priceChanges).values({ variantId: byArchived.vs[1].id, oldCents: 900, newCents: 1000, source: 'editor' });
    const r4 = await tryDelete(byArchived.p.id);
    check('a product whose history is only on an archived size is refused', refusedWith(r4) && (await untouched(byArchived)), r4);

    const clean = await makeProduct('clean', [{}, {}]);
    const r5 = await tryDelete(clean.p.id);
    const [cleanGone] = await db.select().from(products).where(eq(products.id, clean.p.id));
    const cleanSizes = await db.select().from(variants).where(eq(variants.productId, clean.p.id));
    check('a product without history is deleted, with its sizes', r5 === 'deleted' && cleanGone === undefined && cleanSizes.length === 0, r5);

    const { productHasHistory } = await import('../src/lib/product-history');
    check('the page knows which products have history (the delete button is disabled for them)', (await productHasHistory(byPrice.p.id)) && (await productHasHistory(byArchived.p.id)) && !(await productHasHistory(clean.p.id)));
    for (const fx of [byProduct, bySize, byPrice, byArchived]) {
      await db.delete(orderItems).where(eq(orderItems.productId, fx.p.id));
      await db.delete(orderItems).where(inArray(orderItems.variantId, fx.vs.map((v) => v.id)));
      await db.delete(variants).where(eq(variants.productId, fx.p.id));
      await db.delete(productImages).where(eq(productImages.productId, fx.p.id));
      await db.delete(products).where(eq(products.id, fx.p.id));
      await db.delete(coupons).where(eq(coupons.id, fx.coupon.id));
    }
    await db.delete(coupons).where(eq(coupons.id, clean.coupon.id));
  }

  // The owner's deliberate choice: re-saving a switched-off coupon with no targets widens it to the whole shop and turns it on again.
  const widened = await runCoupon(form({ id: String(soloB.id), code: 'FIXSOLO', type: 'percent', value: '10', isActive: 'on' }));
  const widenedRow = await couponNow(soloB.id);
  check('re-saving the switched-off coupon with no targets is allowed (the owner widens it on purpose)', widened.ok === true && isEmptyTargets(widenedRow) && widenedRow.isActive === true, { widened, row: widenedRow });

  const couponPercentRefusals: Array<[string, string]> = [
    ['12,5', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['12.5', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['abc', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['0', 'Συμπληρώστε αξία έκπτωσης.'],
    ['1000', 'Μέγιστο 100%.'],
    ['', 'Συμπληρώστε αξία έκπτωσης.'],
  ];
  for (const [value, message] of couponPercentRefusals) {
    const refused = await runCoupon(form({ code: 'FIXREFUSE', type: 'percent', value }));
    check(`a coupon with value "${value}" is refused`, refused.ok === false && refused.message === message, refused);
  }
  const salePercentRefusals: Array<[string, string]> = [
    ['12,5', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['12.5', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['abc', 'Το ποσοστό πρέπει να είναι ακέραιος αριθμός.'],
    ['0', 'Συμπληρώστε αξία έκπτωσης.'],
    ['91', 'Μέγιστο 90%.'],
    ['', 'Συμπληρώστε αξία έκπτωσης.'],
  ];
  for (const [value, message] of salePercentRefusals) {
    const refused = await runSale(form({ name: 'Δοκιμή ποσοστού', type: 'percent', value, brandIds: brandId }));
    check(`a sale with value "${value}" is refused`, refused.ok === false && refused.message === message, refused);
  }
  const refusedRows = (await db.select().from(coupons).where(eq(coupons.code, 'FIXREFUSE'))).length + (await db.select().from(sales).where(eq(sales.name, 'Δοκιμή ποσοστού'))).length;
  check('the refused percentages wrote no row', refusedRows === 0, refusedRows);
  const accepted12 = await runCoupon(form({ code: 'FIXP12', type: 'percent', value: '12' }));
  const accepted100 = await runCoupon(form({ code: 'FIXP100', type: 'percent', value: '100' }));
  const accepted90 = await runSale(form({ name: 'Δοκιμή 90', type: 'percent', value: '90', brandIds: brandId }));
  check('valid 12 and 100 (coupon) and 90 (sale) are accepted', accepted12.ok === true && accepted100.ok === true && accepted90.ok === true, [accepted12, accepted100, accepted90]);

  console.log('Cancelling a hand-marked paid order while un-paying it');
  // The owner marked a card order paid by hand (no gateway reference), then un-pays and cancels it in one save: no money was
  // taken, so there is no refund alarm. (A payment landing between the two reads inside updateOrder cannot be driven from
  // outside; the case "cancel while it stays paid" is covered above and does flag.)
  const handPaid = await makeOrder({ status: 'pending', paymentStatus: 'pending' });
  await db.update(orders).set({ paymentStatus: 'paid', paidAt: new Date() }).where(eq(orders.id, handPaid.id));
  const rHand = await updateOrder(null, form({ id: String(handPaid.id), status: 'cancelled', paymentStatus: 'pending' }));
  const handAfter = await orderNow(handPaid.id);
  check('the cancel together with un-paying a hand-marked order is accepted', rHand?.ok === true && handAfter.status === 'cancelled', [rHand, handAfter.status]);
  check('…it ends unpaid, with no review flag', handAfter.paymentStatus === 'pending' && handAfter.paymentFlag === null, [handAfter.paymentStatus, handAfter.paymentFlag]);
  check('…and no refund alarm in its history', !(await eventsNow(handPaid.id)).some((m) => m.includes('ΠΡΟΣΟΧΗ')));

  console.log('Round 3 fixes');
  {
    // the sections above may have emptied the cookie jar: sign in again
    await createSession('admin', admin.id, admin.tokenVersion);
    const { sql } = await import('drizzle-orm');
    const { pruneDeadTargets } = await import('../src/lib/discount-cleanup');
    const { deleteTaxon } = await import('../src/app/admin/actions');
    const r3Codes = ['R3BAD', 'R3GOOD', 'R3MAX5', 'R3MAXE', 'R3MIN1', 'R3MINE', 'R3PRUNE', 'R3FREE', 'SUMMER-10'];
    const couponRow = async (id: number) => (await db.select().from(coupons).where(eq(coupons.id, id)))[0];
    const saleRow = async (id: number) => (await db.select().from(sales).where(eq(sales.id, id)))[0];
    const emptyTargets = (row: { productIds: number[]; brandIds: number[]; categoryIds: number[] }) => row.productIds.length === 0 && row.brandIds.length === 0 && row.categoryIds.length === 0;
    const rowsWithCode = async (code: string) => (await db.select().from(coupons).where(eq(coupons.code, code))).length;

    console.log('  Stale order forms');
    // a) a stale tab that only saves a tracking number must not un-pay an order paid meanwhile
    const staleCod = await makeOrder({ paymentMethod: 'cod', status: 'pending', paymentStatus: 'pending' });
    await db.update(orders).set({ paymentStatus: 'paid', paidAt: new Date() }).where(eq(orders.id, staleCod.id));
    const rCod = await updateOrder(null, form({ id: String(staleCod.id), status: 'pending', paymentStatus: 'pending', loadedStatus: 'pending', loadedPayment: 'pending', trackingNumber: 'T1' }));
    const staleCodAfter = await orderNow(staleCod.id);
    check('a stale form that only adds a tracking number is accepted', rCod?.ok === true, rCod);
    check('…the order stays paid (nothing is un-paid)', staleCodAfter.paymentStatus === 'paid' && staleCodAfter.paidAt !== null, [staleCodAfter.paymentStatus, staleCodAfter.paidAt]);
    check('…and the tracking number is saved', staleCodAfter.trackingNumber === 'T1', staleCodAfter.trackingNumber);

    // b) the owner picks «paid» on a card order that moved on (confirmed + paid by the gateway) since the page was opened
    const staleCard = await makeOrder({ status: 'pending', paymentStatus: 'pending' });
    await db.update(orders).set({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentTransactionId: 'TX-1', paymentProvider: 'viva' }).where(eq(orders.id, staleCard.id));
    const rStaleCard = await updateOrder(null, form({ id: String(staleCard.id), status: 'pending', paymentStatus: 'paid', loadedStatus: 'pending', loadedPayment: 'pending' }));
    check('a payment edit from a form that is out of date is refused', rStaleCard?.ok === false && (rStaleCard?.message ?? '').includes('άλλαξε στο μεταξύ'), rStaleCard);
    check('…and the order stays confirmed', (await orderNow(staleCard.id)).status === 'confirmed', (await orderNow(staleCard.id)).status);

    // c) the owner changes the status of a row that moved on since the page was opened
    const staleStatus = await makeOrder({ status: 'pending', paymentStatus: 'pending' });
    await db.update(orders).set({ status: 'processing' }).where(eq(orders.id, staleStatus.id));
    const rStaleStatus = await updateOrder(null, form({ id: String(staleStatus.id), status: 'shipped', paymentStatus: 'pending', loadedStatus: 'pending', loadedPayment: 'pending' }));
    check('a status change from a form that is out of date is refused', rStaleStatus?.ok === false && (rStaleStatus?.message ?? '').includes('άλλαξε στο μεταξύ'), rStaleStatus);
    check('…and the row keeps its newer status', (await orderNow(staleStatus.id)).status === 'processing', (await orderNow(staleStatus.id)).status);

    // d) an old caller without the loaded fields: the form is compared with the row as it is now
    const plainOld = await makeOrder({ status: 'pending', paymentStatus: 'pending' });
    const rPlainOld = await updateOrder(null, form({ id: String(plainOld.id), status: 'processing', paymentStatus: 'pending' }));
    check('without the loaded fields an ordinary status change is still applied', rPlainOld?.ok === true && (await orderNow(plainOld.id)).status === 'processing', rPlainOld);

    console.log('  Coupon code, maximum uses and minimum');
    const greekCode = await runCoupon(form({ code: 'ΦΘΙΝΟΠΩΡΟ2026', type: 'percent', value: '10' }));
    check('a code with Greek letters is refused', greekCode.ok === false && (greekCode.message ?? '').includes('λατινικά'), greekCode);
    check('…and no row is written for it', (await rowsWithCode('ΦΘΙΝΟΠΩΡΟ2026')) === 0);
    const lowerCode = await runCoupon(form({ code: 'summer-10', type: 'percent', value: '10' }));
    const [summer] = await db.select().from(coupons).where(eq(coupons.code, 'SUMMER-10'));
    check("'summer-10' is accepted and stored as 'SUMMER-10'", lowerCode.ok === true && summer !== undefined, [lowerCode, summer?.code]);
    for (const maxUses of ['abc', '0', '-3', '1.5']) {
      const refused = await runCoupon(form({ code: 'R3MAX', type: 'percent', value: '10', maxUses }));
      check(`maxUses "${maxUses}" is refused`, refused.ok === false && (refused.message ?? '').includes('μέγιστες χρήσεις'), refused);
    }
    check('…and no row is written for those', (await rowsWithCode('R3MAX')) === 0);
    const maxFive = await runCoupon(form({ code: 'R3MAX5', type: 'percent', value: '10', maxUses: '5' }));
    const [m5] = await db.select().from(coupons).where(eq(coupons.code, 'R3MAX5'));
    check("maxUses '5' is stored as 5", maxFive.ok === true && m5?.maxUses === 5, m5);
    const maxEmpty = await runCoupon(form({ code: 'R3MAXE', type: 'percent', value: '10', maxUses: '' }));
    const [mE] = await db.select().from(coupons).where(eq(coupons.code, 'R3MAXE'));
    check("maxUses '' is stored as null (unlimited)", maxEmpty.ok === true && mE?.maxUses === null, mE);
    const minRefused = await runCoupon(form({ code: 'R3MIN', type: 'percent', value: '10', minSubtotal: '1.250' }));
    check("minSubtotal '1.250' is refused", minRefused.ok === false && (minRefused.message ?? '').includes('ελάχιστη αγορά'), minRefused);
    check('…and no row is written for it', (await rowsWithCode('R3MIN')) === 0);
    const minFifty = await runCoupon(form({ code: 'R3MIN1', type: 'percent', value: '10', minSubtotal: '30,50' }));
    const [min1] = await db.select().from(coupons).where(eq(coupons.code, 'R3MIN1'));
    check("minSubtotal '30,50' is stored as 3050 cents", minFifty.ok === true && min1?.minSubtotalCents === 3050, min1);
    const minEmpty = await runCoupon(form({ code: 'R3MINE', type: 'percent', value: '10', minSubtotal: '' }));
    const [minE] = await db.select().from(coupons).where(eq(coupons.code, 'R3MINE'));
    check("minSubtotal '' is stored as 0", minEmpty.ok === true && minE?.minSubtotalCents === 0, minE);

    console.log('  Deleting a brand with an unreadable coupon');
    const [b3] = await db.insert(brands).values({ slug: 'e2e-r3-b3', name: 'Τεστ Β3' }).returning();
    const [goodR3] = await db.insert(coupons).values({ code: 'R3GOOD', type: 'percent', value: 10, productIds: [], brandIds: [b3.id], categoryIds: [], isActive: true }).returning();
    const [badR3] = await db.insert(coupons).values({ code: 'R3BAD', type: 'percent', value: 10, productIds: [], brandIds: [b3.id], categoryIds: [], isActive: true }).returning();
    await db.run(sql`UPDATE coupons SET brand_ids = 'not json' WHERE id = ${badR3.id}`);
    let deleteThrew = false;
    try {
      await deleteTaxon(form({ id: String(b3.id), kind: 'brand' }));
    } catch {
      deleteThrew = true;
    }
    check('deleting the brand completes without throwing', !deleteThrew);
    const goodR3After = await couponRow(goodR3.id);
    check('…the valid coupon is switched off with empty brand targets', goodR3After.isActive === false && goodR3After.brandIds.length === 0, goodR3After);
    const rawBad = await db.all<{ brand_ids: string | null }>(sql`SELECT brand_ids FROM coupons WHERE id = ${badR3.id}`);
    check('…the unreadable coupon is left as it was', rawBad[0]?.brand_ids === 'not json', rawBad);

    console.log('  Pruning dead targets');
    const [pruneCoupon] = await db.insert(coupons).values({ code: 'R3PRUNE', type: 'percent', value: 10, productIds: [], brandIds: [anyBrand.id, 999991], categoryIds: [], isActive: true }).returning();
    const [pruneSale] = await db.insert(sales).values({ name: 'Δοκιμή κλάδεμα', type: 'percent', value: 10, productIds: [999992], brandIds: [], categoryIds: [], isActive: true }).returning();
    const [freeR3] = await db.insert(coupons).values({ code: 'R3FREE', type: 'percent', value: 10, productIds: [], brandIds: [], categoryIds: [], isActive: true }).returning();
    const firstPrune = await pruneDeadTargets();
    check('the first run cleans at least the two dead rows and switches one off', firstPrune.cleaned >= 2 && firstPrune.switchedOff >= 1, firstPrune);
    const prunedCoupon = await couponRow(pruneCoupon.id);
    check('the coupon keeps its live brand and stays on', JSON.stringify(prunedCoupon.brandIds) === JSON.stringify([anyBrand.id]) && prunedCoupon.isActive === true, prunedCoupon);
    const prunedSale = await saleRow(pruneSale.id);
    check('the sale with only dead targets is emptied and switched off', emptyTargets(prunedSale) && prunedSale.isActive === false, prunedSale);
    const freeAfterPrune = await couponRow(freeR3.id);
    check('a coupon with no targets stays active and untouched', freeAfterPrune.isActive === true && emptyTargets(freeAfterPrune), freeAfterPrune);
    const secondPrune = await pruneDeadTargets();
    check('running it again changes nothing (cleaned 0, switchedOff 0)', secondPrune.cleaned === 0 && secondPrune.switchedOff === 0, secondPrune);

    console.log('  Refund keeps the payment date');
    const pastPaid = new Date('2026-01-10T09:00:00Z');
    const refundOrder = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: pastPaid, paymentTransactionId: 'TX-R3-REF', paymentProvider: 'viva', paymentFlag: 'review' });
    const rRefund = await updateOrder(null, form({ id: String(refundOrder.id), status: 'confirmed', paymentStatus: 'refunded', loadedStatus: 'confirmed', loadedPayment: 'paid' }));
    const refundAfter = await orderNow(refundOrder.id);
    check('paid → refunded is accepted', rRefund?.ok === true, rRefund);
    check('…paidAt keeps its original timestamp', refundAfter.paidAt?.getTime() === pastPaid.getTime(), refundAfter.paidAt);
    check('…and the review flag is cleared', refundAfter.paymentFlag === null, refundAfter.paymentFlag);

    const rRefusedFailed = await updateOrder(null, form({ id: String(refundOrder.id), status: 'confirmed', paymentStatus: 'failed', loadedStatus: 'confirmed', loadedPayment: 'refunded' }));
    const rRefusedPaid = await updateOrder(null, form({ id: String(refundOrder.id), status: 'confirmed', paymentStatus: 'paid', loadedStatus: 'confirmed', loadedPayment: 'refunded' }));
    check('a refunded order refuses any other payment status', rRefusedFailed?.ok === false && rRefusedPaid?.ok === false, [rRefusedFailed, rRefusedPaid]);
    const refusedAfter = await orderNow(refundOrder.id);
    check('…and the refused calls changed nothing in the database', refusedAfter.paymentStatus === 'refunded' && refusedAfter.paidAt?.getTime() === pastPaid.getTime() && refusedAfter.paymentTransactionId === 'TX-R3-REF' && refusedAfter.status === 'confirmed' && refusedAfter.paymentFlag === null, refusedAfter);

    for (const code of r3Codes) await db.delete(coupons).where(eq(coupons.code, code));
    await db.delete(sales).where(eq(sales.name, 'Δοκιμή κλάδεμα'));
  }

  console.log('Concurrent changes');
  {
    const { customers } = await import('../src/lib/db/schema');
    const { hashPassword, randomToken, sha256 } = await import('../src/lib/auth/password');
    const { resetPassword } = await import('../src/app/(store)/account/actions');
    const { recordPayment } = await import('../src/lib/orders');

    // a reset link used twice at the same moment: only one of the two may set a password and sign in
    const token = randomToken();
    const [customer] = await db
      .insert(customers)
      .values({ email: 'reset-race@example.com', passwordHash: await hashPassword('old-password-1'), firstName: 'Τεστ', lastName: 'Reset', resetTokenHash: sha256(token), resetTokenExpires: new Date(Date.now() + 60 * 60 * 1000) })
      .returning();
    const reset = (password: string) =>
      resetPassword(null, form({ token, password })).then(
        (r) => r?.ok === true,
        (err: unknown) => (String((err as { digest?: string })?.digest ?? err).startsWith('NEXT_REDIRECT') ? true : Promise.reject(err)),
      );
    const outcomes = await Promise.all([reset('first-password-1'), reset('second-password-2')]);
    check('one reset link used twice at once works exactly once', outcomes.filter(Boolean).length === 1, outcomes);
    const [afterReset] = await db.select().from(customers).where(eq(customers.id, customer.id));
    check('…and the sessions were invalidated once (token version +1)', afterReset.tokenVersion === customer.tokenVersion + 1, afterReset.tokenVersion);
    check('…and the link is spent', afterReset.resetTokenHash === null);
    await db.delete(customers).where(eq(customers.id, customer.id));

    // a stock adjustment from an exported file, read at 10, saved after a sale took one unit: 9 + 2 = 11 (not the stale 12)
    const { applyPriceChanges } = await import('../src/lib/price-apply');
    const [stockVariant] = await db.select().from(variants).limit(1);
    await db.update(variants).set({ trackStock: true, stock: 10 }).where(eq(variants.id, stockVariant.id));
    const stalePlan = planPriceImport(
      `sku;price;stock;exported_stock\n${stockVariant.sku};${(stockVariant.priceCents / 100).toFixed(2).replace('.', ',')};12;10\n`,
      new Map([[stockVariant.sku, { id: stockVariant.id, priceCents: stockVariant.priceCents, priceVerified: stockVariant.priceVerified, stock: 10, trackStock: true, availability: stockVariant.availability }]]),
    );
    if (stalePlan.error !== undefined) throw new Error(stalePlan.error);
    await db.update(variants).set({ stock: 9 }).where(eq(variants.id, stockVariant.id));
    await db.transaction((tx) => applyPriceChanges(tx, stalePlan.changes));
    const stockAfterImport = (await db.select({ s: variants.stock }).from(variants).where(eq(variants.id, stockVariant.id)))[0].s;
    check('an import adjustment is applied to the stock as it is when saved: 9 + 2 = 11', stockAfterImport === 11, stockAfterImport);
    await db.update(variants).set({ stock: 1 }).where(eq(variants.id, stockVariant.id));
    const down = planPriceImport(`sku;price;stock;exported_stock\n${stockVariant.sku};${(stockVariant.priceCents / 100).toFixed(2).replace('.', ',')};5;10\n`, new Map([[stockVariant.sku, { id: stockVariant.id, priceCents: stockVariant.priceCents, priceVerified: stockVariant.priceVerified, stock: 10, trackStock: true, availability: stockVariant.availability }]]));
    if (down.error !== undefined) throw new Error(down.error);
    await db.transaction((tx) => applyPriceChanges(tx, down.changes));
    check('…and a downward adjustment never takes the stock below zero', (await db.select({ s: variants.stock }).from(variants).where(eq(variants.id, stockVariant.id)))[0].s === 0);

    // the owner saves «Απέτυχε» and the card payment lands right after the order was read: the payment must survive.
    // The race is forced: the first read of the order inside updateOrder is delayed until the payment has been recorded.
    const raced = await makeOrder({ paymentMethod: 'card' });
    const realSelect = db.select.bind(db);
    let armed = true;
    const delayed = (builder: unknown, after: () => Promise<unknown>): unknown =>
      new Proxy(builder as object, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop === 'then') return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(value.call(target)).then(async (rows) => { await after(); return rows; }).then(resolve, reject);
          return typeof value === 'function' ? (...args: unknown[]) => delayed(value.apply(target, args), after) : value;
        },
      });
    (db as unknown as { select: unknown }).select = (...args: unknown[]) => {
      const builder = (realSelect as (...a: unknown[]) => unknown)(...args) as { from: (t: unknown) => unknown };
      return new Proxy(builder, {
        get(target, prop, receiver) {
          if (prop !== 'from') return Reflect.get(target, prop, receiver);
          return (table: unknown) => {
            const next = target.from(table);
            if (!armed || table !== orders) return next;
            armed = false;
            return delayed(next, () => recordPayment(raced.id, { provider: 'test', ref: 'race-tx', amountCents: raced.totalCents }));
          };
        },
      });
    };
    let result;
    try {
      result = await updateOrder(null, form({ id: String(raced.id), status: raced.status, paymentStatus: 'failed', loadedStatus: raced.status, loadedPayment: 'pending' }));
    } finally {
      (db as unknown as { select: unknown }).select = realSelect;
    }
    const afterRace = await orderNow(raced.id);
    check('a payment that lands while the owner saves «Απέτυχε» is not overwritten', afterRace.paymentStatus === 'paid' && afterRace.paidAt !== null, [afterRace.paymentStatus, afterRace.paidAt]);
    check('…and the owner is told to reload instead of seeing «saved»', result?.ok === false, result);

    // reviving a cancelled order is refused as a whole: the payment change in the same save must not be written either
    const dead = await makeOrder({ paymentMethod: 'card', status: 'cancelled' });
    const revive = await updateOrder(null, form({ id: String(dead.id), status: 'processing', paymentStatus: 'paid', loadedStatus: 'cancelled', loadedPayment: 'pending' }));
    const deadAfter = await orderNow(dead.id);
    check('a save that tries to revive a cancelled order is refused…', revive?.ok === false, revive);
    check('…and its payment change is not written either', deadAfter.paymentStatus === 'pending' && deadAfter.status === 'cancelled', [deadAfter.paymentStatus, deadAfter.status]);
  }

  console.log('Renamed brands and categories in the product search');
  {
    const { brands: brandTable, categories: categoryTable, products: productTable } = await import('../src/lib/db/schema');
    const { saveBrand, saveCategory, deleteTaxon } = await import('../src/app/admin/actions');
    const { listProducts } = await import('../src/lib/catalog');
    const [probe] = await db
      .select({ id: productTable.id, brandId: productTable.brandId, categoryId: productTable.categoryId })
      .from(productTable)
      .innerJoin(variants, eq(variants.productId, productTable.id))
      .where(eq(productTable.isActive, true))
      .limit(1);
    const [brand] = await db.select().from(brandTable).where(eq(brandTable.id, probe.brandId!));
    const [category] = await db.select().from(categoryTable).where(eq(categoryTable.id, probe.categoryId!));
    const finds = async (q: string) => (await listProducts({ q, perPage: 1000 })).products.some((p) => p.id === probe.id);
    const brandForm = (name: string) => form({ id: String(brand.id), name, slug: '', country: brand.country ?? '', description: brand.description ?? '', sort: String(brand.sort) });
    await saveBrand(null, brandForm('Ζυξβραντ'));
    check('after a brand is renamed the product is found under the NEW name', await finds('ζυξβραντ'));
    await saveBrand(null, brandForm('Ζυξαλλο'));
    check('…and renamed again, no longer under the previous name', !(await finds('ζυξβραντ')) && (await finds('ζυξαλλο')));
    await saveBrand(null, brandForm(brand.name));
    check('renaming it back finds the product under the original name again', await finds(brand.name));

    const categoryForm = (name: string) => form({ id: String(category.id), name, slug: '', parentId: category.parentId ? String(category.parentId) : '', icon: category.icon ?? '', description: category.description ?? '', sort: String(category.sort), isActive: 'on' });
    await saveCategory(null, categoryForm('Ζυξκατηγορια'));
    check('after a category is renamed the product is found under the NEW name', await finds('ζυξκατηγορια'));
    await saveCategory(null, categoryForm(category.name));

    // a brand that is deleted stops matching its products
    const { rebuildSearchTexts } = await import('../src/lib/search-text');
    const [temp] = await db.insert(brandTable).values({ name: 'Ζυξδιαγραφη', slug: 'test-zyx-delete' }).returning();
    await db.update(productTable).set({ brandId: temp.id }).where(eq(productTable.id, probe.id));
    await rebuildSearchTexts({ brandId: temp.id });
    check('a product found under its brand\'s name…', await finds('ζυξδιαγραφη'));
    await deleteTaxon(form({ id: String(temp.id), kind: 'brand' }));
    check('…stops being found under it once the brand is deleted', !(await finds('ζυξδιαγραφη')));
    await db.update(productTable).set({ brandId: brand.id }).where(eq(productTable.id, probe.id));
  }

  console.log('Category tree (saveCategory)');
  {
    const { categories } = await import('../src/lib/db/schema');
    const { saveCategory } = await import('../src/app/admin/actions');
    const [top] = await db.insert(categories).values({ name: 'ΔοκιμήΑ', slug: 'test-loop-a' }).returning();
    const [mid] = await db.insert(categories).values({ name: 'ΔοκιμήΒ', slug: 'test-loop-b', parentId: top.id }).returning();
    const [low] = await db.insert(categories).values({ name: 'ΔοκιμήΓ', slug: 'test-loop-c', parentId: mid.id }).returning();
    const move = async (id: number, parentId: number) => (await saveCategory(null, form({ id: String(id), name: 'Δοκιμή', slug: '', parentId: String(parentId), isActive: 'on' })))!;
    const loop = await move(top.id, low.id);
    check('a category cannot be moved under its own grandchild', loop.ok === false, loop);
    check('…and nothing changed', (await db.select().from(categories).where(eq(categories.id, top.id)))[0].parentId === null);
    const fine = await move(low.id, top.id);
    check('moving it under an ancestor is still allowed', fine.ok === true, fine);
    await db.delete(categories).where(inArray(categories.id, [top.id, mid.id, low.id]));
  }

  console.log('Second pass');
  {
    const { saveProduct, imageAction } = await import('../src/app/admin/actions');
    const { orderItems, productImages, variants } = await import('../src/lib/db/schema');
    // saveProduct ends with redirect(), which throws: that is its success
    const runProduct = async (fd: FormData) => saveProduct(null, fd).catch((err: unknown) => (String((err as { digest?: string })?.digest ?? err).startsWith('NEXT_REDIRECT') ? { ok: true as const, message: 'redirect' } : Promise.reject(err)));
    const [p2] = await db.select().from(products).limit(1);
    const sizes = await db.select().from(variants).where(eq(variants.productId, p2.id));
    const [first] = sizes;
    await db.update(variants).set({ trackStock: true, stock: 10 }).where(eq(variants.id, first.id));
    const rowsAt = (stockOf: (id: number) => number, loaded: number) =>
      JSON.stringify(sizes.map((v) => ({ id: v.id, label: v.label, sku: v.sku, price: (v.priceCents / 100).toFixed(2).replace('.', ','), compareAt: '', stock: v.id === first.id ? stockOf(v.id) : v.stock, loadedStock: v.id === first.id ? loaded : v.stock, trackStock: v.id === first.id ? true : v.trackStock, availability: v.availability, weightGrams: v.weightGrams, barcode: v.barcode ?? '', mpn: v.mpn ?? '', imageUrl: v.imageUrl ?? '', isActive: v.isActive, priceVerified: v.priceVerified })));
    const productForm = (variantsJson: string) => form({ id: String(p2.id), name: p2.name, variants: variantsJson, isActive: 'on' });
    const stockOfFirst = async () => (await db.select({ s: variants.stock }).from(variants).where(eq(variants.id, first.id)))[0].s;
    // the page was loaded at 10; an order then took 3
    await db.update(variants).set({ stock: 7 }).where(eq(variants.id, first.id));
    await runProduct(productForm(rowsAt(() => 10, 10)));
    check('a product save that did not touch the stock keeps the units sold meanwhile', (await stockOfFirst()) === 7, await stockOfFirst());
    await runProduct(productForm(rowsAt(() => 12, 10)));
    check('…and the owner\'s +2 is added to the stock as it is now', (await stockOfFirst()) === 9, await stockOfFirst());
    const unreadable = await runProduct(form({ id: String(p2.id), name: p2.name, isActive: 'on', variants: rowsAt(() => 9, 9).replace('"compareAt":""', '"compareAt":"abc"') }));
    check('an unreadable «Αρχική €» is refused instead of being dropped', unreadable?.ok === false && (unreadable.message ?? '').includes('αρχική τιμή'), unreadable);

    // a photo that a past order still shows stays on disk when it is removed from the product
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
    process.env.DATA_DIR = dir;
    mkdirSync(path.join(dir, 'uploads', 'products'), { recursive: true });
    const keptUrl = '/media/products/second-pass-kept.webp';
    const goneUrl = '/media/products/second-pass-gone.webp';
    for (const url of [keptUrl, goneUrl]) writeFileSync(path.join(dir, 'uploads', url.slice('/media/'.length)), 'x');
    const [kept] = await db.insert(productImages).values({ productId: p2.id, url: keptUrl, alt: 'x', sort: 99 }).returning();
    const [gone] = await db.insert(productImages).values({ productId: p2.id, url: goneUrl, alt: 'x', sort: 98 }).returning();
    await db.insert(orderItems).values({ orderId: createdOrderIds[0], productId: p2.id, variantId: first.id, name: 'x', variantLabel: 'x', sku: 'x', imageUrl: keptUrl, unitPriceCents: 100, quantity: 1, lineTotalCents: 100, weightGrams: 0 });
    await imageAction(form({ imageId: String(kept.id), op: 'delete' }));
    await imageAction(form({ imageId: String(gone.id), op: 'delete' }));
    check('a deleted photo that a past order shows stays on disk', existsSync(path.join(dir, 'uploads', 'products', 'second-pass-kept.webp')));
    check('…while one that nothing shows any more is removed', !existsSync(path.join(dir, 'uploads', 'products', 'second-pass-gone.webp')));
    delete process.env.DATA_DIR;
  }

  console.log('Product sizes: removal and stock');
  {
    const { saveProduct } = await import('../src/app/admin/actions');
    const { orderItems, priceChanges } = await import('../src/lib/db/schema');
    const { buildSkroutzFeed } = await import('../src/lib/skroutz-feed');
    const { DEFAULT_SETTINGS } = await import('../src/lib/settings');
    const { getProductBySlug, resolveCartLines } = await import('../src/lib/catalog');
    const { and, isNull, ne } = await import('drizzle-orm');
    const runProduct = async (fd: FormData) => saveProduct(null, fd).catch((err: unknown) => (String((err as { digest?: string })?.digest ?? err).startsWith('NEXT_REDIRECT') ? { ok: true as const, message: 'redirect' } : Promise.reject(err)));
    const feedSettings = structuredClone(DEFAULT_SETTINGS);
    // a product that the shop and the feed really list, so "gone from the feed" means something
    const [feedItem] = (await buildSkroutzFeed(feedSettings)).items;
    const [prod] = await db.select().from(products).where(eq(products.id, feedItem.productId));
    type Size = typeof variants.$inferSelect;
    const rowOf = (v: Size, over: Record<string, unknown> = {}) => ({
      id: v.id, label: v.label, sku: v.sku, price: (v.priceCents / 100).toFixed(2).replace('.', ','), compareAt: '', stock: v.stock, loadedStock: v.stock, trackStock: v.trackStock,
      availability: v.availability, weightGrams: v.weightGrams, barcode: v.barcode ?? '', mpn: v.mpn ?? '', imageUrl: v.imageUrl ?? '', isActive: v.isActive, priceVerified: v.priceVerified, ...over,
    });
    const newRow = (label: string, sku: string) => ({ label, sku, price: '9,90', compareAt: '', stock: 0, trackStock: false, availability: 'in_stock', weightGrams: 0, barcode: '', mpn: '', imageUrl: '', isActive: true, priceVerified: true });
    const allSizes = () => db.select().from(variants).where(eq(variants.productId, prod.id)).orderBy(asc(variants.sort), asc(variants.id));
    const shownRows = async () => (await allSizes()).filter((v) => !v.archivedAt).map((v) => rowOf(v));
    const sizeBySku = async (sku: string) => (await db.select().from(variants).where(eq(variants.sku, sku)))[0];
    const save = (rows: object[], removed: number[] = []) =>
      runProduct(form({ id: String(prod.id), name: prod.name, isActive: 'on', brandId: String(prod.brandId ?? ''), categoryId: String(prod.categoryId ?? ''), variants: JSON.stringify(rows), removedVariantIds: JSON.stringify(removed) }));
    const feedNow = () => buildSkroutzFeed(feedSettings);

    // two sizes are added through the form: one will get price history, the other none
    const baseline = (await allSizes()).length;
    let saved = await save([...(await shownRows()), newRow('TEST A 1L', 'T-SIZE-A'), newRow('TEST B 2L', 'T-SIZE-B')]);
    const sizeA = await sizeBySku('T-SIZE-A');
    const sizeB = await sizeBySku('T-SIZE-B');
    check('two sizes are added through the form', saved?.ok === true && !!sizeA && !!sizeB && (await allSizes()).length === baseline + 2, saved);
    await db.insert(priceChanges).values({ variantId: sizeA.id, oldCents: 100, newCents: 200, source: 'editor' });

    // a stale form: built now, and a size is added from elsewhere before it is submitted
    const staleRows = await shownRows();
    const [sizeC] = await db.insert(variants).values({ productId: prod.id, sku: 'T-SIZE-C', label: 'TEST C 4L', priceCents: 1990, stock: 5, trackStock: false, isActive: true, priceVerified: true, sort: 50 }).returning();
    saved = await save(staleRows);
    const cAfter = await sizeBySku('T-SIZE-C');
    check('a stale form that lacks a size added later keeps that size, untouched', saved?.ok === true && !!cAfter && cAfter.priceCents === 1990 && cAfter.stock === 5 && cAfter.isActive && !cAfter.archivedAt && cAfter.sort === 50, cAfter);
    check('…and the size added elsewhere is sold and in the feed', (await feedNow()).items.some((i) => i.variantId === sizeC.id));

    // explicit removal: A has price history, B has none
    const beforeRemoval = await shownRows();
    saved = await save(beforeRemoval.filter((r) => r.id !== sizeA.id && r.id !== sizeB.id), [sizeA.id, sizeB.id]);
    const aAfter = (await db.select().from(variants).where(eq(variants.id, sizeA.id)))[0];
    const bAfter = (await db.select().from(variants).where(eq(variants.id, sizeB.id)))[0];
    check('a removed size with price history is hidden, not deleted', saved?.ok === true && !!aAfter && aAfter.isActive === false && aAfter.archivedAt !== null, aAfter);
    check('…its price history survives', (await db.select().from(priceChanges).where(eq(priceChanges.variantId, sizeA.id))).length === 1);
    check('…and its codes are freed for reuse', aAfter?.sku.startsWith('T-SIZE-A~archived-') === true && aAfter.barcode === null && aAfter.mpn === null, aAfter?.sku);
    check('a removed size without any history is deleted', bAfter === undefined);
    check('removing sizes did not touch the one added elsewhere', (await sizeBySku('T-SIZE-C'))?.stock === 5);
    const text = (await db.select({ t: products.searchText }).from(products).where(eq(products.id, prod.id)))[0].t;
    check('the product is no longer found by the hidden size, and still by the kept one', !text.includes(normalizeText('TEST A 1L')) && text.includes(normalizeText('TEST C 4L')), text.slice(-120));

    // a size with only past orders is hidden too
    saved = await save([...(await shownRows()), newRow('TEST D 5L', 'T-SIZE-D')]);
    const sizeD = await sizeBySku('T-SIZE-D');
    await db.insert(orderItems).values({ orderId: createdOrderIds[0], productId: prod.id, variantId: sizeD.id, name: 'x', variantLabel: 'x', sku: 'T-SIZE-D', imageUrl: null, unitPriceCents: 100, quantity: 1, lineTotalCents: 100, weightGrams: 0 });
    saved = await save((await shownRows()).filter((r) => r.id !== sizeD.id), [sizeD.id]);
    const dAfter = (await db.select().from(variants).where(eq(variants.id, sizeD.id)))[0];
    check('a removed size that past orders mention is hidden, not deleted', saved?.ok === true && !!dAfter && dAfter.archivedAt !== null && dAfter.isActive === false, dAfter);

    // hidden means: not orderable, not in the feed, not in the shop
    const cart = await resolveCartLines([{ variantId: sizeA.id, quantity: 1 }]);
    check('a hidden size is refused by the cart', cart.length === 1 && cart[0].issue === 'unavailable' && cart[0].quantity === 0, cart);
    const feed = await feedNow();
    check('a hidden size is missing from the feed and from its diagnostics', !feed.items.some((i) => i.variantId === sizeA.id) && !feed.leftOut.some((i) => i.variantId === sizeA.id));
    const shop = await getProductBySlug(prod.slug);
    check('a hidden size is missing from the product page', !!shop && !shop.variants.some((v) => v.id === sizeA.id) && shop.variants.some((v) => v.id === sizeC.id));
    const priceCsv = await (await import('../src/app/admin/(panel)/prices/export/route')).GET().then((r) => r.text());
    check('a hidden size is missing from the price list export', !priceCsv.includes('T-SIZE-A') && priceCsv.includes('T-SIZE-C'));

    // a stale form that still lists the hidden size cannot bring it back
    saved = await save([...(await shownRows()), rowOf(aAfter, { isActive: true, sku: 'T-SIZE-A' })]);
    const aStill = (await db.select().from(variants).where(eq(variants.id, sizeA.id)))[0];
    check('a stale form cannot reactivate a hidden size', saved?.ok === true && aStill.isActive === false && aStill.archivedAt !== null, aStill);

    // the same code can be used again, also in the very save that removes the old size
    const sizeE0 = await (async () => { await save([...(await shownRows()), newRow('TEST E 1L', 'T-SIZE-E')]); return sizeBySku('T-SIZE-E'); })();
    await db.insert(priceChanges).values({ variantId: sizeE0.id, oldCents: 100, newCents: 300, source: 'editor' });
    saved = await save([...(await shownRows()).filter((r) => r.id !== sizeE0.id), newRow('TEST E 1L', 'T-SIZE-E')], [sizeE0.id]);
    const eNew = await sizeBySku('T-SIZE-E');
    check('a size added in the same save can take over the code of the one removed', saved?.ok === true && !!eNew && eNew.id !== sizeE0.id, saved);
    saved = await save([...(await shownRows()), newRow('TEST A 1L', 'T-SIZE-A')]);
    check('…and a hidden size does not block adding it again later', saved?.ok === true && (await sizeBySku('T-SIZE-A'))?.id !== sizeA.id, saved);

    // an id that belongs to another product, or a broken list, removes nothing
    const [foreign] = await db.select().from(variants).where(ne(variants.productId, prod.id)).limit(1);
    saved = await save(await shownRows(), [foreign.id]);
    check('an id of another product in the removal list is ignored', saved?.ok === true && (await db.select().from(variants).where(and(eq(variants.id, foreign.id), isNull(variants.archivedAt)))).length === 1);
    const garbage = await runProduct(form({ id: String(prod.id), name: prod.name, isActive: 'on', variants: JSON.stringify(await shownRows()), removedVariantIds: 'not json' }));
    check('a broken removal list is refused', garbage?.ok === false, garbage);

    // stock. The size is counted and the page was loaded at 10; an order then took 3
    const sizeOf = async (id: number) => (await db.select().from(variants).where(eq(variants.id, id)))[0];
    const saveOne = (id: number, over: Record<string, unknown>) => sizeOf(id).then((v) => save([rowOf(v, over)]));
    await db.update(variants).set({ trackStock: true, stock: 10 }).where(eq(variants.id, sizeC.id));
    await db.update(variants).set({ stock: 7 }).where(eq(variants.id, sizeC.id));
    await saveOne(sizeC.id, { stock: 12, loadedStock: 10 });
    check('counting stays on: the owner\'s +2 is added to what is there now', (await sizeOf(sizeC.id)).stock === 9, (await sizeOf(sizeC.id)).stock);
    // counting is switched off while an order takes 2 from a page loaded at 9
    await db.update(variants).set({ stock: 7 }).where(eq(variants.id, sizeC.id));
    await saveOne(sizeC.id, { stock: 9, loadedStock: 9, trackStock: false });
    const off = await sizeOf(sizeC.id);
    check('counting switched off keeps the units sold while the page was open', off.trackStock === false && off.stock === 7, off);
    // counting is switched on again: the typed number is a fresh count
    await saveOne(sizeC.id, { stock: 20, loadedStock: 7, trackStock: true });
    const on = await sizeOf(sizeC.id);
    check('counting switched on writes the number typed as the new count', on.trackStock === true && on.stock === 20, on);
    // a saved size without the figure the page was loaded with is not from the current form
    const stale = await sizeOf(sizeC.id).then((v) => save([rowOf(v, { stock: 1, loadedStock: undefined })]));
    check('a saved size without loadedStock is refused, stock untouched', stale?.ok === false && (await sizeOf(sizeC.id)).stock === 20, stale);

    // the quick editors (prices, Skroutz codes) skip a hidden size from a stale page; the rest of the batch still saves
    const { updateCodes, updatePrices } = await import('../src/app/admin/actions');
    const { isValidGtin } = await import('../src/lib/gtin');
    const hiddenA = await sizeOf(sizeA.id);
    const priceRowsBefore = (await db.select().from(priceChanges).where(eq(priceChanges.variantId, sizeA.id))).length;
    const prices = await updatePrices([{ id: sizeA.id, price: '55,00' }, { id: sizeC.id, price: '19,95' }]);
    const hiddenAfterPrice = await sizeOf(sizeA.id);
    check('a stale price edit on a hidden size changes nothing', hiddenAfterPrice.priceCents === hiddenA.priceCents && (await db.select().from(priceChanges).where(eq(priceChanges.variantId, sizeA.id))).length === priceRowsBefore, hiddenAfterPrice.priceCents);
    check('…the rest of the batch is saved, and the message says one row was skipped', prices.ok && (await sizeOf(sizeC.id)).priceCents === 1995 && prices.saved.length === 1 && prices.message.includes('αγνοήθηκε'), prices);
    const code = '4006381333931';
    check('(the barcode used below is a valid EAN-13)', isValidGtin(code));
    const codes = await updateCodes([{ id: sizeA.id, barcode: code, mpn: 'T-MPN-A' }, { id: sizeC.id, barcode: '', mpn: 'T-MPN-C' }]);
    const hiddenAfterCode = await sizeOf(sizeA.id);
    check('a stale barcode write on a hidden size changes nothing', hiddenAfterCode.barcode === null && hiddenAfterCode.mpn === null, hiddenAfterCode);
    check('…the rest of the batch is saved, and the message says one row was skipped', codes.ok && (await sizeOf(sizeC.id)).mpn === 'T-MPN-C' && codes.saved.length === 1 && codes.message.includes('αγνοήθηκε'), codes);
    const readded = await sizeBySku('T-SIZE-A');
    saved = await save([...(await shownRows()).map((r) => (r.id === readded.id ? { ...r, barcode: code } : r))]);
    check('the size added again can take that barcode', saved?.ok === true && (await sizeOf(readded.id)).barcode === code, await sizeOf(readded.id));
    await db.delete(priceChanges).where(eq(priceChanges.variantId, sizeA.id));
  }

  console.log('Skroutz feed cache follows the admin');
  {
    const { updatePrices } = await import('../src/app/admin/actions');
    const { getSettings } = await import('../src/lib/settings.server');
    const { buildSkroutzFeed } = await import('../src/lib/skroutz-feed');
    const { getCachedSkroutzFeed, invalidateSkroutzFeed } = await import('../src/lib/skroutz-feed-cache');
    const current = await getSettings();
    let builds = 0;
    const counting: typeof buildSkroutzFeed = async (st, at) => { builds++; return buildSkroutzFeed(st, at); };
    invalidateSkroutzFeed();
    const item = (await getCachedSkroutzFeed(current, counting)).feed.items[0];
    await getCachedSkroutzFeed(current, counting);
    check('the feed is built once for two reads', builds === 1, builds);
    const newCents = item.priceCents + 250;
    const res = await updatePrices([{ id: item.variantId, price: (newCents / 100).toFixed(2).replace('.', ',') }]);
    const after = await getCachedSkroutzFeed(current, counting);
    check('saving a price in the admin makes the next feed read rebuild', res.ok && builds === 2, { ok: res.ok, builds });
    check('…and it carries the new price', after.feed.items.find((i) => i.variantId === item.variantId)?.priceCents === newCents, after.feed.items.find((i) => i.variantId === item.variantId)?.priceCents);
    await db.update(variants).set({ priceCents: item.priceCents }).where(eq(variants.id, item.variantId));
    invalidateSkroutzFeed();
  }

  console.log('Bank IBANs');
  {
    const { formatIban, isValidIban, normalizeIban } = await import('../src/lib/iban');
    const GR = 'GR16 0110 1250 0000 0001 2300 695';
    check('a valid Greek IBAN is accepted, with spaces', isValidIban(GR));
    check('…without spaces', isValidIban('GR1601101250000000012300695'));
    check('…with dashes', isValidIban('GR16-0110-1250-0000-0001-2300-695'));
    check('…and in lowercase, normalized to capitals without spaces', isValidIban(GR.toLowerCase()) && normalizeIban(GR.toLowerCase()) === 'GR1601101250000000012300695');
    check('a wrong check digit is refused', !isValidIban('GR16 0110 1250 0000 0001 2300 694') && !isValidIban('GR17 0110 1250 0000 0001 2300 695'));
    check('two digits swapped is refused', !isValidIban('GR16 0110 1250 0000 0001 2300 659'));
    check('a wrong length is refused (one digit dropped, one added)', !isValidIban('GR16 0110 1250 0000 0001 2300 69') && !isValidIban('GR16 0110 1250 0000 0001 2300 6950'));
    check('an unknown country is refused', !isValidIban('XX16 0110 1250 0000 0001 2300 695') && !isValidIban('6R16 0110 1250 0000 0001 2300 695'));
    check('an empty string is not an IBAN', !isValidIban('') && !isValidIban('   '));
    check('IBANs of other euro-area countries are accepted', ['DE89 3704 0044 0532 0130 00', 'LT12 1000 0111 0100 1000', 'BE68 5390 0754 7034', 'CY17 0020 0128 0000 0012 0052 7600', 'NL91 ABNA 0417 1643 00'].every(isValidIban));
    check('formatIban groups in fours', formatIban('GR1601101250000000012300695') === GR && formatIban(GR) === GR);
    check('…and shows an invalid stored value instead of failing', formatIban('abc12') === 'ABC1 2');

    const { saveSettings } = await import('../src/app/admin/actions');
    const { getSettings, saveSettingsGroup } = await import('../src/lib/settings.server');
    const { orderConfirmationMail } = await import('../src/lib/email');
    const { getOrderByNumber } = await import('../src/lib/orders');
    const before = await getSettings();
    const savedCommerce = process.env.COMMERCE_ENABLED;
    delete process.env.COMMERCE_ENABLED;
    const base = { name: 'Oil Center', phone: '2310111111', street: 'Οδός 1', city: 'Θεσσαλονίκη', cod: 'on' };
    const account = (iban: string) => ({ 'bank0-name': 'Τράπεζα Δοκιμής', 'bank0-iban': iban, 'bank0-holder': 'Oil Center' });
    const run = (fields: Record<string, string>) => saveSettings(null, form({ ...base, ...fields }));
    // bank accounts and the ordering switch need the identity confirmation (tested on their own below): this block is about their content
    const { createSudoSession } = await import('../src/lib/auth/session');
    check('(setup) the identity confirmation can be given to the admin session', await createSudoSession());

    const typed = await run({ ...account('gr16 0110 1250 0000 0001 2300 695') });
    check('a valid IBAN typed with spaces and lowercase is saved', typed?.ok === true, typed);
    check('…and stored normalized: capitals, no spaces', (await getSettings()).payments.bankAccounts[0]?.iban === 'GR1601101250000000012300695', (await getSettings()).payments.bankAccounts);
    const bad = await run({ phone: '2310999999', ...account('GR16 0110 1250 0000 0001 2300 694') });
    const after = await getSettings();
    check('an invalid IBAN is refused with a message that says which account', bad?.ok === false && (bad.message ?? '').includes('Μη έγκυρο IBAN') && (bad.message ?? '').includes('Τραπεζικός λογαριασμός 1') && (bad.message ?? '').includes('Δεν αποθηκεύτηκε τίποτα'), bad);
    check('…and nothing else in the form was saved either', after.shop.phone === '2310111111' && after.payments.bankAccounts[0]?.iban === 'GR1601101250000000012300695', { phone: after.shop.phone, accounts: after.payments.bankAccounts });
    const empty = await run({ bankTransfer: 'on' });
    check('with no account and ordering closed, an empty IBAN is accepted (bank transfer ticked)', empty?.ok === true && (await getSettings()).payments.bankAccounts.length === 0, empty);

    // while ordering is open, bank transfer needs an account a customer can pay into
    const noAccount = await run({ bankTransfer: 'on', ordersEnabled: 'on' });
    check('ordering open + bank transfer on + no IBAN is refused', noAccount?.ok === false && (noAccount.message ?? '').includes('δεν υπάρχει έγκυρο IBAN'), noAccount);
    check('…bank transfer off is accepted', (await run({ ordersEnabled: 'on' }))?.ok === true);
    check('…and with a valid IBAN it is accepted', (await run({ bankTransfer: 'on', ordersEnabled: 'on', ...account(GR) }))?.ok === true);
    process.env.COMMERCE_ENABLED = 'false';
    check('…a website-only deployment (COMMERCE_ENABLED=false) is not blocked by it', (await run({ bankTransfer: 'on', ordersEnabled: 'on' }))?.ok === true);
    if (savedCommerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = savedCommerce;

    // customers read the IBAN in groups of four
    await run({ bankTransfer: 'on', ...account(GR) });
    const [anyOrder] = await db.select({ number: orders.number }).from(orders).where(eq(orders.id, createdOrderIds[0]));
    const full = (await getOrderByNumber(anyOrder.number))!;
    const mail = orderConfirmationMail({ ...full, paymentMethod: 'bank_transfer' }, await getSettings());
    check('the confirmation mail shows the IBAN in groups of four', mail.html.includes(GR) && !mail.html.includes('GR1601101250000000012300695'), mail.html.match(/IBAN:[^<]*/)?.[0]);

    for (const group of ['shop', 'storefront', 'payments', 'shipping', 'reviews', 'tax'] as const) await saveSettingsGroup(group, before[group] as never);
  }

  console.log('Settings that move money need the identity confirmation');
  {
    const { saveSettings } = await import('../src/app/admin/actions');
    const { getSettings, saveSettingsGroup } = await import('../src/lib/settings.server');
    const { createSudoSession, destroySudoSession } = await import('../src/lib/auth/session');
    const before = await getSettings();
    const savedCommerce = process.env.COMMERCE_ENABLED;
    delete process.env.COMMERCE_ENABLED;
    const GR = 'GR16 0110 1250 0000 0001 2300 695';
    const DE = 'DE89 3704 0044 0532 0130 00';
    const base = { name: 'Oil Center', email: 'shop@example.com', phone: '2310111111', street: 'Οδός 1', city: 'Θεσσαλονίκη', cod: 'on' };
    const account = (iban: string, bank = 'Τράπεζα Δοκιμής', holder = 'Oil Center') => ({ 'bank0-name': bank, 'bank0-iban': iban, 'bank0-holder': holder });
    const run = async (fields: Record<string, string>) => (await saveSettings(null, form({ ...base, ...fields })))!; // null only before the first submit
    const snap = async () => {
      const g = await getSettings();
      return { phone: g.shop.phone, email: g.shop.email, iban: g.payments.bankAccounts[0]?.iban ?? null, bank: g.payments.bankAccounts[0]?.bank ?? null, accounts: g.payments.bankAccounts.length, open: g.storefront.ordersEnabled, vat: g.tax.vatRate, card: g.payments.card, demo: g.storefront.demoMode, shipping: g.shipping.baseCents };
    };

    // a starting point set WITH the confirmation: one account, ordering closed
    check('(setup) the confirmation is given and a starting account is saved', (await createSudoSession()) && (await run({ ...account(GR) })).ok === true);
    await destroySudoSession();
    // values different from whatever the local database has, so the checks do not depend on the owner's settings
    const start = await snap();
    const otherVat = String(start.vat === 13 ? 14 : 13);
    const otherFee = ((start.shipping + 100) / 100).toFixed(2).replace('.', ',');

    const unchanged = await run({ phone: '2310555555', ...account(GR) });
    check('without the confirmation, a form that leaves the accounts and the ordering switch alone still saves', unchanged.ok === true && (await snap()).phone === '2310555555', unchanged);
    const sameButTyped = await run({ phone: '2310555556', ...account('gr16 0110 1250 0000 0001 2300 695') });
    check('…the same IBAN typed with spaces and lowercase is not a change', sameButTyped.ok === true && (await snap()).phone === '2310555556', sameButTyped);

    const swapped = await run({ phone: '2310666666', ...account(DE) });
    check('without the confirmation, a different IBAN is refused and the message says what it was about', swapped.ok === false && swapped.message.includes('Δεν αποθηκεύτηκε τίποτα') && swapped.message.includes('τραπεζικούς λογαριασμούς') && swapped.message.includes('Επιβεβαίωση ταυτότητας'), swapped);
    check('…nothing else in the form was saved either', (await snap()).phone === '2310555556' && (await snap()).iban === 'GR1601101250000000012300695', await snap());
    const renamed = await run({ ...account(GR, 'Άλλη τράπεζα') });
    check('…a changed bank name or holder counts too', renamed.ok === false && (await snap()).bank === 'Τράπεζα Δοκιμής', renamed);
    const removed = await run({});
    check('…and so does removing the account', removed.ok === false && (await snap()).accounts === 1, removed);

    const opening = await run({ ordersEnabled: 'on', ...account(GR) });
    check('without the confirmation, opening the shop to orders is refused', opening.ok === false && opening.message.includes('online παραγγελιών') && (await snap()).open === false, opening);
    const both = await run({ ordersEnabled: 'on', ...account(DE) });
    check('…a form that changes both names both in one refusal', both.ok === false && both.message.includes('τραπεζικούς λογαριασμούς και το άνοιγμα'), both);

    const paymentSwitch = await run({ ...account(GR), card: 'on' });
    check('without the confirmation, switching a payment method on is refused', paymentSwitch.ok === false && paymentSwitch.message.includes('τρόπους πληρωμής') && paymentSwitch.message.includes('ενεργοποιήστε την πρώτα') && (await snap()).card === false, paymentSwitch);
    const vatChange = await run({ ...account(GR), vatRate: otherVat });
    check('…and so is a VAT change', vatChange.ok === false && vatChange.message.includes('ΦΠΑ') && (await snap()).vat === start.vat, vatChange);
    const feeChange = await run({ ...account(GR), baseCents: otherFee });
    check('…and so is a shipping fee', feeChange.ok === false && feeChange.message.includes('μεταφορικά') && (await snap()).shipping === start.shipping, feeChange);
    const demoChange = await run({ ...account(GR), demoMode: 'on' });
    check('…and so is switching the test mode', demoChange.ok === false && demoChange.message.includes('δοκιμαστική λειτουργία') && (await snap()).demo === false, demoChange);
    const many = await run({ ...account(DE), card: 'on', vatRate: otherVat, baseCents: otherFee, demoMode: 'on' });
    check('…a form that changes several names all of them in one refusal', many.ok === false && ['τρόπους πληρωμής', 'ΦΠΑ', 'μεταφορικά', 'δοκιμαστική λειτουργία'].every((w) => many.message.includes(w)), many);

    const phoneBeforeMail = (await snap()).phone;
    const mailChange = await run({ ...account(GR), email: 'other@example.com', phone: '2310888888' });
    check('without the confirmation, a different shop e-mail is refused', mailChange.ok === false && mailChange.message.includes('Δεν αποθηκεύτηκε τίποτα') && mailChange.message.includes('το e-mail του καταστήματος') && (await snap()).email === 'shop@example.com', mailChange);
    check('…nothing else in that form was saved either', (await snap()).phone === phoneBeforeMail, await snap());
    const mailEmptied = await run({ ...account(GR), email: '' });
    check('…an emptied e-mail field counts as a change too', mailEmptied.ok === false && (await snap()).email === 'shop@example.com', mailEmptied);

    check('with the confirmation the same changes are saved', (await createSudoSession()) && (await run({ ordersEnabled: 'on', ...account(DE), card: 'on', vatRate: otherVat, baseCents: otherFee, demoMode: 'on' })).ok === true && (await snap()).iban === 'DE89370400440532013000' && (await snap()).open === true && (await snap()).card === true && (await snap()).vat === Number(otherVat) && (await snap()).shipping === start.shipping + 100 && (await snap()).demo === true);
    check('with the confirmation the new shop e-mail is saved', (await run({ ordersEnabled: 'on', ...account(DE), card: 'on', vatRate: otherVat, baseCents: otherFee, demoMode: 'on', email: 'other@example.com' })).ok === true && (await snap()).email === 'other@example.com');
    await destroySudoSession();
    const closing = await run({ ...account(DE), email: 'other@example.com' });
    check('without the confirmation, closing the shop is refused too', closing.ok === false && (await snap()).open === true, closing);
    const others = await run({ ordersEnabled: 'on', ...account(DE), card: 'on', vatRate: otherVat, baseCents: otherFee, demoMode: 'on', phone: '2310777777', email: 'other@example.com' });
    check('…while a form that leaves the guarded settings as they are still saves without it', others.ok === true && (await snap()).phone === '2310777777', others);

    for (const group of ['shop', 'storefront', 'payments', 'shipping', 'reviews', 'tax'] as const) await saveSettingsGroup(group, before[group] as never);
    if (savedCommerce === undefined) delete process.env.COMMERCE_ENABLED; else process.env.COMMERCE_ENABLED = savedCommerce;
  }

  console.log('Resending payment mails that were given up');
  {
    const { mailOutbox } = await import('../src/lib/db/schema');
    const { resendOrderMails } = await import('../src/app/admin/actions');
    const { readdirSync } = await import('node:fs');
    process.env.DATA_DIR = path.join(dir, 'data');
    const outbox = () => {
      try {
        return readdirSync(path.join(dir, 'data', 'outbox'));
      } catch {
        return [] as string[];
      }
    };
    const mailRow = async (id: number) => (await db.select().from(mailOutbox).where(eq(mailOutbox.id, id)))[0];
    const resend = (id: number) => resendOrderMails(form({ id: String(id) }));
    const RESEND_EVENT = 'Επαναποστολή e-mail από διαχειριστή';
    try {
      await createSession('admin', admin.id, admin.tokenVersion);
      const o = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentProvider: 'viva', paymentTransactionId: 'TX-RESEND-1' });
      const givenUpAt = new Date(Date.now() - 60 * 60 * 1000);
      const [m1] = await db.insert(mailOutbox).values({ kind: 'order_confirmation', orderId: o.id, attempts: 27, givenUpAt, lastError: 'smtp down' }).returning();
      const [m2] = await db.insert(mailOutbox).values({ kind: 'order_paid_notice', orderId: o.id, attempts: 27, givenUpAt, lastError: 'smtp down' }).returning();
      // on the same order: one mail already sent and one still waiting for its next try — neither is the button's business
      const sentAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const [m3] = await db.insert(mailOutbox).values({ kind: 'payment_alert', orderId: o.id, problem: 'amount_mismatch', attempts: 1, sentAt }).returning();
      const waitUntil = new Date(Date.now() + 30 * 60 * 1000);
      const [m4] = await db.insert(mailOutbox).values({ kind: 'payment_alert', orderId: o.id, problem: 'amount_mismatch', attempts: 3, nextAttemptAt: waitUntil }).returning();

      cookieJar.clear();
      check('resendOrderMails redirects to login without a session', await refusedWithoutSession(() => resend(o.id)));
      const untouched = await mailRow(m1.id);
      check('…and the given-up mail is untouched', untouched.givenUpAt !== null && untouched.attempts === 27 && untouched.sentAt === null && !(await eventsNow(o.id)).some((e) => e.startsWith(RESEND_EVENT)), untouched);

      await createSession('admin', admin.id, admin.tokenVersion);
      const before = new Set(outbox());
      await resend(o.id);
      const [r1, r2, r3, r4] = await Promise.all([mailRow(m1.id), mailRow(m2.id), mailRow(m3.id), mailRow(m4.id)]);
      check('the given-up mails are reset and sent at once', [r1, r2].every((r) => r.sentAt !== null && r.givenUpAt === null && r.attempts === 0 && r.nextAttemptAt === null && r.lastError === null), [r1, r2]);
      check('…through the normal delivery (two mails written, the confirmation noted on the order)', outbox().filter((f) => !before.has(f)).length === 2 && (await eventsNow(o.id)).some((e) => e.startsWith('Στάλθηκε e-mail επιβεβαίωσης')), outbox().filter((f) => !before.has(f)));
      check('…the sent mail and the waiting one are left as they were', r3.sentAt?.getTime() === sentAt.getTime() && r4.sentAt === null && r4.attempts === 3 && r4.nextAttemptAt?.getTime() === waitUntil.getTime(), [r3, r4]);
      const [ev] = await db.select().from(orderEvents).where(eq(orderEvents.orderId, o.id)).then((rows) => rows.filter((e) => e.message.startsWith(RESEND_EVENT)));
      check('…and the order history says the administrator resent them', ev?.message === `${RESEND_EVENT}: στάλθηκαν 2 από 2.` && ev.actor === (admin.name || admin.email), ev);

      const eventsAfter = (await eventsNow(o.id)).length;
      const filesAfter = outbox().length;
      await resend(o.id);
      check('pressing it again does nothing (nothing is given up any more)', (await eventsNow(o.id)).length === eventsAfter && outbox().length === filesAfter);

      const plain = await makeOrder({ status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paymentProvider: 'viva', paymentTransactionId: 'TX-RESEND-2' });
      const plainEvents = (await eventsNow(plain.id)).length;
      await resend(plain.id);
      check('an order with no given-up mails is a no-op', (await eventsNow(plain.id)).length === plainEvents && outbox().length === filesAfter && (await db.select().from(mailOutbox).where(eq(mailOutbox.orderId, plain.id))).length === 0);

      // the mail service is still down: the mail goes back on the usual back-off instead of being given up again at once
      const [m5] = await db.insert(mailOutbox).values({ kind: 'order_paid_notice', orderId: plain.id, attempts: 27, givenUpAt }).returning();
      const savedKey = process.env.RESEND_API_KEY;
      const savedFetch = globalThis.fetch;
      process.env.RESEND_API_KEY = 're_test_dummy';
      globalThis.fetch = (async () => new Response('down', { status: 500 })) as typeof fetch;
      try {
        await resend(plain.id);
      } finally {
        globalThis.fetch = savedFetch;
        if (savedKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = savedKey;
      }
      const r5 = await mailRow(m5.id);
      check('a resend that fails again starts the normal retries (1 attempt, a wait, not given up)', r5.sentAt === null && r5.givenUpAt === null && r5.attempts === 1 && (r5.nextAttemptAt?.getTime() ?? 0) > Date.now(), r5);
      check('…and the history says none went out', (await eventsNow(plain.id)).some((e) => e.startsWith(`${RESEND_EVENT}: στάλθηκαν 0 από 1.`)), await eventsNow(plain.id));
    } finally {
      delete process.env.DATA_DIR;
    }
  }

  console.log('Login limits (customers and admin)');
  {
    const { customers } = await import('../src/lib/db/schema');
    const { hashPassword } = await import('../src/lib/auth/password');
    const { totpFor, newTotpSecret } = await import('../src/lib/auth/totp');
    const { loginCustomer } = await import('../src/app/(store)/account/actions');
    const { loginAdmin } = await import('../src/app/admin/actions');
    // redirect() throws: a login that succeeds ends in NEXT_REDIRECT, anything else answers with a message
    const attempt = async (ip: string, fn: () => Promise<unknown>) => {
      currentIp = ip;
      try {
        const r = (await fn()) as { ok: boolean; message: string } | null;
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { redirected: true, message: '' };
        throw err;
      }
    };
    const WRONG = 'Λάθος e-mail ή κωδικός.';
    const customerLogin = (email: string, password: string) => () => loginCustomer(null, form({ email, password }));
    const adminLogin = (email: string, password: string, totp = '') => () => loginAdmin(null, form({ email, password, totp }));
    const pw = 'σωστός-κωδικός-1';
    await db.insert(customers).values({ email: 'victim@example.com', passwordHash: await hashPassword(pw), firstName: 'Θύμα', lastName: 'Τεστ', emailVerifiedAt: new Date() });

    // customers: strangers cannot lock an account out
    let wrongOnes = 0;
    for (let i = 1; i <= 15; i++) if ((await attempt(`198.51.100.${i}`, customerLogin('victim@example.com', 'λάθος-κωδικός'))).message === WRONG) wrongOnes++;
    check('15 wrong passwords for one account from 15 different addresses are each simply wrong', wrongOnes === 15, wrongOnes);
    const owner = await attempt('198.51.100.200', customerLogin('victim@example.com', pw));
    check('…and the real owner, from another address, still signs in', owner.redirected, owner);
    for (let i = 0; i < 8; i++) await attempt('198.51.100.201', customerLogin('victim@example.com', 'λάθος-κωδικός'));
    const sameIp = await attempt('198.51.100.201', customerLogin('victim@example.com', pw));
    check('one address that keeps failing is stopped for that account (even with the right password)', !sameIp.redirected && sameIp.message.startsWith('Πολλές αποτυχημένες'), sameIp);
    const otherIp = await attempt('198.51.100.202', customerLogin('victim@example.com', pw));
    check('…while every other address is not affected', otherIp.redirected, otherIp);
    const ghost = await attempt('198.51.100.203', customerLogin('nobody@example.com', 'λάθος-κωδικός'));
    const real = await attempt('198.51.100.204', customerLogin('victim@example.com', 'λάθος-κωδικός'));
    check('an unknown e-mail and a wrong password get the same answer', ghost.message === WRONG && real.message === WRONG, [ghost, real]);

    // the account-wide ceiling: about 50 failures an hour from anywhere, the same answer with or without an account
    await db.insert(customers).values({ email: 'ceiling@example.com', passwordHash: await hashPassword(pw), firstName: 'Όριο', lastName: 'Τεστ', emailVerifiedAt: new Date() });
    for (let i = 1; i <= 50; i++) {
      await attempt(`192.0.2.${i}`, customerLogin('ceiling@example.com', 'λάθος-κωδικός'));
      await attempt(`192.0.2.${i}`, customerLogin('ghost-ceiling@example.com', 'λάθος-κωδικός'));
    }
    const blockedReal = await attempt('192.0.2.200', customerLogin('ceiling@example.com', pw));
    const blockedGhost = await attempt('192.0.2.201', customerLogin('ghost-ceiling@example.com', pw));
    check('after 50 failures an hour the account is paused, whoever asks', !blockedReal.redirected && blockedReal.message.startsWith('Πολλές αποτυχημένες'), blockedReal);
    check('…and an address that has no account gets the same pause (nothing tells them apart)', blockedGhost.message.startsWith('Πολλές αποτυχημένες'), blockedGhost);

    // admin: the same, and the second factor stays strict
    const adminPw = 'κωδικός-διαχειριστή-9';
    await db.insert(adminUsers).values({ email: 'plain-admin@example.com', name: 'Plain', passwordHash: await hashPassword(adminPw) });
    for (let i = 1; i <= 12; i++) await attempt(`198.18.0.${i}`, adminLogin('plain-admin@example.com', 'λάθος-κωδικός'));
    const adminOwner = await attempt('198.18.0.100', adminLogin('plain-admin@example.com', adminPw));
    check('12 wrong admin passwords from 12 addresses do not lock the owner out', adminOwner.redirected, adminOwner);

    const secret = newTotpSecret();
    const mfaEmail = 'mfa-admin@example.com';
    await db.insert(adminUsers).values({ email: mfaEmail, name: 'Mfa', passwordHash: await hashPassword(adminPw), totpSecret: secret, totpConfirmedAt: new Date() });
    const noCode = await attempt('198.19.0.1', adminLogin(mfaEmail, adminPw));
    check('the right password alone does not sign in: it asks for the code', !noCode.redirected && noCode.message.includes('6ψήφιο'), noCode);
    const wrongPwMfa = await attempt('198.19.0.2', adminLogin(mfaEmail, 'λάθος-κωδικός', totpFor(secret, mfaEmail).generate()));
    check('a right code with a wrong password does not sign in', !wrongPwMfa.redirected && wrongPwMfa.message === WRONG, wrongPwMfa);
    for (let i = 10; i < 20; i++) await attempt(`198.19.0.${i}`, adminLogin(mfaEmail, adminPw, '000000'));
    const lateCode = await attempt('198.19.0.100', adminLogin(mfaEmail, adminPw, totpFor(secret, mfaEmail).generate()));
    check('10 wrong codes from 10 addresses stop further guessing, even with the right code', !lateCode.redirected && lateCode.message.startsWith('Πολλές προσπάθειες με κωδικό'), lateCode);
    const mfaOwner = await attempt('198.19.1.1', adminLogin('plain-admin@example.com', adminPw));
    check('…and that pause belongs to the one account: another admin still signs in', mfaOwner.redirected, mfaOwner);
    // a person who does not know the password cannot trigger the pause on the code
    const secret2 = newTotpSecret();
    const mfa2 = 'mfa-admin2@example.com';
    await db.insert(adminUsers).values({ email: mfa2, name: 'Mfa2', passwordHash: await hashPassword(adminPw), totpSecret: secret2, totpConfirmedAt: new Date() });
    for (let i = 1; i <= 12; i++) await attempt(`198.19.2.${i}`, adminLogin(mfa2, 'λάθος-κωδικός', '000000'));
    const mfa2Owner = await attempt('198.19.2.100', adminLogin(mfa2, adminPw, totpFor(secret2, mfa2).generate()));
    check('wrong passwords (with or without a code) never use up the code budget: the owner signs in', mfa2Owner.redirected, mfa2Owner);

    // the failed-password ceiling (about 50 an hour, any address) applies to admins WITHOUT two-step verification and to unknown
    // addresses, and not to an admin who has it: for them the code (capped separately) is what stops guessing
    const noMfa = 'ceiling-admin@example.com';
    await db.insert(adminUsers).values({ email: noMfa, name: 'NoMfa', passwordHash: await hashPassword(adminPw) });
    for (let i = 1; i <= 50; i++) {
      await attempt(`198.20.1.${i}`, adminLogin(noMfa, 'λάθος-κωδικός'));
      await attempt(`198.20.2.${i}`, adminLogin('ghost-admin@example.com', 'λάθος-κωδικός'));
    }
    const pausedNoMfa = await attempt('198.20.3.1', adminLogin(noMfa, adminPw));
    check('an admin without 2FA is paused after 50 failed passwords an hour, even with the right password', !pausedNoMfa.redirected && pausedNoMfa.message.startsWith('Πολλές προσπάθειες'), pausedNoMfa);
    const pausedGhost = await attempt('198.20.3.2', adminLogin('ghost-admin@example.com', adminPw));
    check('…an address with no account gets the same pause', !pausedGhost.redirected && pausedGhost.message === pausedNoMfa.message.replace(/\d+ λεπτά/, pausedGhost.message.match(/\d+ λεπτά/)?.[0] ?? ''), [pausedGhost, pausedNoMfa]);

    const secret3 = newTotpSecret();
    const mfa3 = 'mfa-admin3@example.com';
    await db.insert(adminUsers).values({ email: mfa3, name: 'Mfa3', passwordHash: await hashPassword(adminPw), totpSecret: secret3, totpConfirmedAt: new Date() });
    for (let i = 1; i <= 55; i++) await attempt(`198.20.4.${i}`, adminLogin(mfa3, 'λάθος-κωδικός'));
    const mfa3Owner = await attempt('198.20.5.1', adminLogin(mfa3, adminPw, totpFor(secret3, mfa3).generate()));
    check('an admin WITH 2FA is not paused by 55 failed passwords from 55 addresses: the owner signs in', mfa3Owner.redirected, mfa3Owner);
    const { sql: sqlTag } = await import('drizzle-orm');
    const { createHash } = await import('node:crypto');
    const counterRows = async (key: string) => Number((await db.all<{ n: number }>(sqlTag`SELECT count(*) AS n FROM rate_limits WHERE "key" = ${createHash('sha256').update(key).digest('hex')}`))[0]?.n ?? 0);
    check('…no password-failure counter is even kept for them (but is for the admin without 2FA)', (await counterRows(`admin-login-fail:account:${mfa3}`)) === 0 && (await counterRows(`admin-login-fail:account:${noMfa}`)) === 1);
    for (let i = 10; i < 20; i++) await attempt(`198.20.6.${i}`, adminLogin(mfa3, adminPw, '000000'));
    const mfa3Late = await attempt('198.20.6.100', adminLogin(mfa3, adminPw, totpFor(secret3, mfa3).generate()));
    check('…and their code is still capped (10 wrong codes pause it), so guessing stays bounded', !mfa3Late.redirected && mfa3Late.message.startsWith('Πολλές προσπάθειες με κωδικό'), mfa3Late);

    await db.delete(adminUsers).where(inArray(adminUsers.email, ['plain-admin@example.com', mfaEmail, mfa2]));
    await db.delete(customers).where(inArray(customers.email, ['victim@example.com', 'ceiling@example.com']));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion); // the sign-ins above replaced the session cookie
  }

  console.log('A new admin sign-in ends the earlier sessions');
  {
    const { hashPassword } = await import('../src/lib/auth/password');
    const { totpFor, newTotpSecret } = await import('../src/lib/auth/totp');
    const { getAdmin } = await import('../src/lib/auth/session');
    const { loginAdmin } = await import('../src/app/admin/actions');
    // redirect() throws: a sign-in that succeeds ends in NEXT_REDIRECT, anything else answers with a message
    const signIn = async (ip: string, email: string, password: string, totp = '') => {
      currentIp = ip;
      try {
        const r = (await loginAdmin(null, form({ email, password, totp }))) as { ok: boolean; message: string } | null;
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { redirected: true, message: '' };
        throw err;
      }
    };
    const versionOf = async (id: number) => (await db.select().from(adminUsers).where(eq(adminUsers.id, id)))[0].tokenVersion;
    const pw = 'κωδικός-μίας-συσκευής-3';
    const email = 'one-device@example.com';
    const [one] = await db.insert(adminUsers).values({ email, name: 'One', passwordHash: await hashPassword(pw) }).returning();
    await createSession('admin', one.id, one.tokenVersion);
    const earlierCookie = cookieJar.get('oc_admin')!;
    check('(setup) a session opened for the admin works', (await getAdmin())?.id === one.id);

    const first = await signIn('198.51.101.1', email, pw);
    const raised = await versionOf(one.id);
    check('a successful sign-in raises the token version by one', first.redirected && raised === one.tokenVersion + 1, [first, one.tokenVersion, raised]);
    const newCookie = cookieJar.get('oc_admin')!;
    check('…the new session works', (await getAdmin())?.id === one.id);
    cookieJar.set('oc_admin', earlierCookie);
    check('…and the session opened before it is signed out', (await getAdmin()) === null);

    cookieJar.set('oc_admin', newCookie);
    const wrong = await signIn('198.51.101.2', email, 'λάθος-κωδικός');
    cookieJar.set('oc_admin', newCookie);
    check('a sign-in with a wrong password leaves the version and the current session alone', wrong.message === 'Λάθος e-mail ή κωδικός.' && (await versionOf(one.id)) === raised && (await getAdmin())?.id === one.id, [wrong, await versionOf(one.id)]);

    const secret = newTotpSecret();
    const mfaEmail = 'one-device-2fa@example.com';
    const [two] = await db.insert(adminUsers).values({ email: mfaEmail, name: 'Two', passwordHash: await hashPassword(pw), totpSecret: secret, totpConfirmedAt: new Date() }).returning();
    const wrongCode = totpFor(secret, mfaEmail).generate() === '000000' ? '111111' : '000000';
    const badCode = await signIn('198.51.101.3', mfaEmail, pw, wrongCode);
    check('with 2FA, the right password and a wrong code leave the version alone too', !badCode.redirected && (await versionOf(two.id)) === two.tokenVersion, [badCode, await versionOf(two.id)]);
    const goodCode = await signIn('198.51.101.4', mfaEmail, pw, totpFor(secret, mfaEmail).generate());
    check('…and the right code signs in and raises it', goodCode.redirected && (await versionOf(two.id)) === two.tokenVersion + 1, [goodCode, await versionOf(two.id)]);

    await db.delete(adminUsers).where(inArray(adminUsers.email, [email, mfaEmail]));
    currentIp = '203.0.113.1';
    const [mainAdmin] = await db.select().from(adminUsers).where(eq(adminUsers.id, admin.id));
    await createSession('admin', admin.id, mainAdmin.tokenVersion); // the sign-ins above replaced the session cookie
  }

  console.log('Starting 2FA enrolment');
  {
    const { hashPassword } = await import('../src/lib/auth/password');
    const { totpFor, newTotpSecret } = await import('../src/lib/auth/totp');
    const { beginTotpEnrollment } = await import('../src/app/admin/actions');
    const enrolEmail = 'enrol-admin@example.com';
    const enrolPw = 'σωστός-κωδικός-2';
    const [me] = await db.insert(adminUsers).values({ email: enrolEmail, name: 'Enrol', passwordHash: await hashPassword(enrolPw) }).returning();
    currentIp = '203.0.113.77';
    await createSession('admin', me.id, me.tokenVersion);
    // redirect() throws: where it goes is the answer; no redirect means the step went through
    const begin = async (fields: Record<string, string>) => {
      try {
        await beginTotpEnrollment(form(fields));
        return null;
      } catch (err) {
        const digest = String((err as { digest?: string }).digest ?? '');
        if (!digest.startsWith('NEXT_REDIRECT')) throw err;
        return digest.split(';')[2] ?? '';
      }
    };
    const stateOf = async () => (await db.select({ secret: adminUsers.totpSecret, confirmedAt: adminUsers.totpConfirmedAt }).from(adminUsers).where(eq(adminUsers.id, me.id)))[0]!;

    check('no password: refused, and no secret is created', (await begin({})) === '/admin/settings?mfa=password' && (await stateOf()).secret === null);
    check('a wrong password: refused, and no secret is created', (await begin({ currentPassword: 'λάθος-κωδικός' })) === '/admin/settings?mfa=password' && (await stateOf()).secret === null);
    check('the right password of ANOTHER account does not count', (await begin({ currentPassword: 'admin-test-password-not-this-one' })) === '/admin/settings?mfa=password' && (await stateOf()).secret === null);
    check('the right password starts the enrolment: an unconfirmed secret is stored', (await begin({ currentPassword: enrolPw })) === null && (await stateOf()).secret !== null && (await stateOf()).confirmedAt === null);
    const pending = (await stateOf()).secret;
    check('while the enrolment is pending, starting again without the password is refused and keeps the secret', (await begin({})) === '/admin/settings?mfa=password' && (await stateOf()).secret === pending);

    // an ACTIVE factor is never replaced by starting again: the owner turns it off first (current code, all sessions end)
    const active = newTotpSecret();
    await db.update(adminUsers).set({ totpSecret: active, totpConfirmedAt: new Date(), totpLastStep: null }).where(eq(adminUsers.id, me.id));
    check('with an active factor the password does not replace the authenticator', (await begin({ currentPassword: enrolPw })) === '/admin/settings?mfa=active' && (await stateOf()).secret === active);
    const activeBefore = await stateOf();
    check('…neither does a current code: 2FA stays on with the same secret', (await begin({ totp: totpFor(active, enrolEmail).generate() })) === '/admin/settings?mfa=active' && (await stateOf()).secret === active && (await stateOf()).confirmedAt?.getTime() === activeBefore.confirmedAt?.getTime());

    // the existing limit (8 attempts in 15 minutes) also covers guessing the password
    await db.update(adminUsers).set({ totpSecret: null, totpConfirmedAt: null, totpLastStep: null }).where(eq(adminUsers.id, me.id));
    let limited: string | null = null;
    for (let i = 0; i < 12 && limited !== '/admin/settings?mfa=rate'; i++) limited = await begin({ currentPassword: `guess-${i}` });
    check('guessing the password is limited', limited === '/admin/settings?mfa=rate', limited);
    check('…and once limited even the right password is refused', (await begin({ currentPassword: enrolPw })) === '/admin/settings?mfa=rate' && (await stateOf()).secret === null);

    // …but wrong passwords at the start do not use up the attempts for confirming the code (a separate budget)
    const { confirmTotpEnrollment } = await import('../src/app/admin/actions');
    const pendingSecret = newTotpSecret();
    await db.update(adminUsers).set({ totpSecret: pendingSecret, totpConfirmedAt: null, totpLastStep: null }).where(eq(adminUsers.id, me.id));
    const confirmed = await confirmTotpEnrollment(null, form({ totp: totpFor(pendingSecret, enrolEmail).generate() }));
    check('after the start step is limited, confirming the scanned code still works (separate limit)', confirmed?.ok === true && (await stateOf()).confirmedAt !== null, confirmed);

    await db.delete(adminUsers).where(eq(adminUsers.id, me.id));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion);
  }

  console.log('Changing an administrator password with 2FA on');
  {
    const { hashPassword, verifyPassword } = await import('../src/lib/auth/password');
    const { newTotpSecret } = await import('../src/lib/auth/totp');
    const { changeAdminPassword } = await import('../src/app/admin/actions');
    const { createSudoSession, destroySudoSession } = await import('../src/lib/auth/session');
    const oldPw = 'παλιός-κωδικός-1';
    const newPw = 'νέος-κωδικός-2';
    const passwordOf = async (id: number) => (await db.select({ hash: adminUsers.passwordHash }).from(adminUsers).where(eq(adminUsers.id, id)))[0]!.hash;
    const change = (fields: Record<string, string>) => changeAdminPassword(null, form(fields));
    currentIp = '203.0.113.89';

    const [withMfa] = await db.insert(adminUsers).values({ email: 'password-mfa@example.com', name: 'PasswordMfa', passwordHash: await hashPassword(oldPw), totpSecret: newTotpSecret(), totpConfirmedAt: new Date() }).returning();
    await createSession('admin', withMfa.id, withMfa.tokenVersion);
    const noSudo = await change({ currentPassword: oldPw, newPassword: newPw, newPasswordRepeat: newPw });
    check('with 2FA on, the password alone does not change the password', noSudo?.ok === false && (noSudo.message ?? '').includes('Επιβεβαίωση ταυτότητας'), noSudo);
    check('…and the old password still works', await verifyPassword(oldPw, await passwordOf(withMfa.id)));

    check('(setup) the identity confirmation is given to this session', await createSudoSession());
    const withSudo = await change({ currentPassword: oldPw, newPassword: newPw, newPasswordRepeat: newPw });
    check('with the identity confirmation the password is changed', withSudo?.ok === true && (await verifyPassword(newPw, await passwordOf(withMfa.id))), withSudo);
    await destroySudoSession();

    // an administrator without a factor keeps the old behaviour: the current password is the proof
    const [plain] = await db.insert(adminUsers).values({ email: 'password-plain@example.com', name: 'PasswordPlain', passwordHash: await hashPassword(oldPw) }).returning();
    await createSession('admin', plain.id, plain.tokenVersion);
    const plainChange = await change({ currentPassword: oldPw, newPassword: newPw, newPasswordRepeat: newPw });
    check('without 2FA, the current password is still enough', plainChange?.ok === true && (await verifyPassword(newPw, await passwordOf(plain.id))), plainChange);

    await db.delete(adminUsers).where(inArray(adminUsers.id, [withMfa.id, plain.id]));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion);
  }
  console.log('A sign-in with the old password that crosses a password change');
  {
    const { hashPassword, verifyPassword } = await import('../src/lib/auth/password');
    const { getAdmin } = await import('../src/lib/auth/session');
    const { client } = await import('../src/lib/db');
    const { loginAdmin, changeAdminPassword } = await import('../src/app/admin/actions');
    const oldPw = 'παλιός-κωδικός-7';
    const newPw = 'νέος-κωδικός-8';
    const rowOf = async (id: number) => (await db.select().from(adminUsers).where(eq(adminUsers.id, id)))[0]!;
    // redirect() throws: a sign-in that succeeds ends in NEXT_REDIRECT, anything else answers with a message
    const signIn = async (ip: string, email: string, password: string) => {
      currentIp = ip;
      try {
        const r = (await loginAdmin(null, form({ email, password, totp: '' }))) as { ok: boolean; message: string } | null;
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { redirected: true, message: '' };
        throw err;
      }
    };
    const change = () => changeAdminPassword(null, form({ currentPassword: oldPw, newPassword: newPw, newPasswordRepeat: newPw }));
    // Places one action inside another without leaving it to timing: `between` runs once, just before the first statement whose
    // text matches, and then that statement runs as the action wrote it. The answer of the returned function: did it run.
    const patched = client as unknown as { execute: (stmt: unknown, ...rest: unknown[]) => Promise<unknown> };
    const realExecute = patched.execute;
    const justBefore = (statement: RegExp, between: () => Promise<void>) => {
      let ran = false;
      patched.execute = async (stmt, ...rest) => {
        const text = typeof stmt === 'string' ? stmt : (stmt as { sql: string }).sql;
        if (!ran && statement.test(text)) {
          ran = true;
          await between();
        }
        return realExecute.call(client, stmt, ...rest);
      };
      return () => {
        patched.execute = realExecute;
        return ran;
      };
    };

    // 1. The password change has read the account and has not yet written; a second device signs in with the old password.
    const [one] = await db.insert(adminUsers).values({ email: 'crossing-1@example.com', name: 'Crossing1', passwordHash: await hashPassword(oldPw) }).returning();
    currentIp = '203.0.113.90';
    await createSession('admin', one.id, one.tokenVersion);
    let crossed = { redirected: false, message: '' };
    let crossingCookie = '';
    const doneOne = justBefore(/^update "admin_users" set "password_hash"/, async () => {
      const ownCookie = cookieJar.get('oc_admin')!;
      crossed = await signIn('198.51.102.1', one.email, oldPw);
      crossingCookie = cookieJar.get('oc_admin')!;
      cookieJar.set('oc_admin', ownCookie);
      currentIp = '203.0.113.90';
    });
    const changedOne = await change();
    const ranOne = doneOne();
    const afterOne = await rowOf(one.id);
    check('(setup) a sign-in with the old password completed between the read and the write of a password change', ranOne && crossed.redirected && crossingCookie !== '', [ranOne, crossed]);
    check('…the password change went through', changedOne?.ok === true && (await verifyPassword(newPw, afterOne.passwordHash)), changedOne);
    check('…the session that changed the password still works', (await getAdmin())?.id === one.id);
    cookieJar.set('oc_admin', crossingCookie);
    check('…and the session opened with the old password is signed out', (await getAdmin()) === null);
    check('…the version rose twice, once for the sign-in and once for the change', afterOne.tokenVersion === one.tokenVersion + 2, [one.tokenVersion, afterOne.tokenVersion]);

    // 2. A sign-in has checked the old password and has not yet written; the owner changes the password on her own device.
    const [two] = await db.insert(adminUsers).values({ email: 'crossing-2@example.com', name: 'Crossing2', passwordHash: await hashPassword(oldPw) }).returning();
    let changedInside = false;
    const doneTwo = justBefore(/^update "admin_users" set "last_login_at"/, async () => {
      currentIp = '203.0.113.91';
      await createSession('admin', two.id, two.tokenVersion);
      changedInside = (await change())?.ok === true;
      cookieJar.delete('oc_admin');
      currentIp = '198.51.102.2';
    });
    const late = await signIn('198.51.102.2', two.email, oldPw);
    const ranTwo = doneTwo();
    const afterTwo = await rowOf(two.id);
    check('(setup) a password change completed between the password check and the last statement of a sign-in', ranTwo && changedInside && (await verifyPassword(newPw, afterTwo.passwordHash)), [ranTwo, changedInside]);
    check('a sign-in that checked the old password before the change is refused', !late.redirected && late.message === 'Λάθος e-mail ή κωδικός.', late);
    check('…it opened no session', !cookieJar.has('oc_admin') && (await getAdmin()) === null);
    check('…and the version rose once, for the change alone', afterTwo.tokenVersion === two.tokenVersion + 1, [two.tokenVersion, afterTwo.tokenVersion]);

    await db.delete(adminUsers).where(inArray(adminUsers.id, [one.id, two.id]));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion);
  }

  console.log('REVIEW ATTACK: other account changes that cross a sign-in');
  {
    const { hashPassword } = await import('../src/lib/auth/password');
    const { getAdmin, createSudoSession } = await import('../src/lib/auth/session');
    const { totpFor, newTotpSecret } = await import('../src/lib/auth/totp');
    const { client } = await import('../src/lib/db');
    const { loginAdmin, confirmTotpEnrollment, resetAdminMfa } = await import('../src/app/admin/actions');
    const pw = 'review-attack-pw-1';
    const signIn = async (ip: string, email: string, password: string, totp = '') => {
      currentIp = ip;
      try {
        const r = (await loginAdmin(null, form({ email, password, totp }))) as { ok: boolean; message: string } | null;
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { redirected: true, message: '' };
        throw err;
      }
    };
    const patched = client as unknown as { execute: (stmt: unknown, ...rest: unknown[]) => Promise<unknown> };
    const realExecute = patched.execute;
    const justBefore = (statement: RegExp, between: () => Promise<void>) => {
      let ran = false;
      patched.execute = async (stmt, ...rest) => {
        const text = typeof stmt === 'string' ? stmt : (stmt as { sql: string }).sql;
        if (!ran && statement.test(text)) { ran = true; await between(); }
        return realExecute.call(client, stmt, ...rest);
      };
      return () => { patched.execute = realExecute; return ran; };
    };

    // A. The password is known to an attacker. The owner turns 2FA on. A password-only sign-in that read the account before
    //    the confirmation writes its last statement after it.
    const secretA = newTotpSecret();
    const [a] = await db.insert(adminUsers).values({ email: 'attack-a@example.com', name: 'AttackA', passwordHash: await hashPassword(pw), totpSecret: secretA }).returning();
    let confirmedOk = false;
    let ownerCookieA = '';
    const doneA = justBefore(/^update "admin_users" set "last_login_at"/, async () => {
      currentIp = '203.0.113.70';
      await createSession('admin', a.id, a.tokenVersion);
      const r = await confirmTotpEnrollment(null, form({ totp: totpFor(secretA, a.email).generate() }));
      confirmedOk = r?.ok === true;
      ownerCookieA = cookieJar.get('oc_admin')!;
      cookieJar.delete('oc_admin');
    });
    const attackA = await signIn('198.51.103.1', a.email, pw);
    const ranA = doneA();
    const attackCookieA = cookieJar.get('oc_admin');
    const rowA = (await db.select().from(adminUsers).where(eq(adminUsers.id, a.id)))[0]!;
    const attackerValidA = attackCookieA ? (await getAdmin())?.id === a.id : false;
    check('(setup A) 2FA was confirmed between the read and the last statement of a password-only sign-in', ranA && confirmedOk && rowA.totpConfirmedAt !== null, [ranA, confirmedOk]);
    check('ATTACK A: the password-only sign-in is refused or its session is dead after 2FA became required', !attackerValidA, { attackA, attackerValidA, ver: [a.tokenVersion, rowA.tokenVersion] });
    cookieJar.set('oc_admin', ownerCookieA);
    console.log(`    (info A) owner session after the crossing sign-in: ${(await getAdmin())?.id === a.id ? 'valid' : 'signed out'}`);

    // B. Another admin resets this admin's 2FA (lost phone) while a sign-in with password and code is between its checks and
    //    its last statement.
    const secretB = newTotpSecret();
    const [b] = await db.insert(adminUsers).values({ email: 'attack-b@example.com', name: 'AttackB', passwordHash: await hashPassword(pw), totpSecret: secretB, totpConfirmedAt: new Date() }).returning();
    const [owner] = await db.select().from(adminUsers).where(eq(adminUsers.id, admin.id));
    const doneB = justBefore(/^update "admin_users" set "last_login_at"/, async () => {
      currentIp = '203.0.113.71';
      await createSession('admin', owner.id, owner.tokenVersion);
      await createSudoSession();
      await resetAdminMfa(form({ id: String(b.id) }));
      cookieJar.delete('oc_admin');
      cookieJar.delete('oc_admin_sudo');
    });
    const attackB = await signIn('198.51.103.2', b.email, pw, totpFor(secretB, b.email).generate());
    const ranB = doneB();
    const rowB = (await db.select().from(adminUsers).where(eq(adminUsers.id, b.id)))[0]!;
    const attackerValidB = cookieJar.get('oc_admin') ? (await getAdmin())?.id === b.id : false;
    check('(setup B) the 2FA reset ran between the code check and the last statement of a sign-in', ranB && rowB.totpConfirmedAt === null, [ranB]);
    check('ATTACK B: the sign-in that crossed a 2FA reset (which "signs that account out") has no valid session', !attackerValidB, { attackB, attackerValidB, ver: [b.tokenVersion, rowB.tokenVersion] });

    await db.delete(adminUsers).where(inArray(adminUsers.id, [a.id, b.id]));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion);
  }

  console.log('Every statement that raises token_version, crossed by a sign-in');
  {
    // The statements, and where each one is crossed:
    //   admin_users   src/app/admin/actions.ts  loginAdmin                 (C below)
    //                                           confirmTotpEnrollment      (ATTACK A above)
    //                                           disableTotp                (D)
    //                                           resetAdminMfa              (ATTACK B above)
    //                                           changeAdminPassword        ("crosses a password change" above)
    //                 src/lib/auth/session.ts   revokeAllSessions, admin   (E, through logoutAdmin)
    //                 scripts/create-admin.ts   password reset             (F)
    //                 scripts/reset-mfa.ts                                 (G)
    //   customers     src/app/(store)/account/actions.ts  resetPassword    (H)
    //                 src/lib/auth/session.ts   revokeAllSessions, customer (I, through logoutCustomer)
    // Nothing in the boot chain (snapshot, migrate, seed, patches) raises it.
    const { hashPassword, verifyPassword, randomToken, sha256 } = await import('../src/lib/auth/password');
    const { getAdmin, getCustomer } = await import('../src/lib/auth/session');
    const { totpFor, newTotpSecret } = await import('../src/lib/auth/totp');
    const { client } = await import('../src/lib/db');
    const { customers } = await import('../src/lib/db/schema');
    const { loginAdmin, disableTotp, logoutAdmin } = await import('../src/app/admin/actions');
    const { loginCustomer, logoutCustomer, resetPassword } = await import('../src/app/(store)/account/actions');
    const pw = 'crossing-class-pw-1';
    const REFUSED = 'Λάθος e-mail ή κωδικός.';
    const redirected = (err: unknown) => String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT');
    const adminRow = async (id: number) => (await db.select().from(adminUsers).where(eq(adminUsers.id, id)))[0]!;
    const signIn = async (ip: string, email: string, totp = '') => {
      currentIp = ip;
      try {
        const r = (await loginAdmin(null, form({ email, password: pw, totp }))) as { ok: boolean; message: string } | null;
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (redirected(err)) return { redirected: true, message: '' };
        throw err;
      }
    };
    // `between` runs once: just before ('before') or just after ('after') the first statement whose text matches.
    const patched = client as unknown as { execute: (stmt: unknown, ...rest: unknown[]) => Promise<unknown> };
    const realExecute = patched.execute;
    const around = (when: 'before' | 'after', statement: RegExp, between: () => Promise<void>) => {
      let ran = false;
      patched.execute = async (stmt, ...rest) => {
        const text = typeof stmt === 'string' ? stmt : (stmt as { sql: string }).sql;
        const hit = !ran && statement.test(text);
        if (hit) ran = true;
        if (hit && when === 'before') await between();
        const out = await realExecute.call(client, stmt, ...rest);
        if (hit && when === 'after') await between();
        return out;
      };
      return () => {
        patched.execute = realExecute;
        return ran;
      };
    };
    const LAST_OF_SIGN_IN = /^update "admin_users" set "last_login_at"/;
    // the cookie in the jar, if any, belongs to the crossed sign-in: is it a session of this admin?
    const sessionOf = async (id: number) => (cookieJar.has('oc_admin') ? (await getAdmin())?.id === id : false);
    const script = (file: string, ...args: string[]) => spawnSync(TSX.node, [TSX.cli, file, ...args], { env: process.env, encoding: 'utf8' });

    // C. Two sign-ins of one account at the same moment: the second completes between the checks and the last statement of the first.
    const [c] = await db.insert(adminUsers).values({ email: 'cross-c@example.com', name: 'CrossC', passwordHash: await hashPassword(pw) }).returning();
    cookieJar.delete('oc_admin');
    let secondC = { redirected: false, message: '' };
    let secondCookieC = '';
    const doneC = around('before', LAST_OF_SIGN_IN, async () => {
      secondC = await signIn('203.0.113.72', c.email);
      secondCookieC = cookieJar.get('oc_admin') ?? '';
      cookieJar.delete('oc_admin');
    });
    const firstC = await signIn('198.51.103.3', c.email);
    const ranC = doneC();
    const rowC = await adminRow(c.id);
    check('(setup C) a second sign-in completed between the checks and the last statement of a sign-in', ranC && secondC.redirected && secondCookieC !== '', [ranC, secondC]);
    check('C: the sign-in that was crossed is refused and has no valid session', !firstC.redirected && firstC.message === REFUSED && !(await sessionOf(c.id)), { firstC, ver: [c.tokenVersion, rowC.tokenVersion] });
    cookieJar.set('oc_admin', secondCookieC);
    check('C: the sign-in that completed keeps its session, and the version rose once', (await getAdmin())?.id === c.id && rowC.tokenVersion === c.tokenVersion + 1, [c.tokenVersion, rowC.tokenVersion]);

    // D. The owner switches her own 2FA off (with a code) while a sign-in with password and code is before its last statement.
    const secretD = newTotpSecret();
    const [d] = await db.insert(adminUsers).values({ email: 'cross-d@example.com', name: 'CrossD', passwordHash: await hashPassword(pw), totpSecret: secretD, totpConfirmedAt: new Date() }).returning();
    cookieJar.delete('oc_admin');
    let offD = false;
    const doneD = around('before', LAST_OF_SIGN_IN, async () => {
      currentIp = '203.0.113.73';
      await createSession('admin', d.id, d.tokenVersion);
      // the sign-in has used the code of this time step: the owner's app shows the next one
      offD = (await disableTotp(null, form({ totp: totpFor(secretD, d.email).generate({ timestamp: Date.now() + 30_000 }) })))?.ok === true;
      cookieJar.delete('oc_admin');
    });
    const crossedD = await signIn('198.51.103.4', d.email, totpFor(secretD, d.email).generate());
    const ranD = doneD();
    const rowD = await adminRow(d.id);
    check('(setup D) 2FA was switched off between the code check and the last statement of a sign-in', ranD && offD && rowD.totpConfirmedAt === null, [ranD, offD]);
    check('D: the sign-in that crossed it is refused and has no valid session', !crossedD.redirected && crossedD.message === REFUSED && !(await sessionOf(d.id)), { crossedD, ver: [d.tokenVersion, rowD.tokenVersion] });

    // E. The owner presses "sign out" (it ends every session of the account) while a sign-in is before its last statement.
    const [e] = await db.insert(adminUsers).values({ email: 'cross-e@example.com', name: 'CrossE', passwordHash: await hashPassword(pw) }).returning();
    cookieJar.delete('oc_admin');
    let outE = false;
    const doneE = around('before', LAST_OF_SIGN_IN, async () => {
      currentIp = '203.0.113.74';
      await createSession('admin', e.id, e.tokenVersion);
      await logoutAdmin().catch((err) => {
        if (!redirected(err)) throw err;
        outE = true;
      });
      cookieJar.delete('oc_admin');
    });
    const crossedE = await signIn('198.51.103.5', e.email);
    const ranE = doneE();
    const rowE = await adminRow(e.id);
    check('(setup E) a sign-out of the account completed between the checks and the last statement of a sign-in', ranE && outE && rowE.tokenVersion > e.tokenVersion, [ranE, outE]);
    check('E: the sign-in that crossed it is refused and has no valid session', !crossedE.redirected && crossedE.message === REFUSED && !(await sessionOf(e.id)), { crossedE, ver: [e.tokenVersion, rowE.tokenVersion] });

    // F. The password is reset from the server (scripts/create-admin.ts) while a sign-in with the old one is before its last statement.
    const [f] = await db.insert(adminUsers).values({ email: 'cross-f@example.com', name: 'CrossF', passwordHash: await hashPassword(pw) }).returning();
    cookieJar.delete('oc_admin');
    let resetF = -1;
    const doneF = around('before', LAST_OF_SIGN_IN, async () => {
      resetF = script('scripts/create-admin.ts', f.email, 'server-reset-password-9').status ?? -1;
    });
    const crossedF = await signIn('198.51.103.6', f.email);
    const ranF = doneF();
    const rowF = await adminRow(f.id);
    check('(setup F) the script replaced the password between the password check and the last statement of a sign-in', ranF && resetF === 0 && (await verifyPassword('server-reset-password-9', rowF.passwordHash)), [ranF, resetF]);
    check('F: the sign-in that crossed it is refused and has no valid session', !crossedF.redirected && crossedF.message === REFUSED && !(await sessionOf(f.id)), { crossedF, ver: [f.tokenVersion, rowF.tokenVersion] });

    // G. 2FA is reset from the server (scripts/reset-mfa.ts) while a sign-in with password and code is before its last statement.
    const secretG = newTotpSecret();
    const [g] = await db.insert(adminUsers).values({ email: 'cross-g@example.com', name: 'CrossG', passwordHash: await hashPassword(pw), totpSecret: secretG, totpConfirmedAt: new Date() }).returning();
    cookieJar.delete('oc_admin');
    let resetG = -1;
    const doneG = around('before', LAST_OF_SIGN_IN, async () => {
      resetG = script('scripts/reset-mfa.ts', g.email).status ?? -1;
    });
    const crossedG = await signIn('198.51.103.7', g.email, totpFor(secretG, g.email).generate());
    const ranG = doneG();
    const rowG = await adminRow(g.id);
    check('(setup G) the script reset 2FA between the code check and the last statement of a sign-in', ranG && resetG === 0 && rowG.totpConfirmedAt === null, [ranG, resetG]);
    check('G: the sign-in that crossed it is refused and has no valid session', !crossedG.redirected && crossedG.message === REFUSED && !(await sessionOf(g.id)), { crossedG, ver: [g.tokenVersion, rowG.tokenVersion] });

    await db.delete(adminUsers).where(inArray(adminUsers.id, [c.id, d.id, e.id, f.id, g.id]));
    cookieJar.delete('oc_admin');

    // Customers. A customer sign-in raises nothing: it opens its session with the version that it read, so a change in between
    // leaves it with a version that is no longer the stored one.
    const oldPw = 'παλιός-κωδικός-7';
    const newPw = 'νέος-κωδικός-8';
    const makeCustomer = async (email: string) => {
      const token = randomToken();
      const [row] = await db.insert(customers).values({ email, passwordHash: await hashPassword(oldPw), firstName: 'Άννα', lastName: 'Δοκιμή', emailVerifiedAt: new Date(), resetTokenHash: sha256(token), resetTokenExpires: new Date(Date.now() + 3600_000) }).returning();
      return { row, token };
    };
    const customerRow = async (id: number) => (await db.select().from(customers).where(eq(customers.id, id)))[0]!;
    const customerSignIn = async (ip: string, email: string) => {
      currentIp = ip;
      try {
        const r = await loginCustomer(null, form({ email, password: oldPw }));
        return { redirected: false, message: r?.message ?? '' };
      } catch (err) {
        if (redirected(err)) return { redirected: true, message: '' };
        throw err;
      }
    };
    const reset = async (ip: string, token: string) => {
      currentIp = ip;
      try {
        const r = await resetPassword(null, form({ token, password: newPw }));
        return { done: false, message: r?.message ?? '' };
      } catch (err) {
        if (redirected(err)) return { done: true, message: '' };
        throw err;
      }
    };
    const READ_OF_CUSTOMER_SIGN_IN = /^select .* from "customers" where "customers"\."email" = /;

    // H1. The reset has found its link and has not yet written; a second device signs in with the old password.
    const h1 = await makeCustomer('cross-h1@example.com');
    cookieJar.delete('oc_customer');
    let insideH1 = { redirected: false, message: '' };
    let cookieH1 = '';
    const doneH1 = around('before', /^update "customers" set "password_hash"/, async () => {
      insideH1 = await customerSignIn('198.51.103.8', h1.row.email);
      cookieH1 = cookieJar.get('oc_customer') ?? '';
      cookieJar.delete('oc_customer');
    });
    const resetH1 = await reset('203.0.113.75', h1.token);
    const ranH1 = doneH1();
    const rowH1 = await customerRow(h1.row.id);
    check('(setup H1) a customer sign-in with the old password completed between the look-up and the write of a reset', ranH1 && insideH1.redirected && cookieH1 !== '', [ranH1, insideH1]);
    check('H1: the reset went through and its own browser is signed in', resetH1.done && (await verifyPassword(newPw, rowH1.passwordHash)) && (await getCustomer())?.id === h1.row.id, resetH1);
    cookieJar.set('oc_customer', cookieH1);
    check('H1: the session opened with the old password is signed out', (await getCustomer()) === null, [h1.row.tokenVersion, rowH1.tokenVersion]);

    // H2. A sign-in has read the account (old password, old version) and has not yet opened its session; the reset completes.
    const h2 = await makeCustomer('cross-h2@example.com');
    cookieJar.delete('oc_customer');
    let resetH2 = { done: false, message: '' };
    const doneH2 = around('after', READ_OF_CUSTOMER_SIGN_IN, async () => {
      resetH2 = await reset('203.0.113.76', h2.token);
      cookieJar.delete('oc_customer');
    });
    await customerSignIn('198.51.103.9', h2.row.email);
    const ranH2 = doneH2();
    const rowH2 = await customerRow(h2.row.id);
    check('(setup H2) a reset completed between the read of the account and the end of a customer sign-in', ranH2 && resetH2.done && (await verifyPassword(newPw, rowH2.passwordHash)), [ranH2, resetH2]);
    check('H2: the sign-in that crossed it has no valid session', (await getCustomer()) === null, [h2.row.tokenVersion, rowH2.tokenVersion]);

    // I. The customer signs out (it ends every session of the account) while a sign-in has read the account.
    const i = await makeCustomer('cross-i@example.com');
    cookieJar.delete('oc_customer');
    let outI = false;
    const doneI = around('after', READ_OF_CUSTOMER_SIGN_IN, async () => {
      currentIp = '203.0.113.77';
      await createSession('customer', i.row.id, i.row.tokenVersion);
      await logoutCustomer().catch((err) => {
        if (!redirected(err)) throw err;
        outI = true;
      });
      cookieJar.delete('oc_customer');
    });
    await customerSignIn('198.51.103.10', i.row.email);
    const ranI = doneI();
    const rowI = await customerRow(i.row.id);
    check('(setup I) a customer sign-out completed between the read of the account and the end of a sign-in', ranI && outI && rowI.tokenVersion === i.row.tokenVersion + 1, [ranI, outI]);
    check('I: the sign-in that crossed it has no valid session', (await getCustomer()) === null, [i.row.tokenVersion, rowI.tokenVersion]);

    cookieJar.delete('oc_customer');
    await db.delete(customers).where(inArray(customers.id, [h1.row.id, h2.row.id, i.row.id]));
    currentIp = '203.0.113.1';
    await createSession('admin', admin.id, admin.tokenVersion);
  }

  console.log('Registration does not tell who has an account; activation');
  {
    const { customers } = await import('../src/lib/db/schema');
    const { hashPassword, randomToken, sha256 } = await import('../src/lib/auth/password');
    const { registerCustomer, loginCustomer, resendActivation, requestPasswordReset, resetPassword, activateAccount } = await import('../src/app/(store)/account/actions');
    const { GET: activate } = await import('../src/app/api/account/activate/route');
    const { default: ActivatePage } = await import('../src/app/(store)/activate/page');
    const { ACTIVATION_LINK_INVALID } = await import('../src/lib/auth/activation');
    const { siteUrl } = await import('../src/lib/site-url');
    const { getSettings, saveSettingsGroup } = await import('../src/lib/settings.server');
    const { readdirSync } = await import('node:fs');
    const { sql: rawSql } = await import('drizzle-orm');
    const dataDir = path.join(dir, 'data-accounts');
    const outboxDir = path.join(dataDir, 'outbox');
    process.env.DATA_DIR = dataDir;
    const mailsTo = (address: string) => {
      try {
        return readdirSync(outboxDir).filter((f) => f.includes(`__${address}__`) && f.endsWith('.html')).map((f) => readFileSync(path.join(outboxDir, f), 'utf8'));
      } catch {
        return [] as string[];
      }
    };
    const customerRow = async (address: string) => (await db.select().from(customers).where(eq(customers.email, address)))[0];
    const REGISTERED = 'Σας στείλαμε e-mail. Ακολουθήστε τον σύνδεσμο για να ολοκληρωθεί η εγγραφή.';
    const WRONG = 'Λάθος e-mail ή κωδικός.';
    let registerMs = 0;
    const register = async (address: string, password: string, ip: string) => {
      currentIp = ip;
      const started = performance.now();
      let r: Awaited<ReturnType<typeof registerCustomer>>;
      try {
        r = await registerCustomer(null, form({ firstName: 'Νέος', lastName: 'Πελάτης', email: address, password, acceptTerms: 'on' }));
      } catch (err) {
        if (!String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) throw err;
        r = { ok: false, message: 'redirected (signed in at once)' };
      }
      registerMs = performance.now() - started;
      await flushAfter();
      return r;
    };
    const login = async (address: string, password: string, ip: string) => {
      currentIp = ip;
      try {
        const r = await loginCustomer(null, form({ email: address, password }));
        return { signedIn: false, message: r?.message ?? '', link: r?.link };
      } catch (err) {
        if (String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { signedIn: true, message: '', link: undefined };
        throw err;
      }
    };
    const resend = async (address: string, ip: string) => {
      currentIp = ip;
      const r = await resendActivation(null, form({ email: address }));
      await flushAfter();
      // the development mail fallback names its files by the millisecond: two quick mails to one address would share a file
      await new Promise((resolve) => setTimeout(resolve, 5));
      return r;
    };
    const follow = (token: string) => activate(new Request(`http://localhost/api/account/activate?token=${encodeURIComponent(token)}`));
    const tokenIn = (mail: string) => decodeURIComponent(mail.match(/\/activate\?token=([^"&<\s]+)/)?.[1] ?? '');
    // the page as rendered on the server: its element tree, as JSON (props such as the hidden token and the button label show up)
    const view = async (token: string) => {
      currentIp = '192.0.2.50';
      // React's development builds link elements back to their owner, so only `type`, `props` and plain values are kept
      const seen = new WeakSet<object>();
      return JSON.stringify(await ActivatePage({ searchParams: Promise.resolve({ token }) }), (key, value) => {
        if (key.startsWith('_') || typeof value === 'function') return undefined;
        if (value && typeof value === 'object') {
          if (seen.has(value)) return undefined;
          seen.add(value);
        }
        return value;
      });
    };
    // the button: the server action with the hidden field the page renders
    const press = async (token: string) => {
      currentIp = '192.0.2.51';
      try {
        const r = await activateAccount(null, form({ token }));
        return { signedIn: false, message: r?.message ?? '', link: r?.link, location: '' };
      } catch (err) {
        const digest = String((err as { digest?: string }).digest ?? '');
        if (digest.startsWith('NEXT_REDIRECT')) return { signedIn: true, message: '', link: undefined, location: digest.split(';')[2] ?? '' };
        throw err;
      }
    };
    const storefrontBefore = (await getSettings()).storefront;
    await saveSettingsGroup('storefront', { ...storefrontBefore, ordersEnabled: true });
    try {
      cookieJar.delete('oc_customer');
      await db.insert(customers).values({ email: 'known@example.com', passwordHash: await hashPassword('παλιός-κωδικός-1'), firstName: 'Γνωστός', lastName: 'Πελάτης', emailVerifiedAt: new Date() });
      const knownBefore = await customerRow('known@example.com');

      const rNew = await register('fresh@example.com', 'νέος-κωδικός-1', '192.0.2.10');
      const rKnown = await register('known@example.com', 'άλλος-κωδικός-9', '192.0.2.11');
      check('a new and a known address get the very same answer', rNew?.ok === true && rNew.message === REGISTERED && JSON.stringify(rNew) === JSON.stringify(rKnown), [rNew, rKnown]);
      check('…and registering opens no session', !cookieJar.has('oc_customer'));

      const fresh = await customerRow('fresh@example.com');
      const expiresIn = (fresh?.verifyTokenExpires?.getTime() ?? 0) - Date.now();
      check('a new address: the account is created unverified, with a hashed token valid for 24 h', !!fresh && fresh.emailVerifiedAt === null && /^[0-9a-f]{64}$/.test(fresh.verifyTokenHash ?? '') && expiresIn > 23.9 * 3600_000 && expiresIn <= 24 * 3600_000, fresh);
      const activationMails = mailsTo('fresh@example.com');
      const token = tokenIn(activationMails[0] ?? '');
      check('…and an activation mail is sent, carrying the link', activationMails.length === 1 && token.length >= 20 && activationMails[0].includes('Ενεργοποίηση λογαριασμού'), activationMails.length);
      check('…the database keeps only the hash of the link token', sha256(token) === fresh?.verifyTokenHash && !(fresh?.verifyTokenHash ?? '').includes(token));

      const knownAfter = await customerRow('known@example.com');
      check('a known address: the account is not changed', knownAfter.passwordHash === knownBefore.passwordHash && knownAfter.firstName === 'Γνωστός' && knownAfter.tokenVersion === knownBefore.tokenVersion && knownAfter.emailVerifiedAt?.getTime() === knownBefore.emailVerifiedAt?.getTime() && knownAfter.verifyTokenHash === null, knownAfter);
      const notices = mailsTo('known@example.com');
      check('…and its owner gets a notice with sign-in and reset links', notices.length === 1 && notices[0].includes('Κάποιος προσπάθησε να δημιουργήσει λογαριασμό') && notices[0].includes('/login') && notices[0].includes('/forgot-password') && !notices[0].includes('activate?token'), notices.length);
      check('…the old password still works and the new one does not', (await login('known@example.com', 'παλιός-κωδικός-1', '192.0.2.12')).signedIn && !(await login('known@example.com', 'άλλος-κωδικός-9', '192.0.2.13')).signedIn);
      cookieJar.delete('oc_customer');
      // The time to answer: both paths hash the password (c2a3529), so neither is several times faster than the other.
      // One warm-up round absorbs JIT and first-hash costs, 7 interleaved samples smooth out shared-runner noise,
      // and 1/3–3 bounds avoid CI flakes while still catching a path that skips the password hash.
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      const newTimes: number[] = [];
      const knownTimes: number[] = [];
      await register('timing-0@example.com', 'νέος-κωδικός-1', '192.0.2.110');
      await register('timing-0@example.com', 'νέος-κωδικός-1', '192.0.2.120');
      for (let i = 1; i <= 7; i++) {
        await register(`timing-${i}@example.com`, 'νέος-κωδικός-1', `192.0.2.${110 + i}`);
        newTimes.push(registerMs);
        await register('timing-0@example.com', 'νέος-κωδικός-1', `192.0.2.${120 + i}`);
        knownTimes.push(registerMs);
      }
      const ratio = median(newTimes) / median(knownTimes);
      check('a new and a known address take about as long to answer', ratio > 1 / 3 && ratio < 3, { ratio, newMs: newTimes, knownMs: knownTimes });
      for (let i = 0; i < 4; i++) await register('known@example.com', 'άλλος-κωδικός-9', `192.0.2.${30 + i}`);
      check('…repeated attempts mail the owner at most 3 times an hour (same answer every time)', mailsTo('known@example.com').length === 3, mailsTo('known@example.com').length);

      const refused = await login('fresh@example.com', 'νέος-κωδικός-1', '192.0.2.20');
      check('an unverified account with the right password is refused, with a link to a new activation mail', !refused.signedIn && refused.message.startsWith('Ο λογαριασμός σας δεν έχει ενεργοποιηθεί') && refused.link?.href === '/resend-activation?email=fresh%40example.com' && !cookieJar.has('oc_customer'), refused);
      const wrongPw = await login('fresh@example.com', 'λάθος-κωδικός', '192.0.2.21');
      check('…while a wrong password on it gets the usual answer and no link', !wrongPw.signedIn && wrongPw.message === WRONG && !wrongPw.link, wrongPw);

      check('the mail links to the activation page', activationMails[0].includes('/activate?token=') && !activationMails[0].includes('/api/account/activate'));
      const beforeViews = await customerRow('fresh@example.com');
      const forwarded = await follow(token);
      check('the old link address only forwards to the page, with the same token', forwarded.status === 303 && forwarded.headers.get('location') === `${siteUrl()}/activate?token=${encodeURIComponent(token)}` && forwarded.headers.get('referrer-policy') === 'no-referrer', [forwarded.status, forwarded.headers.get('location')]);
      const firstView = await view(token);
      const secondView = await view(token);
      const afterViews = await customerRow('fresh@example.com');
      check('opening the page shows the button with the token in a hidden field', firstView.includes('"submitLabel":"Ενεργοποίηση λογαριασμού"') && firstView.includes(`"hidden":{"token":"${token}"}`) && secondView === firstView);
      check('…and opening it (twice, after the old address) spends nothing: still unverified, same token, no session', afterViews.emailVerifiedAt === null && afterViews.verifyTokenHash === beforeViews.verifyTokenHash && afterViews.verifyTokenExpires?.getTime() === beforeViews.verifyTokenExpires?.getTime() && !cookieJar.has('oc_customer'), afterViews);

      await db.update(customers).set({ verifyTokenExpires: new Date(Date.now() - 1000) }).where(eq(customers.id, fresh.id));
      check('an expired link: the page shows the message and the way to a new link, no button', (await view(token)).includes(ACTIVATION_LINK_INVALID) && !(await view(token)).includes('"hidden":{"token"') && (await view(token)).includes('/resend-activation'));
      const late = await press(token);
      check('…and pressing the button anyway activates nothing, with the message and a link to a new one', late.signedIn === false && late.message === ACTIVATION_LINK_INVALID && late.link?.href === '/resend-activation' && (await customerRow('fresh@example.com')).emailVerifiedAt === null && !cookieJar.has('oc_customer'), late);
      await db.update(customers).set({ verifyTokenExpires: new Date(Date.now() + 60_000) }).where(eq(customers.id, fresh.id));
      const madeUp = await press(randomToken());
      check('a made-up token activates nothing', madeUp.signedIn === false && madeUp.message === ACTIVATION_LINK_INVALID && (await customerRow('fresh@example.com')).emailVerifiedAt === null);
      const opened = await press(token);
      const activated = await customerRow('fresh@example.com');
      check('pressing the button activates the account and signs the customer in on the account page', opened.signedIn && opened.location === '/account?activated=1' && activated.emailVerifiedAt !== null && activated.verifyTokenHash === null && cookieJar.has('oc_customer'), [opened, activated.emailVerifiedAt]);
      cookieJar.delete('oc_customer');
      const twice = await press(token);
      check('…and the token works only once', twice.signedIn === false && twice.message === ACTIVATION_LINK_INVALID && !cookieJar.has('oc_customer'), twice);
      check('…after which the page no longer offers the button', (await view(token)).includes(ACTIVATION_LINK_INVALID));
      check('…after which the customer signs in normally', (await login('fresh@example.com', 'νέος-κωδικός-1', '192.0.2.22')).signedIn);
      cookieJar.delete('oc_customer');

      // a customer from before activation existed: the migration's own backfill statement makes the account usable
      const legacyCreated = new Date('2026-09-30T10:00:00Z');
      await db.insert(customers).values({ email: 'legacy@example.com', passwordHash: await hashPassword('παλιός-πελάτης-1'), firstName: 'Παλιός', lastName: 'Πελάτης', createdAt: legacyCreated });
      check('(a row as it was before the migration cannot sign in)', !(await login('legacy@example.com', 'παλιός-πελάτης-1', '192.0.2.40')).signedIn);
      const migrationFile = readdirSync('drizzle').find((f) => f.startsWith('0022_') && f.endsWith('.sql'))!;
      const backfill = readFileSync(path.join('drizzle', migrationFile), 'utf8').split('--> statement-breakpoint').map((st) => st.trim()).find((st) => st.startsWith('UPDATE'));
      check('migration 0022 carries the backfill of existing customers', !!backfill && backfill.includes('`email_verified_at` = `created_at`'), backfill);
      if (backfill) await db.run(rawSql.raw(backfill));
      const legacy = await customerRow('legacy@example.com');
      check('…which sets email_verified_at to the account creation time', legacy.emailVerifiedAt?.getTime() === legacyCreated.getTime(), legacy.emailVerifiedAt);
      check('…and the existing customer signs in as before', (await login('legacy@example.com', 'παλιός-πελάτης-1', '192.0.2.41')).signedIn);
      cookieJar.delete('oc_customer');

      // a password reset proves the address too
      const resetToken = randomToken();
      await db.insert(customers).values({ email: 'reset-verifies@example.com', passwordHash: await hashPassword('ξεχασμένος-1'), firstName: 'Τεστ', lastName: 'Reset', verifyTokenHash: sha256(randomToken()), verifyTokenExpires: new Date(Date.now() + 3600_000), resetTokenHash: sha256(resetToken), resetTokenExpires: new Date(Date.now() + 3600_000) });
      try {
        await resetPassword(null, form({ token: resetToken, password: 'καινούριος-κωδικός-1' }));
      } catch (err) {
        if (!String((err as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) throw err;
      }
      const afterReset = await customerRow('reset-verifies@example.com');
      check('a password reset activates an account that was never activated', afterReset.emailVerifiedAt !== null && afterReset.verifyTokenHash === null && afterReset.verifyTokenExpires === null, afterReset);
      check('…and clears the names that were typed at registration (they may not be the owner\'s)', afterReset.firstName === '' && afterReset.lastName === '', [afterReset.firstName, afterReset.lastName]);
      cookieJar.delete('oc_customer');
      check('…and the new password signs in', (await login('reset-verifies@example.com', 'καινούριος-κωδικός-1', '192.0.2.42')).signedIn);
      cookieJar.delete('oc_customer');
      const resetKnownBefore = await customerRow('known@example.com');
      const knownVerifiedAt = resetKnownBefore.emailVerifiedAt?.getTime();
      const knownReset = randomToken();
      await db.update(customers).set({ resetTokenHash: sha256(knownReset), resetTokenExpires: new Date(Date.now() + 3600_000) }).where(eq(customers.email, 'known@example.com'));
      await resetPassword(null, form({ token: knownReset, password: 'νέος-κωδικός-γνωστού' })).catch(() => undefined);
      check('…while an account that was already active keeps its activation date', (await customerRow('known@example.com')).emailVerifiedAt?.getTime() === knownVerifiedAt);
      const resetKnownAfter = await customerRow('known@example.com');
      check('…and its names', resetKnownBefore.firstName !== '' && resetKnownAfter.firstName === resetKnownBefore.firstName && resetKnownAfter.lastName === resetKnownBefore.lastName, [resetKnownBefore.firstName, resetKnownAfter.firstName]);
      cookieJar.delete('oc_customer');

      // limits on reset requests (per address) and on the reset itself (per visitor address)
      const TOO_MANY = 'Πολλές προσπάθειες. Δοκιμάστε ξανά αργότερα.';
      const askReset = async (address: string, ip: string) => {
        currentIp = ip;
        return requestPasswordReset(null, form({ email: address }));
      };
      const asked = [await askReset('limit-me@example.com', '192.0.2.70'), await askReset('limit-me@example.com', '192.0.2.71'), await askReset('limit-me@example.com', '192.0.2.72')];
      check('reset requests: three for one address within an hour go through, from three different visitors', asked.every((r) => r?.ok === true), asked);
      const fourthAsk = await askReset('limit-me@example.com', '192.0.2.73');
      check('…the fourth, from a fresh visitor address, is refused (limit per account)', fourthAsk?.ok === false && fourthAsk.message === TOO_MANY, fourthAsk);
      check('…another address from the same fresh visitor is not affected', (await askReset('other-address@example.com', '192.0.2.73'))?.ok === true);
      const lateToken = randomToken();
      await db.insert(customers).values({ email: 'limit-reset@example.com', passwordHash: await hashPassword('vorher-passwort-1'), firstName: 'Τεστ', lastName: 'Όριο', emailVerifiedAt: new Date(), resetTokenHash: sha256(lateToken), resetTokenExpires: new Date(Date.now() + 3600_000) });
      currentIp = '192.0.2.80';
      const guesses: Array<Awaited<ReturnType<typeof resetPassword>>> = [];
      for (let i = 0; i < 10; i++) guesses.push(await resetPassword(null, form({ token: `${'x'.repeat(30)}${i}`, password: 'irgendein-passwort-1' })));
      check('the reset itself: ten wrong links from one visitor are answered as invalid', guesses.every((r) => r?.ok === false && r.message.startsWith('Ο σύνδεσμος επαναφοράς δεν ισχύει')), guesses.map((r) => r?.message));
      const eleventh = await resetPassword(null, form({ token: lateToken, password: 'neues-passwort-12345' }));
      check('…the eleventh is refused even with a valid link (the limit comes before the lookup)', eleventh?.ok === false && eleventh.message === TOO_MANY, eleventh);
      check('…and that link is not spent', (await customerRow('limit-reset@example.com')).resetTokenHash === sha256(lateToken));
      currentIp = '192.0.2.81';
      await resetPassword(null, form({ token: lateToken, password: 'neues-passwort-12345' })).catch(() => undefined);
      check('…from another visitor address the same link still works', (await customerRow('limit-reset@example.com')).resetTokenHash === null);
      cookieJar.delete('oc_customer');
      await db.delete(customers).where(inArray(customers.email, ['limit-me@example.com', 'other-address@example.com', 'limit-reset@example.com']));

      // sending the activation link again
      const RESENT = 'Αν υπάρχει λογαριασμός που περιμένει ενεργοποίηση με αυτό το e-mail, σας στείλαμε νέο σύνδεσμο. Ισχύει για 24 ώρες.';
      await db.insert(customers).values({ email: 'waiting@example.com', passwordHash: await hashPassword('περιμένει-1'), firstName: 'Τεστ', lastName: 'Αναμονή', verifyTokenHash: 'old-hash', verifyTokenExpires: new Date(Date.now() + 3600_000) });
      const r1 = await resend('waiting@example.com', '192.0.2.50');
      const waiting = await customerRow('waiting@example.com');
      check('resend: a waiting account gets a new link (the old one stops working)', r1?.ok === true && r1.message === RESENT && waiting.verifyTokenHash !== 'old-hash' && mailsTo('waiting@example.com').length === 1 && sha256(tokenIn(mailsTo('waiting@example.com')[0])) === waiting.verifyTokenHash, r1);
      const rUnknown = await resend('nobody-here@example.com', '192.0.2.51');
      const rActive = await resend('fresh@example.com', '192.0.2.52');
      check('…an unknown or an active address gets the same answer and no mail', JSON.stringify(rUnknown) === JSON.stringify(r1) && JSON.stringify(rActive) === JSON.stringify(r1) && mailsTo('nobody-here@example.com').length === 0 && mailsTo('fresh@example.com').length === 1 && (await customerRow('fresh@example.com')).verifyTokenHash === null);
      await resend('waiting@example.com', '192.0.2.53');
      await resend('waiting@example.com', '192.0.2.54');
      const fourth = await resend('waiting@example.com', '192.0.2.55');
      check('…limited per e-mail: the 4th request within the hour, from a 4th address, is refused', fourth?.ok === false && fourth.message.startsWith('Πολλές προσπάθειες') && mailsTo('waiting@example.com').length === 3, [fourth, mailsTo('waiting@example.com').length]);
      const fromOneIp: Array<Awaited<ReturnType<typeof resend>>> = [];
      for (let i = 0; i < 6; i++) fromOneIp.push(await resend(`spray-${i}@example.com`, '192.0.2.60'));
      check('…and per address of the visitor: the 6th request from one address within 30 minutes is refused', fromOneIp.slice(0, 5).every((r) => r?.ok === true) && fromOneIp[5]?.ok === false, fromOneIp.map((r) => r?.ok));
    } finally {
      await saveSettingsGroup('storefront', storefrontBefore);
      await flushAfter();
      delete process.env.DATA_DIR;
      await db.delete(customers).where(inArray(customers.email, ['known@example.com', 'fresh@example.com', 'legacy@example.com', 'reset-verifies@example.com', 'waiting@example.com', ...Array.from({ length: 8 }, (_, i) => `timing-${i}@example.com`)]));
    }
  }

  console.log('scripts/create-admin.ts');
  {
    const { hashPassword } = await import('../src/lib/auth/password');
    const email = 'script-admin@example.com';
    await db.insert(adminUsers).values({ email, name: 'Ηλίας', passwordHash: await hashPassword('old-password-1') });
    // a real run of the script against this test's copy of the database (DATABASE_URL points at it; env files never override it)
    const run = (...args: string[]) => spawnSync(TSX.node, [TSX.cli, 'scripts/create-admin.ts', ...args], { env: process.env, encoding: 'utf8' });
    const row = async (mail: string) => (await db.select().from(adminUsers).where(eq(adminUsers.email, mail)))[0];
    const before = await row(email);
    const reset = run(email, 'new-password-12345');
    const after = await row(email);
    check('a password reset without a name succeeds', reset.status === 0, reset.stderr || reset.stdout);
    check('…keeps the stored name', after.name === 'Ηλίας', after.name);
    check('…changes the password and signs every session out (tokenVersion + 1)', after.passwordHash !== before.passwordHash && after.tokenVersion === before.tokenVersion + 1, [before.tokenVersion, after.tokenVersion]);
    const renamed = run(email, 'new-password-12345', 'Νέο Όνομα');
    check('…with a name, the name is changed', renamed.status === 0 && (await row(email)).name === 'Νέο Όνομα', renamed.stderr);
    const created = run('script-new@example.com', 'another-password-12');
    check('a new admin without a name is called «Διαχειριστής»', created.status === 0 && (await row('script-new@example.com'))?.name === 'Διαχειριστής', created.stderr);
    await db.delete(adminUsers).where(inArray(adminUsers.email, [email, 'script-new@example.com']));
  }

  console.log('Deleting a customer account on request');
  {
    const { customers, orderEvents } = await import('../src/lib/db/schema');
    const { hashPassword } = await import('../src/lib/auth/password');
    const { createSudoSession, destroySudoSession } = await import('../src/lib/auth/session');
    const { deleteCustomerAccount } = await import('../src/app/admin/actions');
    const [cust] = await db.insert(customers).values({ email: 'delete-me@example.com', passwordHash: await hashPassword('customer-password-1'), firstName: 'Διαγραφή', lastName: 'Πελάτης', phone: '6900000001', street: 'Οδός 9', emailVerifiedAt: new Date() }).returning();
    const [kept] = await db.insert(orders).values({
      number: 'OC-TEST-DEL-1', accessToken: 'delete-test-token', paymentMethod: 'cod', customerId: cust.id,
      email: 'delete-me@example.com', phone: '6900000001', firstName: 'Διαγραφή', lastName: 'Πελάτης',
      shippingMethod: 'courier', subtotalCents: 1999, totalCents: 1999, isTest: true,
    }).returning();
    const run = (fields: Record<string, string>) => deleteCustomerAccount(null, form(fields));
    const stillThere = async () => (await db.select({ id: customers.id }).from(customers).where(eq(customers.id, cust.id))).length === 1;

    await destroySudoSession();
    const noSudo = await run({ customerEmail: 'delete-me@example.com', confirmDelete: 'on' });
    check('without the identity confirmation the account is not deleted', noSudo?.ok === false && (await stillThere()), noSudo);
    check('(setup) the identity confirmation is given', await createSudoSession());
    const unticked = await run({ customerEmail: 'delete-me@example.com' });
    check('without the «the customer asked» tick nothing is deleted', unticked?.ok === false && (await stillThere()), unticked);
    const unknown = await run({ customerEmail: 'nobody-here@example.com', confirmDelete: 'on' });
    check('an e-mail with no account is answered «not found»', unknown?.ok === false && (unknown.message ?? '').includes('Δεν βρέθηκε'), unknown);
    const done = await run({ customerEmail: '  Delete-Me@Example.com ', confirmDelete: 'on' });
    check('with both, the account is deleted (the e-mail is matched in any letter case)', done?.ok === true && !(await stillThere()), done);
    const [orderAfter] = await db.select().from(orders).where(eq(orders.id, kept.id));
    check('…the order stays, with its own copy of the details, no longer linked to an account', orderAfter?.customerId === null && orderAfter.email === 'delete-me@example.com' && orderAfter.lastName === 'Πελάτης', orderAfter);
    const notes = (await db.select().from(orderEvents).where(eq(orderEvents.orderId, kept.id))).filter((e) => e.type === 'account');
    check('…its history says the account was deleted on request (one event)', notes.length === 1 && notes[0].message.includes('διαγράφηκε μετά από αίτημά του'), notes.map((e) => e.message));
    check('…and the result message says the order is kept', (done?.message ?? '').includes('κρατείται'), done?.message);
    await destroySudoSession();
    await db.delete(orders).where(eq(orders.id, kept.id));
  }

  console.log('scripts/seed.ts (first admin)');
  {
    // a real run of the boot seed against this test's copy (products exist, so only the admin step does anything)
    const seed = (adminEmail: string, adminPassword: string) =>
      spawnSync(TSX.node, [TSX.cli, 'scripts/seed.ts'], { env: { ...process.env, ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: adminPassword }, encoding: 'utf8' });
    const exists = async (mail: string) => (await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, mail))).length === 1;
    const kept = await db.select().from(adminUsers);
    check('(setup) the copy has admins', kept.length > 0, kept.length);
    const withAdmins = seed('seed-returning@example.com', 'long-enough-password-1');
    check('with admins in place, the boot seed creates no admin from ADMIN_EMAIL / ADMIN_PASSWORD', withAdmins.status === 0 && !(await exists('seed-returning@example.com')), withAdmins.stderr || withAdmins.stdout);
    await db.delete(adminUsers);
    try {
      const short = seed('seed-first@example.com', 'short-9ch');
      check('into an empty table, a password under 10 characters creates no admin (boot goes on)', short.status === 0 && !(await exists('seed-first@example.com')), short.stderr || short.stdout);
      const first = seed('seed-first@example.com', 'long-enough-password-1');
      check('into an empty table, the first admin is created', first.status === 0 && (await exists('seed-first@example.com')), first.stderr || first.stdout);
    } finally {
      await db.delete(adminUsers);
      await db.insert(adminUsers).values(kept);
    }
    check('(cleanup) the original admins are back', (await db.select().from(adminUsers)).length === kept.length);
  }

  console.log('scripts/patches.ts');
  {
    const { settings } = await import('../src/lib/db/schema');
    const { runPatches } = await import('./patches');
    const quiet = { log: () => undefined, warn: (m: string) => void warnings.push(m) };
    const warnings: string[] = [];
    const ran: string[] = [];
    const recordedNow = async () => ((await db.select().from(settings).where(eq(settings.key, 'dataPatches')))[0]?.value ?? []) as string[];
    const before = await recordedNow();
    const list = [
      { id: 'test-patch-a', run: async () => (ran.push('a'), 'a done') },
      { id: 'test-patch-broken', run: async () => { ran.push('broken'); throw new Error('boom'); } },
      { id: 'test-patch-c', run: async () => (ran.push('c'), 'c done') },
    ];
    let thrown = false;
    let first = { applied: [] as string[], failed: [] as string[] };
    try {
      first = await runPatches(list, quiet);
    } catch {
      thrown = true;
    }
    check('a failing patch does not make the run throw (the boot goes on)', !thrown);
    check('…the patches around it ran and are recorded', ran.join() === 'a,broken,c' && first.applied.join() === 'test-patch-a,test-patch-c' && (await recordedNow()).includes('test-patch-a') && (await recordedNow()).includes('test-patch-c'), [ran, first]);
    check('…the failing one is NOT recorded', !(await recordedNow()).includes('test-patch-broken') && first.failed.join() === 'test-patch-broken', await recordedNow());
    check('…and the warning names the patch and the error', warnings.some((w) => w.includes('[patches] WARNING') && w.includes('test-patch-broken') && w.includes('boom')), warnings);
    ran.length = 0;
    await runPatches(list, quiet);
    check('at the next start only the unrecorded one runs again', ran.join() === 'broken', ran);
    await db.update(settings).set({ value: before }).where(eq(settings.key, 'dataPatches'));
  }

  console.log('scripts/patches.ts: a retry gives the result of one clean run');
  {
    const { settings } = await import('../src/lib/db/schema');
    const { DEFAULT_SETTINGS } = await import('../src/lib/settings');
    const { PATCHES, runPatches } = await import('./patches');
    const { describePatchProblems, readPatchProblems } = await import('../src/lib/patch-problems');
    const mute = { log: () => undefined, warn: () => undefined };
    const read = async (key: string) => (await db.select().from(settings).where(eq(settings.key, key)))[0]?.value;
    const write = async (key: string, value: unknown) => void (await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }));
    const keep = { shop: await read('shop'), patches: await read('dataPatches') };

    check('every `requires` names a patch listed before it', PATCHES.every((p, i) => (p.requires ?? []).every((id) => PATCHES.findIndex((q) => q.id === id) >= 0 && PATCHES.findIndex((q) => q.id === id) < i)), PATCHES.filter((p) => p.requires).map((p) => p.id));
    const DETAILS = '2026-09-22-shop-details';
    const group = [DETAILS, '2026-10-09-remove-facebook', '2026-10-09-shop-email', '2026-10-12-saturday-hours', '2026-10-12-shop-since-1998', '2026-10-13-instagram-link'].map((id) => PATCHES.find((p) => p.id === id)!);
    check('the shop-group patches all exist', group.every(Boolean));
    // a database as first seeded: the old mobile, fax and e-mail, no ΑΦΜ, Saturday until 14:00, no Instagram, a Facebook link, no founding year
    const hours = structuredClone(DEFAULT_SETTINGS.shop.hours).map((d) => (d.day === 6 ? { ...d, close: '14:00' } : d));
    const older = { ...DEFAULT_SETTINGS.shop, phone: '2310 850778', mobile: '6977 440388', fax: '2310 850267', email: 'iliastsakiridis@hotmail.com', vatNumber: '', taxOffice: '', gemi: '', hours, hoursVerified: false, instagramUrl: '', foundedYear: 0, accelerateDealer: false, facebookUrl: 'https://facebook.com/oil' };
    const fresh = async () => {
      await write('shop', older);
      await write('dataPatches', []);
    };
    const shopNow = async () => JSON.stringify(await read('shop'));
    const failDetails = group.map((p) => (p.id === DETAILS ? { ...p, run: async () => { throw new Error('transient'); } } : p));

    await fresh();
    await runPatches(group, mute);
    const clean = await shopNow();
    const cleanShop = JSON.parse(clean) as typeof older;
    check('one clean run: e-mail set, Saturday closes at 13:00, founded 1998, Instagram set, Facebook gone', cleanShop.email === 'oilcenterthess@gmail.com' && cleanShop.hours.find((d) => d.day === 6)?.close === '13:00' && cleanShop.foundedYear === 1998 && cleanShop.instagramUrl !== '' && !('facebookUrl' in cleanShop), cleanShop);

    await fresh();
    const first = await runPatches(failDetails, mute);
    const problems = await readPatchProblems();
    check('the failure is kept for the dashboard: the failed patch with its error, and the four that wait for it', problems?.failed.length === 1 && problems.failed[0].id === DETAILS && problems.failed[0].error === 'transient' && problems.waiting.length === 4 && problems.waiting.every((w) => w.for.join() === DETAILS), problems);
    const line = describePatchProblems(problems);
    check('…and the line names the failed patch and the waiting ones, and is not «done»', !line.done && line.detail.includes(DETAILS) && line.detail.includes('2026-10-09-shop-email') && line.detail.includes('απέτυχε'), line.detail);
    check('the shop-details patch fails once: the four patches that depend on it wait (not run, not recorded)', first.failed.join() === DETAILS && first.skipped.length === 4 && !((await read('dataPatches')) as string[]).some((id) => first.skipped.includes(id)), first);
    const second = await runPatches(group, mute);
    check('…at the retry everything runs in order', second.applied.length === 5 && second.failed.length === 0 && second.skipped.length === 0, second);
    check('…and the result is exactly that of one clean run', (await shopNow()) === clean, await shopNow());
    check('…and once everything applied the record is gone, so the dashboard line goes away', (await readPatchProblems()) === null && describePatchProblems(null).done);
    await runPatches(group, mute);
    check('a run with nothing left to apply leaves no record either', (await readPatchProblems()) === null);

    // without the order requirement the e-mail patch would meet the seeded e-mail and keep it, and the retry of the details patch would then clear it for good
    await fresh();
    await runPatches(failDetails.map((p) => ({ ...p, requires: undefined })), mute);
    await runPatches(group.map((p) => ({ ...p, requires: undefined })), mute);
    check('(without `requires` the retry gives a different result: the e-mail ends up empty)', (await shopNow()) !== clean && (JSON.parse(await shopNow()) as typeof older).email === '');

    // what the owner typed in the meantime is kept: only fields still holding the seeded value are overwritten
    await fresh();
    await runPatches(failDetails, mute);
    await write('shop', { ...older, mobile: '6999999999', vatNumber: '123456783', taxOffice: 'Β΄ Θεσσαλονίκης', phone: '2310 111111', hours: hours.map((d) => (d.day === 6 ? { ...d, close: '15:00' } : d)), hoursVerified: true });
    await runPatches(group, mute);
    const kept = JSON.parse(await shopNow()) as typeof older;
    check('the owner edits his own mobile, ΑΦΜ, ΔΟΥ, phone and Saturday hours before the retry: all five survive it', kept.mobile === '6999999999' && kept.vatNumber === '123456783' && kept.taxOffice === 'Β΄ Θεσσαλονίκης' && kept.phone === '2310 111111' && kept.hours.find((d) => d.day === 6)?.close === '15:00', kept);
    check('…while the fields he did not touch still get the owner\'s details (fax cleared, ΓΕΜΗ set, e-mail from its own patch)', kept.fax === '' && kept.gemi === DEFAULT_SETTINGS.shop.gemi && kept.email === 'oilcenterthess@gmail.com', [kept.fax, kept.gemi, kept.email]);
    await fresh();
    await write('shop', { ...older, hoursVerified: false, hours: hours.map((d) => (d.day === 6 ? { ...d, close: '15:00' } : d)) });
    await runPatches(group, mute);
    check('edited hours that were not yet confirmed stay unconfirmed (the patch only confirms the hours it wrote)', (JSON.parse(await shopNow()) as typeof older).hoursVerified === false);

    // a crash after the patches were applied but before they were recorded: all of them run again
    await fresh();
    for (const p of group) await p.run();
    await runPatches(group, mute);
    check('patches applied but never recorded run again with the same result', (await shopNow()) === clean, await shopNow());
    const again = await runPatches(group, mute);
    check('…and once recorded they do not run again', again.applied.length === 0);

    await write('shop', keep.shop);
    await write('dataPatches', keep.patches ?? []);
  }

  console.log('scripts/patches.ts: the specs patch before the search-keywords patch');
  {
    const { products } = await import('../src/lib/db/schema');
    const { PATCHES, runPatches } = await import('./patches');
    const { settings } = await import('../src/lib/db/schema');
    const { loadManufacturerSpecs } = await import('./manufacturer-data');
    const mute = { log: () => undefined, warn: () => undefined };
    const SPECS = '2026-09-22-manufacturer-specs';
    const KEYWORDS = '2026-10-09-search-keywords';
    const pair = [SPECS, KEYWORDS].map((id) => PATCHES.find((p) => p.id === id)!);
    const slug = [...loadManufacturerSpecs().keys()].find(Boolean)!;
    const [orig] = await db.select().from(products).where(eq(products.slug, slug));
    const recordedBefore = (await db.select().from(settings).where(eq(settings.key, 'dataPatches')))[0]?.value ?? [];
    const row = async () => JSON.stringify((await db.select({ specs: products.specs, searchText: products.searchText, keywords: products.keywords, internalNotes: products.internalNotes }).from(products).where(eq(products.slug, slug)))[0]);
    const fresh = async () => {
      await db.update(products).set({ specs: [], searchText: orig.searchText, keywords: orig.keywords, internalNotes: null }).where(eq(products.slug, slug));
      await db.update(settings).set({ value: [] }).where(eq(settings.key, 'dataPatches'));
    };
    await fresh();
    await runPatches(pair, mute);
    const clean = await row();
    check('one clean run gives the product its specs from the data sheet', (JSON.parse(clean) as { specs: string[] }).specs.length > 0, clean);
    await fresh();
    const failSpecs = pair.map((p) => (p.id === SPECS ? { ...p, run: async () => { throw new Error('transient'); } } : p));
    const first = await runPatches(failSpecs, mute);
    check('the specs patch fails once: the search-keywords patch waits', first.failed.join() === SPECS && first.skipped.join() === KEYWORDS, first);
    await runPatches(pair, mute);
    check('…and after the retry the search text is the one of a clean run', (await row()) === clean, await row());
    await db.update(products).set({ specs: orig.specs, searchText: orig.searchText, keywords: orig.keywords, internalNotes: orig.internalNotes }).where(eq(products.slug, slug));
    await db.update(settings).set({ value: recordedBefore }).where(eq(settings.key, 'dataPatches'));
  }

  console.log('scripts/patches.ts: Google texts copied from another product, and the dead safety data sheet link (06.12.2026)');
  {
    const { products } = await import('../src/lib/db/schema');
    const { PATCHES, COPIED_GOOGLE_TEXTS, DEAD_SDS_LINK } = await import('./patches');
    const texts = PATCHES.find((p) => p.id === '2026-12-06-copied-google-texts')!;
    const sds = PATCHES.find((p) => p.id === '2026-12-06-dead-sds-link')!;
    const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    check('both patches are listed', Boolean(texts && sds));

    // only one of the two products is in the seeded catalogue; the other was added in the admin of the live shop
    const wrong = COPIED_GOOGLE_TEXTS.find((w) => w.slug === 'valvoline-gear-oil-75w-80')!;
    const [orig] = await db.select().from(products).where(eq(products.slug, wrong.slug));
    const google = async () => (await db.select({ metaTitle: products.metaTitle, metaDescription: products.metaDescription }).from(products).where(eq(products.slug, wrong.slug)))[0];
    check('the seeded catalogue holds the product to test with', Boolean(orig), wrong.slug);
    await db.update(products).set({ metaTitle: wrong.title, metaDescription: `${wrong.description} ` }).where(eq(products.slug, wrong.slug));
    const said = await texts.run();
    check('the neighbour\'s title and description are emptied', equal(await google(), { metaTitle: null, metaDescription: null }), await google());
    check('…and the outcome names both products, the missing one as not found', said.includes(`${wrong.slug}: title and description cleared`) && said.includes('selenia-wr-pure-energy-5w-30: product not found'), said);
    const own = { metaTitle: 'Valvoline Gear Oil 75W-80 1L', metaDescription: wrong.description };
    await db.update(products).set(own).where(eq(products.slug, wrong.slug));
    await texts.run();
    check('a title the owner has corrected is kept; the description next to it, still the neighbour\'s, is emptied', equal(await google(), { metaTitle: own.metaTitle, metaDescription: null }), await google());
    await texts.run();
    check('a second run changes nothing', equal(await google(), { metaTitle: own.metaTitle, metaDescription: null }), await google());
    await db.update(products).set({ metaTitle: orig.metaTitle, metaDescription: orig.metaDescription }).where(eq(products.slug, wrong.slug));

    const [avista] = await db.select().from(products).where(eq(products.slug, DEAD_SDS_LINK.slug));
    const hazardNow = async () => (await db.select({ hazard: products.hazard }).from(products).where(eq(products.slug, DEAD_SDS_LINK.slug)))[0].hazard;
    const setHazard = (hazard: typeof avista.hazard) => db.update(products).set({ hazard }).where(eq(products.slug, DEAD_SDS_LINK.slug));
    check('the seeded catalogue holds the AVISTA product', Boolean(avista), DEAD_SDS_LINK.slug);
    const label = { signalWord: 'warning' as const, pictograms: ['GHS07' as const], statements: ['H317'], precautions: ['P280'], confirmed: true };
    await setHazard({ ...label, sdsUrl: DEAD_SDS_LINK.url });
    await sds.run();
    check('the dead link goes; signal word, pictograms, statements and the «confirmed» mark stay', equal(await hazardNow(), label), await hazardNow());
    await setHazard({ ...label, sdsUrl: '/media/sds/avista-new.pdf' });
    await sds.run();
    check('a link the owner has replaced is kept', (await hazardNow())?.sdsUrl === '/media/sds/avista-new.pdf', await hazardNow());
    await setHazard({ confirmed: true, sdsUrl: DEAD_SDS_LINK.url });
    await sds.run();
    check('a card that held only the link becomes empty', (await hazardNow()) === null, await hazardNow());
    await setHazard({ none: true, confirmed: true, sdsUrl: DEAD_SDS_LINK.url });
    await sds.run();
    check('«no hazard labelling» stays when its link goes', equal(await hazardNow(), { none: true, confirmed: true }), await hazardNow());
    await setHazard(null);
    check('a product with no hazard data is left alone', (await sds.run()) === 'nothing to change' && (await hazardNow()) === null);
    await setHazard(avista.hazard);
  }

  console.log('scripts/patches.ts: «Ανταλλακτικά» and its subcategories (07.12.2026)');
  {
    const { categories } = await import('../src/lib/db/schema');
    const { PATCHES } = await import('./patches');
    const { SPARE_PARTS_CATEGORIES, SPARE_PARTS_ROOT } = await import('./spare-parts-categories');
    const { getCategoryTree } = await import('../src/lib/catalog');
    const patch = PATCHES.find((p) => p.id === '2026-12-07-spare-parts-categories')!;
    check('the patch is listed', Boolean(patch));
    const slugs = SPARE_PARTS_CATEGORIES.map((c) => c.slug);
    const subSlugs = slugs.filter((slug) => slug !== SPARE_PARTS_ROOT);
    // a database seeded from today's catalogue has them already, the hosted one has none: start from the hosted state
    const extra = ['yalokatharistires', 'all'];
    const original = await db.select().from(categories).where(inArray(categories.slug, [...slugs, ...extra]));
    await db.delete(categories).where(inArray(categories.slug, extra));
    const clear = () => db.delete(categories).where(inArray(categories.slug, slugs));
    const mine = async () => (await db.select().from(categories).where(inArray(categories.slug, slugs))).sort((a, b) => a.sort - b.sort);
    await clear();
    const others = await db.select().from(categories);
    const lastSort = Math.max(...others.map((c) => c.sort));
    check('the catalogue\'s last main category is «Γράσα», the one the new category follows', others.find((c) => c.sort === lastSort)?.slug === 'grasa', others.find((c) => c.sort === lastSort)?.slug);

    const said = await patch.run();
    const added = await mine();
    const root = added.find((c) => c.slug === SPARE_PARTS_ROOT);
    const subs = added.filter((c) => c.slug !== SPARE_PARTS_ROOT);
    check('all ten categories are added, and the outcome says so', added.length === 10 && said.startsWith('10 categories added (antallaktika, filtro-ladiou,'), said);
    check('«Ανταλλακτικά» is a main category, placed after every category that was there', root?.parentId === null && root.name === 'Ανταλλακτικά' && root.sort > lastSort, root);
    check('the nine others are its subcategories, in the order the owner listed them', subs.length === 9 && subs.every((c) => c.parentId === root?.id) && subs.map((c) => c.slug).join() === subSlugs.join(), subs.map((c) => [c.slug, c.parentId]));
    check('every one is active and has its name, icon and description', added.every((c) => c.isActive && c.name && c.icon && c.description));
    const { CATEGORY_ICONS } = await import('../src/components/category-icon');
    check('every icon is one the shop can draw', SPARE_PARTS_CATEGORIES.every((c) => c.icon in CATEGORY_ICONS), SPARE_PARTS_CATEGORIES.filter((c) => !(c.icon in CATEGORY_ICONS)).map((c) => c.icon));
    const tree = await getCategoryTree();
    const last = tree[tree.length - 1];
    check('the shop menu shows it last, after «Γράσα», with nine empty subcategories', last?.slug === SPARE_PARTS_ROOT && tree[tree.length - 2]?.slug === 'grasa' && last.children.map((c) => c.slug).join() === subSlugs.join() && last.productCount === 0, tree.map((c) => c.slug));
    check('the other categories are untouched', JSON.stringify((await db.select().from(categories)).filter((c) => !slugs.includes(c.slug))) === JSON.stringify(others));

    const afterFirst = JSON.stringify(await mine());
    const again = await patch.run();
    check('a second run adds nothing', JSON.stringify(await mine()) === afterFirst && again === '0 categories added, 10 already there and kept', again);

    // what the owner changed in Admin → Κατηγορίες stays; only a missing one is added
    await db.update(categories).set({ name: 'Μπαταρίες', isActive: false, sort: 3 }).where(eq(categories.slug, 'mpataria'));
    await db.delete(categories).where(eq(categories.slug, 'takakia'));
    const refill = await patch.run();
    const now = await mine();
    const battery = now.find((c) => c.slug === 'mpataria');
    const pads = now.find((c) => c.slug === 'takakia');
    check('a category the owner renamed, switched off and moved is kept as he left it', battery?.name === 'Μπαταρίες' && battery.isActive === false && battery.sort === 3, battery);
    check('a missing one is added under the existing «Ανταλλακτικά»', pads?.parentId === root?.id && refill === '1 categories added (takakia), 9 already there and kept', [pads, refill]);

    // the owner made «Ανταλλακτικά» himself first: his is used, the subcategories go under it
    await clear();
    const [own] = await db.insert(categories).values({ slug: SPARE_PARTS_ROOT, name: 'Ανταλλακτικά αυτοκινήτου', sort: 1 }).returning();
    const under = await patch.run();
    const ownNow = await mine();
    check('an «Ανταλλακτικά» the owner made himself is kept and gets the nine subcategories', ownNow.length === 10 && ownNow.find((c) => c.slug === SPARE_PARTS_ROOT)?.name === 'Ανταλλακτικά αυτοκινήτου' && ownNow.filter((c) => c.slug !== SPARE_PARTS_ROOT).every((c) => c.parentId === own.id) && under.startsWith('9 categories added'), under);

    // the menu has two levels: under a subcategory the new ones would show nowhere
    await clear();
    const parent = others.find((c) => c.slug === 'grasa')!;
    await db.insert(categories).values({ slug: SPARE_PARTS_ROOT, name: 'Ανταλλακτικά', parentId: parent.id, sort: 99 });
    const refused = await patch.run();
    check('if that slug is a subcategory nothing is added', (await mine()).length === 1 && refused.startsWith('nothing added'), refused);

    await clear();
    await patch.run();
    const update = PATCHES.find((p) => p.id === 'wipers-and-all')!;
    await update.run();
    const updated = await getCategoryTree();
    check('wipers appear under spare parts', updated.find((c) => c.slug === SPARE_PARTS_ROOT)?.children.some((c) => c.slug === extra[0] && c.name === 'Υαλοκαθαριστήρες') === true);
    const misc = updated.find((c) => c.slug === SPARE_PARTS_ROOT)?.children.find((c) => c.slug === 'all');
    check('miscellaneous parts appear under spare parts', misc?.name === 'Αλλα/Διάφορα');
    await db.update(categories).set({ parentId: null, name: 'All' }).where(eq(categories.slug, 'all'));
    const move = PATCHES.find((p) => p.id === 'move-miscellaneous-parts')!;
    await move.run();
    const moved = await getCategoryTree();
    const nested = moved.find((c) => c.slug === SPARE_PARTS_ROOT)?.children.find((c) => c.slug === 'all');
    check('existing All moves in place', nested?.name === 'Αλλα/Διάφορα' && nested.id === misc?.id && !moved.some((c) => c.slug === 'all'));
    check('repeat move does nothing', (await move.run()) === 'already moved');
    check('repeat update keeps both categories', (await update.run()).startsWith('0 categories added'));
    await db.delete(categories).where(inArray(categories.slug, extra));
    await clear();
    if (original.length) await db.insert(categories).values([...original].sort((a, b) => (a.parentId ?? 0) - (b.parentId ?? 0)));
    check('the categories are as they were before this test', JSON.stringify(await db.select().from(categories).orderBy(asc(categories.id))) === JSON.stringify([...others, ...original].sort((a, b) => a.id - b.id)));
  }

  console.log('scripts/patches.ts: every patch run twice leaves the same database');
  {
    const schema = await import('../src/lib/db/schema');
    const { PATCHES, runPatches } = await import('./patches');
    const mute = { log: () => undefined, warn: () => undefined };
    const recordedBefore = (await db.select().from(schema.settings).where(eq(schema.settings.key, 'dataPatches')))[0]?.value ?? [];
    // everything a patch can touch, as text; the record of applied patches itself is not part of the comparison
    const state = async () =>
      JSON.stringify([
        await db.select().from(schema.products).orderBy(asc(schema.products.id)),
        await db.select().from(schema.variants).orderBy(asc(schema.variants.id)),
        await db.select().from(schema.priceChanges).orderBy(asc(schema.priceChanges.id)),
        await db.select().from(schema.brands).orderBy(asc(schema.brands.id)),
        await db.select().from(schema.categories).orderBy(asc(schema.categories.id)),
        await db.select().from(schema.coupons).orderBy(asc(schema.coupons.id)),
        await db.select().from(schema.sales).orderBy(asc(schema.sales.id)),
        (await db.select().from(schema.settings).orderBy(asc(schema.settings.key))).filter((r) => r.key !== 'dataPatches').map((r) => [r.key, r.value]),
      ]);
    const forget = () => db.update(schema.settings).set({ value: [] }).where(eq(schema.settings.key, 'dataPatches'));
    await forget();
    const run1 = await runPatches(PATCHES, mute);
    const after1 = await state();
    await forget(); // as after a crash between the last patch and its record: all of them run again
    const run2 = await runPatches(PATCHES, mute);
    check(`all ${PATCHES.length} patches apply without failing or waiting`, run1.applied.length === PATCHES.length && run2.applied.length === PATCHES.length && run1.failed.length + run1.skipped.length + run2.failed.length + run2.skipped.length === 0, [run1, run2]);
    check('…and the second run changes nothing: products, sizes, prices and their history, brands, categories, coupons, sales and settings are identical', (await state()) === after1);
    await db.update(schema.settings).set({ value: recordedBefore }).where(eq(schema.settings.key, 'dataPatches'));
  }

  console.log('scripts/skroutz-prices.ts --force');
  {
    const { applySkroutzPrices, loadSkroutzPrices } = await import('./skroutz-prices');
    const { variants } = await import('../src/lib/db/schema');
    const file = loadSkroutzPrices();
    const rows = new Map((await db.select().from(variants)).map((v) => [v.sku, v]));
    const exact = [...file.values()].find((m) => m.confidence === 'exact' && rows.has(m.sku));
    const probable = [...file.values()].find((m) => m.confidence === 'probable' && rows.has(m.sku));
    check('the local data holds an exact and a probable Skroutz match to test with', Boolean(exact && probable), [exact?.sku, probable?.sku]);
    if (exact && probable) {
      const originals = [exact, probable].map((m) => rows.get(m.sku)!);
      const owner = (m: { sku: string; priceCents: number }) => m.priceCents + 137; // a price the owner typed and confirmed, unlike Skroutz's
      for (const m of [exact, probable]) await db.update(variants).set({ priceCents: owner(m), priceVerified: true }).where(eq(variants.sku, m.sku));
      const now = async (sku: string) => (await db.select().from(variants).where(eq(variants.sku, sku)))[0];
      await applySkroutzPrices({ verbose: false });
      check('without --force a confirmed price is left alone (exact and probable)', (await now(exact.sku)).priceCents === owner(exact) && (await now(probable.sku)).priceCents === owner(probable));
      const summary = await applySkroutzPrices({ force: true, verbose: false });
      const p = await now(probable.sku);
      check('--force does not replace a confirmed price with a PROBABLE match', p.priceCents === owner(probable), p.priceCents);
      check('…and the owner\'s confirmation stays', p.priceVerified === true);
      const e = await now(exact.sku);
      check('--force does replace it with an EXACT match, which stays confirmed', e.priceCents === exact.priceCents && e.priceVerified === true, [e.priceCents, e.priceVerified]);
      check('…and the summary counts the kept one', /\d+ kept/.test(summary) && !summary.startsWith('0 prices changed'), summary);
      for (const o of originals) await db.update(variants).set({ priceCents: o.priceCents, priceVerified: o.priceVerified }).where(eq(variants.sku, o.sku));
    }
  }

  console.log('Piece products (filters)');
  {
    const { saveProduct } = await import('../src/app/admin/actions');
    const { getProductBySlug } = await import('../src/lib/catalog');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { VariantsEditor } = await import('../src/components/admin/variants-editor');
    const runProduct = async (fd: FormData) => saveProduct(null, fd).catch((err: unknown) => (String((err as { digest?: string })?.digest ?? err).startsWith('NEXT_REDIRECT') ? { ok: true as const, message: 'redirect' } : Promise.reject(err)));
    const hint = 'Συμπληρώστε το βάρος, αλλιώς τα μεταφορικά υπολογίζονται λάθος.';
    const sizeRow = (weightGrams: number) => ({ label: 'Τεμάχιο', sku: '', price: '12,90', compareAt: '', stock: 0, trackStock: false, availability: 'in_stock' as const, weightGrams, barcode: '', mpn: 'W 712/75', imageUrl: '', isActive: true, priceVerified: false });
    const editorHtml = (weightGrams: number) => renderToStaticMarkup(createElement(VariantsEditor, { initial: [sizeRow(weightGrams)], images: [] }));
    check('the size editor warns in amber when a size has no weight', editorHtml(0).includes(hint) && editorHtml(0).includes('text-amber-700'));
    check('…and says nothing once a weight is entered', !editorHtml(300).includes(hint));

    // a filter: sold per piece, no liters, no viscosity, a manufacturer number, 0,3 kg
    const filterName = 'Φίλτρο λαδιού ελέγχου';
    const saved = await runProduct(form({ name: filterName, isActive: 'on', variants: JSON.stringify([sizeRow(300)]), removedVariantIds: '[]' }));
    const [filter] = await db.select().from(products).where(eq(products.name, filterName));
    check('a product with only a «Τεμάχιο» size, no viscosity and no liters saves', saved?.ok === true && !!filter && filter.viscosity === null, saved);
    const [piece] = filter ? await db.select().from(variants).where(eq(variants.productId, filter.id)) : [];
    check('…the size keeps its manufacturer number and weight, has no liters, and its price stays unconfirmed', piece?.mpn === 'W 712/75' && piece.weightGrams === 300 && piece.volumeMl === null && piece.priceVerified === false, piece);
    const onPage = filter ? await getProductBySlug(filter.slug) : null;
    check('the product page data carries the manufacturer number', !!onPage && onPage.variants.some((v) => v.mpn === 'W 712/75'), onPage?.variants);
    check('search finds it by «W 712/75» and by «W71275»', !!filter && (await found('W 712/75', filter.slug)) && (await found('W71275', filter.slug)));
    if (filter) await db.delete(products).where(eq(products.id, filter.id));
    check('the test product is gone again', (await db.select().from(products).where(eq(products.name, filterName))).length === 0);
  }

  console.log('Cleanup');
  for (const code of fixCodes) await db.delete(coupons).where(eq(coupons.code, code));
  for (const name of fixSaleNames) await db.delete(sales).where(eq(sales.name, name));
  for (const id of createdOrderIds) await db.delete(orders).where(eq(orders.id, id));
  await db.delete(unmatchedPayments).where(eq(unmatchedPayments.id, um.id));
  check('the rows of this section are gone', (await db.select().from(orders).where(eq(orders.id, createdOrderIds[0]))).length === 0);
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
