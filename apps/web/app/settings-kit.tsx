'use client';

// Small pieces shared by the account, telemetry and sign-in pages: live feedback split into status and alert, and the password fields
// with their length, strength and match checks. The server accepts passwords of 12 to 256 characters (PasswordSchema).

import { useEffect, useRef, type ReactNode } from 'react';
import { Field, fieldHintIds } from './ui';

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

/** The outcome of an action: a confirmation is a status, a refusal an alert. */
export interface Notice {
  readonly tone: 'status' | 'alert';
  readonly text: string;
}

export function ok(text: string): Notice {
  return { tone: 'status', text };
}

export function failed(text: string): Notice {
  return { tone: 'alert', text };
}

/** Both live regions stay mounted (empty ones are hidden), so a message is announced the moment it lands. */
export function Feedback({ notice, testId }: { notice: Notice | null; testId?: string }) {
  return (
    <>
      <p role="status" aria-live="polite" data-testid={testId}>{notice?.tone === 'status' ? notice.text : ''}</p>
      <p role="alert">{notice?.tone === 'alert' ? notice.text : ''}</p>
    </>
  );
}

const STRENGTH_LABEL = ['', 'troppo corta', 'sufficiente', 'buona', 'ottima'] as const;

/** 1 too short, 2–4 acceptable: length first, then variety of character classes. */
function passwordStrength(value: string): 1 | 2 | 3 | 4 {
  if (value.length < PASSWORD_MIN) return 1;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(value)).length;
  return (2 + (value.length >= 16 ? 1 : 0) + (value.length >= 20 || classes >= 3 ? 1 : 0)) as 2 | 3 | 4;
}

/** The hint under a new password: the requirement before typing, then what is missing or how strong it is. */
export function PasswordHint({ value }: { value: string }): ReactNode {
  if (!value) return `Almeno ${PASSWORD_MIN} caratteri. Una frase di più parole è robusta e facile da ricordare.`;
  const level = passwordStrength(value);
  const missing = PASSWORD_MIN - value.length;
  return (
    <span className="password-hint" data-level={level}>
      <span className="password-meter" aria-hidden="true"><span /><span /><span /><span /></span>
      <span>{missing > 0 ? `Ancora ${missing} ${missing === 1 ? 'carattere' : 'caratteri'}` : `Robustezza: ${STRENGTH_LABEL[level]}`}</span>
    </span>
  );
}

/** A new password with the requirement and strength shown while typing. */
export function NewPasswordField({ id, label, name, value, onChange, disabled }: {
  id: string;
  label: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const hint = <PasswordHint value={value} />;
  return (
    <Field id={id} label={label} hint={hint}>
      <input id={id} name={name} type="password" value={value} onChange={(event) => onChange(event.target.value)} required minLength={PASSWORD_MIN}
        maxLength={PASSWORD_MAX} autoComplete="new-password" disabled={disabled} aria-describedby={fieldHintIds(id, { hint })} />
    </Field>
  );
}

/** The repeated password: says at once whether it matches, and blocks the submit natively while it does not. */
export function ConfirmPasswordField({ id, label, password, value, onChange, disabled }: {
  id: string;
  label: string;
  password: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const mismatch = value.length > 0 && value !== password;
  useEffect(() => {
    input.current?.setCustomValidity(mismatch ? 'Le password non coincidono.' : '');
  }, [mismatch]);
  const error = mismatch && value.length >= Math.min(password.length, PASSWORD_MIN) ? 'Le password non coincidono.' : undefined;
  const hint = value && !mismatch ? 'Le password coincidono.' : 'Ripeti la password per evitare errori di battitura.';
  return (
    <Field id={id} label={label} hint={hint} error={error} className={value && !mismatch ? 'field-confirmed' : undefined}>
      <input ref={input} id={id} type="password" value={value} onChange={(event) => onChange(event.target.value)} required maxLength={PASSWORD_MAX}
        autoComplete="new-password" disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={fieldHintIds(id, { hint, error })} />
    </Field>
  );
}
