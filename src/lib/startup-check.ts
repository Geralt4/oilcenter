/*
 * Production startup checks. Run once, when the server process boots (src/instrumentation.ts), so a
 * misconfigured deployment fails loudly and immediately instead of silently weakening protection and
 * being discovered by the first broken e-mail link or unaccepted cookie.
 *
 * Fails the boot when a required setting is missing; never reads secret VALUES, only their shape.
 * Things that are only worth a warning (the boot continues) come from checkProductionWarnings().
 */
import { isIPv4 } from 'node:net';
import { commerceEnabled } from '@/lib/commerce-flag';
import { invalidWebhookIps, vivaConfigured, vivaEnv } from '@/lib/payments/viva';

/** Local development hosts may use HTTP and demo credentials. */
function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || (isIPv4(host) && (host.startsWith('192.168.') || host.startsWith('10.')));
}

/**
 * Mail goes through Resend (it wins over SMTP, see src/lib/email.ts) but MAIL_FROM is unset or blank, so the sender is
 * Resend's shared test address. Same trimming as email.ts; that file is not imported here because it pulls in the database.
 */
export function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim());
}

export function resendWithoutSender(): boolean {
  return resendConfigured() && !process.env.MAIL_FROM?.trim();
}

/**
 * The two e-mail lines of the admin dashboard checklist: «E-mail καταστήματος» (where the form messages are meant to go) and
 * «Αποστολή e-mail» (whether the site can send at all). They are worked out together so that they cannot contradict each
 * other. Sending is configured when Resend or SMTP is (the same test as `mailConfigured` in src/lib/email.ts). With Resend and no
 * MAIL_FROM the sender is Resend's test address, which delivers only to the Resend account's own mailbox: a warning on both.
 * `shopAddress`: the shop has an e-mail address, or ORDERS_NOTIFY_EMAIL is set.
 */
export type MailLine = { done: boolean; detail: string };
export function mailDashboardLines(shopAddress: boolean): { notify: MailLine; send: MailLine } {
  const sends = resendConfigured() || Boolean(process.env.SMTP_HOST?.trim());
  const testSender = sends && resendWithoutSender();
  const sendLine: MailLine = !sends
    ? { done: false, detail: 'Δεν έχει ρυθμιστεί: τα e-mail γράφονται σε αρχεία αντί να στέλνονται. Ρυθμίζεται από τον προγραμματιστή (.env).' }
    : testSender
      ? { done: false, detail: 'Ρυθμισμένο μέσω Resend, αλλά χωρίς MAIL_FROM: τα e-mail φεύγουν από τη δοκιμαστική διεύθυνση της Resend και φτάνουν μόνο στο γραμματοκιβώτιο του λογαριασμού Resend (δείτε και τη γραμμή «Διεύθυνση αποστολέα e-mail»). Ρυθμίζεται από τον προγραμματιστή (.env).' }
      : { done: true, detail: 'Ρυθμισμένο.' };
  const notifyLine: MailLine = !shopAddress
    ? { done: false, detail: 'Δεν έχει οριστεί: τα μηνύματα από τις φόρμες («Επικοινωνία», «Ποιο λάδι;») φαίνονται μόνο εδώ, στα Μηνύματα — δεν σας ειδοποιεί κανείς.' }
    : !sends
      ? { done: false, detail: 'Η διεύθυνση έχει οριστεί και φαίνεται στο site, αλλά το site δεν στέλνει ακόμη e-mail (επόμενη γραμμή): μέχρι τότε τα μηνύματα των φορμών φαίνονται μόνο εδώ, στα Μηνύματα.' }
      : testSender
        ? { done: false, detail: 'Η διεύθυνση έχει οριστεί, αλλά το site στέλνει μέσω Resend χωρίς MAIL_FROM: τα μηνύματα των φορμών φτάνουν εκεί μόνο αν είναι η διεύθυνση του λογαριασμού Resend. Αλλιώς φαίνονται μόνο εδώ, στα Μηνύματα. Δοκιμάστε με ένα μήνυμα από τη φόρμα «Επικοινωνία».' }
        : { done: true, detail: 'Εκεί έρχονται τα μηνύματα από τις φόρμες του site.' };
  return { notify: notifyLine, send: sendLine };
}

/** Settings that do not stop the boot but will hurt once ordering is open. Logged by src/instrumentation.ts. */
export function checkProductionWarnings(): string[] {
  const warnings: string[] = [];
  // Fine for a catalogue site (only the shop's own notifications go out); with ordering on, customers would get no mail.
  // The ordersEnabled setting lives in the database and the owner can flip it without a restart, so only the deployment flag counts here.
  if (commerceEnabled() && resendWithoutSender()) {
    warnings.push("MAIL_FROM is not set while mail goes through Resend (RESEND_API_KEY) and commerce is on — mail is sent from Resend's test address, which delivers only to the Resend account's own mailbox, so customers get no order or payment e-mails. Set MAIL_FROM to a sender on a domain verified in Resend (e.g. Oil Center <no-reply@oilcenter.gr>).");
  }
  // Commerce off on a public site: no new orders, but buyers of earlier ones can still withdraw (/withdraw stays open) and are
  // owed a receipt. Not fatal (a catalogue site with no orders must keep running); said at every boot.
  const site = process.env.SITE_URL?.trim();
  let host = '';
  try {
    host = site ? new URL(site).hostname : '';
  } catch {
    host = '';
  }
  if (!commerceEnabled() && host && !isLocalHost(host) && !resendConfigured() && !process.env.SMTP_HOST?.trim()) {
    warnings.push('No mail service is configured (RESEND_API_KEY or SMTP_HOST) on a public site. Commerce is off, but buyers of earlier orders can still withdraw at /withdraw and are owed an e-mail receipt. Configure Resend (with MAIL_FROM) or SMTP.');
  }
  // the pre-launch curtain (proxy.ts) also locks /withdraw: buyers could not withdraw online from what they bought
  if (commerceEnabled() && process.env.SITE_PASSWORD?.trim()) {
    warnings.push('SITE_PASSWORD is set while commerce is on — the password curtain also hides the withdrawal page (/withdraw). Remove SITE_PASSWORD before online ordering opens.');
  }
  if (commerceEnabled() && vivaConfigured() && (!vivaEnv('VIVA_MERCHANT_ID') || !vivaEnv('VIVA_API_KEY'))) {
    warnings.push("Viva card payments are on but VIVA_MERCHANT_ID / VIVA_API_KEY are missing. Viva's dashboard cannot verify the webhook. Until it is registered, a payment whose buyer closes the tab may need manual reconciliation. Set both in Viva → Settings → API Access.");
  }
  return warnings;
}

export function checkProductionConfig(): string[] {
  const problems: string[] = [];

  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    problems.push('AUTH_SECRET is missing or shorter than 32 characters — session cookies cannot be signed securely. Generate one with: openssl rand -base64 48');
  }

  const site = process.env.SITE_URL?.trim();
  let siteHost = '';
  if (!site) {
    // site-url.ts would fall back to platform-injected variables or localhost; payments, e-mails and the
    // sitemap would then point somewhere else than the browser. Deployment configs name the origin.
    problems.push('SITE_URL is not set — e-mail links, the sitemap, canonical URLs and payment return URLs must not be left to platform guesses.');
  } else {
    try {
      siteHost = new URL(site).hostname;
    } catch {
      problems.push(`SITE_URL "${site}" is not a valid absolute URL (e.g. https://www.oilcenter.gr).`);
    }
    // http is only acceptable on a developer's machine; anything public must terminate TLS.
    if (siteHost && !/^https:\/\//i.test(site) && !isLocalHost(siteHost)) {
      problems.push(`SITE_URL "${site}" is not https:// — cookies would not be marked Secure and payment return URLs would be insecure.`);
    }
  }

  // With commerce on, buyers get order mail and the withdrawal function owes them a receipt at once (lib/withdrawals.ts), so a
  // public site must really send mail: the file fallback of email.ts would «send» it into a folder nobody reads. With commerce
  // off it is only a warning (checkProductionWarnings): a catalogue site with no orders must not be kept down by its mail.
  if (siteHost && !isLocalHost(siteHost) && commerceEnabled()) {
    if (!resendConfigured() && !process.env.SMTP_HOST?.trim()) {
      problems.push('No mail service is configured (RESEND_API_KEY or SMTP_HOST) on a public site — withdrawal receipts and order e-mails would only be written to files. Configure Resend (RESEND_API_KEY + MAIL_FROM) or SMTP.');
    } else if (resendWithoutSender()) {
      problems.push("MAIL_FROM is not set while mail goes through Resend (RESEND_API_KEY) on a public site — mail would leave from Resend's test address, which delivers only to the Resend account's own mailbox, so buyers would get no withdrawal receipt. Set MAIL_FROM to a sender on a domain verified in Resend (e.g. Oil Center <no-reply@oilcenter.gr>).");
    }
  }

  const commerce = process.env.COMMERCE_ENABLED;
  if (commerce !== undefined && commerce !== 'false' && commerce !== 'true') {
    problems.push(`COMMERCE_ENABLED is "${commerce}" — the only meaningful values are "true" and "false" (false = website only, see src/lib/commerce-flag.ts).`);
  }

  // Viva. Anything but an explicit demo/live would silently run as demo (src/lib/payments/viva.ts): refuse a typo like "Live".
  const viva = process.env.VIVA_ENV;
  const checkoutKeys = (['VIVA_CLIENT_ID', 'VIVA_CLIENT_SECRET', 'VIVA_SOURCE_CODE'] as const).filter((key) => vivaEnv(key));
  if (checkoutKeys.length > 0 && checkoutKeys.length < 3) {
    problems.push(`Viva card payments are partially configured (set: ${checkoutKeys.join(', ')}). Set all of VIVA_CLIENT_ID, VIVA_CLIENT_SECRET and VIVA_SOURCE_CODE together, or remove all three.`);
  }
  if (checkoutKeys.length > 0 && viva !== 'demo' && viva !== 'live') {
    problems.push(`VIVA_ENV is "${viva ?? ''}" — it must be exactly "demo" or "live" when the Viva keys are set (anything else would run as demo).`);
  }
  if (commerceEnabled() && checkoutKeys.length === 3 && viva === 'demo' && siteHost && !isLocalHost(siteHost)) {
    problems.push(`Viva is in demo mode on a public site (SITE_URL ${site}) with commerce on. Published test cards could mark orders paid without taking any money. Set live credentials and VIVA_ENV=live, run demo on a local machine (VIVA.md §6), or set COMMERCE_ENABLED=false.`);
  }
  // VIVA_TEST_BASE_URL exists only so tests can point the payment code at a fake server. src/lib/payments/viva.ts ignores it
  // when VIVA_ENV=live; it is refused outright anywhere but an explicit demo setup, so a typo cannot let it through.
  if (process.env.VIVA_TEST_BASE_URL && viva !== 'demo') {
    problems.push('VIVA_TEST_BASE_URL is set but VIVA_ENV is not "demo" — it is a test-only switch and must never be set on a real server. Remove it.');
  }
  const badIps = invalidWebhookIps(process.env.VIVA_WEBHOOK_IPS);
  if (badIps.length > 0) {
    problems.push(`VIVA_WEBHOOK_IPS has entries that are not an IPv4 address, an IPv4 range like 40.127.253.112/28 or an IPv6 address: ${badIps.join(', ')} — a typo here would lock Viva's webhooks out.`);
  }

  // Off-site backups: either fully configured or not at all — a half-configured uploader that silently
  // skips every night is worse than one that was never switched on.
  const b2 = ['B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET', 'BACKUP_ENCRYPTION_KEY'].filter((name) => process.env[name]);
  if (b2.length > 0 && b2.length < 4) {
    problems.push(`Off-site backups are partially configured (set: ${b2.join(', ')}). Set all of B2_KEY_ID, B2_APP_KEY, B2_BUCKET, BACKUP_ENCRYPTION_KEY — or none.`);
  }
  const backupKey = process.env.BACKUP_ENCRYPTION_KEY;
  if (backupKey && Buffer.from(backupKey, 'base64').length !== 32) {
    problems.push('BACKUP_ENCRYPTION_KEY is not a base64 32-byte key — generate one with: openssl rand -base64 32');
  }

  return problems;
}
