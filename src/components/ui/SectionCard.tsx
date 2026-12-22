import type { ReactNode } from 'react';

export interface SectionHeaderProps {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function SectionHeader({ title, description, action, className }: SectionHeaderProps) {
  return (
    <div
      className={['flex flex-wrap items-start justify-between gap-3', className]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-base font-bold text-ink">{title}</h3>
        {description ? (
          <p className="m-0 mt-0.5 text-xs leading-5 text-ink-secondary">{description}</p>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
    </div>
  );
}

export interface SectionCardProps {
  title?: string;
  description?: string;
  headerAction?: ReactNode;
  footer?: ReactNode;
  surface?: 'elevated' | 'subtle';
  padded?: boolean;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

export function SectionCard({
  title,
  description,
  headerAction,
  footer,
  surface = 'elevated',
  padded = true,
  className,
  bodyClassName,
  children,
}: SectionCardProps) {
  const surfaceCls =
    surface === 'subtle' ? 'bg-surface-2 border-hairline' : 'bg-surface border-hairline shadow-2xs';
  const hasChrome = Boolean(title || headerAction || footer);

  if (!hasChrome) {
    return (
      <section
        className={['rounded-xl border', surfaceCls, padded ? 'p-4' : '', className, bodyClassName]
          .filter(Boolean)
          .join(' ')}
      >
        {children}
      </section>
    );
  }

  return (
    <section className={['rounded-xl border', surfaceCls, className].filter(Boolean).join(' ')}>
      {title || headerAction ? (
        <div
          className={[
            'flex flex-wrap items-start justify-between gap-3 border-b border-hairline',
            padded ? 'px-4 py-3' : 'px-4 py-3',
          ].join(' ')}
        >
          <div className="min-w-0 flex-1">
            {title ? <h4 className="m-0 text-sm font-semibold text-ink">{title}</h4> : null}
            {description ? (
              <p className="m-0 mt-0.5 text-xs leading-5 text-ink-secondary">{description}</p>
            ) : null}
          </div>
          {headerAction ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{headerAction}</div>
          ) : null}
        </div>
      ) : null}
      <div className={[padded ? 'p-4' : '', bodyClassName].filter(Boolean).join(' ')}>
        {children}
      </div>
      {footer ? (
        <div className="border-t border-hairline bg-surface-2 px-4 py-3">{footer}</div>
      ) : null}
    </section>
  );
}

export interface FieldRowProps {
  label: string;
  description?: string;
  children: ReactNode;
  className?: string;
}

export function FieldRow({ label, description, children, className }: FieldRowProps) {
  return (
    <div
      className={['flex flex-wrap items-center justify-between gap-3', className]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-ink">{label}</div>
        {description ? (
          <p className="m-0 mt-0.5 text-[11px] leading-4 text-ink-secondary">{description}</p>
        ) : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
