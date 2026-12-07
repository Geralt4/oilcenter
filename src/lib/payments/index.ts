import { commerceEnabled } from '@/lib/commerce-flag';
import { siteUrl } from '@/lib/site-url';
import { stripeConfigured, stripeCreateCheckout } from './stripe';
import { vivaConfigured, vivaCreateOrder } from './viva';

export type CardProvider = 'viva' | 'stripe';

/** Viva wins when both are configured: it is the gateway Greek shops and their accountants expect. */
export function cardProvider(): CardProvider | null {
  if (vivaConfigured()) return 'viva';
  if (stripeConfigured()) return 'stripe';
  return null;
}

/**
 * Whose page a buyer pays on, for texts that describe card payment before any key is on this deployment (the public
 * «Αποστολές & πληρωμές» page). The shop's card payments go through Viva (business account approved 07.12.2026), so
 * that is the answer unless Stripe alone is configured.
 */
export function shopCardProvider(): CardProvider {
  return cardProvider() ?? 'viva';
}

export { siteUrl };

export async function startCardPayment(order: {
  id: number;
  number: string;
  accessToken: string;
  totalCents: number;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
}): Promise<{ provider: CardProvider; ref: string; redirectUrl: string }> {
  const provider = cardProvider();
  if (!provider) throw new Error('No card payment provider is configured');
  // Deployment switch: with COMMERCE_ENABLED=false no gateway session is ever created (src/lib/commerce-flag.ts).
  if (!commerceEnabled()) throw new Error('Card payments are switched off (COMMERCE_ENABLED=false)');

  if (provider === 'viva') {
    const { orderCode, redirectUrl } = await vivaCreateOrder({
      amountCents: order.totalCents,
      orderNumber: order.number,
      email: order.email,
      fullName: `${order.firstName} ${order.lastName}`.trim(),
      phone: order.phone,
    });
    return { provider, ref: orderCode, redirectUrl };
  }

  const orderUrl = `${siteUrl()}/order/${order.number}?t=${order.accessToken}`;
  const { sessionId, redirectUrl } = await stripeCreateCheckout({
    amountCents: order.totalCents,
    orderNumber: order.number,
    orderId: order.id,
    email: order.email,
    successUrl: `${siteUrl()}/api/payments/stripe/return?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${orderUrl}&payment=cancelled`,
  });
  return { provider, ref: sessionId, redirectUrl };
}
