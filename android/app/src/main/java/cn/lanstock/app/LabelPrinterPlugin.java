package cn.lanstock.app;

import android.content.Context;
import android.graphics.Color;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 将标签 HTML 交给 Android 系统打印服务。
 *
 * Android WebView 不支持通过 window.open + window.print 打开系统打印对话框，
 * 因此使用一个离屏 WebView 渲染标签版式，再通过 PrintManager 创建打印任务；
 * 用户可在系统打印预览中选择打印机或“另存为 PDF”。
 */
@CapacitorPlugin(name = "LabelPrinter")
public class LabelPrinterPlugin extends Plugin {

    private static final int PRINT_WIDTH_CSS_PX = 733; // A4 210mm - 两侧各 8mm = 194mm @ 96dpi
    private static final int PRINT_HEIGHT_CSS_PX = 1060; // A4 297mm - 上下各 8mm = 281mm @ 96dpi
    private WebView printWebView;
    private Runnable pendingPrint;
    private final AtomicBoolean printBusy = new AtomicBoolean(false);

    @PluginMethod
    public void printHtml(PluginCall call) {
        String html = call.getString("html");
        String jobName = call.getString("jobName", "LanStock 物料标签");
        if (html == null || html.trim().isEmpty()) {
            call.reject("缺少可打印的标签内容");
            return;
        }
        if (jobName == null || jobName.trim().isEmpty()) {
            jobName = "LanStock 物料标签";
        }
        final String finalJobName = jobName;
        if (getActivity() == null) {
            call.reject("当前页面不可用，无法启动打印");
            return;
        }
        if (!printBusy.compareAndSet(false, true)) {
            call.reject("正在准备上一份标签打印，请稍候重试");
            return;
        }
        try {
            getActivity().runOnUiThread(() -> startPrint(call, html, finalJobName));
        } catch (Exception error) {
            printBusy.set(false);
            call.reject("无法启动系统打印", error.getMessage(), error);
        }
    }

    private void startPrint(PluginCall call, String html, String jobName) {
        try {
            cleanupWebView();
            final WebView webView = new WebView(getActivity());
            printWebView = webView;
            webView.setBackgroundColor(Color.WHITE);
            WebSettings settings = webView.getSettings();
            settings.setJavaScriptEnabled(false);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setBlockNetworkLoads(true);
            settings.setLoadsImagesAutomatically(true);
            webView.setAlpha(0.01f);
            webView.setClickable(false);
            webView.setFocusable(false);
            webView.setTranslationX(200000f);

            float density = getActivity().getResources().getDisplayMetrics().density;
            int widthPx = Math.round(PRINT_WIDTH_CSS_PX * density);
            int heightPx = Math.round(PRINT_HEIGHT_CSS_PX * density);
            ViewGroup.LayoutParams layoutParams = new ViewGroup.LayoutParams(widthPx, heightPx);

            final boolean[] settled = { false };
            webView.setWebViewClient(new WebViewClient() {
                @Override
                public void onPageFinished(WebView view, String url) {
                    if (settled[0]) return;
                    settled[0] = true;
                    Runnable task = () -> {
                        pendingPrint = null;
                        try {
                            if (getActivity() == null || getActivity().isFinishing() || getActivity().isDestroyed()) {
                                throw new IllegalStateException("当前页面不可用");
                            }
                            PrintManager printManager =
                                (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
                            if (printManager == null) {
                                printBusy.set(false);
                                cleanupWebView();
                                call.reject("系统打印服务不可用");
                                return;
                            }
                            PrintAttributes attributes = new PrintAttributes.Builder()
                                .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                                .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
                                .build();
                            PrintDocumentAdapter adapter = view.createPrintDocumentAdapter(jobName);
                            printManager.print(jobName, adapter, attributes);
                            JSObject result = new JSObject();
                            result.put("started", true);
                            printBusy.set(false);
                            call.resolve(result);
                        } catch (Exception error) {
                            printBusy.set(false);
                            cleanupWebView();
                            call.reject("无法启动系统打印", error.getMessage(), error);
                        }
                    };
                    pendingPrint = task;
                    view.postDelayed(task, 250);
                }

                @Override
                public void onReceivedError(
                    WebView view,
                    android.webkit.WebResourceRequest request,
                    android.webkit.WebResourceError error
                ) {
                    if (settled[0]) return;
                    if (request != null && !request.isForMainFrame()) return;
                    settled[0] = true;
                    printBusy.set(false);
                    cleanupWebView();
                    call.reject("标签页面加载失败，无法打印");
                }
            });

            if (getActivity() == null) {
                printBusy.set(false);
                cleanupWebView();
                call.reject("当前页面不可用，无法启动打印");
                return;
            }
            getActivity().addContentView(webView, layoutParams);
            webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
        } catch (Exception error) {
            printBusy.set(false);
            cleanupWebView();
            call.reject("无法启动系统打印", error.getMessage(), error);
        }
    }

    private void cleanupWebView() {
        WebView webView = printWebView;
        printWebView = null;
        if (webView == null) {
            pendingPrint = null;
            return;
        }
        if (pendingPrint != null) {
            webView.removeCallbacks(pendingPrint);
            pendingPrint = null;
        }
        try {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.stopLoading();
            // 仅暂停当前离屏实例，避免影响主 WebView 的全局定时器与缓存。
            webView.onPause();
            webView.clearHistory();
            webView.destroy();
        } catch (Exception ignored) {
            // 忽略清理失败，不影响下一次打印
        }
    }

    @Override
    protected void handleOnDestroy() {
        printBusy.set(false);
        if (getActivity() != null) {
            getActivity().runOnUiThread(this::cleanupWebView);
        }
        super.handleOnDestroy();
    }
}
