const messages: Record<string, string> = {
  limit_reached: 'I tentativi di generazione sono esauriti e non è disponibile una proposta utilizzabile. Riprova oppure modifica le competenze e ripeti la richiesta.',
  provider_busy: 'Il servizio è occupato. Riprova più tardi.',
  quota_exhausted: 'La disponibilità del servizio è esaurita. Contatta l’amministratore o riprova più tardi.',
  configuration_error: 'Il servizio non è configurato correttamente. Contatta l’amministratore.',
  misconfigured: 'Il servizio non è configurato correttamente. Contatta l’amministratore.',
  interrupted: 'La richiesta è stata interrotta. Riprova.',
  performances_changed: 'Le competenze sono cambiate durante la creazione della roadmap. Riprova.',
  repository_changed: 'La copia del repository è cambiata. Crea la roadmap dalla nuova copia.',
  stale: 'I dati sono cambiati in un’altra scheda. Aggiorna la pagina e riprova.',
  conflict: 'La richiesta è in conflitto con lo stato attuale. Aggiorna la pagina e riprova.',
  address_blocked: 'L’indirizzo del repository non è consentito.',
  repository_silence: 'Il server Git non risponde. Riprova.',
  repository_unavailable: 'Il repository non è disponibile o non è leggibile. Riprova.',
  repository_content_limit: 'Il repository supera il limite di contenuto consentito.',
  repository_transfer_limit: 'Il repository supera il limite di trasferimento consentito.',
  token_rejected: 'Token non accettato dal server Git: aggiornalo.',
  credential_missing: 'Credenziale Git da ricollegare.',
  remote_rejected: 'Il server Git ha rifiutato l’accesso al repository.',
  local_repository_invalid: 'Percorso locale non consentito o non disponibile.',
  reference_not_found: 'Scegli un branch, un tag o un commit disponibile.',
  no_references: 'Il repository non pubblica branch o tag importabili.',
};

export function learnerError(code: string | null | undefined, detail?: string | null): string {
  if (code === 'repository_transfer_limit' && detail?.startsWith('Il repository è troppo grande da scaricare (oltre ')) return detail;
  if (code === 'repository_content_limit' && detail?.startsWith('Il repository supera il limite di contenuto consentito.')) return detail;
  return (code && Object.hasOwn(messages, code) ? messages[code] : undefined)
    ?? 'Si è verificato un errore. Riprova o contatta l’amministratore.';
}
