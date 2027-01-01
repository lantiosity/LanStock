import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '../..');
const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@capacitor/core');
  vi.resetModules();
});

describe('Android 导出与备份原生文件保存', () => {
  it('原生 FileExport 插件已注册并通过 MediaStore/FileProvider 保存导出文件', () => {
    const mainActivity = read('android', 'app', 'src', 'main', 'java', 'cn', 'lanstock', 'app', 'MainActivity.java');
    expect(mainActivity).toContain('registerPlugin(FileExportPlugin.class);');
    const plugin = read('android', 'app', 'src', 'main', 'java', 'cn', 'lanstock', 'app', 'FileExportPlugin.java');
    expect(plugin).toContain('@CapacitorPlugin(name = "FileExport")');
    expect(plugin).toContain('public void saveFile(PluginCall call)');
    expect(plugin).toContain('MediaStore.Downloads.EXTERNAL_CONTENT_URI');
    expect(plugin).toContain('private static final String EXPORT_SUBDIR = "LanStock"');
    expect(plugin).toContain('Environment.DIRECTORY_DOWNLOADS + "/" + EXPORT_SUBDIR + "/"');
    expect(plugin).toContain('MediaStore.MediaColumns.IS_PENDING');
    expect(plugin).toContain('MediaStore.MediaColumns.DISPLAY_NAME');
    expect(plugin).toContain('int semicolon = mime.indexOf');
    expect(plugin).toContain('toLowerCase(Locale.ROOT)');
    expect(plugin).toContain('Build.VERSION_CODES.Q');
    expect(plugin).toContain('FileProvider.getUriForFile');
    expect(plugin).toContain('Intent.ACTION_SEND');
    expect(plugin).toContain('Intent.FLAG_GRANT_READ_URI_PERMISSION');
    expect(plugin).toContain('decodeBase64ToStream');
    expect(plugin).toContain('startActivityForResult');
    expect(plugin).toContain('@ActivityCallback');
    expect(plugin).toContain('Activity.RESULT_OK');
    expect(plugin).toContain('Activity.RESULT_CANCELED');
    expect(plugin).toContain('Intent.ACTION_CREATE_DOCUMENT');
    expect(plugin).toContain('handleDocumentResult');
    expect(plugin).toContain('pendingExports');
    expect(plugin).toContain('已取消保存，未完成文件导出');
    expect(plugin).toContain('Files.move');
    expect(plugin).toContain('OutOfMemoryError');
    expect(plugin).not.toContain('Base64.decode');
    expect(plugin).not.toContain('rawBase64.replaceAll');
    expect(plugin).toContain('sanitizeFileName');
    expect(plugin).toContain('call.reject');
    expect(plugin).toContain('MAX_EXPORT_BASE64_CHARS');
    expect(plugin).toContain('new Thread');
    const filePaths = read('android', 'app', 'src', 'main', 'res', 'xml', 'file_paths.xml');
    expect(filePaths).toContain('<external-files-path name="exports" path="Download/LanStock/" />');
    expect(filePaths).toContain('<cache-path name="updates" path="updates/" />');
  });

  it('downloadBlob 在 Android 上调用原生插件，成功保存并正确编码 Blob；插件失败时向上抛错', async () => {
    vi.stubEnv('VITE_TARGET', 'android');
    const saveFile = vi.fn().mockResolvedValue({ saved: true });
    const registerPlugin = vi.fn(() => ({ saveFile }));
    vi.doMock('@capacitor/core', () => ({ registerPlugin }));
    const { blobToBase64, downloadBlob } = await import('../../src/lib/format');
    expect(await blobToBase64(new Blob(['hello world']))).toBe(Buffer.from('hello world').toString('base64'));
    expect(await blobToBase64(new Blob(['库存']))).toBe(Buffer.from('库存', 'utf8').toString('base64'));
    await downloadBlob(new Blob(['{"ok":true}'], { type: 'application/json' }), 'lanstock-backup.json');
    expect(registerPlugin).toHaveBeenCalledWith('FileExport');
    expect(saveFile).toHaveBeenCalledWith({
      fileName: 'lanstock-backup.json',
      mimeType: 'application/json',
      base64: Buffer.from('{"ok":true}').toString('base64')
    });
  });

  it('Android 原生保存拒绝或返回未保存时 Promise 必须拒绝，阻止后续压缩', async () => {
    vi.stubEnv('VITE_TARGET', 'android');
    const saveFile = vi.fn().mockRejectedValue(new Error('磁盘空间不足'));
    vi.doMock('@capacitor/core', () => ({ registerPlugin: vi.fn(() => ({ saveFile })) }));
    const { downloadBlob } = await import('../../src/lib/format');
    await expect(downloadBlob(new Blob(['x']), 'backup.json')).rejects.toThrow(/保存文件失败：磁盘空间不足/);

    saveFile.mockResolvedValue({ saved: false });
    await expect(downloadBlob(new Blob(['x']), 'backup.json')).rejects.toThrow(/保存文件失败/);
  });

  it('导出入口全部等待下载完成，压缩仅在备份保存成功后执行', () => {
    const format = read('src', 'lib', 'format.ts');
    expect(format).toContain("import.meta.env.VITE_TARGET === 'android'");
    expect(format).toContain("registerPlugin<{");
    expect(format).toContain("}>('FileExport')");
    expect(format).toContain('export async function downloadBlob');

    const exporters = read('src', 'lib', 'exporters.ts');
    expect(exporters).toContain('await downloadBlob(buildCsvBlob(INVENTORY_EXPORT_COLUMNS');
    expect(exporters).toContain('export async function downloadTemplateCsv');
    expect(exporters).toContain('await downloadBlob(new Blob([csv]');
    expect(exporters).toContain('export async function downloadJsonFile');
    expect(exporters).toContain('await downloadBlob(new Blob([JSON.stringify(data, null, 2)]');

    const capacity = read('src', 'components', 'DataCapacityCard.tsx');
    expect(capacity).toContain('await downloadJsonFile(buildLocalBackupPayload(snapshot, settings.workspaceName), backupFileName());');
    expect(capacity.indexOf('await downloadJsonFile')).toBeGreaterThan(-1);
    expect(capacity.indexOf('await downloadJsonFile')).toBeLessThan(capacity.indexOf('await repo.compactHistory'));

    const dataCenter = read('src', 'pages', 'DataCenter.tsx');
    expect(dataCenter).toContain('await downloadJsonFile(');
    for (const file of [
      ['src', 'pages', 'DataCenter.tsx'],
      ['src', 'pages', 'inbound', 'OrderImport.tsx'],
      ['src', 'pages', 'outbound', 'BomOutbound.tsx'],
      ['src', 'pages', 'outbound', 'BulkOutbound.tsx']
    ]) {
      const source = read(...file);
      expect(source).toMatch(/downloadTemplateCsv\('[^']+'\)\.catch\(\(err\) => toast\.error\('模板下载失败'/);
    }
  });
});
