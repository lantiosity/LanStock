import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';

export type ConfirmOptions = {
  title: string;
  description?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  tone?: 'danger' | 'primary' | 'accent';
};

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<{ options: ConfirmOptions; resolve: (ok: boolean) => void } | null>(null);
  const activeRef = useRef<{ options: ConfirmOptions; resolve: (ok: boolean) => void } | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      // 若已有未关闭的确认框，先按取消处理，避免 Promise 悬空
      if (activeRef.current) activeRef.current.resolve(false);
      const entry = { options, resolve };
      activeRef.current = entry;
      setRequest(entry);
    });
  }, []);

  const finish = (value: boolean) => {
    const entry = activeRef.current;
    activeRef.current = null;
    setRequest(null);
    entry?.resolve(value);
  };

  const options = request?.options;
  const tone = options?.tone ?? 'danger';
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Modal
        open={Boolean(request)}
        onOpenChange={(open) => {
          if (!open) finish(false);
        }}
        size="sm"
        eyebrow="请确认"
        title={
          <span className="confirm-title">
            {tone === 'danger' && (
              <span className="confirm-icon" aria-hidden="true">
                <AlertTriangle size={20} />
              </span>
            )}
            {options?.title ?? ''}
          </span>
        }
        description={options?.description}
        footer={
          <>
            <Button variant="secondary" onClick={() => finish(false)}>
              {options?.cancelText ?? '取消'}
            </Button>
            <Button
              variant={tone === 'danger' ? 'danger' : tone === 'accent' ? 'accent' : 'primary'}
              onClick={() => finish(true)}
              autoFocus
            >
              {options?.confirmText ?? '确认'}
            </Button>
          </>
        }
      >
        {null}
      </Modal>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm 必须在 ConfirmProvider 内使用');
  return ctx;
}
