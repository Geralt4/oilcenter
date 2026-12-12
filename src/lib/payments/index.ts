import { commerceEnabled } from '@/lib/commerce-flag';
import { siteUrl } from '@/lib/site-url';
import { vivaConfigured, vivaCreateOrder } from './viva';

/** The shop's only card gateway is Viva (business account approved 07.12.2026). */
export type CardProvider = 'viva';

/** null while the Viva keys are not set on this deployment: the checkout then offers no card choice. */
export function cardProvider(): CardProvider | null {
  return vivaConfigured() ? 'viva' : null;
}

export { siteUrl };

export async function startCardPayment(order: {
  number: string;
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

  const { orderCode, redirectUrl } = await vivaCreateOrder({
    amountCents: order.totalCents,
    orderNumber: order.number,
    email: order.email,
    fullName: `${order.firstName} ${order.lastName}`.trim(),
    phone: order.phone,
  });
  return { provider, ref: orderCode, redirectUrl };
}
