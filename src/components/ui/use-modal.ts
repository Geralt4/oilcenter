import { useEffect, useEffectEvent, useRef } from 'react';

// A portaled panel sits at the end of the body, so move focus in on open and restore it on close.
// The panels are hidden at the desktop breakpoint, so close them there to release the scroll lock.
export function useModal(open: boolean, onClose: () => void) {
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useEffectEvent(onClose);

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;

    const desktop = window.matchMedia('(min-width: 64rem)'); // Tailwind's lg
    if (desktop.matches) return close();

    const previous = document.activeElement as HTMLElement | null;
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    panel.focus({ preventScroll: true });

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        return;
      }
      if (event.key !== 'Tab') return;

      // The available controls can change while the dialog is open, as when a facet expands.
      const stops = Array.from(panel.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]'))
        .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible');
      const first = stops[0];
      const last = stops.at(-1);
      const focused = document.activeElement;
      const edge = event.shiftKey ? first : last;
      const beyond = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
      if (!edge || !focused || focused === panel || !panel.contains(focused) || focused === edge || (edge.compareDocumentPosition(focused) & beyond)) {
        event.preventDefault();
        ((event.shiftKey ? last : first) ?? panel).focus();
      }
    };
    const onDesktop = () => { if (desktop.matches) close(); };
    document.addEventListener('keydown', onKey);
    desktop.addEventListener('change', onDesktop);
    return () => {
      document.removeEventListener('keydown', onKey);
      desktop.removeEventListener('change', onDesktop);
      document.body.style.overflow = overflow;
      previous?.focus({ preventScroll: true });
    };
  }, [open]);

  return panelRef;
}
