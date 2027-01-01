import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(
  new URL('../../android/app/src/main/java/cn/lanstock/app/LabelPrinterPlugin.java', import.meta.url),
  'utf8'
);

describe('Android 标签打印插件生命周期约束', () => {
  it('仅暂停当前离屏 WebView 实例，不调用进程级定时器或缓存开关', () => {
    expect(source).not.toMatch(/\.pauseTimers\s*\(/);
    expect(source).not.toMatch(/\.resumeTimers\s*\(/);
    expect(source).not.toMatch(/\.clearCache\s*\(/);
    expect(source).toMatch(/webView\.onPause\s*\(\)/);
  });

  it('并发占用状态使用原子类型并在所有失败分支复位', () => {
    expect(source).toContain('AtomicBoolean printBusy');
    expect(source).toContain('printBusy.compareAndSet(false, true)');
    expect(source).not.toMatch(/\bprintBusy\s*=\s*(?:true|false)\b/);
    expect(source.match(/printBusy\.set\(false\)/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });

  it('仅主框架加载失败才终止打印任务', () => {
    expect(source).toContain('request != null && !request.isForMainFrame()');
  });
});
