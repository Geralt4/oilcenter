import Image from 'next/image';
import Link from 'next/link';
import { asc } from 'drizzle-orm';
import { ExternalLink, Star, Trash2, TriangleAlert } from 'lucide-react';
import { deleteProduct, imageAction, saveProduct } from '@/app/admin/actions';
import { AdminForm, ConfirmActionForm, ConfirmButton } from '@/components/admin/admin-form';
import { UploadField } from '@/components/admin/upload-field';
import { Card, Check, Field, PageHeader } from '@/components/admin/ui';
import { VariantsEditor, type VariantRow } from '@/components/admin/variants-editor';
import { BASE_TYPE_LABELS } from '@/lib/catalog';
import { db } from '@/lib/db';
import { brands, categories, type Product, type ProductImage, type Variant } from '@/lib/db/schema';
import { GHS_PICTOGRAMS, GHS_PICTOGRAM_CODES, SIGNAL_WORDS, unknownCodes } from '@/lib/ghs';
import { PRODUCT_HAS_HISTORY } from '@/lib/product-history';
import { centsToInput } from '@/lib/utils';

type Props = { product?: Product & { images: ProductImage[]; variants: Variant[] }; created?: boolean; saved?: boolean; hasHistory?: boolean };

export async function ProductEditor({ product, created, saved, hasHistory = false }: Props) {
  const [brandRows, categoryRows] = await Promise.all([db.select().from(brands).orderBy(asc(brands.name)), db.select().from(categories).orderBy(asc(categories.sort))]);
  const parents = new Map(categoryRows.map((c) => [c.id, c.name]));
  const hazard = product?.hazard ?? null;
  const missingWording = hazard ? unknownCodes(hazard) : [];

  const rows: VariantRow[] = (product?.variants ?? []).map((v) => ({
    id: v.id, label: v.label, sku: v.sku, price: centsToInput(v.priceCents), compareAt: centsToInput(v.compareAtCents), stock: v.stock, loadedStock: v.stock, trackStock: v.trackStock, availability: v.availability,
    weightGrams: v.weightGrams, barcode: v.barcode ?? '', mpn: v.mpn ?? '', imageUrl: v.imageUrl ?? '', isActive: v.isActive, priceVerified: v.priceVerified,
  }));
  // several sizes and several photos, yet no size has a photo of its own: every size would show the main one
  const imageUrls = new Set((product?.images ?? []).map((i) => i.url));
  const needsSizePhotos = !!product && rows.length >= 2 && product.images.length >= 2 && !rows.some((r) => imageUrls.has(r.imageUrl));

  return (
    <>
      <PageHeader title={product ? product.name : 'Νέο προϊόν'} description={product ? `/product/${product.slug}` : 'Συμπληρώστε τα στοιχεία και τουλάχιστον μία συσκευασία.'}>
        {product && <Link href={`/product/${product.slug}`} target="_blank" className="flex h-10 items-center gap-2 rounded-xl border border-ink-200 bg-white px-3.5 text-sm font-semibold text-ink-900 hover:bg-ink-50"><ExternalLink className="h-4 w-4" />Προβολή</Link>}
      </PageHeader>

      {created && <p role="status" className="mb-5 rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">Το προϊόν δημιουργήθηκε.</p>}
      {saved && !created && <p role="status" className="mb-5 rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">Το προϊόν αποθηκεύτηκε.</p>}
      {product?.internalNotes && (
        <div className="mb-5 flex gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
          <div><strong>Προς έλεγχο:</strong><p className="mt-1 whitespace-pre-line">{product.internalNotes}</p><p className="mt-2 text-amber-800">Διορθώστε ό,τι χρειάζεται και σβήστε τη σημείωση (κάτω, «Εσωτερικές σημειώσεις») για να φύγει από τη λίστα ελέγχου.</p></div>
        </div>
      )}

      {product && product.images.length > 0 && (
        <Card title="Φωτογραφίες" description="Η πρώτη είναι η κύρια. Νέες φωτογραφίες προσθέτετε από τη φόρμα παρακάτω." className="mb-6">
          <ul className="flex flex-wrap gap-3">
            {product.images.map((img, i) => (
              <li key={img.id} className="w-28">
                <span className="relative block aspect-square overflow-hidden rounded-xl border border-line bg-white"><Image src={img.url} alt="" fill sizes="112px" className="object-contain p-1.5" />{i === 0 && <span className="absolute top-1 left-1 rounded bg-oil-500 px-1.5 py-0.5 text-[0.625rem] font-bold text-ink-950">ΚΥΡΙΑ</span>}</span>
                <form action={imageAction} className="mt-1.5 flex justify-between gap-1">
                  <input type="hidden" name="imageId" value={img.id} />
                  <button type="submit" name="op" value="primary" disabled={i === 0} title="Ορισμός ως κύρια" className="flex h-8 flex-1 cursor-pointer items-center justify-center rounded-lg text-ink-500 hover:bg-ink-100 disabled:cursor-default disabled:opacity-30"><Star className="h-4 w-4" /></button>
                  <ConfirmButton message="Διαγραφή αυτής της φωτογραφίας; Δεν αναιρείται." name="op" value="delete" title="Διαγραφή φωτογραφίας" className="flex h-8 flex-1 cursor-pointer items-center justify-center rounded-lg text-ink-500 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-4 w-4" /></ConfirmButton>
                </form>
                <p className="text-center text-xs text-ink-500">Φωτό {i + 1}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <AdminForm action={saveProduct} submitLabel={product ? 'Αποθήκευση προϊόντος' : 'Δημιουργία προϊόντος'} stickyBar className="space-y-6">
        {product && <input type="hidden" name="id" value={product.id} />}

        <Card title="Βασικά στοιχεία">
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Ονομασία (χωρίς τη μάρκα)" className="md:col-span-2"><input name="name" required defaultValue={product?.name} placeholder="EDGE 5W-30 LL" className="field" /></Field>
            <Field label="Μάρκα"><select name="brandId" defaultValue={product?.brandId ?? ''} className="field cursor-pointer"><option value="">—</option>{brandRows.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
            <Field label="Κατηγορία"><select name="categoryId" defaultValue={product?.categoryId ?? ''} className="field cursor-pointer"><option value="">—</option>{categoryRows.map((c) => <option key={c.id} value={c.id}>{c.parentId ? `${parents.get(c.parentId)} › ` : ''}{c.name}</option>)}</select></Field>
            <Field label="Ιξώδες (SAE)" hint="π.χ. 5W-30. Είναι το βασικό φίλτρο αναζήτησης."><input name="viscosity" defaultValue={product?.viscosity ?? ''} placeholder="5W-30" className="field tabular" /></Field>
            <Field label="Τύπος λιπαντικού"><select name="baseType" defaultValue={product?.baseType ?? ''} className="field cursor-pointer"><option value="">—</option>{Object.entries(BASE_TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Σύντομη περιγραφή" className="md:col-span-2"><input name="shortDescription" defaultValue={product?.shortDescription ?? ''} className="field" /></Field>
            <Field label="Περιγραφή" hint="Αφήστε κενή γραμμή ανάμεσα στις παραγράφους." className="md:col-span-2"><textarea name="description" rows={6} defaultValue={product?.description ?? ''} className="field resize-y" /></Field>
            <Field label="Προδιαγραφές & εγκρίσεις" hint="Μία ανά γραμμή, ΑΚΡΙΒΩΣ όπως αναγράφονται στη συσκευασία (π.χ. ACEA C3, VW 504 00 / 507 00). Λάθος έγκριση = λάθος λάδι στον κινητήρα του πελάτη." className="md:col-span-2"><textarea name="specs" rows={5} defaultValue={(product?.specs ?? []).join('\n')} className="field tabular resize-y" /></Field>
          </div>
        </Card>

        <Card title="Συσκευασίες, τιμές & απόθεμα" description="Κάθε συσκευασία (1L, 4L, 20L…) έχει δική της τιμή, βάρος αποστολής και απόθεμα.">
          {needsSizePhotos && <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900">Το προϊόν έχει περισσότερες από μία συσκευασίες και φωτογραφίες, αλλά καμία συσκευασία δεν έχει τη δική της. Πατήστε στη στήλη «Φωτογραφία» αυτήν που ταιριάζει σε κάθε μέγεθος και αποθηκεύστε.</p>}
          {/* Remounts after every save (and when stock moved), so the rows start again from what is stored now: new sizes get
              their ids (sent back without one, a size would be deleted and created again), and a second save does not apply
              the same stock change twice (the save works on the change since the page loaded). */}
          <VariantsEditor key={`${product?.updatedAt?.getTime() ?? 0}|${rows.map((r) => `${r.id ?? 'new'}:${r.stock}`).join('-')}`} initial={rows} images={(product?.images ?? []).map((i) => i.url)} />
        </Card>

        <Card title="Προσθήκη φωτογραφιών" description="Τραβήξτε το προϊόν σε ανοιχτόχρωμο φόντο. Το σύστημα καθαρίζει το φόντο, κεντράρει και φέρνει όλες τις φωτογραφίες στο ίδιο μέγεθος.">
          <UploadField name="images" kind="photo" accept="image/jpeg,image/png,image/webp" multiple maxFiles={12} maxTotalMb={20} what="φωτογραφίες" className="block w-full cursor-pointer text-sm text-ink-700 file:mr-4 file:h-10 file:cursor-pointer file:rounded-xl file:border-0 file:bg-ink-900 file:px-4 file:text-sm file:font-semibold file:text-white hover:file:bg-ink-700" />
          <p className="mt-2 text-xs text-ink-500">Έως 12 φωτογραφίες και 20 MB συνολικά σε κάθε αποθήκευση· αν έχετε περισσότερες, ανεβάστε τες σε δύο δόσεις. Αν το προϊόν έχει πολλές συσκευασίες, μετά την αποθήκευση διαλέξτε παραπάνω ποια φωτογραφία δείχνει καθεμία.</p>
        </Card>

        <Card
          title="Σήμανση κινδύνου & δελτίο δεδομένων ασφαλείας (SDS)"
          description="Για χημικά, αντιψυκτικά, υγρά φρένων, πρόσθετα, σπρέι και δίχρονα: ό,τι γράφει η ετικέτα της συσκευασίας για τους κινδύνους πρέπει να το βλέπει ο πελάτης πριν αγοράσει. Αντιγράψτε το από τη συσκευασία που έχετε στο ράφι ή από το δελτίο δεδομένων ασφαλείας του κατασκευαστή (ενότητα 2.2). Τα περισσότερα λάδια κινητήρα δεν έχουν τέτοια σήμανση."
        >
          <div id="hazard" className="space-y-5">
            {hazard && !hazard.confirmed && <p className="rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">Τα στοιχεία έχουν καταχωρηθεί αλλά <strong>δεν εμφανίζονται στο κατάστημα</strong>: περιμένουν να τα ελέγξετε με τη συσκευασία και να σημειώσετε το κουτάκι στο τέλος.</p>}
            {missingWording.length > 0 && <p className="rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">Οι κωδικοί <strong className="tabular">{missingWording.join(', ')}</strong> δεν συμπληρώνονται αυτόματα — είτε δεν υπάρχουν στον κανονισμό, είτε η φράση τους έχει κενό που το συμπληρώνει η ετικέτα (π.χ. ποιο όργανο βλάπτεται, ποια ουσία περιέχει, πού απορρίπτεται). Γράψτε δίπλα στον κωδικό τη φράση όπως είναι στην ετικέτα, αλλιώς ο πελάτης θα βλέπει μόνο τον κωδικό.</p>}

            <Check name="hazardNone" label="Η συσκευασία δεν φέρει σήμανση κινδύνου" defaultChecked={hazard?.none ?? false} hint="Κανένα εικονόγραμμα σε κόκκινο ρόμβο, καμία λέξη «Κίνδυνος» ή «Προσοχή». Αν το σημειώσετε, τα παρακάτω πεδία αγνοούνται." />

            <fieldset>
              <legend className="label">Εικονογράμματα (οι κόκκινοι ρόμβοι της ετικέτας)</legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {GHS_PICTOGRAM_CODES.map((code) => (
                  <label key={code} className="flex cursor-pointer items-center gap-3 rounded-xl border border-line bg-white p-2.5 hover:border-ink-300">
                    <input type="checkbox" name="hazardPictograms" value={code} defaultChecked={hazard?.pictograms?.includes(code) ?? false} className="h-[1.125rem] w-[1.125rem] shrink-0 cursor-pointer accent-ink-900" />
                    {/* eslint-disable-next-line @next/next/no-img-element -- fixed-size static symbol, nothing for the image optimiser to do */}
                    <img src={`/ghs/${code}.svg`} alt="" width={40} height={40} className="h-10 w-10 shrink-0" />
                    <span className="min-w-0 text-sm"><span className="block font-semibold text-ink-900">{GHS_PICTOGRAMS[code].meaning}</span><span className="tabular text-xs text-ink-500">{code} · {GHS_PICTOGRAMS[code].symbol}</span></span>
                  </label>
                ))}
              </div>
            </fieldset>

            <Field label="Προειδοποιητική λέξη" className="max-w-xs">
              <select name="hazardSignal" defaultValue={hazard?.signalWord ?? ''} className="field cursor-pointer"><option value="">—</option>{Object.entries(SIGNAL_WORDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </Field>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Δηλώσεις επικινδυνότητας (H, EUH)" hint="Μία ανά γραμμή. Αρκεί ο κωδικός (π.χ. H302): το site γράφει μόνο του την επίσημη ελληνική φράση του κανονισμού. Αν η ετικέτα λέει κάτι πιο συγκεκριμένο, γράψτε το δίπλα στον κωδικό ΑΚΡΙΒΩΣ όπως είναι: «H373 Μπορεί να προκαλέσει βλάβες στα νεφρά…»"><textarea name="hazardStatements" rows={6} defaultValue={(hazard?.statements ?? []).join('\n')} className="field resize-y" /></Field>
              <Field label="Δηλώσεις προφύλαξης (P)" hint="Μία ανά γραμμή. Αρκεί ο κωδικός (π.χ. P102 ή P301+P312)· όπου η ετικέτα συμπληρώνει κάτι (P501 «Διάθεση … σε …»), γράψτε τη φράση της."><textarea name="hazardPrecautions" rows={6} defaultValue={(hazard?.precautions ?? []).join('\n')} className="field resize-y" /></Field>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Δελτίο δεδομένων ασφαλείας (SDS): σύνδεσμος" hint={hazard?.sdsUrl?.startsWith('/media/') ? 'Ανεβασμένο αρχείο. Σβήστε το πεδίο για να αφαιρεθεί.' : 'Η σελίδα ή το PDF του κατασκευαστή (https://…). Ή ανεβάστε το PDF δίπλα.'}>{/* keyed by the stored value: after a PDF upload the server replaces the link, and a box still showing the old one would send it back with the next save — undoing the upload */}
                <input key={hazard?.sdsUrl ?? ''} name="sdsUrl" inputMode="url" autoCapitalize="none" spellCheck={false} defaultValue={hazard?.sdsUrl ?? ''} placeholder="https://…" className="field" /></Field>
              <Field label="…ή ανεβάστε το PDF" hint="Το PDF που σας δίνει ο κατασκευαστής ή ο αντιπρόσωπος, έως 10 MB. Αντικαθιστά τον σύνδεσμο.">
                <UploadField name="sds" kind="sds" accept="application/pdf,.pdf" maxTotalMb={10} what="αρχεία" className="block w-full cursor-pointer text-sm text-ink-700 file:mr-4 file:h-10 file:cursor-pointer file:rounded-xl file:border-0 file:bg-ink-900 file:px-4 file:text-sm file:font-semibold file:text-white hover:file:bg-ink-700" />
              </Field>
            </div>
            {hazard?.sdsUrl && <p className="text-sm"><a href={hazard.sdsUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-petrol-500 underline underline-offset-2">Άνοιγμα του τρέχοντος δελτίου</a></p>}

            <Check name="hazardConfirmed" label="Το έλεγξα με τη συσκευασία — να εμφανίζεται στο κατάστημα" defaultChecked={hazard?.confirmed ?? false} hint="Μέχρι να το σημειώσετε, τίποτα από τα παραπάνω δεν φαίνεται στους πελάτες." />
          </div>
        </Card>

        <Card title="Προβολή & SEO">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3 md:col-span-2">
              <Check name="isActive" label="Ενεργό (εμφανίζεται στο κατάστημα)" defaultChecked={product?.isActive ?? true} />
              <Check name="isFeatured" label="Προτεινόμενο (αρχική σελίδα, πρώτο στις λίστες)" defaultChecked={product?.isFeatured ?? false} />
            </div>
            <Field label="Διεύθυνση σελίδας (slug)" hint={product ? 'Κενό = μένει όπως είναι. Μην το αλλάζετε σε προϊόν που ήδη φαίνεται στο Google.' : 'Αφήστε το κενό για αυτόματη δημιουργία από την ονομασία.'}><input key={product?.slug ?? ''} name="slug" defaultValue={product?.slug ?? ''} placeholder={product?.slug} className="field tabular" /></Field>
            <Field label="Επιπλέον λέξεις αναζήτησης" hint="Συνώνυμα με τα οποία το ψάχνουν οι πελάτες."><input name="keywords" defaultValue={product?.keywords ?? ''} maxLength={400} placeholder="π.χ. λαδι vw golf tdi" className="field" /></Field>
            <Field label="Τίτλος για Google (προαιρετικό)" hint="Χωρίς το όνομα του καταστήματος: το «| Oil Center» μπαίνει μόνο του στο τέλος."><input name="metaTitle" defaultValue={product?.metaTitle ?? ''} className="field" /></Field>
            <Field label="Περιγραφή για Google (προαιρετικό)" hint="Χρησιμοποιείται μόνο όσο οι παραγγελίες είναι ανοιχτές. Με κλειστές παραγγελίες η σελίδα γράφει τη δική της περιγραφή, χωρίς «Αγοράστε» και «αποστολή»."><input name="metaDescription" defaultValue={product?.metaDescription ?? ''} className="field" /></Field>
            <Field label="Εσωτερικές σημειώσεις" hint="Δεν εμφανίζονται στους πελάτες. Όσο υπάρχει κείμενο εδώ, το προϊόν μένει στη λίστα «προς έλεγχο»." className="md:col-span-2"><textarea name="internalNotes" rows={3} defaultValue={product?.internalNotes ?? ''} className="field resize-y" /></Field>
          </div>
        </Card>
      </AdminForm>

      {product && (
        <div className="mt-10 border-t border-line pt-6">
          <ConfirmActionForm
            action={deleteProduct}
            hidden={{ id: String(product.id) }}
            disabled={hasHistory}
            confirm={`Οριστική διαγραφή του «${product.name}»; Δεν αναιρείται.`}
            buttonClassName="flex h-10 cursor-pointer items-center gap-2 rounded-xl px-3.5 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:text-ink-400 disabled:hover:bg-transparent"
          >
            <Trash2 className="h-4 w-4" />Διαγραφή προϊόντος
          </ConfirmActionForm>
          <p className="mt-1 px-3.5 text-xs text-ink-500">{hasHistory ? PRODUCT_HAS_HISTORY : 'Αν απλώς δεν το έχετε προσωρινά, προτιμήστε να το κάνετε ανενεργό.'}</p>
        </div>
      )}
    </>
  );
}
