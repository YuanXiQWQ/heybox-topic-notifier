/** @file 承载原有页面、受来源限制的原生桥以及无 GMS 的 Android 系统能力。 */
package io.github.yuanxiqwq.heyboxnotifier;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/** 页面使用系统 WebView，账号、设置和所有彩蛋继续走同一套界面。 */
public final class MainActivity extends ComponentActivity {
    private WebView web;
    private FrameLayout root;
    /** 首次网页内容可绘制前，延续系统启动画面的背景与图标。 */
    private View startupCover;
    /** 首屏导航代次使重定向后的页面不会被过期绘制回调提前揭开。 */
    private long startupNavigation;
    /** 同一首屏只等待一次外观应用与绘制提交。 */
    private boolean startupRevealPending;
    /** 系统网络错误页需要与原生背景匹配的文字色。 */
    private boolean startupLoadFailed;
    /** 在主线程读取 WebView 历史，后台状态序列化只读取已发布的布尔值。 */
    private volatile boolean canNavigateBack;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> fileCallback;
    private DeviceState device;
    private Notifications notifications;
    private Updates updates;
    private BrowserLogin login;
    private JavaScriptReplyProxy reply;
    private JSONObject pendingPermission;
    private JavaScriptReplyProxy permissionReply;
    /** 冷启动通知等到页面桥接就绪再打开，账号仍须复核。 */
    private String pendingNotificationPath, pendingNotificationUser;
    private boolean pendingUpdatePage;
    /** 更新检查和加密写入在后台顺序执行，安装包下载由独立服务管理。 */
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    /** 通知网络请求独立执行，用户关闭开关不必等待积压消息全部处理完。 */
    private final ExecutorService notificationWorker = Executors.newSingleThreadExecutor();
    /** 本地角标投影不等待任何网络请求，断网时仍可立即保存。 */
    private final ExecutorService localWorker = Executors.newSingleThreadExecutor();
    /** 页面事件和原生消息端口必须在主线程访问。 */
    private final Handler handler = new Handler(Looper.getMainLooper());
    /** 当前窗口持有更新回调，进程协调器只保留弱引用。 */
    private final Runnable updateListener = this::emit;
    /** 区分当前进程内的界面重建与应用冷启动。 */
    private static final String PROCESS_SESSION = java.util.UUID.randomUUID().toString();
    private boolean resumed;
    /** 网络较慢时只保留一轮前台补取，避免每十五秒积压一个后台任务。 */
    private volatile boolean pollInFlight;
    /** 前台轮询使用单一回调，重复返回应用不会叠加定时器。 */
    private final Runnable pollTask = this::poll;
    /** 自动检查只在可显示确认窗口的前台运行，恢复时由更新协调器节流。 */
    private final Runnable updateTask = this::checkForUpdates;

    /**
     * 按系统明暗显示启动图标和 WebView 宿主，并限制桥接来源和子框架。
     * @param {Bundle} saved 进程恢复状态。
     */
    @Override public void onCreate(Bundle saved) {
        SplashScreen.installSplashScreen(this);
        super.onCreate(saved);
        try { device = DeviceState.get(this); notifications = Notifications.get(this, device); updates = Updates.get(this, device, updateListener); }
        catch (Exception error) { finish(); return; }
        root = new FrameLayout(this); web = new WebView(this);
        root.setBackgroundColor(getColor(R.color.startup_background));
        web.setBackgroundColor(getColor(R.color.startup_background));
        root.addView(web);
        startupCover = new View(this);
        startupCover.setBackgroundResource(R.drawable.startup_background);
        startupCover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        startupCover.setClickable(true);
        root.addView(startupCover, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);
        login = new BrowserLogin(this, device, () -> web.loadUrl(BuildConfig.APP_ORIGIN + "/"));
        root.setOnApplyWindowInsetsListener((view, insets) -> { view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(), insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom()); return insets; });
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true); settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // 彩蛋在保存完成、动画计时和跨页恢复时播放音效，此时最初的用户手势可能已过期。
        settings.setMediaPlaybackRequiresUserGesture(false); settings.setSupportMultipleWindows(true);
        CookieManager.getInstance().setAcceptCookie(true); CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) { Toast.makeText(this, R.string.webview_required, Toast.LENGTH_LONG).show(); finish(); return; }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            /** 返回手势与返回键使用同一套全屏、页面和后台切换规则。 */
            @Override public void handleOnBackPressed() { navigateBack(); }
        });
        WebViewCompat.addWebMessageListener(web, "HeyboxNative", Collections.singleton(BuildConfig.APP_ORIGIN), (view, message, source, mainFrame, proxy) -> {
            if (!mainFrame || !BuildConfig.APP_ORIGIN.equals(source.toString())) return;
            reply = proxy;
            try {
                JSONObject request = new JSONObject(message.getData());
                boolean requestsNotifications = "notifications".equals(request.optString("method")) && request.optBoolean("value");
                boolean requestsBadge = "preferences".equals(request.optString("method")) && request.optJSONObject("value") != null && request.getJSONObject("value").optBoolean("badgeEnabled");
                if ((requestsNotifications || requestsBadge) && Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    if (pendingPermission != null) { respond(proxy, request.optString("id"), null, "Permission request pending"); return; }
                    pendingPermission = request; permissionReply = proxy; requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 20); return;
                }
                dispatch(proxy, request);
            } catch (Exception error) { /* 非法消息不触发任何原生操作。 */ }
        });
        ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
            /** @param {WebResourceRequest} request Worker 资源请求。 @return {WebResourceResponse} 安装资源或默认网络处理。 */
            @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) { return Assets.read(MainActivity.this, request); }
        });
        web.setWebViewClient(new WebViewClient() {
            /** 将当前历史位置同步给导航按钮，刷新和前进不误算为新的可返回记录。 @param {WebView} view 当前页面。 @param {String} url 已访问地址。 @param {boolean} reload 是否刷新。 */
            @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
                handler.post(() -> { if (!isDestroyed() && web == view) { canNavigateBack = view.canGoBack(); emit(); } });
            }
            /** @param {WebView} view 当前页面。 @param {WebResourceRequest} request 资源请求。 @return {WebResourceResponse} 安装资源或网络。 */
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) { return Assets.read(MainActivity.this, request); }
            /** @param {WebView} view 当前页面。 @param {WebResourceRequest} request 导航请求。 @return {boolean} 是否由原生处理。 */
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url.toString().startsWith(BuildConfig.APP_ORIGIN + "/")) return false;
                if (request.isForMainFrame()) openExternal(url);
                return true;
            }
            /** @param {WebView} view 当前页面。 @param {String} url 页面地址。 @param {android.graphics.Bitmap} icon 图标。 */
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) { reply = null; startupNavigation++; startupRevealPending = false; startupLoadFailed = false; }
            /** 仅记录主文档错误，子资源失败不改变页面外观。 @param {WebView} view 当前页面。 @param {WebResourceRequest} request 失败请求。 @param {android.webkit.WebResourceError} error 系统错误。 */
            @Override public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) { if (request.isForMainFrame()) startupLoadFailed = true; }
            /** 首屏内容已提交绘制后移除启动图标，后续导航不再显示开屏。 @param {WebView} view 当前页面。 @param {String} url 页面地址。 */
            @Override public void onPageCommitVisible(WebView view, String url) { revealStartupPage(); }
            /** 页面加载后同步返回状态、启动画面和会话。 @param {WebView} view 当前页面。 @param {String} url 页面地址。 */
            @Override public void onPageFinished(WebView view, String url) {
                canNavigateBack = view.canGoBack();
                revealStartupPage();
                CookieManager.getInstance().flush(); emit(); openPendingNotification(); if (resumed) NotificationService.maintainFromVisible(MainActivity.this, device);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            /** @param {WebView} view 页面。 @param {ValueCallback<Uri[]>} callback 文件结果。 @param {FileChooserParams} params 选择要求。 @return {boolean} 是否处理。 */
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent choose = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
                startActivityForResult(choose, 10); return true;
            }
            /** @param {View} view 视频全屏视图。 @param {CustomViewCallback} callback 退出回调。 */
            @Override public void onShowCustomView(View view, CustomViewCallback callback) { if (fullscreen != null) { callback.onCustomViewHidden(); return; } fullscreen = view; fullscreenCallback = callback; root.addView(view); web.setVisibility(View.GONE); }
            /** 退出视频全屏后恢复原页面和演出状态。 */
            @Override public void onHideCustomView() { leaveFullscreen(); }
            /** @param {WebView} view 页面。 @param {boolean} dialog 是否对话框。 @param {boolean} gesture 用户操作。 @param {android.os.Message} result 新窗口消息。 @return {boolean} 是否接管新窗口。 */
            @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, android.os.Message result) {
                WebView external = new WebView(MainActivity.this);
                external.setWebViewClient(new WebViewClient() {
                    /** @param {WebView} target 临时视图。 @param {WebResourceRequest} request 导航。 @return {boolean} 已交给外部应用。 */
                    @Override public boolean shouldOverrideUrlLoading(WebView target, WebResourceRequest request) { if (request.isForMainFrame()) openExternal(request.getUrl()); target.destroy(); return true; }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(external); result.sendToTarget(); return true;
            }
        });
        if (saved != null && PROCESS_SESSION.equals(saved.getString("adminProcessSession"))) {
            if (web.restoreState(saved) == null) web.loadUrl(BuildConfig.APP_ORIGIN + "/");
        } else {
            CookieManager.getInstance().setCookie(BuildConfig.APP_ORIGIN + "/admin", expiredAdminCookie(), ignored -> {
                if (isFinishing() || isDestroyed()) return;
                String previous = saved == null ? null : saved.getString("adminReturnUrl");
                if (isAdminUrl(previous)) web.loadUrl(previous);
                else if (saved == null || web.restoreState(saved) == null) web.loadUrl(BuildConfig.APP_ORIGIN + "/");
            });
        }
        consumeIntent(getIntent());
        worker.execute(() -> { HonorPush.register(getApplicationContext(), device); emit(); });
        worker.execute(() -> { try { updates.restore(); if (updates.hasPendingResume()) handler.post(this::resumeUpdateDownload); } catch (Exception error) { /* 已下载包不可用时可重新检查。 */ } });
    }
    /** 应用本机外观并等待其完成绘制后移除开屏，旧 WebView 也不会先展示浅色网页。 */
    private void revealStartupPage() {
        if (startupCover == null || startupRevealPending || isDestroyed()) return;
        startupRevealPending = true;
        long navigation = startupNavigation;
        boolean dark = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        String script = "";
        try { script = "document.dispatchEvent(new CustomEvent('application-native-state',{detail:" + state() + "}));"; }
        catch (Exception ignored) { /* 状态暂不可用时保留网页的系统媒体查询外观，后续桥接会继续同步。 */ }
        if (startupLoadFailed) {
            // 保留系统错误内容，只为默认网络错误页补足深浅色对比度。
            script += "document.documentElement.style.backgroundColor='" + (dark ? "#1C1B27" : "#F3F1F8") + "';document.documentElement.style.color='" + (dark ? "#E7EBEF" : "#1D232A") + "';";
        }
        web.evaluateJavascript(script, ignored -> {
            if (isDestroyed() || startupNavigation != navigation) return;
            web.postVisualStateCallback(navigation, new WebView.VisualStateCallback() {
                /** 只揭开当前首屏，导航或窗口销毁后的回调不再操作视图。 @param {long} requestId 首屏导航代次。 */
                @Override public void onComplete(long requestId) {
                    if (isDestroyed() || startupNavigation != requestId || startupCover == null) return;
                    root.removeView(startupCover);
                    startupCover = null;
                }
            });
        });
    }
    /**
     * 帖子优先交给已安装的小黑盒，未安装或无法处理时使用原网页。
     * @param {Uri} url 用户打开的外部网址。
     */
    private void openExternal(Uri url) {
        if (!"https".equals(url.getScheme()) && !"http".equals(url.getScheme())) return;
        String post = PostLinks.appUrl(url.toString());
        if (post != null) {
            Intent app = new Intent(Intent.ACTION_VIEW, Uri.parse(post)).setPackage(PostLinks.PACKAGE);
            try { startActivity(app); return; }
            catch (ActivityNotFoundException | SecurityException ignored) { /* 未安装或客户端不支持时仍可查看原网页。 */ }
        }
        try { startActivity(new Intent(Intent.ACTION_VIEW, url)); }
        catch (ActivityNotFoundException | SecurityException ignored) { /* 没有可处理网址的应用时保留当前页面。 */ }
    }
    /**
     * 分派有限能力请求，网络操作不阻塞网页或彩蛋。
     * @param {JavaScriptReplyProxy} proxy 当前页面专属回复端口。
     * @param {JSONObject} request 已验证来源的请求。
     */
    private void dispatch(JavaScriptReplyProxy proxy, JSONObject request) {
        String method = request.optString("method"), id = request.optString("id");
        // 用户仍在前台时立即交给下载服务，不排在更新检查等网络操作之后。
        if (method.equals("downloadUpdate")) {
            try { UpdateService.start(this); }
            catch (Exception error) { respond(proxy, id, null, "Native operation unavailable"); return; }
        }
        ExecutorService executor = method.equals("localBadge") ? localWorker : method.equals("refreshBadge") ? notificationWorker : worker;
        executor.execute(() -> {
            try {
                if (method.equals("login")) { respond(proxy, id, login.start(), null); return; }
                switch (method) {
                    case "info": break;
                    case "background": handler.post(() -> moveTaskToBack(true)); break;
                    case "installUpdate": updates.install(); break;
                    case "notifications": if (!(request.get("value") instanceof Boolean)) throw new IllegalArgumentException(); notifications.set(request.getBoolean("value")); handler.post(() -> { if (resumed) NotificationService.maintainFromVisible(this, device); }); break;
                    case "preferences":
                        JSONObject values = request.getJSONObject("value");
                        if (values.length() != 1 || !(values.get("badgeEnabled") instanceof Boolean)) throw new IllegalArgumentException("Invalid preference");
                        device.put("badgeEnabled", values.getBoolean("badgeEnabled"));
                        handler.post(() -> { if (resumed) NotificationService.maintainFromVisible(this, device); });
                        NotificationService.publishBadge(); break;
                    case "refreshBadge": Badges.refresh(device); NotificationService.publishBadge(); break;
                    case "localBadge": Badges.local(device,request.getJSONObject("value")); NotificationService.publishBadge(); break;
                    case "checkUpdate": updates.check(); break;
                    case "downloadUpdate": break;
                    case "seenUpdate": updates.seen(request.getString("value")); break;
                    default: throw new IllegalArgumentException("Unknown native method");
                }
                respond(proxy, id, state(), null); emit();
            } catch (Exception error) { respond(proxy, id, null, "Native operation unavailable"); }
        });
    }
    /**
     * 返回系统明暗、设备偏好、可返回状态和运行状态，不包含令牌和文件路径。
     * @return {JSONObject} 页面可见信息。
     * @throws Exception 状态不可用。
     */
    private JSONObject state() throws Exception { return new JSONObject().put("platform", "android").put("navigation", new JSONObject().put("canGoBack", canNavigateBack)).put("systemDarkMode", (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES).put("version", BuildConfig.VERSION_NAME).put("preferences", new JSONObject().put("badgeEnabled", device.read().optBoolean("badgeEnabled", true))).put("notifications", notifications.state()).put("update", updates.state()); }
    /**
     * 仅向提出请求的页面端口发送结果，跨页面后丢弃回复。
     * @param {JavaScriptReplyProxy} target 页面端口。
     * @param {String} id 请求 ID。
     * @param {Object} value 结果。
     * @param {String} error 简短错误码。
     */
    private void respond(JavaScriptReplyProxy target, String id, Object value, String error) { handler.post(() -> { if (reply != target) return; try { target.postMessage(new JSONObject().put("id", id).put("value", value).put("error", error).toString()); } catch (Exception ignored) { /* 导航后的端口不可复用。 */ } }); }
    /** 广播原生进度，已离开的页面不会收到更新。 */
    private void emit() { handler.post(() -> { if (reply != null) try { reply.postMessage(new JSONObject().put("type", "state").put("value", state()).toString()); } catch (Exception ignored) { /* 页面可在下次加载重新读取状态。 */ } }); }
    /** 恢复界面时刷新系统外观并补取通知；后台推送与前台补取保持相同事件 ID。 */
    @Override public void onResume() { super.onResume(); resumed = true; if (device != null && updates != null) emit(); if (device != null) NotificationService.maintainFromVisible(this, device); if (updates != null) { updates.resume(worker); resumeUpdateDownload(); } handler.removeCallbacks(pollTask); handler.post(pollTask); handler.removeCallbacks(updateTask); handler.post(updateTask); }
    /** 页面暂停后停止界面轮询，常驻服务和系统任务继续处理后台事件。 */
    @Override public void onPause() { resumed = false; handler.removeCallbacks(pollTask); handler.removeCallbacks(updateTask); CookieManager.getInstance().flush(); super.onPause(); }
    /** 前台按固定周期合并补取通知与角标，网络错误不重置游标。 */
    private void poll() { if (!resumed || notifications == null) return; if (NotificationService.isRunning()) emit(); if (!pollInFlight && !NotificationService.isRunning()) { pollInFlight = true; notificationWorker.execute(() -> { try { notifications.pollWithBadge(); emit(); } catch (Exception ignored) { /* 网络恢复后重试。 */ } finally { pollInFlight = false; } }); } handler.postDelayed(pollTask, 5000); }
    /** 定期检查更新，应用返回前台时也能发现后台期间发布的新版本。 */
    private void checkForUpdates() { if (!resumed || updates == null) return; worker.execute(() -> { try { updates.checkAutomatically(); } catch (Exception ignored) { /* 手动检查可立即重试。 */ } }); handler.postDelayed(updateTask, 6L * 60 * 60 * 1000); }
    /** @param {int} code 权限请求编号。 @param {String[]} permissions 权限名称。 @param {int[]} results 结果。 */
    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) { super.onRequestPermissionsResult(code, permissions, results); if (code == 20 && pendingPermission != null) { JSONObject request = pendingPermission; JavaScriptReplyProxy target = permissionReply; pendingPermission = null; permissionReply = null; if (target != reply) return; if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) dispatch(target, request); else respond(target, request.optString("id"), null, "Permission denied"); } }
    /** @param {int} code 文件选择请求。 @param {int} result 系统结果。 @param {Intent} data 选中文件。 */
    @Override protected void onActivityResult(int code, int result, Intent data) { super.onActivityResult(code, result, data); if (code == 10 && fileCallback != null) { fileCallback.onReceiveValue(result == RESULT_OK && data != null ? new Uri[] { data.getData() } : null); fileCallback = null; } }
    /** 退出全屏视图并恢复彩蛋所在页面。 */
    private void leaveFullscreen() { if (fullscreen == null) return; root.removeView(fullscreen); fullscreen = null; web.setVisibility(View.VISIBLE); fullscreenCallback.onCustomViewHidden(); fullscreenCallback = null; }
    /** 系统返回键优先退出视频；页面返回和退到后台先等待离线编辑保存。 */
    private void navigateBack() { if (fullscreen != null) leaveFullscreen(); else if (web != null) navigateSaved(web.canGoBack() ? "back" : "background", null); }
    /**
     * 在当前可信页面执行保存屏障，保存失败时不离开编辑页。
     * @param {String} target 本站路径、返回或后台操作。
     * @param {String} user 通知所属账号，普通返回不指定。
     */
    private void navigateSaved(String target, String user) {
        if (web == null || web.getUrl() == null || !web.getUrl().startsWith(BuildConfig.APP_ORIGIN + "/")) return;
        String page = web.getUrl();
        web.evaluateJavascript("(() => { if (typeof globalThis.applicationNavigate === 'function') { globalThis.applicationNavigate(" + JSONObject.quote(target) + "," + (user == null ? "null" : JSONObject.quote(user)) + ").catch(() => {}); return false; } return !globalThis.applicationSync && !globalThis.flushSettingsEdits; })()", result -> {
            if (!"true".equals(result) || web == null || !page.equals(web.getUrl())) return;
            // 认证页和尚未加载业务脚本的错误页没有离线设置编辑器，可直接执行系统返回。
            if (target.equals("back")) { if (web.canGoBack()) web.goBack(); }
            else if (target.equals("background")) moveTaskToBack(true);
            else if (target.equals("/about")) web.loadUrl(BuildConfig.APP_ORIGIN + "/about");
        });
    }
    /** @param {Bundle} state 系统保存容器。 */
    @Override protected void onSaveInstanceState(Bundle state) {
        state.putString("adminProcessSession", PROCESS_SESSION);
        if (web != null) {
            String url = web.getUrl();
            if (isAdminUrl(url)) state.putString("adminReturnUrl", url);
            web.saveState(state);
        }
        super.onSaveInstanceState(state);
    }
    /**
     * @param {String} url WebView 当前或待恢复的地址。
     * @return {boolean} 地址是否属于本站管理员页面。
     */
    private static boolean isAdminUrl(String url) {
        String admin = BuildConfig.APP_ORIGIN + "/admin";
        return url != null && (url.equals(admin) || url.startsWith(admin + "?") || url.startsWith(admin + "/"));
    }
    /** @return {String} 仅清除当前站点管理员授权的 Cookie。 */
    private static String expiredAdminCookie() {
        return "heybox_admin_session=; Path=/admin; Max-Age=0; HttpOnly; SameSite=Strict" + (BuildConfig.APP_ORIGIN.startsWith("https:") ? "; Secure" : "");
    }
    /** @param {Intent} intent 通知点击带来的新 Intent。 */
    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); consumeIntent(intent); }
    /**
     * 验证通知所属账号后打开受限本站路径。
     * @param {Intent} intent 系统通知参数。
     */
    private void consumeIntent(Intent intent) { pendingUpdatePage = intent.getBooleanExtra("updatePage", false); pendingNotificationPath = intent.getStringExtra("notificationPath"); pendingNotificationUser = intent.getStringExtra("notificationUser"); if (reply != null) openPendingNotification(); }
    /** 冷启动和已打开窗口使用同一账号检查。旧系统通知携带 /history 时也打开工作区。 */
    private void openPendingNotification() {
        if (pendingUpdatePage) { pendingUpdatePage = false; navigateSaved("/about", null); }
        String path = pendingNotificationPath, user = pendingNotificationUser;
        pendingNotificationPath = null; pendingNotificationUser = null;
        try {
            boolean verification = path != null && path.matches("/admin[?]verify=[a-f0-9-]{36}");
            if ((verification || "/".equals(path) || "/history".equals(path)) && user != null && notifications.owns(user)) {
                navigateSaved(verification ? path : "/", user);
            }
        }
        catch (Exception ignored) { /* 不打开已失效账号的通知。 */ }
    }
    /** 仅在可见窗口恢复已经确认的下载，避免后台启动前台服务。 */
    private void resumeUpdateDownload() { if (resumed && updates != null && updates.hasPendingResume()) UpdateService.start(this); }
    /** 释放界面任务，结束界面时清除管理授权，保留后台下载和通知游标。 */
    @Override protected void onDestroy() { if (isFinishing()) CookieManager.getInstance().setCookie(BuildConfig.APP_ORIGIN + "/admin", expiredAdminCookie()); resumed = false; if (updates != null) updates.detach(this); handler.removeCallbacksAndMessages(null); worker.shutdown(); notificationWorker.shutdown(); localWorker.shutdown(); if (login != null) login.close(); if (web != null) { web.stopLoading(); web.destroy(); } super.onDestroy(); }
}
