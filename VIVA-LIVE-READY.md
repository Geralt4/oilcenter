# Viva Smart Checkout live test

## Verdict

The code is ready for one supervised **€0.50–€2 live card purchase** after the dashboard, Railway and webhook steps
below. Keep public ordering off until the purchase and reversal are verified. The integration has been exercised
against mocks. A demo run is recommended before the first payment against a real Viva server. [Demo test and open questions](VIVA.md#6-test-with-the-demo-account-nothing-live-is-touched)

The return and webhook read the transaction back from Viva before settlement. Settlement is idempotent and flags
amount or currency mismatches, late payments and duplicate charges for review. Credential whitespace is now trimmed,
startup catches partial credentials and public demo deployments with commerce on, and missing merchant credentials
trigger a warning. Checkout normalizes phone numbers and retries an HTTP 400 once without buyer prefill.

## Known limits for this test

- The shop ignores Viva event `1797`. Record refunds manually after Viva confirms the reversal.
- An unresolved IRIS payment holds stock until the shop resolves the order manually.
- The source and currency checks depend on those fields being present in Viva's transaction response.
- The buyer's success link can be reopened by anyone holding it. Reopening it leaves the payment recorded once.
- The demo checklist covers remaining API and dashboard questions. [What the demo run must settle](VIVA.md#what-the-demo-run-must-settle)

## 1. Set up the live Viva account

1. In the verified live account, open **Sales → Online payments → Websites/Apps → Add Website/App**. Link the shop's
   EUR account, select HTTPS and **Redirection/Native Checkout v2**, and enter the `SITE_URL` host without the protocol.
   Keep the default return parameters `s` and `t`. Record the four-digit source code. [Viva payment source setup](https://developer.viva.com/getting-started/create-a-payment-source/payment-source-for-online-payments/)
2. Set success to `/api/payments/viva/return` and failure to `/api/payments/viva/return?failed=1`. If the form rejects
   the query string, use the plain return path for both. With the plain path, the route treats a missing transaction ID
   as failure and retrieves the result from Viva when an ID is present. Enable the source's **Cancel** button if you
   plan to run the optional cancellation check below. [Viva return parameters](https://developer.viva.com/smart-checkout/smart-checkout-integration/)
3. In **Settings → API Access**, get the client ID and secret from **Smart Checkout Credentials**, and get the merchant
   ID and API key from the same API Access page. Confirm the labels in the live account. [Smart Checkout credentials](https://developer.viva.com/getting-started/find-your-account-credentials/client-smart-checkout-credentials/), [Merchant ID and API key](https://developer.viva.com/getting-started/find-your-account-credentials/merchant-id-and-api-key/)
4. Confirm surcharging and Dynamic Currency Conversion (DCC) are off for this source. Register the webhook after the
   Railway deploy in step 3 below. [Smart Checkout surcharging](https://developer.viva.com/smart-checkout/esurcharge/), [Smart Checkout DCC](https://developer.viva.com/smart-checkout/edcc/)

## 2. Configure Railway and deploy

1. Use the `oilcenter` project's `web` service in the intended environment. Deploy the reviewed code with public
   ordering disabled in **Admin → Ρυθμίσεις**. Keep the public ordering box off through the refund.
2. Confirm `SITE_URL` is the HTTPS origin serving the shop and that its host matches the Viva payment source. Leave
   `VIVA_WEBHOOK_IPS` unset for this test and keep `VIVA_TEST_BASE_URL` unset on Railway.
3. Stage the live variables together. In Bash, paste each credential at the hidden prompt. Keep the values out of chat
   and Git. Verify all six variables were set successfully before deploying. [Railway variable commands](https://docs.railway.com/cli/variable)

   ```bash
   printf '%s' live | railway variable set VIVA_ENV --service web --stdin --skip-deploys
   for viva_key in VIVA_CLIENT_ID VIVA_CLIENT_SECRET VIVA_SOURCE_CODE VIVA_MERCHANT_ID VIVA_API_KEY; do
     printf 'Paste %s and press Enter\n' "$viva_key" >&2
     IFS= read -rs viva_value || break
     printf '\n' >&2
     printf '%s' "$viva_value" | railway variable set "$viva_key" --service web --stdin --skip-deploys || break
     unset viva_value
   done
   unset viva_key viva_value
   ```

4. The live variables and optional `VIVA_WEBHOOK_IPS` are already in `keep(...)` in [.railway/railway.ts](.railway/railway.ts).
   Run `railway config plan` before any configuration apply and stop if it proposes unexpected changes.
5. Once the variables are present, set `COMMERCE_ENABLED=true` last to trigger the deploy. If the dashboard shows
   staged changes, review and deploy them. [Railway deployment and variables](https://docs.railway.com/variables)

   ```bash
   railway variable set COMMERCE_ENABLED=true --service web
   railway logs --service web --deployment --lines 100
   ```

6. Confirm the new deployment is active. `[startup] CONFIGURATION PROBLEM` means the new process failed to start, so
   traffic may still be on the previous deployment. Resolve any Viva `[startup] WARNING` before paying.

## 3. Register and verify webhooks

1. In **Settings → API Access → Webhooks**, create an active webhook for **Transaction Payment Created** (`1796`) at
   `{SITE_URL}/api/payments/viva/webhook`. Press **Verify**, wait for success and save it. Repeat for **Transaction
   Failed** (`1798`) at the same URL. [Viva webhook setup](https://developer.viva.com/webhooks-for-payments/setting-up-webhooks/)
2. If verification fails, check that `GET {SITE_URL}/api/payments/viva/webhook` returns HTTP 200 and JSON with a
   nonempty `Key`. Keep the value private. HTTP 503 indicates commerce is off or the app could not retrieve the key.
   Check the deployment log for `[viva] webhook verification failed` and verify the live merchant credentials.

## 4. Run the purchase

1. Log into `/admin`. In **Ρυθμίσεις**, enable the card payment method and leave «δέχεται online παραγγελίες» off.
   This gives the logged-in admin checkout access while the public shop stays closed.
2. Open the storefront in the same browser. Add an in-stock item and choose «Παραλαβή από το κατάστημα» and «Κάρτα».
   Use your own email and phone. If the cheapest eligible item exceeds €2, in **Admin → Κουπόνια** create a unique
   «Σταθερό ποσό €» coupon for that product with **Μέγιστες χρήσεις** set to 1. Set the discount to the item price
   minus €1, for example €3.90 off a €4.90 item. Apply it at checkout and confirm the final total is €0.50–€2.
3. On the redirect, check that the address starts with `https://www.vivapayments.com/web/checkout?ref=` and the
   amount matches. Pay with your own real card and complete any 3-D Secure prompt. Expect
   `/order/<number>?t=…&payment=success`. If the site prompts for its pre-launch password, enter it.
4. Verify the following before issuing the refund.

   - In admin, the order shows «Εξοφλήθηκε» and «ΔΟΚΙΜΑΣΤΙΚΗ». Its history contains
     «Η πληρωμή με κάρτα ολοκληρώθηκε (viva, αναφορά &lt;uuid&gt;)» and there is no red «ΠΡΟΣΟΧΗ» box.
   - The buyer receives the order confirmation and the shop receives «Πληρώθηκε με κάρτα: &lt;number&gt;».
   - Viva shows exactly one completed transaction. Match its EUR amount, merchant reference (the order number)
     and transaction ID against the shop order.
   - Within a minute or two, Railway HTTP logs show `POST /api/payments/viva/webhook` returning 200. Check that the
     deployment logs have no `[viva] webhook processing failed` for the purchase.

Optional cancellation check. Start a second order and press **Cancel** on Viva's page. Expect
`/order-status?payment=failed` and an unpaid order. Once Viva confirms no charge, cancel the order in admin or let
the two-hour release job cancel it.

## 5. Reverse the payment and restock

1. In Viva, open **Sales → Sales Transactions**, find the matching transaction and confirm the amount and reference.
   If **Cancel/Void** is available while it is still uncleared, use it for the full amount. Otherwise choose **Refund**,
   enter the full amount and confirm. Check the exact action label in the account. Viva's published Greek online rates
   list free cancellations and refunds at the acceptance fee plus €0.30. [Viva cancellation and refund steps](https://euhelp.viva.com/cancel-refund-a-transaction), [Viva Greece pricing](https://www.viva.com/en-gr/pricing)
2. Once Viva confirms the reversal, open the test order in shop admin. In **one save**, set **Πληρωμή** to
   «Επιστροφή χρημάτων» and **Κατάσταση** to «Ακυρώθηκε». This records the manual refund, restores stock and avoids
   leaving a refund alert on the cancelled order. Confirm both statuses after saving. Deactivate the test coupon
   if you created one, since cancellation restores its use.
3. Check that the charge disappears or a credit appears on the card statement over the following days.

## If anything looks wrong

Keep public ordering off and check Viva for the existing transaction before trying to pay again. To stop commerce,
set `COMMERCE_ENABLED=false` on Railway and deploy. Paid orders retain their recorded status. The switch also stops
return and webhook processing, so reconcile any checkout that was already open directly in Viva. Record the outcome
in [VIVA.md §9](VIVA.md#9-unconfirmed--to-check-in-the-dashboard-or-with-viva).

## After a successful test

Turn «δέχεται online παραγγελίες» on only when ready to open to the public. If you configure `VIVA_WEBHOOK_IPS` for
launch, use Viva's current published ranges and verify a delivery after deployment. [Viva webhook IP addresses](https://developer.viva.com/webhooks-for-payments/)
