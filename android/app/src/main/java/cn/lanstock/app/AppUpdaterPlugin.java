package cn.lanstock.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Android 自动更新辅助插件：
 * - 从 Gitee、GitHub 官方及其可信镜像（仅 HTTPS 白名单地址）下载 APK 并校验 SHA-256；
 * - 接收已由 JS 端测速排序的多个来源地址，任一来源失败时自动尝试下一来源；
 * - 下载过程通过 downloadProgress 事件回报进度，可调用 cancelDownload 取消当前下载；
 * - 调用系统安装程序安装同包名、同签名的 APK；用户需允许「安装未知应用」。
 * 下载与校验在后台线程执行，文件只保存在应用私有缓存目录。
 */
@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {
    private static final long MAX_APK_BYTES = 150L * 1024 * 1024;
    private static final int MAX_REDIRECTS = 6;
    private static final long PROGRESS_EMIT_INTERVAL_NANOS = 150_000_000L;

    private final AtomicLong downloadGeneration = new AtomicLong(0);
    private final AtomicBoolean downloadCancelled = new AtomicBoolean(false);
    private final AtomicBoolean downloadActive = new AtomicBoolean(false);
    private volatile HttpURLConnection activeConnection;

    /** 下载被取消，或被新的下载请求取代。 */
    private static final class DownloadCancelledException extends Exception {
        DownloadCancelledException() {
            super("更新包下载已取消");
        }
    }

    @PluginMethod
    public void getInstallPermission(PluginCall call) {
        JSObject result = new JSObject();
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getContext().getPackageManager().canRequestPackageInstalls();
        result.put("granted", granted);
        call.resolve(result);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        if (getActivity() == null) {
            call.reject("当前页面不可用，无法打开安装权限设置");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                Intent intent;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    );
                } else {
                    intent = new Intent(Settings.ACTION_SECURITY_SETTINGS);
                }
                getActivity().startActivity(intent);
                call.resolve();
            } catch (Exception error) {
                call.reject("无法打开安装权限设置，请在系统设置中允许本应用安装未知应用");
            }
        });
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        String fileName = call.getString("fileName", "");
        String sha256 = call.getString("sha256", "");
        List<String> candidates = new ArrayList<>();
        JSONArray urls = call.getArray("urls");
        if (urls != null) {
            for (int index = 0; index < urls.length(); index += 1) {
                Object value = urls.opt(index);
                if (value instanceof String && !((String) value).trim().isEmpty()) {
                    candidates.add(((String) value).trim());
                }
            }
        }
        String legacyUrl = call.getString("url", "");
        if (candidates.isEmpty() && legacyUrl != null && !legacyUrl.trim().isEmpty()) {
            candidates.add(legacyUrl.trim());
        }
        if (candidates.isEmpty()) {
            call.reject("缺少更新包下载地址");
            return;
        }
        Set<String> unique = new LinkedHashSet<>(candidates);
        candidates = new ArrayList<>(unique);
        for (String candidate : candidates) {
            if (!UrlPolicy.isTrustedDownloadUrl(candidate)) {
                call.reject("更新包地址不受信任");
                return;
            }
        }
        if (fileName == null || !fileName.endsWith(".apk") || fileName.contains("/") || fileName.contains("\\") || fileName.contains("..")) {
            call.reject("更新包文件名不合法");
            return;
        }
        if (sha256 == null || !sha256.matches("^[0-9a-fA-F]{64}$")) {
            call.reject("更新包缺少有效的 SHA-256 校验值");
            return;
        }
        final String downloadName = fileName;
        final String expectedSha256 = sha256;
        final List<String> downloadUrls = new ArrayList<>(candidates);
        final long generation = downloadGeneration.incrementAndGet();
        downloadCancelled.set(false);
        downloadActive.set(true);
        new Thread(() -> {
            File temp = null;
            try {
                File dir = new File(getContext().getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("无法创建更新缓存目录");
                File target = new File(dir, downloadName);
                ensureDownloadCurrent(generation);
                Exception lastError = null;
                for (String sourceUrl : downloadUrls) {
                    ensureDownloadCurrent(generation);
                    // 临时文件带代次后缀：取消或重试时旧线程的清理不会误删新下载的临时文件。
                    temp = new File(dir, downloadName + "." + generation + ".download");
                    if (temp.exists() && !temp.delete()) throw new Exception("无法清理旧的下载缓存");
                    try {
                        downloadToFile(sourceUrl, temp, expectedSha256, generation, downloadName);
                        lastError = null;
                        break;
                    } catch (DownloadCancelledException error) {
                        throw error;
                    } catch (Exception error) {
                        //noinspection ResultOfMethodCallIgnored
                        temp.delete();
                        temp = null;
                        if (!isDownloadCurrent(generation)) throw new DownloadCancelledException();
                        lastError = error;
                    }
                }
                if (lastError != null) {
                    String message = lastError.getMessage();
                    if (downloadUrls.size() > 1) {
                        throw new Exception(
                            message != null && !message.isEmpty()
                                ? "所有更新源下载失败：" + message
                                : "所有更新源下载失败，请稍后重试"
                        );
                    }
                    throw lastError;
                }
                // 只有完整下载且 SHA-256 校验通过的文件才会被移动到成品路径。
                ensureDownloadCurrent(generation);
                try {
                    Files.move(
                        temp.toPath(),
                        target.toPath(),
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE
                    );
                } catch (AtomicMoveNotSupportedException error) {
                    Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
                temp = null;
                ensureDownloadCurrent(generation);
                JSObject result = new JSObject();
                result.put("path", target.getAbsolutePath());
                call.resolve(result);
            } catch (DownloadCancelledException error) {
                if (temp != null) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject("更新包下载已取消", "CANCELLED");
            } catch (Exception error) {
                if (temp != null) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                String message = error.getMessage();
                call.reject(message != null && !message.isEmpty() ? message : "下载更新包失败，请稍后重试");
            } finally {
                if (generation == downloadGeneration.get()) {
                    downloadActive.set(false);
                }
            }
        }, "LanStockUpdateDownload-" + generation).start();
    }

    /**
     * 取消当前下载（若存在）：断开正在进行的连接并使下载线程停止。
     * 取消后不会把未完成的临时文件覆盖到成品路径；旧代次线程不会影响之后发起的新下载。
     */
    @PluginMethod
    public void cancelDownload(PluginCall call) {
        boolean hadActive = downloadActive.get();
        downloadCancelled.set(true);
        downloadGeneration.incrementAndGet();
        HttpURLConnection connection = activeConnection;
        activeConnection = null;
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (Exception ignored) {
                // 连接可能已经结束。
            }
        }
        JSObject result = new JSObject();
        result.put("cancelled", hadActive);
        call.resolve(result);
    }

    private boolean isDownloadCurrent(long generation) {
        return !downloadCancelled.get() && generation == downloadGeneration.get();
    }

    private void ensureDownloadCurrent(long generation) throws DownloadCancelledException {
        if (!isDownloadCurrent(generation)) throw new DownloadCancelledException();
    }

    private void emitProgress(long generation, String fileName, long receivedBytes, long totalBytes) {
        if (!isDownloadCurrent(generation)) return;
        JSObject event = new JSObject();
        event.put("fileName", fileName);
        event.put("receivedBytes", receivedBytes);
        event.put("totalBytes", totalBytes);
        event.put("progress", totalBytes > 0 ? (int) Math.max(0L, Math.min(100L, receivedBytes * 100L / totalBytes)) : -1);
        notifyListeners("downloadProgress", event);
    }

    /**
     * 下载地址与重定向目标的纯 Java 校验逻辑（不依赖 Android API，可在 JVM 单元测试中直接验证）。
     *
     * 校验基于严格解析后的规范化 URL 组件（协议 / 主机 / 端口 / 路径），而不是原始字符串前缀：
     * 拒绝 userinfo、非 HTTPS、非默认端口、反斜杠、控制字符、`.` / `..` 路径段（含多重编码形式）等。
     */
    static final class UrlPolicy {
        private static final int MAX_PATH_DECODE_ROUNDS = 4;
        private static final String GITHUB_DOWNLOAD_PATH_PREFIX = "/lantiosity/lanstock/releases/download/";
        private static final String GITEE_REPO_PATH = "/ytisoitnal/lanstock/";
        private static final String[] MIRROR_HOSTS = { "gh-proxy.com", "gh-proxy.org", "ghproxy.net" };
        private static final String[] GITHUB_CDN_HOST_SUFFIXES = { ".githubusercontent.com" };
        private static final String[] GITEE_HOST_SUFFIXES = { ".gitee.com", ".giteeusercontent.com" };

        private UrlPolicy() {}

        /**
         * 校验初始下载地址：仅允许 Gitee / GitHub 官方安装包或内置 GitHub 镜像代理的对应包地址。
         */
        static boolean isTrustedDownloadUrl(String rawUrl) {
            try {
                URI uri = parseStrictHttpsUri(rawUrl);
                return isTrustedDownloadUri(uri);
            } catch (Exception error) {
                return false;
            }
        }

        /** 校验重定向目标：必须是白名单主机上的 HTTPS 地址，且路径不含穿越段或异常编码。 */
        static boolean isAllowedRedirectUrl(String rawUrl) {
            try {
                URI uri = parseStrictHttpsUri(rawUrl);
                return isAllowedRedirectUri(uri);
            } catch (Exception error) {
                return false;
            }
        }

        private static URI parseStrictHttpsUri(String rawUrl) throws Exception {
            if (rawUrl == null || rawUrl.isEmpty() || !rawUrl.startsWith("https://")) {
                throw new Exception("更新包地址不受信任");
            }
            if (containsUnsafeUrlChars(rawUrl)) throw new Exception("更新包地址不受信任");
            URI uri;
            try {
                uri = new URI(rawUrl);
            } catch (URISyntaxException error) {
                throw new Exception("更新包地址不受信任");
            }
            if (
                !uri.isAbsolute()
                    || !"https".equalsIgnoreCase(uri.getScheme())
                    || uri.getRawUserInfo() != null
                    || uri.getHost() == null
                    || uri.getHost().isEmpty()
                    || uri.getRawAuthority() == null
                    || uri.getRawAuthority().indexOf('@') >= 0
                    || (uri.getPort() != -1 && uri.getPort() != 443)
            ) {
                throw new Exception("更新包地址不受信任");
            }
            String rawPath = uri.getRawPath();
            if (rawPath == null || rawPath.isEmpty() || rawPath.charAt(0) != '/') {
                throw new Exception("更新包地址不受信任");
            }
            return uri;
        }

        private static boolean isTrustedDownloadUri(URI uri) throws Exception {
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            String rawPath = uri.getRawPath();
            String decodedPath = fullyDecodePath(rawPath);
            if (hasDotSegments(rawPath) || hasDotSegments(decodedPath)) return false;
            if (host.equals("github.com")) {
                return isWithinPathPrefix(decodedPath, GITHUB_DOWNLOAD_PATH_PREFIX);
            }
            if (host.equals("gitee.com")) {
                return isWithinPathPrefix(decodedPath, GITEE_REPO_PATH + "releases/download/")
                    || isWithinPathPrefix(decodedPath, GITEE_REPO_PATH + "attach_files/");
            }
            if (isMirrorHost(host)) {
                // 镜像地址形如 https://<mirror>/https://github.com/lantiosity/LanStock/releases/download/...
                // 镜像路径内不允许任何百分号编码，并单独校验内嵌的官方 GitHub 下载地址。
                if (!rawPath.equals(decodedPath)) return false;
                URI embeddedUri = parseStrictHttpsUri(rawPath.substring(1));
                if (!"github.com".equals(embeddedUri.getHost().toLowerCase(Locale.ROOT))) return false;
                String embeddedRawPath = embeddedUri.getRawPath();
                String embeddedDecodedPath = fullyDecodePath(embeddedRawPath);
                if (hasDotSegments(embeddedRawPath) || hasDotSegments(embeddedDecodedPath)) return false;
                return isWithinPathPrefix(embeddedDecodedPath, GITHUB_DOWNLOAD_PATH_PREFIX);
            }
            return false;
        }

        private static boolean isAllowedRedirectUri(URI uri) throws Exception {
            if (!isAllowedHost(uri.getHost())) return false;
            String rawPath = uri.getRawPath();
            String decodedPath = fullyDecodePath(rawPath);
            return !hasDotSegments(rawPath) && !hasDotSegments(decodedPath);
        }

        private static boolean containsUnsafeUrlChars(String value) {
            for (int index = 0; index < value.length(); index += 1) {
                char ch = value.charAt(index);
                if (ch <= 0x20 || ch == 0x7f || ch == '\\') return true;
            }
            return false;
        }

        private static boolean hasUnsafeDecodedPathChars(String path) {
            for (int index = 0; index < path.length(); index += 1) {
                char ch = path.charAt(index);
                if (ch <= 0x1f || ch == 0x7f || ch == '\\' || ch == '?' || ch == '#') return true;
            }
            return false;
        }

        /** 反复解码路径中的百分号转义（最多 4 轮），拒绝解码后出现异常字符或仍残留编码的形式。 */
        private static String fullyDecodePath(String rawPath) throws Exception {
            String current = rawPath;
            for (int round = 0; round < MAX_PATH_DECODE_ROUNDS && current.indexOf('%') >= 0; round += 1) {
                String decoded;
                try {
                    decoded = new URI("https://example.invalid" + current).getPath();
                } catch (URISyntaxException error) {
                    throw new Exception("更新包地址不受信任");
                }
                if (decoded == null || hasUnsafeDecodedPathChars(decoded)) {
                    throw new Exception("更新包地址不受信任");
                }
                if (decoded.equals(current)) return current;
                current = decoded;
            }
            if (current.indexOf('%') >= 0) throw new Exception("更新包地址不受信任");
            return current;
        }

        private static boolean hasDotSegments(String path) {
            String[] segments = path.split("/", -1);
            for (String segment : segments) {
                if (segment.equals(".") || segment.equals("..")) return true;
            }
            return false;
        }

        private static boolean isWithinPathPrefix(String decodedPath, String prefix) {
            String path = decodedPath.toLowerCase(Locale.ROOT);
            String normalizedPrefix = prefix.toLowerCase(Locale.ROOT);
            if (!path.startsWith(normalizedPrefix)) return false;
            String remainder = path.substring(normalizedPrefix.length());
            if (remainder.isEmpty()) return false;
            String[] segments = remainder.split("/", -1);
            for (String segment : segments) {
                if (segment.isEmpty() || segment.equals(".") || segment.equals("..")) return false;
            }
            return true;
        }

        private static boolean isMirrorHost(String host) {
            for (String mirror : MIRROR_HOSTS) {
                if (mirror.equals(host)) return true;
            }
            return false;
        }

        /** 重定向允许的下载域名：GitHub / Gitee 官方 CDN 与内置镜像主机。 */
        private static boolean isAllowedHost(String host) {
            if (host == null) return false;
            String normalized = host.toLowerCase(Locale.ROOT);
            if (normalized.equals("github.com") || normalized.equals("gitee.com") || isMirrorHost(normalized)) {
                return true;
            }
            for (String suffix : GITHUB_CDN_HOST_SUFFIXES) {
                if (normalized.endsWith(suffix) && normalized.length() > suffix.length()) return true;
            }
            for (String suffix : GITEE_HOST_SUFFIXES) {
                if (normalized.endsWith(suffix) && normalized.length() > suffix.length()) return true;
            }
            return false;
        }

        private static String resolveRedirect(String currentUrl, String location) throws Exception {
            if (location == null) throw new Exception("更新包下载重定向无效");
            String trimmed = location.trim();
            if (trimmed.isEmpty() || containsUnsafeUrlChars(trimmed)) {
                throw new Exception("更新包下载重定向无效");
            }
            URI base = parseStrictHttpsUri(currentUrl);
            URI resolved;
            try {
                resolved = base.resolve(trimmed);
            } catch (IllegalArgumentException error) {
                throw new Exception("更新包下载重定向无效");
            }
            String next = resolved.toString();
            if (!isAllowedRedirectUrl(next)) {
                throw new Exception("更新包重定向地址不受信任");
            }
            return next;
        }
    }

    private HttpURLConnection openConnection(String startUrl, long generation) throws Exception {
        String current = startUrl;
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
            ensureDownloadCurrent(generation);
            URI uri = UrlPolicy.parseStrictHttpsUri(current);
            if (redirect == 0) {
                if (!UrlPolicy.isTrustedDownloadUri(uri)) throw new Exception("更新包地址不受信任");
            } else if (!UrlPolicy.isAllowedRedirectUri(uri)) {
                throw new Exception("更新包重定向地址不受信任");
            }
            URL url = uri.toURL();
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(60_000);
            connection.setRequestProperty("Accept", "application/octet-stream");
            connection.setRequestProperty("User-Agent", "LanStock-Updater");
            if (generation == downloadGeneration.get()) activeConnection = connection;
            int status;
            try {
                ensureDownloadCurrent(generation);
                status = connection.getResponseCode();
            } catch (Exception error) {
                connection.disconnect();
                if (generation == downloadGeneration.get() && activeConnection == connection) activeConnection = null;
                if (!isDownloadCurrent(generation)) throw new DownloadCancelledException();
                throw error;
            }
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (generation == downloadGeneration.get() && activeConnection == connection) activeConnection = null;
                if (location == null || location.trim().isEmpty()) throw new Exception("更新包下载重定向无效");
                current = UrlPolicy.resolveRedirect(current, location);
                continue;
            }
            if (status != 200) {
                connection.disconnect();
                if (generation == downloadGeneration.get() && activeConnection == connection) activeConnection = null;
                throw new Exception("下载更新包失败（HTTP " + status + "）");
            }
            return connection;
        }
        throw new Exception("更新包下载重定向次数过多");
    }

    private void downloadToFile(String url, File target, String expectedSha256, long generation, String fileName) throws Exception {
        HttpURLConnection connection = openConnection(url, generation);
        try (InputStream raw = connection.getInputStream();
             InputStream input = new BufferedInputStream(raw);
             OutputStream output = new FileOutputStream(target)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            long contentLength = connection.getContentLengthLong();
            if (contentLength > MAX_APK_BYTES) throw new Exception("更新包体积超出限制");
            long total = 0;
            long lastEmit = System.nanoTime();
            emitProgress(generation, fileName, 0, contentLength);
            int read;
            while ((read = input.read(buffer)) != -1) {
                ensureDownloadCurrent(generation);
                total += read;
                if (total > MAX_APK_BYTES) throw new Exception("更新包体积超出限制");
                digest.update(buffer, 0, read);
                output.write(buffer, 0, read);
                long now = System.nanoTime();
                if (now - lastEmit >= PROGRESS_EMIT_INTERVAL_NANOS) {
                    emitProgress(generation, fileName, total, contentLength);
                    lastEmit = now;
                }
            }
            ensureDownloadCurrent(generation);
            output.flush();
            StringBuilder hex = new StringBuilder();
            for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            if (!hex.toString().equals(expectedSha256.toLowerCase(Locale.ROOT))) {
                throw new Exception("更新包校验失败（SHA-256 不匹配）");
            }
            emitProgress(generation, fileName, total, contentLength > 0 ? contentLength : total);
        } catch (Exception error) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            throw error;
        } finally {
            connection.disconnect();
            if (activeConnection == connection) activeConnection = null;
        }
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        String path = call.getString("path", "");
        if (path == null || path.isEmpty()) {
            call.reject("缺少更新包路径");
            return;
        }
        File file = new File(path);
        try {
            File updatesDir = new File(getContext().getCacheDir(), "updates");
            if (!file.exists() || !file.isFile() || !file.getName().endsWith(".apk")) {
                call.reject("更新包不存在，请重新下载");
                return;
            }
            if (!file.getParentFile().getCanonicalPath().equals(updatesDir.getCanonicalPath())) {
                call.reject("更新包路径不合法");
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
                call.reject("请先允许 LanStock 安装未知应用，再点击安装更新。");
                return;
            }
            if (getActivity() == null) {
                call.reject("当前页面不可用，无法打开系统安装程序");
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            getActivity().runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW);
                    intent.setDataAndType(uri, "application/vnd.android.package-archive");
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    getActivity().startActivity(intent);
                    call.resolve();
                } catch (Exception error) {
                    call.reject("无法打开系统安装程序，请稍后重试");
                }
            });
        } catch (Exception error) {
            call.reject("无法准备更新包安装");
        }
    }
}
