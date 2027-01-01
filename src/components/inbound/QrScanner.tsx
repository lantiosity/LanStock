import { useEffect, useRef, useState } from 'react';
import { BrowserMultiFormatReader } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';
import { Camera, CameraOff, ImagePlus, Loader2, ScanLine } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/cn';

type QrScannerProps = {
  active: boolean;
  onActiveChange: (active: boolean) => void;
  onDetected: (text: string, source: 'camera' | 'image') => void;
  busy?: boolean;
  className?: string;
};

function friendlyCameraError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '摄像头权限被拒绝。请在浏览器站点权限或系统/应用权限设置中允许使用摄像头，或改用图片识别 / 扫码枪。';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '没有检测到可用的摄像头设备，请改用图片识别或扫码枪输入。';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '摄像头可能正被其他应用占用，请关闭占用程序后重试。';
  }
  if (!window.isSecureContext) {
    return '当前环境不支持摄像头采集（需要 HTTPS 或 localhost 安全上下文）。请改用图片识别或扫码枪。';
  }
  return '无法启动摄像头，请检查权限与设备后重试，或改用图片识别 / 扫码枪。';
}

/**
 * 双通道扫码组件：摄像头连续扫码（ZXing）+ 本地图片识别。
 * 兼容二维码、Code128 等一维条码；不向任何服务器上传图像。
 */
export function QrScanner({ active, onActiveChange, onDetected, busy = false, className }: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(busy);
  const onDetectedRef = useRef(onDetected);
  const onActiveChangeRef = useRef(onActiveChange);
  const lastRef = useRef<{ text: string; at: number } | null>(null);
  /** 串行化摄像头会话：上一轮的停止/清理完成前，不启动下一轮占用同一个 video 元素。 */
  const cameraGateRef = useRef<Promise<void>>(Promise.resolve());
  const [error, setError] = useState<string>('');
  const [starting, setStarting] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  useEffect(() => {
    onDetectedRef.current = onDetected;
    onActiveChangeRef.current = onActiveChange;
  }, [onDetected, onActiveChange]);

  const secureContext = typeof window !== 'undefined' && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);

  const emit = (text: string, source: 'camera' | 'image') => {
    const clean = text.trim();
    if (!clean) return;
    const now = Date.now();
    const last = lastRef.current;
    if (last && last.text === clean && now - last.at < 1800) return;
    lastRef.current = { text: clean, at: now };
    setFlash(true);
    window.setTimeout(() => setFlash(false), 420);
    onDetectedRef.current(clean, source);
  };

  useEffect(() => {
    if (!active) {
      setStarting(false);
      return;
    }
    let cancelled = false;
    let settled = false;
    let cleanupRequested = false;
    let released = false;
    let finishing: Promise<void> | null = null;
    let controls: { stop: () => unknown } | null = null;
    let videoEl: HTMLVideoElement | null = null;
    const previous = cameraGateRef.current.catch(() => undefined);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    cameraGateRef.current = previous.then(() => gate);
    const release = () => {
      if (released) return;
      released = true;
      releaseGate();
    };
    const stopAndClear = async (): Promise<void> => {
      const currentControls = controls;
      controls = null;
      if (currentControls) {
        try {
          // 部分 Android 设备的 stop() 会返回 Promise，必须异步等待并吞掉拒绝，避免 Unhandled Rejection。
          await currentControls.stop();
        } catch {
          // 即使 stop 失败，下面仍会显式停止所有轨道并解绑视频元素。
        }
      }
      const el = videoEl;
      if (!el) return;
      const stream = el.srcObject as MediaStream | null;
      try {
        el.pause();
      } catch {
        // ignore
      }
      try {
        el.srcObject = null;
      } catch {
        // ignore
      }
      if (stream && typeof stream.getTracks === 'function') {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
      }
    };
    const finishIfReady = () => {
      if (finishing || !cleanupRequested || !settled) return;
      finishing = stopAndClear().finally(release);
    };
    setError('');
    setStarting(true);
    const hints = new Map<DecodeHintType, unknown>();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.QR_CODE,
      BarcodeFormat.CODE_128,
      BarcodeFormat.CODE_39,
      BarcodeFormat.DATA_MATRIX
    ]);
    hints.set(DecodeHintType.TRY_HARDER, true);
    const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 180, delayBetweenScanSuccess: 600 });

    void (async () => {
      try {
        // 等待上一轮摄像头会话完全停止并清理视频元素后再请求新流，避免旧流晚到覆盖新流。
        await previous;
        if (cancelled) return;
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new DOMException('Insecure context', 'SecurityError');
        }
        videoEl = videoRef.current;
        if (!videoEl) return;
        controls = await reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
          videoEl,
          (result) => {
            if (cancelled || !result) return;
            if (busyRef.current) return;
            emit(result.getText(), 'camera');
          }
        );
        if (cancelled) return;
        setStarting(false);
      } catch (err) {
        if (cancelled) return;
        setStarting(false);
        setError(friendlyCameraError(err));
        onActiveChangeRef.current(false);
      } finally {
        settled = true;
        finishIfReady();
      }
    })();

    return () => {
      cancelled = true;
      cleanupRequested = true;
      setStarting(false);
      finishIfReady();
    };
    // emit 通过 ref 读取最新回调；这里仅在 active 变化时重启摄像头
  }, [active]);

  const decodeImage = async (file: File | undefined) => {
    if (!file) return;
    setImageBusy(true);
    setError('');
    const url = URL.createObjectURL(file);
    try {
      const hints = new Map<DecodeHintType, unknown>();
      hints.set(DecodeHintType.POSSIBLE_FORMATS, [
        BarcodeFormat.QR_CODE,
        BarcodeFormat.CODE_128,
        BarcodeFormat.CODE_39,
        BarcodeFormat.DATA_MATRIX
      ]);
      hints.set(DecodeHintType.TRY_HARDER, true);
      const reader = new BrowserMultiFormatReader(hints);
      const result = await reader.decodeFromImageUrl(url);
      emit(result.getText(), 'image');
    } catch {
      setError('未能从这张图片中识别出二维码。请使用更清晰、完整的二维码图片，或粘贴码内容。');
    } finally {
      URL.revokeObjectURL(url);
      setImageBusy(false);
    }
  };

  return (
    <div className={cn('qr-scanner', className)}>
      <div className={cn('qr-camera', active && 'is-on', flash && 'is-flash')}>
        <video ref={videoRef} className="qr-video" muted playsInline aria-label="扫码摄像头画面" />
        {!active && (
          <div className="qr-placeholder">
            <span className="qr-placeholder-icon"><ScanLine size={28} /></span>
            <strong>摄像头扫码</strong>
            <span>对准立创元件包装标签或 LanStock 物料标签</span>
          </div>
        )}
        {active && (
          <>
            <div className="qr-frame" aria-hidden="true">
              <span className="qr-corner tl" />
              <span className="qr-corner tr" />
              <span className="qr-corner bl" />
              <span className="qr-corner br" />
              <span className="qr-laser" />
            </div>
            <div className="qr-live-badge"><span className="live-dot" /> 正在识别{busy ? ' · 处理中' : ''}</div>
          </>
        )}
        {starting && (
          <div className="qr-starting">
            <Loader2 size={22} className="spin" />
            <span>正在启动摄像头…</span>
          </div>
        )}
      </div>

      <div className="qr-controls">
        {active ? (
          <Button variant="secondary" icon={<CameraOff size={16} />} onClick={() => onActiveChange(false)}>
            停止扫码
          </Button>
        ) : (
          <Button icon={<Camera size={16} />} onClick={() => onActiveChange(true)}>
            开启摄像头
          </Button>
        )}
        <Button
          variant="secondary"
          icon={imageBusy ? <Loader2 size={16} className="spin" /> : <ImagePlus size={16} />}
          onClick={() => fileRef.current?.click()}
          disabled={imageBusy}
        >
          从图片识别
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="sr-only"
          aria-label="选择二维码图片"
          onChange={(e) => {
            void decodeImage(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>

      {!secureContext && (
        <div className="qr-note">
          当前环境无法调用摄像头（需要 HTTPS 或 localhost 安全上下文）。你仍然可以使用图片识别，或连接 USB 扫码枪 / 粘贴二维码内容。
        </div>
      )}
      {error && (
        <div className="qr-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
