/*
 * «Ανταλλακτικά» and its subcategories, added on 07.12.2026 at the owner's request. They start EMPTY: the owner adds
 * the products one by one in the admin. Names are the owner's own wording; he can change them in Admin → Κατηγορίες.
 *
 * Data only (no database import), because two places read it: scripts/build-catalog.ts, so that a freshly seeded
 * database has them, and the data patch in scripts/patches.ts, which adds them to the hosted database.
 */
export const SPARE_PARTS_ROOT = 'antallaktika';

export const SPARE_PARTS_CATEGORIES: Array<{ slug: string; parent?: string; name: string; icon: string; description: string }> = [
  { slug: SPARE_PARTS_ROOT, name: 'Ανταλλακτικά', icon: 'parts', description: 'Ανταλλακτικά συντήρησης για το όχημά σας: φίλτρα, μπουζί, μπαταρίες, αμορτισέρ, τακάκια και συμπλέκτες.' },
  { slug: 'filtro-ladiou', parent: SPARE_PARTS_ROOT, name: 'Φίλτρο Λαδιού', icon: 'filter', description: 'Φίλτρα λαδιού κινητήρα, για αλλαγή μαζί με το λάδι σε κάθε σέρβις.' },
  { slug: 'filtro-kafsimou', parent: SPARE_PARTS_ROOT, name: 'Φίλτρο Καυσίμου', icon: 'fuel', description: 'Φίλτρα καυσίμου βενζίνης και πετρελαίου.' },
  { slug: 'filtro-aera', parent: SPARE_PARTS_ROOT, name: 'Φίλτρο Αέρα', icon: 'air', description: 'Φίλτρα αέρα κινητήρα.' },
  { slug: 'filtro-kampinas', parent: SPARE_PARTS_ROOT, name: 'Φίλτρο Καμπίνας', icon: 'cabin', description: 'Φίλτρα καμπίνας, για καθαρό αέρα στο εσωτερικό του οχήματος.' },
  { slug: 'mpouzi', parent: SPARE_PARTS_ROOT, name: 'Μπουζί', icon: 'spark', description: 'Μπουζί (σπινθηριστές) για βενζινοκινητήρες.' },
  { slug: 'mpataria', parent: SPARE_PARTS_ROOT, name: 'Μπαταρία', icon: 'battery', description: 'Μπαταρίες εκκίνησης οχημάτων.' },
  { slug: 'amortiser', parent: SPARE_PARTS_ROOT, name: 'Αμορτισέρ', icon: 'suspension', description: 'Αμορτισέρ ανάρτησης.' },
  { slug: 'takakia', parent: SPARE_PARTS_ROOT, name: 'Τακάκια', icon: 'pads', description: 'Τακάκια φρένων.' },
  { slug: 'symplektis', parent: SPARE_PARTS_ROOT, name: 'Συμπλέκτης', icon: 'clutch', description: 'Σετ και εξαρτήματα συμπλέκτη.' },
];

// Separate batch for shops that already applied the original spare parts patch.
export const WIPERS_AND_ALL: typeof SPARE_PARTS_CATEGORIES = [
  { slug: 'yalokatharistires', parent: SPARE_PARTS_ROOT, name: 'Υαλοκαθαριστήρες', icon: 'car', description: 'Υαλοκαθαριστήρες για το παρμπρίζ και το πίσω τζάμι.' },
  { slug: 'all', parent: SPARE_PARTS_ROOT, name: 'Αλλα/Διάφορα', icon: 'grease', description: 'Διάφορα προϊόντα που δεν ανήκουν στις υπόλοιπες κατηγορίες.' },
];
