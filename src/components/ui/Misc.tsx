import type { ReactNode } from 'react';
import { ArrowLeft, Inbox, Loader2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { cn } from '@/lib/cn';
import { Button } from './Button';

export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  label
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={cn('switch', checked && 'is-on')}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

export function Spinner({ size = 18, className }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={cn('spin', className)} aria-hidden="true" />;
}

export function LoadingBlock({ label = '正在加载…' }: { label?: string }) {
  return (
    <div className="loading-block">
      <Spinner size={22} />
      <span>{label}</span>
    </div>
  );
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  backTo,
  backLabel = '返回'
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  backTo?: string;
  backLabel?: string;
}) {
  return (
    <header className="page-header">
      <div className="page-header-main">
        {backTo && (
          <Link to={backTo} className="back-link">
            <ArrowLeft size={15} /> {backLabel}
          </Link>
        )}
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1 className="page-title">{title}</h1>
        {description && <p className="page-desc">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  actions,
  compact = false,
  className
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={cn('empty-state', compact && 'is-compact', className)}>
      <div className="empty-icon">{icon ?? <Inbox size={26} />}</div>
      <h3 className="empty-title">{title}</h3>
      {description && <div className="empty-desc">{description}</div>}
      {actions && <div className="empty-actions">{actions}</div>}
    </div>
  );
}

export function SectionHeading({
  title,
  description,
  actions,
  className
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('section-heading', className)}>
      <div>
        <h2 className="section-title">{title}</h2>
        {description && <p className="section-desc">{description}</p>}
      </div>
      {actions && <div className="section-actions">{actions}</div>}
    </div>
  );
}

export function InlineAlert({
  tone = 'info',
  title,
  children,
  icon,
  actions,
  className
}: {
  tone?: 'info' | 'warning' | 'danger' | 'success' | 'neutral';
  title?: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('inline-alert', `tone-${tone}`, className)} role={tone === 'danger' ? 'alert' : undefined}>
      {icon && <div className="inline-alert-icon">{icon}</div>}
      <div className="inline-alert-content">
        {title && <div className="inline-alert-title">{title}</div>}
        {children && <div className="inline-alert-text">{children}</div>}
      </div>
      {actions && <div className="inline-alert-actions">{actions}</div>}
    </div>
  );
}

export function IconButton({
  label,
  children,
  onClick,
  className,
  disabled
}: {
  label: string;
  children: ReactNode;
  onClick?: () => void;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn('icon-btn', className)}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}
