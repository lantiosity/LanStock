package cn.lanstock.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/**
 * 将 WebView 生成的导出文件（备份、CSV/XLSX、模板）真正保存到设备：
 * - Android 10+ 写入公共“下载/LanStock”目录（MediaStore，无需存储权限）；
 * - Android 8/9 写入应用外部下载目录后拉起系统分享，让用户选择保存位置或发送给其它应用。
 */
@CapacitorPlugin(name = "FileExport")
public class FileExportPlugin extends Plugin {
    private static final long MAX_EXPORT_BASE64_CHARS = 128L * 1024L * 1024L;

    @PluginMethod
    public void saveFile(PluginCall call) {
        final String rawName = call.getString("fileName");
        final String fileName = sanitizeFileName(rawName);
        if (fileName.isEmpty()) {
            call.reject("导出文件名不合法");
            return;
        }
        final String mimeType = sanitizeMimeType(call.getString("mimeType"));
        final String rawBase64 = call.getString("base64");
        if (rawBase64 == null || rawBase64.isEmpty()) {
            call.reject("导出文件内容为空");
            return;
        }
        final String contentBase64 = rawBase64.replaceAll("\\s+", "");
        if (
            contentBase64.length() > MAX_EXPORT_BASE64_CHARS ||
            contentBase64.length() % 4 != 0 ||
            !contentBase64.matches("^[A-Za-z0-9+/]+={0,2}$")
        ) {
            call.reject("导出文件内容编码无效或超过大小限制");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(contentBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException error) {
            call.reject("导出文件内容编码无效", "EXPORT_FAILED", error);
            return;
        }

        new Thread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveToPublicDownloads(call, fileName, mimeType, bytes);
                } else {
                    saveToAppDownloadsAndShare(call, fileName, mimeType, bytes);
                }
            } catch (Exception error) {
                String message = error.getMessage();
                call.reject(
                    message != null && !message.isEmpty() ? message : "保存导出文件失败，请稍后重试",
                    "EXPORT_FAILED",
                    error
                );
            }
        }, "LanStockFileExport").start();
    }

    private String sanitizeFileName(String raw) {
        if (raw == null) return "";
        String name = raw.trim().replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        if (name.isEmpty() || name.equals(".") || name.equals("..")) return "";
        if (name.length() > 160) name = name.substring(0, 160);
        return name;
    }

    private String sanitizeMimeType(String raw) {
        String mime = raw == null ? "" : raw.trim();
        if (
            mime.length() > 127 ||
            !mime.matches("^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+(?:;.*)?$")
        ) {
            return "application/octet-stream";
        }
        return mime;
    }

    private void saveToPublicDownloads(PluginCall call, String fileName, String mimeType, byte[] bytes)
        throws IOException {
        Context context = getContext();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LanStock");
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("无法在系统下载目录创建导出文件");
        try {
            OutputStream output = context.getContentResolver().openOutputStream(uri);
            if (output == null) throw new IOException("无法打开导出文件");
            try {
                output.write(bytes);
                output.flush();
            } finally {
                output.close();
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            context.getContentResolver().update(uri, done, null, null);
        } catch (Exception error) {
            try {
                context.getContentResolver().delete(uri, null, null);
            } catch (Exception ignored) {
                // 清理未完成条目失败不覆盖原始错误
            }
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(error.getMessage() != null ? error.getMessage() : "写入导出文件失败", error);
        }
        JSObject result = new JSObject();
        result.put("saved", true);
        result.put("fileName", fileName);
        result.put("location", Environment.DIRECTORY_DOWNLOADS + "/LanStock/" + fileName);
        result.put("shared", false);
        call.resolve(result);
    }

    private void saveToAppDownloadsAndShare(PluginCall call, String fileName, String mimeType, byte[] bytes)
        throws IOException {
        Context context = getContext();
        File base = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) throw new IOException("无法访问应用下载目录");
        File directory = new File(base, "LanStock");
        if (!directory.exists() && !directory.mkdirs()) throw new IOException("无法创建应用下载目录");
        if (!directory.isDirectory()) throw new IOException("应用下载目录不可用");
        final File target = new File(directory, fileName);
        try (FileOutputStream output = new FileOutputStream(target, false)) {
            output.write(bytes);
            output.flush();
        }
        final JSObject result = new JSObject();
        result.put("saved", true);
        result.put("fileName", fileName);
        result.put("location", target.getAbsolutePath());
        result.put("shared", false);
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("文件已保存到应用下载目录，但当前页面不可用，无法打开系统分享");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".fileprovider",
                    target
                );
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(mimeType);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.setClipData(ClipData.newRawUri("LanStock export", uri));
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, "保存或分享导出文件");
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(chooser);
                result.put("shared", true);
                call.resolve(result);
            } catch (Exception error) {
                String message = error.getMessage();
                call.reject(
                    message != null && !message.isEmpty() ? "无法打开系统分享：" + message : "无法打开系统分享",
                    "EXPORT_FAILED",
                    error
                );
            }
        });
    }
}
