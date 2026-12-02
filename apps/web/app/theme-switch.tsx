'use client';

import { useState } from 'react';
import { Icon, type IconName } from './icons';

export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_COOKIE = 'mentat-theme';

const CHOICES: readonly { value: ThemeChoice; label: string; icon: IconName }[] = [
  { value: 'system', label: 'Tema del sistema', icon: 'monitor' },
  { value: 'light', label: 'Tema chiaro', icon: 'sun' },
  { value: 'dark', label: 'Tema scuro', icon: 'moon' },
];

export function ThemeSwitch({ initial }: { initial: ThemeChoice }) {
  const [choice, setChoice] = useState(initial);

  function choose(value: ThemeChoice) {
    setChoice(value);
    const root = document.documentElement;
    if (value === 'system') {
      delete root.dataset.theme;
      document.cookie = `${THEME_COOKIE}=; path=/; max-age=0; samesite=lax`;
    } else {
      root.dataset.theme = value;
      document.cookie = `${THEME_COOKIE}=${value}; path=/; max-age=31536000; samesite=lax`;
    }
  }

  return (
    <div className="theme-switch" role="group" aria-label="Tema">
      {CHOICES.map((item) => (
        <button key={item.value} type="button" className="icon-button" data-testid={`theme-${item.value}`} aria-pressed={choice === item.value} aria-label={item.label} title={item.label} onClick={() => choose(item.value)}>
          <Icon name={item.icon} />
        </button>
      ))}
    </div>
  );
}
