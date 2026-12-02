'use client';

import type { ReactNode } from 'react';

/**
 * A segmented single choice drawn over native radios: arrow keys, labels and form semantics come from the platform.
 * The group carries `id` and `data-testid={id}`; each option `data-testid={`${id}-${value}`}`.
 */
export function Segmented<T extends string>({ id, label, value, options, onChange, disabled, hint }: {
  id: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  hint?: ReactNode;
}) {
  return (
    <div className="field">
      <span className="admin-field-label" id={`${id}-label`}>{label}</span>
      <div className="admin-segmented" role="radiogroup" id={id} data-testid={id} aria-labelledby={`${id}-label`} aria-describedby={hint ? `${id}-hint` : undefined}>
        {options.map((option) => (
          <label key={option.value} className="admin-segmented-option">
            <input
              type="radio"
              name={id}
              value={option.value}
              checked={value === option.value}
              disabled={disabled || option.disabled}
              onChange={() => onChange(option.value)}
              data-testid={`${id}-${option.value}`}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {hint && <p className="field-hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}
