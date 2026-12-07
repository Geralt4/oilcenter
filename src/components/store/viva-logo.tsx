import { cn } from '@/lib/utils';

/**
 * The viva.com logo, shown where the shop tells a buyer that the card is paid on Viva's page: the card choice at
 * checkout, the «pay again» block of an order, and «Αποστολές & πληρωμές». Viva asks a shop that takes payments through
 * it to show the logo on its payment screens.
 *
 * public/payments/viva-com.svg is the logo part of the artwork Viva gives merchants for this (euhelp.viva.com, «Can I use
 * the Viva.com logo on my website?», the Greek set, downloaded 07.12.2026): same shapes and colours, without the row of
 * payment-method icons that comes with it. Which of those methods this account has is not ours to promise.
 */
export function VivaLogo({ className }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- fixed-size static logo, nothing for the image optimiser to do
  return <img src="/payments/viva-com.svg" alt="viva.com" width={89} height={28} className={cn('h-7 w-auto shrink-0', className)} />;
}
