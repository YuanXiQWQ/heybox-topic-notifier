/** @file 管理 Windows 窗口、托盘、系统通知、离线资源和 Release 自动更新。 */
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
  screen,
  utilityProcess,
} = require('electron');
const {autoUpdater} = require('electron-updater');
const {CancellationToken} = require('builder-util-runtime');
const {repairUpdateCache} = require('./update-cache.cjs');
const {readInstallFailure, clearInstallFailure} = require('./update-recovery.cjs');
const {installResumableDownload, restoreResume} = require('./resumable-download.cjs');
const {createNotificationInbox} = require('./notification-inbox.cjs');
const path = require('node:path');
const {applicationOrigin, applicationUserAgent, externalUrl} = require('./policy.cjs');
const {installAssets} = require('./assets.cjs');
const {deviceState} = require('./state.cjs');
const {browserLogin} = require('./login.cjs');
const config = require('./config.json');

/** 固定来源在发行构建时配置；开发预览只允许显式指定回环服务。 */
const origin = applicationOrigin(
    !app.isPackaged && process.env.HEYBOX_PREVIEW_ORIGIN || config.origin,
    !app.isPackaged,
);
/** 安装资源包含完整彩蛋，离线时无需再次下载。 */
// 此处使用运行时及已安装依赖声明支持的 API；IDE 的混合环境解析不完整。
// noinspection JSUnresolvedReference
const resources = app.isPackaged
    ? path.join((/** @type {NodeJS.Process & {resourcesPath: string}} */ (process)).resourcesPath, 'static')
    : path.resolve(__dirname, '../generated/static');
/**
 * 主窗口保持驻留，使关窗后托盘仍可接收通知。
 * @type {import('electron').BrowserWindow|undefined}
 */
let window;
/** 托盘引用必须保持存活。 */
let tray;
/** 设备私有持久状态。 */
let device;
/** 应用会话保留 Cookie、IndexedDB 和 Service Worker。 */
let webSession;
/** 显式退出或更新时允许关闭最后一个窗口。 */
let quitting = false;
/** 防止重复退出事件同时执行持久化屏障。 */
let preparingExit;
/** 已开始的重启请求持有退出流程，防止托盘退出与启动安装器同时执行。 */
let restartingForUpdate;
/** 交接安装包期间保留已保存的窗口，以便启动失败时恢复。 */
let updateWindowHidden = false;
/** 合并并发的更新检查。 */
let checking;
/** 启动前已完整下载的自动更新，只在再次启动并校验缓存后安装。 */
let installCachedUpdateOnStart = false;
/** 用户主动下载的更新可在退出时安装，不受后续自动下载偏好影响。 */
let manualUpdateDownload = false;
/** 只自动续传用户已确认且仍与官方清单摘要一致的安装包。 */
let confirmedResumeDigest;
/** 退出期间不允许开始新下载，正在传输的任务持有可取消令牌。 */
let stoppingUpdates = false;
/** 恢复标记不可读取时暂停自动安装，防止反复覆盖未恢复完整的安装。 */
let recoveryReadFailed = false;
let updateTransfer;
/** 原生更新进度不依赖服务器部署版本。 */
let update = {status: 'idle', version: undefined, progress: 0};

/** 开发进程使用独立系统标识，避免测试快捷方式和通知影响正式应用的任务栏关联。 */
const appUserModelId = app.isPackaged
    ? 'io.github.yuanxiqwq.heyboxnotifier'
    : 'io.github.yuanxiqwq.heyboxnotifier.development';
app.setAppUserModelId(appUserModelId);
app.enableSandbox();
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, argv) => handleLaunchAction(argv));
  app.on('before-quit', (event) => {
    if (quitting || !window || window.isDestroyed()) return;
    event.preventDefault();
    if (restartingForUpdate) return;
    preparingExit ??= prepareExit().then(() => {
      quitting = true;
      app.quit();
    }).catch(() => {
      return showWindow();
    }).finally(() => {
      preparingExit = undefined;
    });
  });
  app.on('window-all-closed', () => {
  });
  void app.whenReady().then(start).catch((error) => {
    console.error('Application startup failed:', error.message);
    app.quit();
  });
}

/**
 * 等待当前页面的本地编辑落盘，供页面跳转和应用退出共用。
 * @return {Promise<void>} 本地事务已完成；保存失败时拒绝后续操作。
 */
async function savePageChanges() {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    await window.webContents.executeJavaScript('globalThis.applicationSync?.prepareForExit()', true);
  }
}

/**
 * 等待页面写入和更新缓存校验，退出前清除管理员授权。
 * @param {boolean} installing 是否必须保留有效安装包。
 * @return {Promise<void>} 下载已停止且缓存已处理，可以退出或安装更新。
 */
async function prepareExit(installing = false) {
  await savePageChanges();
  if (installing) {
    updateWindowHidden = true;
    window.hide();
  }
  stoppingUpdates = true;
  try {
    await checking;
    if (updateTransfer) {
      if (update.status !== 'downloaded') updateTransfer.token.cancel();
      await updateTransfer.promise.catch(() => {
      });
    }
    if (update.status !== 'downloaded') autoUpdater.autoInstallOnAppQuit = false;
    if (installing && update.status !== 'downloaded')
      // 校验失败沿用当前 catch 的错误反馈与清理路径。
      // noinspection ExceptionCaughtLocallyJS
      throw new Error('Update not ready');
    if (app.isPackaged && !await repairUpdateCache(autoUpdater)) {
      autoUpdater.autoInstallOnAppQuit = false;
      delete device.value.autoUpdateReady;
      await device.save();
      if (installing)
        // 校验失败沿用当前 catch 的错误反馈与清理路径。
        // noinspection ExceptionCaughtLocallyJS
        throw new Error('Update cache is incomplete');
    }
    await webSession.cookies.remove(origin + '/admin', 'heybox_admin_session');
  } catch (error) {
    stoppingUpdates = false;
    update.status = 'error';
    emitState();
    throw error;
  }
}

/**
 * 启动受隔离的会话，清除上次管理授权，创建窗口与托盘并检查更新。
 * @return {Promise<void>} 初始化完成。
 */
async function start() {
  device = await deviceState(app.getPath('userData'), safeStorage);
  if (app.isPackaged) {
    try {
      const failedVersion = await readInstallFailure(app.getPath('exe'));
      if (failedVersion && newerVersion(failedVersion, app.getVersion())) {
        device.value.failedUpdateVersion = failedVersion;
        delete device.value.autoUpdateReady;
        update = {status: 'error', version: failedVersion, progress: 0};
      } else if (device.value.failedUpdateVersion && !newerVersion(device.value.failedUpdateVersion, app.getVersion())) {
        delete device.value.failedUpdateVersion;
      }
      await device.save();
    } catch {
      recoveryReadFailed = true;
      update.status = 'error';
    }
  }
  installResumableDownload(autoUpdater, () => manualUpdateDownload);
  try {
    if (app.isPackaged) {
      const helper = await autoUpdater.getOrCreateDownloadHelper();
      const partial = await restoreResume(path.join(helper.cacheDir, 'resume'));
      if (partial?.manual) confirmedResumeDigest = partial.sha512;
    }
  } catch {
    update.status = 'error';
  }
  try {
    if (app.isPackaged && !await repairUpdateCache(autoUpdater)) delete device.value.autoUpdateReady;
  } catch {
    delete device.value.autoUpdateReady;
    update.status = 'error';
  }
  installCachedUpdateOnStart = autoUpdateAllowed(device.value.autoUpdateReady) &&
      typeof device.value.autoUpdateReady === 'string' && newerVersion(device.value.autoUpdateReady, app.getVersion());
  if (
      device.value.updateVersion &&
      newerVersion(device.value.updateVersion, app.getVersion())
  ) update.version = device.value.updateVersion;
  else {
    delete device.value.updateVersion;
    delete device.value.autoUpdateReady;
    await device.save();
  }
  // 窗口标题使用中文，网络产品标记必须保持 ASCII 才能被浏览器请求 API 接纳。
  app.userAgentFallback = applicationUserAgent(app.userAgentFallback);
  webSession = session.fromPartition('persist:heybox-app');
  await webSession.cookies.remove(origin + '/admin', 'heybox_admin_session');
  await installAssets(webSession, origin, resources, net);
  webSession.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false)
  );
  webSession.setPermissionCheckHandler(() => false);
  const inbox = createNotificationInbox({
    webSession, device, origin, Notification, icon: path.join(resources, 'favicon.png'), emitState, showWindow,
  });
  const icon = nativeImage.createFromPath(path.join(resources, 'favicon.png'));
  window = new BrowserWindow({
    width: 1200,
    height: 840,
    minWidth: 360,
    minHeight: 480,
    show: false,
    icon,
    title: '小黑盒话题提醒',
    webPreferences: {
      session: webSession,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  configureWindowIdentity();
  // 此处使用运行时及已安装依赖声明支持的 API；IDE 的混合环境解析不完整。
  // noinspection JSUnresolvedReference
  window.removeMenu();
  window.on('close', handleWindowClose);
  window.once('ready-to-show', () => { if (!updateWindowHidden) window.show(); });
  // 此处使用运行时及已安装依赖声明支持的 API；IDE 的混合环境解析不完整。
  // noinspection JSUnresolvedReference
  window.webContents.setWindowOpenHandler(({url}) => {
    if (externalUrl(url)) void shell.openExternal(url);
    return {action: 'deny'};
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) {
      event.preventDefault();
      if (externalUrl(url)) void shell.openExternal(url);
    }
  });
  window.webContents.on(
      'will-attach-webview',
      (event) => event.preventDefault(),
  );
  window.webContents.on('did-finish-load', () => emitState());
  window.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => { if (isMainFrame) emitState(); });
  tray = new Tray(icon.resize({width: 20, height: 20}));
  tray.setToolTip('小黑盒话题提醒');
  tray.setContextMenu(
      Menu.buildFromTemplate([
        {label: '工作区', click: () => showWindow('/')},
        {label: '设置', click: () => showWindow('/settings')},
        {label: '历史', click: () => showWindow('/history')},
        {type: 'separator'},
        {label: '退出', click: () => app.quit()},
      ]),
  );
  tray.on('double-click', () => showWindow());
  installJumpList();
  installBridge(inbox);
  installUpdater();
  void checkUpdate();
  /** 暂时无法投递时保留消费游标，下一轮再次尝试。 @return {Promise<void>} 本轮尝试结束。 */
  const pollNotifications = () => inbox.poll().catch(() => {});
  powerMonitor.on('resume', () => {
    void pollNotifications();
    void checkUpdate();
  });
  setInterval(() => void pollNotifications(), 5000).unref();
  setInterval(() => void checkUpdate(), 6 * 60 * 60 * 1000).unref();
  await window.loadURL(origin + '/').catch(() => {
  });
  handleLaunchAction(process.argv);
  void pollNotifications();
}

/** 为正式 Windows 窗口指定任务栏图标与重启入口，避免依赖同标识快捷方式的选择顺序。 */
function configureWindowIdentity() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const program = app.getPath('exe');
  window.setAppDetails({
    appId: appUserModelId,
    appIconPath: program,
    appIconIndex: 0,
    relaunchCommand: `"${program}"`,
    relaunchDisplayName: '小黑盒话题提醒',
  });
}

/**
 * 根据设备偏好隐藏到系统托盘或经过保存屏障退出。
 * @param {Event} event 窗口关闭事件。
 */
function handleWindowClose(event) {
  if (quitting) return;
  event.preventDefault();
  if (restartingForUpdate) return;
  if (device.value.closeAction === 'quit') app.quit();
  else window.hide();
}

/**
 * 处理已列入白名单的任务栏启动动作，退出始终经过本地保存屏障。
 * @param {string[]} argv 操作系统传入的启动参数。
 */
function handleLaunchAction(argv = []) {
  if (argv.includes('--app-quit')) {
    app.quit();
    return;
  }
  const route = ['/', '/settings', '/history'].find((path) => argv.includes('--app-open=' + path));
  void showWindow(route);
}

/** 为 Windows 任务栏注册工作区、设置、历史及退出动作。 */
function installJumpList() {
  if (!app.isPackaged) return;
  const program = app.getPath('exe');
  app.setJumpList([{
    type: 'tasks', items: [
      ...[['工作区', '/'], ['设置', '/settings'], ['历史', '/history']].map(([title, route]) => ({
        type: 'task', title, description: title, program, args: '--app-open=' + route, iconPath: program, iconIndex: 0,
      })),
      {type: 'separator'},
      {
        type: 'task',
        title: '退出',
        description: '退出小黑盒话题提醒',
        program,
        args: '--app-quit',
        iconPath: program,
        iconIndex: 0
      },
    ]
  }]);
}

/**
 * 保存设备专属选项，操作系统自启动状态由系统读取，禁止任意键和路径。
 * @param {object} values 修改的选项。
 * @return {Promise<object>} 生效后的设备状态。
 */
async function setPreferences(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some((key) => !['closeAction', 'launchAtLogin', 'autoUpdate'].includes(key))) throw new Error('Invalid preferences');
  if ('closeAction' in values && !['minimize', 'quit'].includes(values.closeAction)) throw new Error('Invalid close action');
  for (const key of ['launchAtLogin', 'autoUpdate']) if (key in values && typeof values[key] !== 'boolean') throw new Error('Invalid preference');
  if ('launchAtLogin' in values) {
    if (!app.isPackaged) throw new Error('Installed application required');
    app.setLoginItemSettings({openAtLogin: values.launchAtLogin, path: app.getPath('exe')});
  }
  const previous = {closeAction: device.value.closeAction, autoUpdate: device.value.autoUpdate};
  if ('closeAction' in values) device.value.closeAction = values.closeAction;
  if ('autoUpdate' in values) device.value.autoUpdate = values.autoUpdate;
  try {
    await device.save();
  } catch (error) {
    Object.assign(device.value, previous);
    throw error;
  }
  if (stoppingUpdates) return info();
  autoUpdater.autoDownload = autoUpdateAllowed();
  autoUpdater.autoInstallOnAppQuit = autoUpdateAllowed() || manualUpdateDownload;
  if (autoUpdater.autoDownload && (update.status === 'available' ||
      (values.autoUpdate === true && previous.autoUpdate !== true && update.status === 'downloaded'))) {
    // 完整包通过下载器重新校验后注册退出安装，与当前开关保持一致。
    update.status = 'downloading';
    void downloadUpdate().catch(() => {
      update.status = 'error';
      emitState();
    });
  }
  emitState();
  return info();
}

/**
 * 将窗口恢复为默认大小，在较小显示器上限制在可用工作区内。
 * @return {object} 当前设备状态。
 */
function resetWindow() {
  if (window.isMaximized()) window.unmaximize();
  const area = screen.getDisplayMatching(window.getBounds()).workAreaSize;
  window.setSize(Math.min(1200, area.width), Math.min(840, area.height));
  window.center();
  return info();
}

/**
 * 验证 IPC 仅来自本窗口可信顶层页面，拒绝子框架和其它来源。
 * @param {object} event IPC 发送者。
 */
function authorize(event) {
  if (
      event.sender !== window?.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin
  ) throw new Error('Untrusted application frame');
}

/**
 * 注册固定原生功能，页面只能调用有限的业务能力。
 * 重启更新先保存本地编辑，再静默安装并重新启动应用。
 * @param {object} inbox 当前会话的设备通知收件箱。
 */
function installBridge(inbox) {
  /**
   * 为每个处理器统一验证调用来源。
   * @param {string} name 通道。
   * @param {Function} handler 处理器。
   */
  function handle(name, handler) {
    ipcMain.handle(name, (event, ...args) => {
      authorize(event);
      return handler(...args);
    });
  }

  handle('app:info', info);
  handle(
      'app:sign-in',
      browserLogin({
        origin,
        session: webSession,
        openExternal: (url) => shell.openExternal(url),
        complete: () => showWindow('/'),
      }),
  );
  handle('app:notifications', async (enabled) => {
    await inbox.setEnabled(enabled);
    return info();
  });
  handle('app:preferences', setPreferences);
  handle('app:reset-window', resetWindow);
  handle('app:check-update', checkUpdate);
  handle('app:download-update', async () => {
    if (update.status !== 'available' && update.status !== 'error') {
      throw new Error('No update available');
    }
    await clearInstallFailure(app.getPath('exe'));
    recoveryReadFailed = false;
    delete device.value.failedUpdateVersion;
    await device.save();
    manualUpdateDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    update.status = 'downloading';
    emitState();
    try {
      await downloadUpdate();
    } catch {
      update.status = 'error';
      emitState();
    }
    return info();
  });
  handle('app:install-update', restartForUpdate);
  handle('app:seen-update', async (section) => {
    if (!['settings', 'about', 'dismissed'].includes(section)) {
      throw new Error('Invalid update section');
    }
    device.value['updateSeen_' + section] = update.version;
    if (section === 'about') device.value.updateSeen_settings = update.version;
    await device.save();
    emitState();
    return info();
  });
}

/**
 * 返回当前设备能力和更新层级标记，不泄露会话、文件路径或通知正文。
 * @return {object} 页面可见状态。
 */
function info() {
  const silent = autoUpdateAllowed() && ['available', 'downloading', 'downloaded'].includes(update.status);
  return {
    platform: 'windows',
    savesBeforeUpdate: true,
    navigation: {canGoBack: Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.navigationHistory?.canGoBack())},
    version: app.getVersion(),
    preferences: {
      closeAction: device.value.closeAction === 'quit' ? 'quit' : 'minimize',
      launchAtLogin: app.isPackaged && app.getLoginItemSettings().openAtLogin,
      autoUpdate: device.value.autoUpdate !== false,
    },
    notifications: {
      supported: Notification.isSupported(),
      enabled: device.value.notifications?.enabled === true,
    },
    update: {
      ...update,
      silent,
      settingsUnread: Boolean(
          !silent && update.version && device.value.updateSeen_settings !== update.version,
      ),
      aboutUnread: Boolean(
          !silent && update.version && device.value.updateSeen_about !== update.version,
      ),
      prompt: Boolean(
          !silent && update.version && device.value.updateSeen_dismissed !== update.version,
      ),
    },
  };
}

/**
 * 推送不含敏感数据的原生状态。
 */
function emitState() {
  if (window && !window.isDestroyed()) {
    window.webContents.send('app:state', info());
  }
}

/**
 * 打开主窗口；原生跳转等待页面保存，保持更新任务运行，失败时保留当前编辑页。
 * @param {string} [route] 可选本站路径。
 * @param {() => boolean | Promise<boolean>} [allowed] 保存后再次验证通知账号。
 * @return {Promise<void>} 窗口已显示，或保留保存失败的编辑页。
 */
async function showWindow(route, allowed) {
  if (updateWindowHidden || !window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (route && route.startsWith('/') && !route.startsWith('//')) {
    try {
      await savePageChanges();
      if (allowed && !await allowed()) return;
      if (!window.isDestroyed()) await window.loadURL(origin + route);
    } catch { /* 保存失败时保留编辑页，由现有保存状态反馈错误。 */
    }
  }
}

/**
 * 本地保存完成后收起旧窗口，校验更新包，再由独立进程启动静默安装器。
 * 只有 Windows 接受启动请求后才退出；交接失败时将当前页面交还用户。
 * @return {Promise<void>} 安装器已启动，或退出准备失败。
 */
async function restartForUpdate() {
  if (restartingForUpdate) return restartingForUpdate;
  if (quitting || preparingExit) throw new Error('Application is closing');
  if (update.status !== 'downloaded') throw new Error('Update not ready');
  restartingForUpdate = (async () => {
    window.setEnabled(false);
    let prepared = false;
    try {
      await prepareExit(true);
      prepared = true;
      const helper = await autoUpdater.getOrCreateDownloadHelper();
      if (!helper.file || helper.versionInfo?.version !== update.version ||
          !helper.downloadedFileInfo || helper.file !== path.join(helper.cacheDirForPendingUpdate, helper.downloadedFileInfo.fileName)) {
        throw new Error('Update installer does not match the release');
      }
      await new Promise((resolve, reject) => {
        const launcher = utilityProcess.fork(path.join(__dirname, 'launch-update.cjs'), [
          helper.file, path.join(process.resourcesPath, 'elevate.exe'),
          helper.downloadedFileInfo.isAdminRightsRequired ? 'elevated' : 'normal',
        ], {stdio: 'ignore'});
        launcher.once('message', message => {
          if (message === 'started') resolve();
          else reject(new Error('Windows failed to start the update installer'));
        });
        launcher.once('exit', () => reject(new Error('Update launcher exited before confirming startup')));
        launcher.once('error', () => reject(new Error('Update launcher failed')));
      });
      autoUpdater.autoInstallOnAppQuit = false;
      quitting = true;
      app.quit();
    } catch (error) {
      window.setEnabled(true);
      if (updateWindowHidden) {
        updateWindowHidden = false;
        await showWindow();
      }
      if (!prepared) throw error;
      stoppingUpdates = false;
      autoUpdater.autoInstallOnAppQuit = false;
      update.status = 'error';
      emitState();
      delete device.value.autoUpdateReady;
      device.value.failedUpdateVersion = update.version;
      await device.save();
      throw error;
    }
  })();
  try {
    await restartingForUpdate;
  } finally {
    restartingForUpdate = undefined;
  }
}

/**
 * 按本设备偏好后台下载，正常退出时安装；自动处理失败时恢复人工提示。
 */
function installUpdater() {
  autoUpdater.autoDownload = autoUpdateAllowed();
  autoUpdater.autoInstallOnAppQuit = autoUpdateAllowed() || manualUpdateDownload;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on('update-available', (release) => {
    if (release.version !== update.version) {
      manualUpdateDownload = false;
      installCachedUpdateOnStart = false;
      delete device.value.autoUpdateReady;
    }
    const failed = recoveryReadFailed || device.value.failedUpdateVersion === release.version;
    update = {status: failed ? 'error' : 'available', version: release.version, progress: 0};
    autoUpdater.autoDownload = autoUpdateAllowed(release.version);
    autoUpdater.autoInstallOnAppQuit = false;
    device.value.updateVersion = release.version;
    void device.save().catch(() => {
      update.status = 'error';
      emitState();
    });
    emitState();
  });
  autoUpdater.on('update-not-available', () => {
    update = {status: 'current', version: undefined, progress: 0};
    manualUpdateDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    delete device.value.autoUpdateReady;
    delete device.value.updateVersion;
    void device.save().catch(() => {
      update.status = 'error';
      emitState();
    });
    emitState();
  });
  autoUpdater.on('download-progress', (progress) => {
    update.status = 'downloading';
    update.progress = progress.percent;
    emitState();
  });
  autoUpdater.on('update-downloaded', async () => {
    try {
      update.status = 'downloaded';
      update.progress = 100;
      autoUpdater.autoInstallOnAppQuit = autoUpdateAllowed() || manualUpdateDownload;
      if (autoUpdateAllowed()) device.value.autoUpdateReady = update.version;
      await device.save();
      emitState();
      if (installCachedUpdateOnStart && autoUpdateAllowed()) {
        installCachedUpdateOnStart = false;
        await restartForUpdate();
      }
    } catch {
      quitting = false;
      update.status = 'error';
      autoUpdater.autoInstallOnAppQuit = false;
      emitState();
    }
  });
  autoUpdater.on('error', () => {
    if (quitting) {
      quitting = false;
      stoppingUpdates = false;
    }
    update.status = 'error';
    autoUpdater.autoInstallOnAppQuit = false;
    emitState();
  });
}

/**
 * 仅允许自动处理未失败的发行；失败版本保留人工确认入口与红点。
 * @param {string|undefined} version 本次目标版本，默认使用当前检查结果。
 * @return {boolean} 当前目标是否可自动下载和安装。
 */
function autoUpdateAllowed(version = update.version) {
  return device.value.autoUpdate !== false && !recoveryReadFailed &&
      (!device.value.failedUpdateVersion || Boolean(version && device.value.failedUpdateVersion !== version));
}

/**
 * 比较正式发行版本，只有实际运行版本达到目标后才清除版本红点。
 * @param {string} candidate 目标版本。
 * @param {string} installed 已安装版本。
 * @return {boolean} 是否仍待升级。
 */
function newerVersion(candidate, installed) {
  const left = candidate.split('.').map(Number),
      right = installed.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

/**
 * 重新查询 GitHub Release，已下载的同版本交由下载器复用校验，新版本重新等待下载。
 * 传输期间合并检查，开发运行不执行安装版更新。
 * @return {Promise<object>} 检查后的状态。
 */
function checkUpdate() {
  if (stoppingUpdates) return Promise.resolve(info());
  checking ??= (async () => {
    if (!app.isPackaged) {
      update.status = 'development';
      return info();
    }
    if (update.status === 'downloading') return info();
    const downloadedVersion = update.status === 'downloaded' ? update.version : undefined;
    autoUpdater.autoInstallOnAppQuit = false;
    update.status = 'checking';
    emitState();
    try {
      const result = await autoUpdater.checkForUpdates();
      if (result?.isUpdateAvailable === true && !result.downloadPromise && !stoppingUpdates &&
          downloadedVersion && downloadedVersion === result.updateInfo?.version &&
          !recoveryReadFailed && device.value.failedUpdateVersion !== downloadedVersion) {
        await downloadUpdate();
      } else if (result?.isUpdateAvailable === true && !result.downloadPromise && !stoppingUpdates && confirmedResumeDigest &&
          !recoveryReadFailed && (!device.value.failedUpdateVersion || device.value.failedUpdateVersion !== result.updateInfo?.version) &&
          result?.updateInfo?.files?.some(file => file.sha512 === confirmedResumeDigest)) {
        confirmedResumeDigest = undefined;
        manualUpdateDownload = true;
        autoUpdater.autoInstallOnAppQuit = true;
        void downloadUpdate().catch(() => {
        });
      }
      if (result?.downloadPromise) {
        trackDownload(result.cancellationToken, result.downloadPromise);
        if (stoppingUpdates) result.cancellationToken.cancel();
      }
    } catch {
      update.status = 'error';
      autoUpdater.autoInstallOnAppQuit = false;
      emitState();
    }
    return info();
  })().finally(() => {
    checking = undefined;
  });
  return checking;
}

/**
 * 跟踪自动或手动下载，失败时保留人工重试入口。
 * @param {CancellationToken} token 下载取消令牌。
 * @param {Promise<unknown>} promise 下载任务。
 */
function trackDownload(token, promise) {
  const transfer = {token, promise};
  updateTransfer = transfer;
  void promise.catch(() => {
    update.status = 'error';
    emitState();
  }).finally(() => {
    if (updateTransfer === transfer) updateTransfer = undefined;
  });
}

/** @return {Promise<unknown>} 可取消的手动下载完成结果。 */
function downloadUpdate() {
  if (stoppingUpdates) return Promise.reject(new Error('Application is closing'));
  update.status = 'downloading';
  const token = new CancellationToken();
  const promise = autoUpdater.downloadUpdate(token);
  trackDownload(token, promise);
  return promise;
}
