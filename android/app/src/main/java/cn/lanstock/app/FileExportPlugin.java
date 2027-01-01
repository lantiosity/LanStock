package cn.lanstock.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 将 WebView 生成的导出文件（备份、CSV/XLSX、模板）真正保存到设备：
 * - Android 10+ 写入公共“下载/LanStock”目录（MediaStore，无需存储权限）；
 * - Android 8/9 写入应用外部下载目录后拉起系统分享，用户确认分享完成后才 resolve，
 *   取消分享会拒绝 Promise，避免不可逆的压缩流程在备份未交付时继续执行。
 */
@CapacitorPlugin(name = "FileExport")
public class FileExportPlugin extends Plugin {
    private static final long MAX_EXPORT_BASE64_CHARS = 128L * 1024L * 1024L;
    private static final long MAX_EXPORT_BYTES = (MAX_EXPORT_BASE64_CHARS / 4L) * 3L;
    private static final int BUFFER_SIZE = 16 * 1024;
    private static final String EXPORT_SUBDIR = "LanStock";
    private static final Object EXPORT_LOCK = new Object();
    private final Map<String, PendingExport> pendingExports = new HashMap<>();

    private static final class PendingExport {
        final String fileName;
        final String mimeType;
        final String rawBase64;

        PendingExport(String fileName, String mimeType, String rawBase64) {
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.rawBase64 = rawBase64;
        }
    }

    @PluginMethod
    public void saveFile(PluginCall call) {
        final String fileName = sanitizeFileName(call.getString("fileName"));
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
        // 所有解码/正则/内存分配/文件写入都放到后台线程，避免主线程处理大备份时 OOM 或卡顿；
        // 解码采用流式缓冲区，不再对整个 Base64 做 replaceAll/正则匹配或整体 byte[] 拷贝。
        new Thread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveToPublicDownloads(call, fileName, mimeType, rawBase64);
                } else {
                    saveWithDocumentPicker(call, fileName, mimeType, rawBase64);
                }
            } catch (Exception error) {
                String message = error.getMessage();
                call.reject(
                    message != null && !message.isEmpty() ? message : "保存导出文件失败，请稍后重试",
                    "EXPORT_FAILED",
                    error
                );
            } catch (OutOfMemoryError error) {
                call.reject("导出文件过大，内存不足，请稍后重试", "EXPORT_FAILED", new Exception(error));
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

    /** 仅保留 type/subtype；去掉 ;charset=... 等参数，保证系统分享与 MediaStore 正确识别扩展名。 */
    private String sanitizeMimeType(String raw) {
        String mime = raw == null ? "" : raw.trim();
        int semicolon = mime.indexOf(';');
        if (semicolon >= 0) mime = mime.substring(0, semicolon).trim();
        mime = mime.toLowerCase(Locale.ROOT);
        if (
            mime.length() > 127 ||
            !mime.matches("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")
        ) {
            return "application/octet-stream";
        }
        return mime;
    }

    private void saveToPublicDownloads(PluginCall call, String fileName, String mimeType, String rawBase64)
        throws IOException {
        Context context = getContext();
        Uri uri = null;
        try {
            String relativePath = Environment.DIRECTORY_DOWNLOADS + "/" + EXPORT_SUBDIR + "/";
            String displayName = resolveUniqueMediaStoreName(context, relativePath, fileName);
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, displayName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("无法在系统下载目录创建导出文件");
            OutputStream rawOutput = context.getContentResolver().openOutputStream(uri);
            if (rawOutput == null) throw new IOException("无法打开导出文件");
            try (OutputStream output = new BufferedOutputStream(rawOutput, BUFFER_SIZE)) {
                decodeBase64ToStream(rawBase64, output);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            context.getContentResolver().update(uri, done, null, null);
            String actualName = queryDisplayName(context, uri, displayName);
            JSObject result = new JSObject();
            result.put("saved", true);
            result.put("fileName", actualName);
            result.put("location", Environment.DIRECTORY_DOWNLOADS + "/" + EXPORT_SUBDIR + "/" + actualName);
            result.put("shared", false);
            call.resolve(result);
        } catch (Exception | OutOfMemoryError error) {
            if (uri != null) {
                try {
                    context.getContentResolver().delete(uri, null, null);
                } catch (Exception ignored) {
                    // 清理未完成条目失败不覆盖原始错误
                }
            }
            if (error instanceof IOException) throw (IOException) error;
            if (error instanceof RuntimeException) throw (RuntimeException) error;
            if (error instanceof OutOfMemoryError) {
                throw new IOException("导出文件过大，内存不足，请稍后重试", error);
            }
            throw new IOException(error.getMessage() != null ? error.getMessage() : "写入导出文件失败", error);
        }
    }

    private String resolveUniqueMediaStoreName(Context context, String relativePath, String fileName) {
        for (int index = 0; index < 1000; index += 1) {
            String candidate = numberedName(fileName, index);
            if (!mediaStoreNameExists(context, relativePath, candidate)) return candidate;
        }
        return numberedName(fileName, (int) (System.currentTimeMillis() % 100000) + 1000);
    }

    private boolean mediaStoreNameExists(Context context, String relativePath, String displayName) {
        String selection =
            MediaStore.MediaColumns.RELATIVE_PATH +
            "=? AND " +
            MediaStore.MediaColumns.DISPLAY_NAME +
            "=?";
        try (
            Cursor cursor = context
                .getContentResolver()
                .query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[] { MediaStore.MediaColumns._ID },
                    selection,
                    new String[] { relativePath, displayName },
                    null
                )
        ) {
            return cursor != null && cursor.moveToFirst();
        } catch (Exception ignored) {
            // 个别厂商查询受限时退回 MediaStore 自身的重名处理，不阻塞正常导出。
            return false;
        }
    }

    private String queryDisplayName(Context context, Uri uri, String fallback) {
        try (
            Cursor cursor = context
                .getContentResolver()
                .query(uri, new String[] { MediaStore.MediaColumns.DISPLAY_NAME }, null, null, null)
        ) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {
            // 查询失败时使用分配时的名称
        }
        return fallback;
    }

    /**
     * Android 8/9 使用系统“创建文档”选择器（SAF）让用户选择保存位置：
     * 只有回调 RESULT_OK 且写入目标 Uri 成功才 resolve；取消时拒绝 Promise，不会误触发后续不可逆压缩。
     */
    private void saveWithDocumentPicker(PluginCall call, String fileName, String mimeType, String rawBase64)
        throws IOException {
        final Activity activity = getActivity();
        if (activity == null) throw new IOException("当前页面不可用，无法选择导出位置");
        final Intent createDocument = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        createDocument.addCategory(Intent.CATEGORY_OPENABLE);
        createDocument.setType(mimeType);
        createDocument.putExtra(Intent.EXTRA_TITLE, fileName);
        if (createDocument.resolveActivity(getContext().getPackageManager()) == null) {
            // 极少数裁剪系统没有文档选择器时保留系统分享回退；其回调同样等待用户完成。
            saveToLegacyShare(call, fileName, mimeType, rawBase64);
            return;
        }
        synchronized (pendingExports) {
            pendingExports.put(call.getCallbackId(), new PendingExport(fileName, mimeType, rawBase64));
        }
        activity.runOnUiThread(() -> {
            try {
                startActivityForResult(call, createDocument, "handleDocumentResult");
            } catch (Exception error) {
                synchronized (pendingExports) {
                    pendingExports.remove(call.getCallbackId());
                }
                call.reject("无法打开系统保存位置选择器，请稍后重试", "EXPORT_FAILED", error);
            }
        });
    }

    @ActivityCallback
    private void handleDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        final PendingExport pending;
        synchronized (pendingExports) {
            pending = pendingExports.remove(call.getCallbackId());
        }
        if (pending == null) {
            call.reject("导出任务已失效，请重新导出");
            return;
        }
        Uri targetUri = result != null && result.getData() != null ? result.getData().getData() : null;
        if (
            result == null ||
            result.getResultCode() == Activity.RESULT_CANCELED ||
            result.getResultCode() != Activity.RESULT_OK ||
            targetUri == null
        ) {
            call.reject("已取消保存，未完成文件导出");
            return;
        }
        final Context context = getContext();
        new Thread(() -> {
            try {
                OutputStream rawOutput = context.getContentResolver().openOutputStream(targetUri, "wt");
                if (rawOutput == null) throw new IOException("无法写入所选导出位置");
                try (OutputStream output = new BufferedOutputStream(rawOutput, BUFFER_SIZE)) {
                    decodeBase64ToStream(pending.rawBase64, output);
                }
                JSObject response = new JSObject();
                response.put("saved", true);
                response.put("fileName", pending.fileName);
                response.put("location", targetUri.toString());
                response.put("shared", false);
                call.resolve(response);
            } catch (Exception | OutOfMemoryError error) {
                try {
                    context.getContentResolver().delete(targetUri, null, null);
                } catch (Exception ignored) {
                    // 清理未完成的文档失败不覆盖原始错误
                }
                if (error instanceof OutOfMemoryError) {
                    call.reject("导出文件过大，内存不足，请稍后重试");
                } else if (error instanceof Exception) {
                    String message = ((Exception) error).getMessage();
                    call.reject(
                        message != null && !message.isEmpty() ? message : "写入导出文件失败",
                        "EXPORT_FAILED",
                        (Exception) error
                    );
                } else {
                    call.reject("写入导出文件失败");
                }
            }
        }, "LanStockFileExportWrite").start();
    }

    /** 兼容无文档选择器的裁剪系统：写入应用私有目录后拉起系统分享，等待分享回调后才 resolve。 */
    private void saveToLegacyShare(PluginCall call, String fileName, String mimeType, String rawBase64)
        throws IOException {
        Context context = getContext();
        File base = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) throw new IOException("无法访问应用下载目录");
        File directory = new File(base, EXPORT_SUBDIR);
        if (!directory.exists() && !directory.mkdirs()) throw new IOException("无法创建应用下载目录");
        if (!directory.isDirectory()) throw new IOException("应用下载目录不可用");
        final File target;
        synchronized (EXPORT_LOCK) {
            File resolved = resolveUniqueFile(directory, fileName);
            File temp = new File(directory, "." + resolved.getName() + "." + System.nanoTime() + ".tmp");
            try {
                try (OutputStream output = new BufferedOutputStream(new FileOutputStream(temp), BUFFER_SIZE)) {
                    decodeBase64ToStream(rawBase64, output);
                }
                try {
                    Files.move(
                        temp.toPath(),
                        resolved.toPath(),
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE
                    );
                } catch (AtomicMoveNotSupportedException error) {
                    Files.move(temp.toPath(), resolved.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
            } catch (Exception | OutOfMemoryError error) {
                //noinspection ResultOfMethodCallIgnored
                temp.delete();
                if (error instanceof IOException) throw (IOException) error;
                if (error instanceof OutOfMemoryError) {
                    throw new IOException("导出文件过大，内存不足，请稍后重试", error);
                }
                throw new IOException(error.getMessage() != null ? error.getMessage() : "写入导出文件失败", error);
            }
            target = resolved;
        }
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
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                // 必须等待用户实际选择分享目标；取消分享时回调 RESULT_CANCELED 并拒绝 Promise，
                // 让前端知道备份未交付，从而不继续执行不可逆的压缩。
                startActivityForResult(call, chooser, "handleShareResult");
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

    private File resolveUniqueFile(File directory, String fileName) {
        for (int index = 0; index < 1000; index += 1) {
            File candidate = new File(directory, numberedName(fileName, index));
            if (!candidate.exists()) return candidate;
        }
        return new File(directory, numberedName(fileName, (int) (System.currentTimeMillis() % 100000) + 1000));
    }

    private String numberedName(String fileName, int index) {
        if (index <= 0) return fileName;
        int dot = fileName.lastIndexOf('.');
        if (dot > 0) {
            return fileName.substring(0, dot) + " (" + index + ")" + fileName.substring(dot);
        }
        return fileName + " (" + index + ")";
    }

    @ActivityCallback
    private void handleShareResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result != null && result.getResultCode() == Activity.RESULT_OK) {
            JSObject response = new JSObject();
            response.put("saved", true);
            response.put("shared", true);
            call.resolve(response);
        } else {
            call.reject("已取消分享，未完成文件导出");
        }
    }

    /**
     * 流式校验并解码 Base64 到输出流：跳过 ASCII 空白，不复制整串、不创建完整 byte[]；
     * 非法字符、错误填充、超过上限都会立即失败，由调用方清理临时文件/MediaStore 条目。
     */
    private void decodeBase64ToStream(String raw, OutputStream out) throws IOException {
        final byte[] buffer = new byte[BUFFER_SIZE];
        int bufferLength = 0;
        final int[] quartet = new int[4];
        int quartetLength = 0;
        boolean padded = false;
        long nonWhitespace = 0;
        long decodedBytes = 0;
        for (int index = 0; index < raw.length(); index += 1) {
            char ch = raw.charAt(index);
            if (ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t') continue;
            nonWhitespace += 1;
            if (nonWhitespace > MAX_EXPORT_BASE64_CHARS) {
                throw new IOException("导出文件内容超过大小限制");
            }
            if (padded) throw new IOException("导出文件内容编码无效");
            if (ch == '=') {
                if (quartetLength < 2) throw new IOException("导出文件内容编码无效");
                quartet[quartetLength++] = -2;
                if (quartetLength == 4) {
                    if (quartet[2] == -2) {
                        if (quartet[3] != -2 || quartet[0] < 0 || quartet[1] < 0) {
                            throw new IOException("导出文件内容编码无效");
                        }
                        if (decodedBytes + 1 > MAX_EXPORT_BYTES) throw new IOException("导出文件内容超过大小限制");
                        buffer[bufferLength++] = (byte) ((quartet[0] << 2) | (quartet[1] >> 4));
                        decodedBytes += 1;
                    } else if (quartet[3] == -2) {
                        if (quartet[0] < 0 || quartet[1] < 0 || quartet[2] < 0) {
                            throw new IOException("导出文件内容编码无效");
                        }
                        if (decodedBytes + 2 > MAX_EXPORT_BYTES) throw new IOException("导出文件内容超过大小限制");
                        buffer[bufferLength++] = (byte) ((quartet[0] << 2) | (quartet[1] >> 4));
                        buffer[bufferLength++] = (byte) (((quartet[1] & 15) << 4) | (quartet[2] >> 2));
                        decodedBytes += 2;
                    } else {
                        throw new IOException("导出文件内容编码无效");
                    }
                    padded = true;
                    quartetLength = 0;
                    if (bufferLength >= BUFFER_SIZE - 4) {
                        out.write(buffer, 0, bufferLength);
                        bufferLength = 0;
                    }
                }
                continue;
            }
            int value = base64Value(ch);
            if (value < 0) throw new IOException("导出文件内容编码无效");
            quartet[quartetLength++] = value;
            if (quartetLength == 4) {
                if (quartet[0] < 0 || quartet[1] < 0 || quartet[2] < 0 || quartet[3] < 0) {
                    throw new IOException("导出文件内容编码无效");
                }
                if (decodedBytes + 3 > MAX_EXPORT_BYTES) throw new IOException("导出文件内容超过大小限制");
                buffer[bufferLength++] = (byte) ((quartet[0] << 2) | (quartet[1] >> 4));
                buffer[bufferLength++] = (byte) (((quartet[1] & 15) << 4) | (quartet[2] >> 2));
                buffer[bufferLength++] = (byte) (((quartet[2] & 3) << 6) | quartet[3]);
                decodedBytes += 3;
                quartetLength = 0;
                if (bufferLength >= BUFFER_SIZE - 4) {
                    out.write(buffer, 0, bufferLength);
                    bufferLength = 0;
                }
            }
        }
        if (quartetLength != 0 || nonWhitespace == 0) throw new IOException("导出文件内容编码无效");
        if (bufferLength > 0) out.write(buffer, 0, bufferLength);
        out.flush();
    }

    private int base64Value(char ch) {
        if (ch >= 'A' && ch <= 'Z') return ch - 'A';
        if (ch >= 'a' && ch <= 'z') return ch - 'a' + 26;
        if (ch >= '0' && ch <= '9') return ch - '0' + 52;
        if (ch == '+') return 62;
        if (ch == '/') return 63;
        return -1;
    }
}
