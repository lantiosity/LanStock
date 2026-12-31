import styles from './sync-center.module.css';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import type { SyncConfig } from '@/types';
import { repo } from '@/db/repository';
import { useSync } from '@/context/SyncContext';
import { useToast } from '@/context/ToastContext';
import { InlineAlert, Switch } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: SyncConfig;
};

/**
 * 同步安全设置弹窗：修改加密开关或口令后立即同步一次，
 * 以新设置重新加密远端文件。保存时先读取持久化配置，避免旧 props 误判无变化。
 */
export function SyncSecurityModal({ open, onOpenChange, config }: Props) {
  const { syncNow } = useSync();
  const toast = useToast();
  const configRef = useRef(config);
  configRef.current = config;
  const [secEncryption, setSecEncryption] = useState(config.encryption);
  const [secPass, setSecPass] = useState('');
  const [secPass2, setSecPass2] = useState('');
  const [secError, setSecError] = useState('');
  const [secBusy, setSecBusy] = useState(false);

  // 每次从关闭切换为打开时重置表单；打开期间其它同步状态刷新不打断正在输入的口令。
  useEffect(() => {
    if (!open) return;
    const latest = configRef.current;
    setSecEncryption(latest.encryption);
    setSecPass('');
    setSecPass2('');
    setSecError('');
  }, [open]);

  const handleSave = async () => {
    setSecError('');
    setSecBusy(true);
    try {
      // 以当前持久化配置为准：上一次写入成功但界面刷新失败、或其他标签页刚更新设置时，
      // 组件 props 可能仍是旧设置，不能据此判断“无变化”或用错旧口令解密。
      const latest = (await repo.getSyncConfig()) ?? configRef.current;
      const keepExisting = latest.encryption && latest.passphrase && secPass === '' && secPass2 === '';
      let newPass = '';
      if (secEncryption) {
        if (keepExisting) newPass = latest.passphrase;
        else {
          if (secPass.length < 8) {
            setSecError('新的同步口令至少需要 8 位字符');
            return;
          }
          if (secPass !== secPass2) {
            setSecError('两次输入的新同步口令不一致');
            return;
          }
          newPass = secPass;
        }
      }
      const changed = secEncryption !== latest.encryption || (secEncryption && newPass !== latest.passphrase);
      if (!changed) {
        toast.info('没有修改任何安全设置');
        onOpenChange(false);
        return;
      }
      // 优先用本机旧口令读取远端；若其他设备已改用新口令，则回退尝试刚输入的新口令。
      const decodeCandidates: string[] = [];
      if (latest.encryption && latest.passphrase) decodeCandidates.push(latest.passphrase);
      if (secEncryption && newPass && !decodeCandidates.includes(newPass)) decodeCandidates.push(newPass);
      const decodePassphrase = decodeCandidates[0] ?? (secEncryption ? newPass : latest.passphrase);
      const outcome = await syncNow(
        {
          encryption: secEncryption,
          passphrase: newPass,
          decodePassphrase,
          ...(decodeCandidates.length > 0 ? { decodePassphrases: decodeCandidates } : {})
        },
        { quiet: true }
      );
      if (outcome.ok) {
        toast.success(
          '安全设置已更新',
          secEncryption
            ? '仓库中的同步文件已使用新的设置重新写入；其他设备也需要使用相同的同步口令。'
            : '加密已关闭，新的同步文件将以明文写入仓库。'
        );
        onOpenChange(false);
      } else {
        setSecError(outcome.error ?? '更新安全设置失败，请确认当前口令可解密远端数据');
      }
    } finally {
      setSecBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!secBusy) onOpenChange(next);
      }}
      size="md"
      eyebrow="同步安全"
      title="安全与同步口令"
      description="修改加密方式或口令后会立即同步一次，以便用新设置重新加密远端文件。"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={secBusy}>
            取消
          </Button>
          <Button loading={secBusy} icon={<ShieldCheck size={16} />} onClick={() => void handleSave()}>
            保存并同步
          </Button>
        </>
      }
    >
      <div className={styles['security-modal']}>
        {secError && (
          <InlineAlert tone="danger" icon={<AlertTriangle size={17} />} title="安全设置未能更新">
            {secError}
          </InlineAlert>
        )}
        <div className={styles['security-toggle-row']}>
          <div>
            <strong><Lock size={15} /> 端到端加密（AES-256-GCM）</strong>
            <small>{config.encryption ? '当前已启用，仓库中保存的是密文。' : '当前为明文模式，任何能访问仓库的人都能读取同步数据。'}</small>
          </div>
          <Switch checked={secEncryption} onCheckedChange={setSecEncryption} disabled={secBusy} label="端到端加密" />
        </div>
        {secEncryption ? (
          <div className={styles['passphrase-grid']}>
            <Field
              label="新同步口令"
              htmlFor="sec-pass"
              hint={config.encryption && config.passphrase ? '留空表示继续使用当前口令。至少 8 位。' : '至少 8 位字符，所有设备必须一致。'}
            >
              <Input id="sec-pass" type="password" value={secPass} onChange={(e) => setSecPass(e.target.value)} placeholder={config.encryption ? '留空表示不修改' : '输入至少 8 位的口令'} autoComplete="new-password" />
            </Field>
            <Field label="确认新同步口令" htmlFor="sec-pass2">
              <Input id="sec-pass2" type="password" value={secPass2} onChange={(e) => setSecPass2(e.target.value)} placeholder="再输入一次" autoComplete="new-password" />
            </Field>
          </div>
        ) : (
          <InlineAlert tone="warning" icon={<AlertTriangle size={17} />} title="关闭加密会降低安全性">
            本次保存后，新的同步文件将以明文写入仓库。其它设备若仍使用旧口令，需要重新绑定并关闭加密后才能继续同步。
          </InlineAlert>
        )}
        <div className={styles['security-modal-note']}>
          <KeyRound size={15} />
          <span>
            口令只保存在当前设备本地。修改口令时，当前设备会用旧口令读取远端数据，再用新口令重新加密；<strong>其它设备必须同时改为新口令</strong>才能继续同步。若忘记口令，只能新建一个同步仓库重新开始。
          </span>
        </div>
      </div>
    </Modal>
  );
}
