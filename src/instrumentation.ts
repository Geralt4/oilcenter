/*
 * Runs once when the server process starts. The shop is a single long-lived Node process with its database on a local
 * disk, so housekeeping that would otherwise need a cron job lives here: the daily database snapshot and the release of
 * unpaid card orders.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NODE_ENV !== 'production') return;
  // `next build` also loads instrumentation in some phases; production secrets are deliberately absent
  // there (hosts pass them at runtime only), so the checks below must only judge a RUNNING server.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  // Fail the boot rather than run misconfigured: a missing AUTH_SECRET or a http SITE_URL discovered by the
  // first broken e-mail link is far worse than a restart loop that says exactly what is wrong.
  const { checkProductionConfig, checkProductionWarnings } = await import('@/lib/startup-check');
  const problems = checkProductionConfig();
  if (problems.length) {
    for (const p of problems) console.error(`[startup] CONFIGURATION PROBLEM: ${p}`);
    process.exit(1);
  }
  // Warnings never stop the boot.
  for (const w of checkProductionWarnings()) console.warn(`[startup] WARNING: ${w}`);

  const { ensureDailyBackup } = await import('@/lib/backup');
  const { ensureOffsiteBackup, offsiteConfigured, pushSnapshotNow } = await import('@/lib/backup-offsite');
  const { sweepStaging } = await import('@/lib/uploads');

  // At boot (i.e. once per deploy) force a NEW snapshot: a deploy usually follows setup changes, and the
  // day's earlier snapshot predates them. Hourly runs then keep the ordinary daily copy current.
  const run = (fresh: boolean) =>
    ensureDailyBackup()
      .then((result) => {
        if (result === 'created') console.log('[backup] daily database snapshot written');
        // Expired/abandoned admin uploads are cleaned up on the same hourly cadence.
        return sweepStaging()
          .catch((err) => console.error('[uploads] staging sweep failed', err instanceof Error ? err.message : err))
          .then(() => {
            if (!offsiteConfigured()) return;
            const offsite = fresh ? pushSnapshotNow().then(({ object }) => (object ? 'uploaded' : 'exists')) : ensureOffsiteBackup();
            return offsite
              .then((outcome) => {
                if (outcome === 'uploaded') console.log(`[backup] off-site copy uploaded to Backblaze B2${fresh ? ' (fresh boot snapshot)' : ''}`);
              })
              .catch((err) => console.error('[backup] OFFSITE upload FAILED — local snapshot is safe, the off-site copy is not current:', err instanceof Error ? err.message : err));
          });
      })
      .catch((err) => console.error('[backup] snapshot FAILED', err));

  // shortly after boot (migrations have already run), then every hour: the first check after midnight makes the new day's copy
  setTimeout(() => run(true), 30_000).unref();
  setInterval(() => run(false), 60 * 60 * 1000).unref();

  // Unpaid card orders hold stock until they are released. Doing it here as well as on the admin dashboard means it no longer
  // depends on someone opening the admin. With COMMERCE_ENABLED=false there are no card orders, so nothing runs.
  const { commerceEnabled } = await import('@/lib/commerce-flag');
  const { releaseAbandonedCardOrders } = await import('@/lib/orders');
  const releaseCardOrders = () => {
    if (!commerceEnabled()) return;
    releaseAbandonedCardOrders()
      .then((released) => released > 0 && console.log(`[orders] released ${released} unpaid card order(s)`))
      .catch((err) => console.error('[orders] release of unpaid card orders failed', err instanceof Error ? err.message : err));
  };
  setTimeout(releaseCardOrders, 60_000).unref();
  setInterval(releaseCardOrders, 60 * 60 * 1000).unref();

  // Bank-transfer orders hold stock until the money arrives: after BANK_TRANSFER_EXPIRY_DAYS (lib/order-ageing.ts) the order is
  // cancelled, the stock goes back and the customer is told. The notice is saved with the cancellation and sent right after here;
  // if sending fails the mail sweep below retries it.
  const { releaseExpiredBankTransferOrders } = await import('@/lib/orders');
  const releaseBankOrders = () => {
    if (!commerceEnabled()) return;
    releaseExpiredBankTransferOrders()
      .then(async (released) => {
        if (released === 0) return;
        console.log(`[orders] cancelled ${released} bank-transfer order(s) whose transfer did not arrive in time`);
        const { deliverPendingMail } = await import('@/lib/payments/mail-delivery');
        await deliverPendingMail();
      })
      .catch((err) => console.error('[orders] release of expired bank-transfer orders failed', err instanceof Error ? err.message : err));
  };
  setTimeout(releaseBankOrders, 75_000).unref();
  setInterval(releaseBankOrders, 60 * 60 * 1000).unref();

  // Mails that follow a payment are saved with it and sent right after; this sweep sends the ones that did not go out (the
  // process died in between, or the mail service was down). Each mail waits 1, 5, 15 and 60 minutes and then an hour between
  // attempts, and is given up at the 27th failure, about a day after the first (payments/mail-delivery.ts).
  // The sweep is paused while commerce is disabled because it only handles order mail.
  const { deliverPendingMail } = await import('@/lib/payments/mail-delivery');
  const sweepMail = () => {
    if (!commerceEnabled()) return;
    deliverPendingMail()
      .then((sent) => sent > 0 && console.log(`[mail] sent ${sent} queued payment mail(s)`))
      .catch((err) => console.error('[mail] sweep of queued payment mail failed', err instanceof Error ? err.message : err));
  };
  setTimeout(sweepMail, 90_000).unref();
  setInterval(sweepMail, 10 * 60 * 1000).unref();

  // Withdrawal receipts and notices (lib/withdrawal-mail.ts): sent right after the declaration, retried here. NOT paused with
  // commerce: buyers can withdraw from earlier purchases while the checkout is closed, and the receipt is owed at once.
  const { deliverPendingWithdrawalMail } = await import('@/lib/withdrawal-mail');
  const sweepWithdrawalMail = () => {
    deliverPendingWithdrawalMail()
      .then((sent) => sent > 0 && console.log(`[withdrawal-mail] sent ${sent} queued withdrawal mail(s)`))
      .catch((err) => console.error('[withdrawal-mail] sweep failed', err instanceof Error ? err.message : err));
  };
  setTimeout(sweepWithdrawalMail, 45_000).unref();
  setInterval(sweepWithdrawalMail, 5 * 60 * 1000).unref();
}
