package cn.lanstock.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * 校验 AppUpdaterPlugin.UrlPolicy 的下载地址白名单与重定向目标校验（纯 Java 逻辑，无需网络）。
 */
@RunWith(AndroidJUnit4.class)
public class AppUpdaterUrlPolicyTest {
    private static final String GITHUB_ASSET =
        "https://github.com/lantiosity/LanStock/releases/download/v0.2.0-alpha.3/LanStock-0.2.0-alpha.3-android-universal.apk";
    private static final String GITEE_ASSET =
        "https://gitee.com/ytisoitnal/lanstock/releases/download/v0.2.0-alpha.3/LanStock-0.2.0-alpha.3-android-universal.apk";
    private static final String GITEE_ATTACH =
        "https://gitee.com/ytisoitnal/lanstock/attach_files/123456/download/LanStock-0.2.0-alpha.3-android-universal.apk";

    @Test
    public void acceptsOfficialAndBuiltInMirrorAssetUrls() {
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(GITHUB_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(GITEE_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(GITEE_ATTACH));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com:443" + GITHUB_ASSET.substring("https://github.com".length())));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(GITHUB_ASSET + "?download=1"));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://github.com/lantiosity/LanStock/releases/download/v0.2.0-alpha.3/LanStock%20x.apk"
        ));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://gh-proxy.com/" + GITHUB_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://gh-proxy.org/" + GITHUB_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://ghproxy.net/" + GITHUB_ASSET));
    }

    @Test
    public void rejectsUntrustedHostsSchemesAndUserInfo() {
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(null));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(""));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("http://github.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("ftp://github.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://evil.example.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com.evil.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com./lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com@evil.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://user:pass@github.com/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com:8443/lantiosity/LanStock/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(" " + GITHUB_ASSET));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/LanStock/releases/download/v1/a apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/LanStock/releases/download/v1/a.apk\\@evil.com"));
    }

    @Test
    public void rejectsPathsOutsideOfficialRepositoryOrWithoutAsset() {
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/OtherRepo/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/LanStock/releases/tag/v1.0.0"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/LanStock/releases/download/"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://github.com/lantiosity/LanStock/releases/download/v1//a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://gitee.com/ytisoitnal/other/releases/download/v1/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl("https://gitee.com/ytisoitnal/lanstock/raw/master/a.apk"));
    }

    @Test
    public void rejectsTraversalAndEncodedTraversalSegments() {
        String base = "https://github.com/lantiosity/LanStock/releases/download/";
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "../../other/repo/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/../v2/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "./a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "%2e%2e/%2e%2e/other/repo/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "%2E%2E/%2E%2E/other/repo/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "%252e%252e/%252e%252e/other/repo/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/%2e%2e%2f%2e%2e%2fother%2frepo%2fa.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/..%2fa.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/%5c..%5ca.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/a%00.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/%25252e%25252e/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(base + "v1/%zz.apk"));
    }

    @Test
    public void validatesEmbeddedGithubUrlInsideMirrorPath() {
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://github.com/evil/LanStock/releases/download/v1/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://github.com/lantiosity/OtherRepo/releases/download/v1/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/http://github.com/lantiosity/LanStock/releases/download/v1/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://user@github.com/lantiosity/LanStock/releases/download/v1/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/../../evil/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/%2e%2e/%2e%2e/evil/a.apk"
        ));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/" + GITHUB_ASSET + "?x=1"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com.evil.com/https://github.com/lantiosity/LanStock/releases/download/v1/a.apk"
        ));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isTrustedDownloadUrl(
            "https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/tag/v1"
        ));
    }

    @Test
    public void validatesRedirectTargetsHopByHop() {
        assertTrue(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl(GITHUB_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl(
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123?X-Amz-Signature=abc"
        ));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl(GITEE_ASSET));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://cdn.gitee.com/releases/a.apk"));
        assertTrue(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://gh-proxy.com/" + GITHUB_ASSET));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("http://objects.githubusercontent.com/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://evil.example.com/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://githubusercontent.com.evil.com/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://user@github.com/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://github.com/../../evil/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://github.com/%2e%2e/%2e%2e/evil/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://github.com/%252e%252e/evil/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://github.com:8443/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("file:///data/local/tmp/a.apk"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl("https://github.com/a.apk\\@evil.com"));
        assertFalse(AppUpdaterPlugin.UrlPolicy.isAllowedRedirectUrl(null));
    }
}
