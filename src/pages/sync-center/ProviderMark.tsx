import styles from './sync-center.module.css';
import type { GitProviderId } from '@shared/contracts';
import { GIT_PROVIDERS } from '@/lib/sync/client';
import { cn } from '@/lib/cn';

export function ProviderMark({
  provider,
  size = 'md'
}: {
  provider: GitProviderId;
  size?: 'sm' | 'md' | 'lg';
}) {
  const p = GIT_PROVIDERS.find((x) => x.id === provider)!;
  return (
    <span
      className={cn(styles['provider-mark'], `provider-${provider}`, styles[`mark-${size}`])}
      style={{ background: p.color }}
      aria-hidden="true"
    >
      {p.shortName}
    </span>
  );
}
