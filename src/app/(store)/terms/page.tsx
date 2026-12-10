import type { Metadata } from 'next';
import Link from 'next/link';
import { LegalShell } from '@/components/store/legal-shell';
import { ordersOpen } from '@/lib/commerce-flag';
import { fullAddress } from '@/lib/settings';
import { getSettings } from '@/lib/settings.server';
import { hasRealOrders } from '@/lib/withdrawals';

export const metadata: Metadata = {
  title: 'Όροι χρήσης',
  description: 'Οι όροι χρήσης του ιστοτόπου oilcenter.gr: ποιοι είμαστε, προϊόντα και τιμές, ευθύνη και επίλυση διαφορών.',
  alternates: { canonical: '/terms' },
};

export default async function TermsPage() {
  const { shop, storefront } = await getSettings();
  // Catalogue mode (lib/catalogue-mode.ts): while the shop takes no online orders, the clauses about ordering, paying,
  // shipping and returning are left out rather than describing a service that is not offered; the remaining clauses are
  // the same text, and the numbering follows. The first paragraph names the two policy pages that will apply (public
  // since 07.12.2026, see OrdersNotOpenNotice in legal-shell.tsx), so the terms lead to the delivery and returns policy
  // in both modes.
  // ordering closed after real orders were placed: the ordering clauses still govern those purchases (and the withdrawal function)
  const pastSales = !ordersOpen(storefront) && (await hasRealOrders());
  const selling = ordersOpen(storefront) || pastSales;
  const no = selling ? { liability: 6, ip: 7, data: 8, law: 9 } : { liability: 4, ip: 5, data: 6, law: 7 };
  return (
    <LegalShell href="/terms" title="Όροι χρήσης" updated="Δεκέμβριος 2026">
      {pastSales && (
        <p>
          <strong>Οι online παραγγελίες είναι προσωρινά κλειστές.</strong> Οι παρόντες όροι ισχύουν για τις αγορές που έχουν ήδη γίνει μέσω του ιστοτόπου. Για νέες αγορές επισκεφθείτε το κατάστημα ή καλέστε στο <span className="tabular">{shop.phone}</span>.
        </p>
      )}
      {!selling && (
        <p>
          <strong>Ο ιστότοπος λειτουργεί ως κατάλογος.</strong> Παρουσιάζει τα προϊόντα και τις τιμές του καταστήματος· οι αγορές γίνονται στο κατάστημα ή τηλεφωνικά στο <span className="tabular">{shop.phone}</span>. Οι online παραγγελίες δεν έχουν ανοίξει ακόμη· όταν ανοίξουν, θα ισχύουν όσα αναφέρονται στις σελίδες <Link href="/shipping-payments">Αποστολές & πληρωμές</Link> και <Link href="/returns">Επιστροφές & υπαναχώρηση</Link>.
        </p>
      )}

      <h2>1. Ποιοι είμαστε</h2>
      <p>
        {selling ? 'Το ηλεκτρονικό κατάστημα' : 'Ο ιστότοπος'} oilcenter.gr ανήκει στην ατομική επιχείρηση <strong>{shop.legalName}</strong> — εμπορία λιπαντικών αυτοκινήτων, με έδρα {fullAddress(shop)}
        {shop.vatNumber && <>, ΑΦΜ {shop.vatNumber}</>}{shop.taxOffice && <>, ΔΟΥ {shop.taxOffice}</>}{shop.gemi && <>, Αρ. ΓΕΜΗ {shop.gemi}</>}. Τηλέφωνο <span className="tabular">{shop.phone}</span>{shop.email && <>, e-mail <a href={`mailto:${shop.email}`}>{shop.email}</a></>}.
      </p>

      <h2>2. Προϊόντα και τιμές</h2>
      {selling ? (
        <>
          <p>Οι τιμές αναγράφονται σε ευρώ και περιλαμβάνουν ΦΠΑ. Τα μεταφορικά και η τυχόν επιβάρυνση αντικαταβολής εμφανίζονται ξεχωριστά πριν από την ολοκλήρωση της παραγγελίας. Διατηρούμε το δικαίωμα να αλλάζουμε τιμές χωρίς προειδοποίηση· για κάθε παραγγελία ισχύει η τιμή που εμφανιζόταν τη στιγμή της καταχώρησής της.</p>
          <p>Καταβάλλουμε κάθε προσπάθεια ώστε οι περιγραφές, οι φωτογραφίες και οι τεχνικές προδιαγραφές να είναι ακριβείς. Σε περίπτωση προφανούς σφάλματος τιμής ή περιγραφής θα επικοινωνήσουμε μαζί σας πριν εκτελέσουμε την παραγγελία και θα έχετε τη δυνατότητα να την ακυρώσετε.</p>
        </>
      ) : (
        <>
          <p>Οι τιμές αναγράφονται σε ευρώ και περιλαμβάνουν ΦΠΑ. Διατηρούμε το δικαίωμα να αλλάζουμε τιμές χωρίς προειδοποίηση.</p>
          <p>Καταβάλλουμε κάθε προσπάθεια ώστε οι περιγραφές, οι φωτογραφίες και οι τεχνικές προδιαγραφές να είναι ακριβείς.</p>
        </>
      )}

      <h2>3. Επιλογή του κατάλληλου προϊόντος</h2>
      <p>Οι προδιαγραφές και οι εγκρίσεις κατασκευαστών αναφέρονται όπως δηλώνονται από τον παραγωγό κάθε προϊόντος. Η επιλογή λιπαντικού ή υγρού που ταιριάζει στο συγκεκριμένο όχημα γίνεται <strong>με βάση το βιβλίο συντήρησης του κατασκευαστή</strong> και αποτελεί ευθύνη του αγοραστή. Είμαστε στη διάθεσή σας τηλεφωνικά για να σας βοηθήσουμε πριν από την αγορά.</p>

      {selling && (
        <>
          <h2>4. Παραγγελία και σύναψη της σύμβασης</h2>
          <p>Μετά την καταχώρηση της παραγγελίας λαμβάνετε αυτόματο e-mail που επιβεβαιώνει τη λήψη της. Η σύμβαση πώλησης συνάπτεται όταν επιβεβαιώσουμε τη διαθεσιμότητα και προχωρήσουμε στην αποστολή ή στην ετοιμασία της παραγγελίας για παραλαβή. Αν κάποιο προϊόν δεν είναι διαθέσιμο, σας ενημερώνουμε άμεσα και, εφόσον έχετε ήδη πληρώσει, σας επιστρέφουμε το αντίστοιχο ποσό.</p>

          <h2>5. Πληρωμή, αποστολή, επιστροφές</h2>
          <p>Ισχύουν όσα αναφέρονται στις σελίδες <Link href="/shipping-payments">Αποστολές & πληρωμές</Link> και <Link href="/returns">Επιστροφές & υπαναχώρηση</Link>, οι οποίες αποτελούν αναπόσπαστο μέρος των παρόντων όρων.</p>
          <p>Το δικαίωμα υπαναχώρησης το ασκείτε και online, από τη σελίδα <Link href="/withdraw">Υπαναχώρηση από τη σύμβαση</Link>, χωρίς λογαριασμό: λαμβάνετε αμέσως απόδειξη με e-mail.</p>
        </>
      )}

      <h2>{no.liability}. Ευθύνη</h2>
      <p>Για τα προϊόντα που πωλούμε ισχύει η νόμιμη εγγύηση του πωλητή. Δεν ευθυνόμαστε για ζημίες που οφείλονται σε χρήση προϊόντος ακατάλληλου για το συγκεκριμένο όχημα, σε χρήση αντίθετη με τις οδηγίες του παραγωγού ή σε λανθασμένη εφαρμογή.</p>

      <h2>{no.ip}. Πνευματική ιδιοκτησία</h2>
      <p>Τα εμπορικά σήματα και οι ονομασίες των προϊόντων ανήκουν στους αντίστοιχους δικαιούχους και χρησιμοποιούνται αποκλειστικά για την ταυτοποίηση των προϊόντων που διαθέτουμε. Το υπόλοιπο περιεχόμενο του ιστοτόπου δεν επιτρέπεται να αναπαραχθεί χωρίς την άδειά μας.</p>

      <h2>{no.data}. Προσωπικά δεδομένα</h2>
      <p>Η επεξεργασία των προσωπικών σας δεδομένων περιγράφεται στην <Link href="/privacy">Πολιτική απορρήτου</Link>.</p>

      <h2>{no.law}. Εφαρμοστέο δίκαιο και επίλυση διαφορών</h2>
      <p>Οι παρόντες όροι διέπονται από το ελληνικό δίκαιο. Ως καταναλωτής μπορείτε να απευθυνθείτε για εξωδικαστική επίλυση διαφοράς στον <a href="https://www.synigoroskatanaloti.gr" target="_blank" rel="noopener noreferrer">Συνήγορο του Καταναλωτή</a>.</p>
    </LegalShell>
  );
}
