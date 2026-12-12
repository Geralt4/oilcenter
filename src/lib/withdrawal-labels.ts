/*
 * The wording of the withdrawal function, in ONE place (Art. 3za Law 2251/1994, added by Law 5317/2026 Art. 69; Art. 11a of
 * Directive 2011/83/EU). The law asks for a button «withdraw from the contract here» (or an equally clear wording) and a
 * separate confirmation button. These texts are a good-faith proposal: the lawyer confirms them against the published Greek
 * text before online ordering opens (see the review list in the README).
 *
 * No imports: the storefront, the e-mails and the admin all read these.
 */

/** the first step's button, and the link text everywhere else (footer, e-mails, /returns) */
export const WITHDRAW_BUTTON_LABEL = 'Υπαναχώρηση από τη σύμβαση εδώ';
/** the second step's only button */
export const CONFIRM_BUTTON_LABEL = 'Επιβεβαίωση υπαναχώρησης';
/** shorter link text where «εδώ» reads oddly (footer, menus) */
export const WITHDRAW_LINK_LABEL = 'Υπαναχώρηση από τη σύμβαση';
/** the public page */
export const WITHDRAW_PATH = '/withdraw';
/** the withdrawal period, in calendar days from receipt */
export const WITHDRAWAL_WINDOW_DAYS = 14;
