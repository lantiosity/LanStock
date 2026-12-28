import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export type BadgeTone = 'neutral' | 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'outline' | 'dark';

export function Badge({
  tone = 'neutral',
  dot = false,
  children,
  className,
  title
}: {
  tone?: BadgeTone;
  dot?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={cn('badge', `badge-${tone}`, className)} title={title}>
      {dot && <span className="badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}
