'use client';

import { startTransition, useActionState, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FORM_GUARD_FIELDS, solvePow, type FormChallenge } from '@/lib/pow';

type GuardedState = { ok: boolean; challenge?: FormChallenge } | null;

/**
 * Drop-in replacement for `useKeptForm` on public forms guarded by `src/lib/spam-guard.ts`.
 *
 * Solves the SHA-256 Proof-of-Work invisibly in the background as soon as the visitor interacts
 * with the form (or waits briefly on submit if they submitted immediately), keeps typed values
 * on validation errors, and refreshes the challenge transparently if the tab sat open past expiry.
 */
export function useProtectedForm<S extends GuardedState>(
  action: (prev: Awaited<S>, formData: FormData) => S | Promise<S>,
  initial: Awaited<S>,
  initialChallenge: FormChallenge,
) {
  const [state, formAction, actionPending] = useActionState<S, FormData>(action, initial);
  const [solving, setSolving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const challenge = state?.challenge ?? initialChallenge;
  const workRef = useRef<{ token: string; promise: Promise<string | null>; abort: AbortController; value: string | null } | null>(null);

  const ensureSolving = useCallback(() => {
    if (workRef.current?.token === challenge.token) return workRef.current.promise;
    workRef.current?.abort.abort();
    const abort = new AbortController();
    const entry: { token: string; promise: Promise<string | null>; abort: AbortController; value: string | null } = {
      token: challenge.token,
      abort,
      value: null,
      promise: Promise.resolve(null),
    };
    entry.promise = solvePow(challenge.salt, challenge.difficulty, abort.signal).then((solution) => {
      entry.value = solution;
      return solution;
    });
    workRef.current = entry;
    return entry.promise;
  }, [challenge.token, challenge.salt, challenge.difficulty]);

  // If the server issued a fresh challenge after tab expiry, begin solving it right away.
  // Cancel any in-flight PoW when swapping challenges or unmounting.
  useEffect(() => {
    if (state?.challenge) void ensureSolving();
    return () => {
      workRef.current?.abort.abort();
      workRef.current = null;
    };
  }, [challenge.token, state?.challenge, ensureSolving]);

  // Keep the same focus / password-clearing behavior as useKeptForm.
  useEffect(() => {
    const form = formRef.current;
    if (!state || !form) return;
    if (state.ok) {
      for (const input of form.querySelectorAll<HTMLInputElement>('input[type="file"], input[type="password"]')) input.value = '';
    } else {
      const invalid = form.querySelector<HTMLElement>('[aria-invalid="true"]');
      if (invalid) invalid.focus();
      else form.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [state]);

  const onInteract = useCallback(() => {
    void ensureSolving();
  }, [ensureSolving]);

  const onSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (solving || actionPending) return;
      const form = event.currentTarget;
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      const data = new FormData(form, submitter);

      let solution = workRef.current?.token === challenge.token ? workRef.current.value : null;
      if (solution === null) {
        setSolving(true);
        try {
          solution = await ensureSolving();
        } catch {
          setSolving(false);
          return;
        }
      }
      if (solution === null) {
        setSolving(false);
        return;
      }

      data.set(FORM_GUARD_FIELDS.token, challenge.token);
      data.set(FORM_GUARD_FIELDS.pow, solution);
      startTransition(() => formAction(data));
      setSolving(false);
    },
    [solving, actionPending, challenge.token, ensureSolving, formAction],
  );

  return {
    state,
    pending: solving || actionPending,
    formRef,
    formAction,
    onSubmit,
    onInteract,
    challenge,
  };
}

/**
 * Hidden challenge fields, hardened honeypots and a no-JS fallback note.
 * Keeps the decoy inputs non-zero-sized inside a 1×1 clipped, off-interaction container so
 * they never cause horizontal overflow on mobile and stay invisible to visitors and screen readers.
 */
export function FormGuardFields({ challenge, shopPhone, noScriptClassName }: { challenge: FormChallenge; shopPhone?: string; noScriptClassName?: string }) {
  return (
    <>
      <input type="hidden" name={FORM_GUARD_FIELDS.token} value={challenge.token} />
      <input type="hidden" name={FORM_GUARD_FIELDS.pow} defaultValue="" />
      <div aria-hidden="true" className="pointer-events-none fixed left-0 top-0 h-px w-px overflow-hidden opacity-0">
        <label>
          Website
          <input name={FORM_GUARD_FIELDS.honeypotWebsite} type="text" tabIndex={-1} autoComplete="off" />
        </label>
        <label>
          Fax
          <input name={FORM_GUARD_FIELDS.honeypotFax} type="text" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      <noscript>
        <p className={`rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950 ${noScriptClassName ?? 'sm:col-span-2'}`}>
          Για προστασία από ανεπιθύμητα μηνύματα, η φόρμα χρειάζεται ενεργοποιημένη JavaScript.
          {shopPhone ? <> Μπορείτε να μας καλέσετε στο <span className="tabular font-semibold">{shopPhone}</span>.</> : ' Μπορείτε να μας καλέσετε τηλεφωνικά.'}
        </p>
      </noscript>
    </>
  );
}
