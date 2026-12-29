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
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Android 自动更新辅助插件：
 * - 从 Gitee、GitHub 官方及其可信镜像（仅 HTTPS 白名单地址）下载 APK 并校验 SHA-256；
 * - 接收已由 JS 端测速排序的多个来源地址，任一来源失败时自动尝试下一来源；
 * - 调用系统安装程序安装同包名、同签名的 APK；用户需允许「安装未知应用」。
 * 下载与校验在后台线程执行，文件只保存在应用私有缓存目录。
 */
@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {
    private static final long MAX_APK_BYTES = 150L * 1024 * 1024;
    private static final int MAX_REDIRECTS = 6;
    private static final String GITHUB_DOWNLOAD_PREFIX = "https://github.com/lantiosity/LanStock/releases/download/";
    private static final String GITEE_REPO_PATH = "/ytisoitnal/lanstock/";
    private static final String[] MIRROR_DOWNLOAD_PREFIXES = {
        "https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/",
        "https://gh-proxy.org/https://github.com/lantiosity/LanStock/releases/download/",
        "https://ghproxy.net/https://github.com/lantiosity/LanStock/releases/download/"
    };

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
            if (!isTrustedDownloadUrl(candidate)) {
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
        final List<String> downloadUrls = new ArrayList<>(candidates);
        new Thread(() -> {
            File temp = null;
            try {
                File dir = new File(getContext().getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("无法创建更新缓存目录");
                File target = new File(dir, fileName);
                temp = new File(dir, fileName + ".download");
                if (temp.exists() && !temp.delete()) throw new Exception("无法清理旧的下载缓存");
                Exception lastError = null;
                for (String sourceUrl : downloadUrls) {
                    temp = new File(dir, fileName + ".download");
                    if (temp.exists() && !temp.delete()) throw new Exception("无法清理旧的下载缓存");
                    try {
                        downloadToFile(sourceUrl, temp, sha256);
                        lastError = null;
                        break;
                    } catch (Exception error) {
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
                if (target.exists() && !target.delete()) throw new Exception("无法替换旧的更新包");
                if (!temp.renameTo(target)) throw new Exception("无法保存更新包");
                temp = null;
                JSObject result = new JSObject();
                result.put("path", target.getAbsolutePath());
                call.resolve(result);
            } catch (Exception error) {
                if (temp != null) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                String message = error.getMessage();
                call.reject(message != null && !message.isEmpty() ? message : "下载更新包失败，请稍后重试");
            }
        }, "LanStockUpdateDownload").start();
    }

    /** 校验初始下载地址：仅允许 Gitee / GitHub 官方安装包或内置 GitHub 镜像代理的对应包地址。 */
    private static boolean isTrustedDownloadUrl(String rawUrl) {
        if (rawUrl == null || !rawUrl.startsWith("https://")) return false;
        try {
            URL url = new URL(rawUrl);
            if (!"https".equalsIgnoreCase(url.getProtocol()) || url.getUserInfo() != null) return false;
            String host = url.getHost().toLowerCase(Locale.ROOT);
            if (host.equals("github.com")) {
                return rawUrl.startsWith(GITHUB_DOWNLOAD_PREFIX);
            }
            for (String prefix : MIRROR_DOWNLOAD_PREFIXES) {
                if (rawUrl.startsWith(prefix)) return true;
            }
            if (host.equals("gitee.com")) {
                String path = url.getPath().toLowerCase(Locale.ROOT);
                return path.startsWith(GITEE_REPO_PATH + "releases/download/")
                    || path.startsWith(GITEE_REPO_PATH + "attach_files/");
            }
            return false;
        } catch (Exception error) {
            return false;
        }
    }

    /** 重定向允许的下载域名：GitHub / Gitee 官方 CDN 与内置镜像主机。 */
    private static boolean isAllowedHost(String host) {
        if (host == null) return false;
        String normalized = host.toLowerCase(Locale.ROOT);
        return normalized.equals("github.com")
            || normalized.endsWith(".githubusercontent.com")
            || normalized.equals("gitee.com")
            || normalized.endsWith(".gitee.com")
            || normalized.endsWith(".giteeusercontent.com")
            || normalized.equals("gh-proxy.com")
            || normalized.equals("gh-proxy.org")
            || normalized.equals("ghproxy.net");
    }

    private static HttpURLConnection openConnection(String startUrl) throws Exception {
        String current = startUrl;
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
            URL url = new URL(current);
            if (!"https".equalsIgnoreCase(url.getProtocol()) || !isAllowedHost(url.getHost())) {
                throw new Exception("更新包地址不受信任");
            }
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(60_000);
            connection.setRequestProperty("Accept", "application/octet-stream");
            connection.setRequestProperty("User-Agent", "LanStock-Updater");
            int status = connection.getResponseCode();
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isEmpty()) throw new Exception("更新包下载重定向无效");
                URL next = new URL(url, location);
                current = next.toString();
                continue;
            }
            if (status != 200) {
                connection.disconnect();
                throw new Exception("下载更新包失败（HTTP " + status + "）");
            }
            return connection;
        }
        throw new Exception("更新包下载重定向次数过多");
    }

    private static void downloadToFile(String url, File target, String expectedSha256) throws Exception {
        HttpURLConnection connection = openConnection(url);
        try (InputStream raw = connection.getInputStream();
             InputStream input = new BufferedInputStream(raw);
             OutputStream output = new FileOutputStream(target)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            long total = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                total += read;
                if (total > MAX_APK_BYTES) throw new Exception("更新包体积超出限制");
                digest.update(buffer, 0, read);
                output.write(buffer, 0, read);
            }
            output.flush();
            StringBuilder hex = new StringBuilder();
            for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            if (!hex.toString().equals(expectedSha256.toLowerCase(Locale.ROOT))) {
                throw new Exception("更新包校验失败（SHA-256 不匹配）");
            }
        } catch (Exception error) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            throw error;
        } finally {
            connection.disconnect();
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
