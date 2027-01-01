'use client';

import { createContext, useReducer, type ReactNode } from 'react';
import { Icon } from './icons';

export const CloseAccountView = createContext<(() => void) | null>(null);

/** A tab can outlive its session. Remove the shell and notices too, even if the next request fails. */
export function AccountBoundary({ children }: { children: ReactNode }) {
  const [closed, close] = useReducer(() => true, false);
  if (!closed) return <CloseAccountView.Provider value={close}>{children}</CloseAccountView.Provider>;
  return (
    <div className="auth-shell">
      <p className="auth-wordmark"><Icon name="mark" size={20} />Mentat</p>
      <main aria-labelledby="access-title">
        <h1 id="access-title">L’accesso è cambiato</h1>
        <p id="access-note" role="alert">La sessione è terminata o è attivo un altro account. Ricaricando la pagina non ripeti l’ultima azione.</p>
        <button type="button" data-testid="access-reload" aria-describedby="access-note" ref={button => button?.focus()}
          onClick={() => window.location.reload()}>Ricarica la pagina</button>
      </main>
    </div>
  );
}
