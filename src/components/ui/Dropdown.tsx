import type { ReactNode } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { cn } from '@/lib/cn';

export const Dropdown = DropdownMenu.Root;

export function DropdownTrigger({ children, className }: { children: ReactNode; className?: string }) {
  return <DropdownMenu.Trigger asChild className={className}>{children}</DropdownMenu.Trigger>;
}

export function DropdownContent({
  children,
  align = 'end',
  sideOffset = 8,
  className
}: {
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
}) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content className={cn('menu-content', className)} align={align} sideOffset={sideOffset}>
        {children}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  );
}

export function DropdownItem({
  children,
  icon,
  onSelect,
  danger = false,
  disabled = false
}: {
  children: ReactNode;
  icon?: ReactNode;
  onSelect?: (event: Event) => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <DropdownMenu.Item
      className={cn('menu-item', danger && 'is-danger')}
      onSelect={onSelect}
      disabled={disabled}
    >
      {icon && <span className="menu-item-icon">{icon}</span>}
      <span>{children}</span>
    </DropdownMenu.Item>
  );
}

export function DropdownSeparator() {
  return <DropdownMenu.Separator className="menu-separator" />;
}

export function DropdownLabel({ children }: { children: ReactNode }) {
  return <DropdownMenu.Label className="menu-label">{children}</DropdownMenu.Label>;
}
