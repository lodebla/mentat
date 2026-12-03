'use client';

// Mentat's small component kit. Every surface builds from these and from the classes in styles.css;
// names, roles and labels stay plain HTML so the end-to-end tests keep addressing controls by role, label and test id.

import { Fragment, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';

/** A «a · b · c» line that wraps between its parts only, each «·» staying with the part before it; the text is unchanged. */
export function DotSeparated({ text }: { text: string }) {
  const parts = text.split(' · ');
  return parts.map((part, index) => (
    <Fragment key={index}>{index > 0 && ' '}<span className="dot-part">{part}{index < parts.length - 1 && ' ·'}</span></Fragment>
  ));
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'accent';

const TONE_ICON: Record<Tone, IconName> = {
  neutral: 'info',
  info: 'info',
  accent: 'sparkle',
  success: 'success',
  warning: 'alert',
  danger: 'error',
};

export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  /** Small count or state shown after the label (e.g. «3»). */
  readonly badge?: ReactNode;
  readonly testId?: string;
}

/**
 * WAI-ARIA tabs: arrow keys move between tabs, Home/End jump to the ends, the selected tab is the only one in the Tab order.
 * Only the selected panel is rendered (see TabPanel), so hidden panels never collide with visible text.
 */
export function Tabs({ label, items, value, onChange, idBase, orientation = 'horizontal', className }: {
  label: string;
  items: readonly TabItem[];
  value: string;
  onChange: (id: string) => void;
  idBase: string;
  orientation?: 'horizontal' | 'vertical';
  className?: string;
}) {
  const refs = useRef(new Map<string, HTMLButtonElement>());
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = items.findIndex((item) => item.id === value);
    const step: Readonly<Record<string, number>> = orientation === 'horizontal' ? { ArrowRight: 1, ArrowLeft: -1 } : { ArrowDown: 1, ArrowUp: -1 };
    let target: number | null = null;
    const delta = step[event.key];
    if (delta !== undefined) target = (index + delta + items.length) % items.length;
    if (event.key === 'Home') target = 0;
    if (event.key === 'End') target = items.length - 1;
    if (target === null) return;
    event.preventDefault();
    const item = items[target]!;
    onChange(item.id);
    refs.current.get(item.id)?.focus();
  }
  return (
    <div role="tablist" aria-label={label} aria-orientation={orientation} className={['tabs', orientation === 'vertical' ? 'tabs-vertical' : '', className ?? ''].join(' ').trim()} onKeyDown={onKeyDown}>
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(node) => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id); }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${item.id}`}
            aria-selected={selected}
            aria-controls={selected ? `${idBase}-panel-${item.id}` : undefined}
            tabIndex={selected ? 0 : -1}
            data-testid={item.testId}
            onClick={() => onChange(item.id)}
          >
            {item.icon && <Icon name={item.icon} />}
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null && <span className="tab-badge">{item.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idBase, id, children, className }: { idBase: string; id: string; children: ReactNode; className?: string }) {
  return (
    <div role="tabpanel" id={`${idBase}-panel-${id}`} aria-labelledby={`${idBase}-tab-${id}`} className={['tab-panel', className ?? ''].join(' ').trim()}>
      {children}
    </div>
  );
}

export function Badge({ tone = 'neutral', dot = false, children, title }: { tone?: Tone; dot?: boolean; children: ReactNode; title?: string }) {
  return <span className="badge" data-tone={tone} title={title}>{dot && <span className="badge-dot" aria-hidden="true" />}{children}</span>;
}

/** A framed message with an icon. `role` defaults to none: pass role="status" or role="alert" only for live feedback. */
export function Callout({ tone = 'info', title, children, action, role, icon, testId, className }: {
  tone?: Tone;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  role?: 'status' | 'alert' | 'note';
  icon?: IconName;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={['callout', className ?? ''].join(' ').trim()} data-tone={tone} role={role} data-testid={testId}>
      <Icon name={icon ?? TONE_ICON[tone]} />
      <div className="callout-body">
        {title && <p className="callout-title">{title}</p>}
        {children}
      </div>
      {action && <div className="callout-action">{action}</div>}
    </div>
  );
}

/** A titled region of a page. The heading level follows the page outline (h2 by default). */
export function Card({ title, as: Heading = 'h2', description, actions, children, className, id, label, testId, headingId }: {
  title?: ReactNode;
  as?: 'h2' | 'h3' | 'h4';
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  id?: string;
  label?: string;
  testId?: string;
  headingId?: string;
}) {
  const generated = useId();
  const titleId = headingId ?? `${generated}-title`;
  return (
    <section className={['card', className ?? ''].join(' ').trim()} id={id} data-testid={testId}
      aria-label={label} aria-labelledby={label ? undefined : title ? titleId : undefined}>
      {(title || actions || description) && (
        <header className="card-header">
          <div className="card-heading">
            {title && <Heading id={titleId}>{title}</Heading>}
            {description && <p className="card-description">{description}</p>}
          </div>
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function PageHeader({ title, description, actions, icon }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; icon?: IconName }) {
  return (
    <header className="page-header">
      {icon && <span className="page-header-icon"><Icon name={icon} size={20} /></span>}
      <div className="page-header-text">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-header-actions">{actions}</div>}
    </header>
  );
}

export function EmptyState({ icon = 'sparkle', title, children, action }: { icon?: IconName; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon"><Icon name={icon} size={20} /></span>
      <p className="empty-state-title">{title}</p>
      {children && <div className="empty-state-text">{children}</div>}
      {action && <div className="empty-state-action">{action}</div>}
    </div>
  );
}

/**
 * Label, control, hint and error stacked with the right spacing. The control is passed as children and keeps its own id;
 * give it aria-describedby={fieldHintIds(id, …)} so hint and error are announced.
 */
export function Field({ id, label, hint, error, count, max, children, className }: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  count?: number;
  max?: number;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={['field', className ?? ''].join(' ').trim()} data-invalid={error ? true : undefined}>
      <div className="field-label-row">
        <label htmlFor={id}>{label}</label>
        {max !== undefined && count !== undefined && (
          <span className="field-count" data-near={count > max * 0.9 || undefined} aria-hidden="true">{count}/{max}</span>
        )}
      </div>
      {children}
      {hint && !error && <p className="field-hint" id={`${id}-hint`}>{hint}</p>}
      {error && <p className="field-error" id={`${id}-error`}><Icon name="error" />{error}</p>}
    </div>
  );
}

export function fieldHintIds(id: string, { hint, error }: { hint?: unknown; error?: unknown }): string | undefined {
  if (error) return `${id}-error`;
  if (hint) return `${id}-hint`;
  return undefined;
}

export function Spinner({ label }: { label?: string }) {
  return <span className="spinner" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

/** Long secondary text folded behind a summary line; open by default only when the reader must see it. */
export function Disclosure({ summary, children, defaultOpen = false, className, testId }: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <details className={['disclosure', className ?? ''].join(' ').trim()} open={defaultOpen || undefined} data-testid={testId}>
      <summary><Icon name="chevronRight" /><span>{summary}</span></summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}

/** Overflow menu on the native popover: no portal, no focus trap, light dismiss and Escape for free. */
export function Menu({ label, icon = 'more', children, text }: { label: string; icon?: IconName; children: ReactNode; text?: string }) {
  const id = useId().replaceAll(':', '');
  return (
    <div className="menu">
      <button type="button" className={text ? undefined : 'icon-button'} popoverTarget={`menu-${id}`} aria-label={text ? undefined : label} title={label}>
        <Icon name={icon} />{text && <span>{text}</span>}
      </button>
      <div id={`menu-${id}`} popover="auto" className="menu-popover" role="group" aria-label={label}>
        {children}
      </div>
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {hint && <span className="stat-hint">{hint}</span>}
    </div>
  );
}
