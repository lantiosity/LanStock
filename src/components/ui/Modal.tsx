import type { ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '@/lib/cn';

type ModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  eyebrow?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  hideClose?: boolean;
};

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  eyebrow,
  children,
  footer,
  size = 'md',
  className,
  hideClose = false
}: ModalProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay" />
        <Dialog.Content className={cn('modal-content', `modal-${size}`, className)}>
          <div className="modal-head">
            <div className="modal-heading">
              {eyebrow && <div className="eyebrow">{eyebrow}</div>}
              <Dialog.Title className="modal-title">{title}</Dialog.Title>
              {description ? (
                <Dialog.Description className="modal-desc">{description}</Dialog.Description>
              ) : (
                <Dialog.Description className="sr-only">{typeof title === 'string' ? title : '对话框'}</Dialog.Description>
              )}
            </div>
            {!hideClose && (
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="关闭">
                  <X size={18} />
                </button>
              </Dialog.Close>
            )}
          </div>
          <div className="modal-body">{children}</div>
          {footer && <div className="modal-foot">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type DrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  eyebrow?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
};

/** 右侧详情抽屉（移动端自动变为全屏底部抽屉）。 */
export function Drawer({ open, onOpenChange, title, eyebrow, children, footer, className }: DrawerProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay drawer-overlay" />
        <Dialog.Content className={cn('drawer-panel', className)}>
          <div className="drawer-head">
            <div className="modal-heading">
              {eyebrow && <div className="eyebrow">{eyebrow}</div>}
              <Dialog.Title className="modal-title">{title}</Dialog.Title>
              <Dialog.Description className="sr-only">{typeof title === 'string' ? title : '详情'}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="icon-btn" aria-label="关闭">
                <X size={18} />
              </button>
            </Dialog.Close>
          </div>
          <div className="drawer-body">{children}</div>
          {footer && <div className="drawer-foot">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
