/** @file 验证原生桥来源限制、分层更新提示和退出前的本地持久化屏障。 */
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {runInNewContext} = require('node:vm');
const {harness} = require('./support/main-process.cjs');

test('development processes cannot register the installed application identity', () => {
  const packaged = harness();
  const development = harness({isPackaged: false});
  assert.equal(packaged.app.userModelId, 'io.github.yuanxiqwq.heyboxnotifier');
  assert.equal(development.app.userModelId, 'io.github.yuanxiqwq.heyboxnotifier.development');
  assert.notEqual(development.app.userModelId, packaged.app.userModelId);
  development.api.configureWindowIdentity();
  assert.equal(development.window.appDetails, undefined);
});

test('packaged taskbar identity resolves its icon and launch command from the running executable', () => {
  const context = harness();
  const executable = 'F:\\应用 目录\\小黑盒话题提醒.exe';
  context.app.getPath = () => executable;
  context.api.configureWindowIdentity();
  assert.equal(context.window.appDetails.appId, context.app.userModelId);
  assert.equal(context.window.appDetails.appIconPath, executable);
  assert.equal(context.window.appDetails.appIconIndex, 0);
  assert.equal(context.window.appDetails.relaunchCommand, `"${executable}"`);
  assert.equal(context.window.appDetails.relaunchDisplayName, '小黑盒话题提醒');
});

test('successful exit clears only the administrator session', async () => {
  const context = harness(), removed = [];
  context.cookies.remove = (url, name) => Promise.resolve(removed.push([new URL(url).pathname, name]));
  await context.api.prepareExit();
  assert.deepEqual(removed, [['/admin', 'heybox_admin_session']]);
});

test('navigation availability follows the actual native history position', () => {
  const context = harness();
  let available = false;
  context.contents.navigationHistory = {canGoBack: () => available};
  assert.equal(context.api.info().navigation.canGoBack, false);
  available = true;
  assert.equal(context.api.info().navigation.canGoBack, true);
  available = false;
  assert.equal(context.api.info().navigation.canGoBack, false);
});

test('new devices enable silent downloads and install on exit by default', async () => {
  const context = harness();
  delete context.device.value.autoUpdate;
  context.api.installUpdater();
  assert.equal(context.api.info().preferences.autoUpdate, true);
  assert.equal(context.updater.autoDownload, true);
  context.updaterEvents.get('update-available')({version: '1.1.0'});
  assert.equal(context.api.info().update.prompt, false);
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.updater.autoInstallOnAppQuit, true);
  assert.equal(context.device.value.autoUpdateReady, '1.1.0');
  assert.equal(context.installs(), 0);
});

test('a rolled-back release cannot auto-install again or hide its update warning', async () => {
  const context = harness();
  context.device.value.autoUpdate = true;
  context.device.value.failedUpdateVersion = '1.1.0';
  context.api.installUpdater();
  context.updaterEvents.get('update-available')({version: '1.1.0'});
  assert.equal(context.updater.autoDownload, false);
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  assert.equal(context.api.info().update.status, 'error');
  assert.equal(context.api.info().update.silent, false);
  assert.equal(context.api.info().update.prompt, true);
  await context.api.setPreferences({autoUpdate: true});
  assert.equal(context.downloads(), 0);
  context.updaterEvents.get('update-available')({version: '1.2.0'});
  assert.equal(context.updater.autoDownload, true);
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.updater.autoInstallOnAppQuit, true);
});

test('explicit retry re-enables download after a rollback without changing the auto-update preference', async () => {
  const context = harness();
  context.device.value.autoUpdate = false;
  context.device.value.failedUpdateVersion = '1.1.0';
  context.api.installUpdater();
  context.updaterEvents.get('update-available')({version: '1.1.0'});
  await context.handlers.get('app:download-update')(context.event);
  assert.equal(context.device.value.failedUpdateVersion, undefined);
  assert.equal(context.device.value.autoUpdate, false);
  assert.equal(context.downloads(), 1);
  assert.equal(context.updater.autoInstallOnAppQuit, true);
});

test('native update markers clear independently and reject subframes', async () => {
  const context = harness();
  assert.throws(() =>
      context.handlers.get('app:info')({
        ...context.event,
        senderFrame: {url: context.event.senderFrame.url},
      })
  );
  await context.handlers.get('app:seen-update')(context.event, 'settings');
  assert.equal(context.api.info().update.settingsUnread, false);
  assert.equal(context.api.info().update.aboutUnread, true);
  await context.handlers.get('app:seen-update')(context.event, 'about');
  assert.equal(context.api.info().update.aboutUnread, false);
  assert.equal(context.api.info().update.version, '1.1.0');
});

test('native navigation waits for local writes and stays on the editor when saving fails', async () => {
  const context = harness();
  let saved;
  context.contents.executeJavaScript = () =>
      new Promise((resolve) => {
        saved = resolve;
      });
  const navigation = context.api.showWindow('/about');
  assert.equal(context.opened.length, 0);
  saved();
  await navigation;
  assert.equal(context.opened.length, 1);
  context.contents.executeJavaScript = () => Promise.reject(new Error('Disk full'));
  await context.api.showWindow('/history');
  assert.equal(context.opened.length, 1);
});

test('native navigation keeps update checks active even when an account change cancels navigation', async () => {
  for (const allowed of [true, false]) {
    const context = harness();
    context.api.installUpdater();
    context.updaterEvents.get('update-not-available')({version: '1.0.0'});
    let checks = 0;
    context.updater.checkForUpdates = () => {
      checks++;
      const updateInfo = {version: '3.11.3'};
      context.updaterEvents.get('update-available')(updateInfo);
      return Promise.resolve({isUpdateAvailable: true, updateInfo});
    };
    await context.api.showWindow('/about', () => allowed);
    const state = await context.handlers.get('app:check-update')(context.event);
    assert.equal(context.opened.length, allowed ? 1 : 0);
    assert.equal(checks, 1);
    assert.equal(state.update.status, 'available');
    assert.equal(state.update.version, '3.11.3');
  }
});

test('native navigation neither cancels an update download nor waits for it to finish', async () => {
  const context = harness();
  let cancelled = false, complete;
  context.updater.downloadUpdate = token => new Promise(resolve => {
    complete = resolve;
    token.onCancel(() => {
      cancelled = true;
      resolve();
    });
  });
  const transfer = context.api.downloadUpdate();
  const navigation = context.api.showWindow('/history');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, false);
    assert.equal(context.opened.length, 1);
    assert.equal(context.api.info().update.status, 'downloading');
  } finally {
    complete();
    await transfer;
    await navigation;
  }
});

test('restart update waits for durable edits, skips the wizard and relaunches; storage failure aborts', async () => {
  const context = harness();
  let release;
  context.contents.executeJavaScript = () =>
      new Promise((resolve) => {
        release = resolve;
      });
  const pending = context.handlers.get('app:install-update')(context.event);
  assert.equal(context.installs(), 0);
  release();
  await pending;
  assert.equal(context.installs(), 1);
  assert.deepEqual(context.installOptions, [['launch-update.cjs', path.join('cache', 'setup.exe'), path.join('resources', 'elevate.exe'), 'normal']]);
  assert.equal(context.quitting(), 1);
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  const failing = harness();
  failing.contents.executeJavaScript = () =>
      Promise.reject(new Error('Disk full'));
  await assert.rejects(
      () => failing.handlers.get('app:install-update')(failing.event),
      /Disk full/,
  );
  assert.equal(failing.installs(), 0);
  assert.equal(failing.window.enabled, true);
  assert.equal(failing.api.info().update.status, 'downloaded');
});

test('a pending installer handoff hides the window, coalesces restarts and owns concurrent quit requests', async () => {
  let launched;
  const context = harness({onLaunch: launcher => { launched = launcher; }});
  const calls = [];
  context.window.hide = () => calls.push('hide');
  context.window.show = () => calls.push('show');
  const restart = context.handlers.get('app:install-update');
  const first = restart(context.event), second = restart(context.event);
  while (!launched) await new Promise(resolve => setImmediate(resolve));
  context.events.get('before-quit')({preventDefault: () => calls.push('prevent')});
  await context.api.showWindow();
  assert.deepEqual(calls, ['hide', 'prevent']);
  assert.equal(context.quitting(), 0);
  launched.emit('message', 'started');
  await Promise.all([first, second]);
  assert.equal(context.installs(), 1);
  assert.equal(context.quitting(), 1);
});

test('Windows launch failure or premature helper exit restores the editor and allows a manual retry', async () => {
  for (const event of ['message', 'exit', 'error']) {
    let retry = false;
    const context = harness({onLaunch: launcher => {
      if (retry) launcher.emit('message', 'started');
      else launcher.emit(event, event === 'message' ? 'failed' : 1);
    }});
    context.api.installUpdater();
    const calls = [];
    context.window.hide = () => calls.push('hide');
    context.window.show = () => calls.push('show');
    await assert.rejects(context.handlers.get('app:install-update')(context.event));
    assert.deepEqual(calls, ['hide', 'show']);
    assert.equal(context.window.enabled, true);
    assert.equal(context.api.info().update.status, 'error');
    assert.equal(context.device.value.failedUpdateVersion, '1.1.0');
    assert.equal(context.updater.autoInstallOnAppQuit, false);
    assert.equal(context.quitting(), 0);
    retry = true;
    await context.handlers.get('app:download-update')(context.event);
    await context.updaterEvents.get('update-downloaded')();
    await context.handlers.get('app:install-update')(context.event);
    assert.equal(context.quitting(), 1);
  }
});

test('the Windows launcher preserves silent restart arguments, elevation and startup error acknowledgement', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../launch-update.cjs'), 'utf8');
  const installer = 'C:\\更新 缓存\\setup.exe', elevate = 'C:\\应用\\resources\\elevate.exe';
  const args = ['--updated', '/S', '--force-run'];
  for (const [mode, errors, executables, result] of [
    ['normal', [], [installer], 'started'],
    ['elevated', [], [elevate], 'started'],
    ['normal', ['EACCES'], [installer, elevate], 'started'],
    ['normal', ['ENOENT'], [installer], 'failed'],
    ['normal', ['UNKNOWN', 'EACCES'], [installer, elevate], 'failed'],
  ]) {
    const calls = [];
    const message = await new Promise(resolve => runInNewContext(source, {
      process: {argv: ['electron', 'launch-update.cjs', installer, elevate, mode], parentPort: {postMessage: resolve}},
      require: () => ({
        /** @param {string} file 程序。 @param {string[]} options 命令行参数。 @param {object} spawnOptions 进程属性。 @return {EventEmitter} 模拟 Windows 启动结果。 */
        spawn(file, options, spawnOptions) {
          const error = errors[calls.length];
          calls.push(file);
          assert.deepEqual(Array.from(options), file === elevate ? [installer, ...args] : args);
          assert.equal(spawnOptions.detached, true);
          const child = new EventEmitter();
          child.unref = () => {};
          setImmediate(() => error ? child.emit('error', {code: error}) : child.emit('spawn'));
          return child;
        },
      }),
    }));
    assert.deepEqual(calls, executables);
    assert.equal(message, result);
  }
});


test('device preferences validate input and use the Windows startup state', async () => {
  const context = harness();
  await assert.rejects(context.api.setPreferences({path: 'untrusted'}));
  await assert.rejects(context.api.setPreferences({closeAction: 'hide'}));
  await assert.rejects(context.api.setPreferences({launchAtLogin: 'yes'}));
  await context.api.setPreferences({closeAction: 'quit', launchAtLogin: true});
  assert.equal(context.api.info().preferences.closeAction, 'quit');
  assert.equal(context.api.info().preferences.launchAtLogin, true);
  context.app.login = false;
  assert.equal(context.api.info().preferences.launchAtLogin, false);
});

test('window reset fits the active monitor and taskbar tasks restrict navigation', async () => {
  const context = harness(), calls = [];
  Object.assign(context.window, {
    isMaximized: () => true,
    unmaximize: () => calls.push('unmaximize'),
    getBounds: () => ({}),
    setSize: (...size) => calls.push(size),
    center: () => calls.push('center')
  });
  context.api.resetWindow();
  assert.deepEqual(calls, ['unmaximize', [1024, 768], 'center']);
  context.api.installJumpList();
  assert.deepEqual(Array.from(context.app.jumpList[0].items, item => item.args || item.type), ['--app-open=/', '--app-open=/settings', '--app-open=/history', 'separator', '--app-quit']);
  context.api.handleLaunchAction(['--app-open=https://untrusted.example']);
  assert.equal(context.opened.length, 0);
  context.api.handleLaunchAction(['--app-open=/settings']);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(context.opened[0], /\/settings$/);
  context.api.handleLaunchAction(['--app-quit']);
  assert.equal(context.quitting(), 1);
});

test('automatic downloads suppress reminders and failures restore manual recovery', async () => {
  const context = harness();
  context.api.installUpdater();
  await context.api.setPreferences({autoUpdate: true});
  context.updaterEvents.get('update-available')({version: '1.2.0'});
  assert.equal(context.updater.autoDownload, true);
  assert.equal(context.api.info().update.silent, true);
  assert.equal(context.api.info().update.settingsUnread, false);
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.device.value.autoUpdateReady, '1.2.0');
  assert.equal(context.installs(), 0);
  assert.equal(context.updater.autoInstallOnAppQuit, true);
  await context.api.setPreferences({autoUpdate: false});
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  await context.api.setPreferences({autoUpdate: true});
  context.updaterEvents.get('error')();
  assert.equal(context.api.info().update.silent, false);
  assert.equal(context.api.info().update.prompt, true);
  context.device.save = () => Promise.reject(new Error('disk full'));
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.api.info().update.status, 'error');
});


test('closing hides to tray, restores the window, and preserves the chosen exit action', async () => {
  const context = harness();
  let hidden = 0, shown = 0, prevented = 0;
  context.window.hide = () => hidden++;
  context.window.show = () => shown++;
  context.window.minimize = () => assert.fail('Closing must hide the window instead of minimizing it');
  const event = {preventDefault: () => prevented++};
  context.api.handleWindowClose(event);
  assert.equal(hidden, 1);
  assert.equal(context.quitting(), 0);
  await context.api.showWindow();
  assert.equal(shown, 1);
  await context.api.setPreferences({closeAction: 'minimize'});
  context.api.handleWindowClose(event);
  assert.equal(hidden, 2);
  await context.api.setPreferences({closeAction: 'quit'});
  context.api.handleWindowClose(event);
  assert.equal(context.quitting(), 1);
  assert.equal(hidden, 2);
  assert.equal(prevented, 3);
  context.device.save = () => Promise.reject(new Error('disk full'));
  await assert.rejects(context.api.setPreferences({closeAction: 'minimize'}));
  assert.equal(context.api.info().preferences.closeAction, 'quit');
});


test('cached automatic update waits for local writes before restarting on the next launch', async () => {
  const context = harness();
  context.api.installUpdater();
  await context.api.setPreferences({autoUpdate: true});
  let release;
  context.contents.executeJavaScript = () => new Promise(resolve => {
    release = resolve;
  });
  context.updaterEvents.get('update-available')({version: '1.2.0'});
  context.api.markCachedUpdate();
  const downloaded = context.updaterEvents.get('update-downloaded')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.installs(), 0);
  release();
  await downloaded;
  assert.equal(context.installs(), 1);
  assert.equal(context.quitting(), 1);
});


test('normal exit cancels and awaits an unfinished download before cleaning the cache', async () => {
  const context = harness();
  let cancelled = false, cleaned = false;
  context.updater.downloadUpdate = token => new Promise((_resolve, reject) => {
    token.onCancel(() => {
      cancelled = true;
      setImmediate(() => {
        cleaned = true;
        reject(new Error('cancelled'));
      });
    });
  });
  const transfer = context.api.downloadUpdate().catch(() => {
  });
  await context.api.prepareExit();
  await transfer;
  assert.equal(cancelled, true);
  assert.equal(cleaned, true);
  await assert.rejects(context.api.downloadUpdate(), /closing/);
});

test('installation refuses a corrupt cache and disables automatic installation', async () => {
  const calls = [];
  const context = harness({repairUpdateCache: () => {
    calls.push('verify');
    return Promise.resolve(false);
  }});
  context.contents.executeJavaScript = () => {
    calls.push('save');
    return Promise.resolve();
  };
  context.window.hide = () => calls.push('hide');
  context.window.show = () => calls.push('show');
  await assert.rejects(context.handlers.get('app:install-update')(context.event), /incomplete/);
  assert.deepEqual(calls, ['save', 'hide', 'verify', 'show']);
  assert.equal(context.installs(), 0);
  assert.equal(context.updater.autoInstallOnAppQuit, false);
});

test('startup restores both automatic download and installation preferences', () => {
  for (const enabled of [false, true]) {
    const context = harness();
    context.device.value.autoUpdate = enabled;
    context.updater.autoInstallOnAppQuit = !enabled;
    context.api.installUpdater();
    assert.equal(context.updater.autoDownload, enabled);
    assert.equal(context.updater.autoInstallOnAppQuit, enabled);
  }
});

test('enabling automatic updates after download registers quit installation using the complete cache', async () => {
  const context = harness();
  context.api.installUpdater();
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.device.value.autoUpdateReady, undefined);
  let registered = false, reused = 0;
  context.updater.downloadUpdate = async () => {
    reused++;
    await context.updaterEvents.get('update-downloaded')();
    registered = context.updater.autoInstallOnAppQuit;
  };
  await context.api.setPreferences({autoUpdate: true});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reused, 1);
  assert.equal(registered, true);
  assert.equal(context.device.value.autoUpdateReady, '1.1.0');
  assert.equal(context.api.info().update.status, 'downloaded');
  assert.equal(context.api.info().update.silent, true);
  await context.api.setPreferences({closeAction: 'quit'});
  assert.equal(reused, 1);
});

test('startup resumes confirmed downloads only when the official newer release has the same digest', async () => {
  for (const [available, digest, downloads] of [[false, 'confirmed', 0], [true, 'different', 0], [true, 'confirmed', 1]]) {
    const context = harness();
    context.api.markConfirmedResume('confirmed');
    context.updater.checkForUpdates = () => Promise.resolve({
      isUpdateAvailable: available,
      updateInfo: {files: [{sha512: digest}]}
    });
    await context.api.checkUpdate();
    assert.equal(context.downloads(), downloads);
    if (downloads) assert.equal(context.updater.autoInstallOnAppQuit, true);
  }
});

test('checking after downloading and dismissing a release discovers the latest release', async () => {
  const context = harness();
  context.api.installUpdater();
  context.updaterEvents.get('update-available')({version: '3.10.12'});
  await context.handlers.get('app:download-update')(context.event);
  await context.updaterEvents.get('update-downloaded')();
  await context.handlers.get('app:seen-update')(context.event, 'dismissed');
  let checks = 0;
  context.updater.checkForUpdates = () => {
    checks++;
    const updateInfo = {version: '3.11.0'};
    context.updaterEvents.get('update-available')(updateInfo);
    return Promise.resolve({isUpdateAvailable: true, updateInfo});
  };
  const state = await context.api.checkUpdate();
  assert.equal(checks, 1);
  assert.equal(state.update.version, '3.11.0');
  assert.equal(state.update.status, 'available');
  assert.equal(state.update.prompt, true);
  assert.equal(context.downloads(), 1);
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  await assert.rejects(context.handlers.get('app:install-update')(context.event), /not ready/);
  await context.api.setPreferences({closeAction: 'quit'});
  await context.api.prepareExit();
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  assert.equal(context.installs(), 0);
});

test('a recheck of the same downloaded release reuses the downloader and keeps restart available', async () => {
  const context = harness();
  context.api.installUpdater();
  context.updater.checkForUpdates = () => {
    const updateInfo = {version: '1.1.0'};
    context.updaterEvents.get('update-available')(updateInfo);
    return Promise.resolve({isUpdateAvailable: true, updateInfo});
  };
  let reused = 0;
  context.updater.downloadUpdate = async () => {
    reused++;
    await context.updaterEvents.get('update-downloaded')();
  };
  const state = await context.api.checkUpdate();
  assert.equal(reused, 1);
  assert.equal(state.update.version, '1.1.0');
  assert.equal(state.update.status, 'downloaded');
});

test('a withdrawn release clears pending prompts and cannot install the cached old package', async () => {
  const context = harness();
  context.device.value.autoUpdate = true;
  context.device.value.autoUpdateReady = '1.1.0';
  context.device.value.updateVersion = '1.1.0';
  context.api.installUpdater();
  context.updater.checkForUpdates = () => {
    context.updaterEvents.get('update-not-available')();
    return Promise.resolve({isUpdateAvailable: false});
  };
  const state = await context.api.checkUpdate();
  assert.equal(state.update.status, 'current');
  assert.equal(state.update.version, undefined);
  assert.equal(state.update.prompt, false);
  assert.equal(context.device.value.autoUpdateReady, undefined);
  assert.equal(context.device.value.updateVersion, undefined);
  await context.api.prepareExit();
  assert.equal(context.updater.autoInstallOnAppQuit, false);
});

test('failed rechecks report failure instead of claiming the downloaded release is latest', async () => {
  const context = harness();
  context.api.installUpdater();
  context.updater.checkForUpdates = () => Promise.reject(new Error('offline'));
  assert.equal((await context.api.checkUpdate()).update.status, 'error');
  assert.equal(context.updater.autoInstallOnAppQuit, false);
  assert.equal(context.downloads(), 0);
});

test('simultaneous rechecks share a request while an active download is not interrupted', async () => {
  const context = harness();
  context.api.installUpdater();
  let complete, checks = 0;
  context.updater.checkForUpdates = () => {
    checks++;
    return new Promise(resolve => {
      complete = resolve;
    });
  };
  const first = context.api.checkUpdate();
  const second = context.api.checkUpdate();
  assert.equal(first, second);
  complete({isUpdateAvailable: false});
  await first;
  context.updaterEvents.get('download-progress')({percent: 50});
  assert.equal((await context.api.checkUpdate()).update.status, 'downloading');
  assert.equal(checks, 1);
});

test('a newer automatic download cannot trigger the previous cached startup restart', async () => {
  const context = harness();
  context.device.value.autoUpdate = true;
  context.device.value.autoUpdateReady = '1.1.0';
  context.api.installUpdater();
  context.api.markCachedUpdate();
  context.updater.checkForUpdates = () => {
    const updateInfo = {version: '1.2.0'};
    context.updaterEvents.get('update-available')(updateInfo);
    assert.equal(context.updater.autoInstallOnAppQuit, false);
    assert.equal(context.device.value.autoUpdateReady, undefined);
    return Promise.resolve({
      isUpdateAvailable: true,
      updateInfo,
      downloadPromise: Promise.resolve(),
      cancellationToken: {
        cancel() {
        }
      }
    });
  };
  await context.api.checkUpdate();
  await context.updaterEvents.get('update-downloaded')();
  assert.equal(context.device.value.autoUpdateReady, '1.2.0');
  assert.equal(context.updater.autoInstallOnAppQuit, true);
  assert.equal(context.installs(), 0);
});

test('real NSIS updater replaces a deferred release while preserving same-release cache reuse', async () => {
  const {NsisUpdater} = require('electron-updater/out/NsisUpdater');
  const {DownloadedUpdateHelper} = require('electron-updater/out/DownloadedUpdateHelper');
  const {repairUpdateCache} = require('../update-cache.cjs');
  const {createHash} = require('node:crypto');
  const os = require('node:os');
  const disk = fs.promises;
  const root = await disk.mkdtemp(path.join(os.tmpdir(), 'heybox-recheck-test-'));
  try {
    let version = '3.10.12', checks = 0, transfers = 0;
    const quits = [], installed = [];
    // 这些成员通过注入的宿主或测试替身调用，静态引用搜索无法追踪。
    // noinspection JSUnusedGlobalSymbols
    const updater = new NsisUpdater(null, {
      version: '3.10.11', isPackaged: true,
      // electron-updater 通过宿主接口注册退出回调。
      // noinspection JSUnusedGlobalSymbols
      onQuit: callback => quits.push(callback),
    });
    updater.logger = {
      info() {
      }, warn() {
      }, error() {
      }, debug() {
      }
    };
    updater.downloadedUpdateHelper = new DownloadedUpdateHelper(root);
    updater.disableDifferentialDownload = true;
    /** @return {Promise<object>} 隔离发行源的当前清单。 */
    updater.getUpdateInfoAndProvider = () => {
      checks++;
      const bytes = Buffer.from(`isolated installer ${version}`);
      // 此处使用运行时及已安装依赖声明支持的 API；IDE 的混合环境解析不完整。
      // noinspection JSCheckFunctionSignatures
      const file = {url: 'setup.exe', sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length};
      // 这些成员通过注入的宿主或测试替身调用，静态引用搜索无法追踪。
      // noinspection JSUnusedGlobalSymbols
      return Promise.resolve({
        info: {version, files: [file]},
        provider: {
          // electron-updater 通过发行源接口解析安装文件。
          // noinspection JSUnusedGlobalSymbols
          resolveFiles: info => info.files.map(item => ({
            url: new URL(item.url, 'https://updates.invalid/'),
            info: item
          }))
        },
      });
    };
    updater.httpExecutor = {
      /**
       * @param {URL} url 隔离下载地址。
       * @param {string} target 临时安装包路径。
       */
      async download(url, target) {
        assert.equal(url.hostname, 'updates.invalid');
        transfers++;
        await disk.writeFile(target, `isolated installer ${version}`);
      },
    };
    /** @return {Promise<null>} 隔离测试数据不执行发行签名检查。 */
    updater.verifySignature = () => Promise.resolve(null);
    /** @return {boolean} 记录待安装文件，禁止运行测试数据。 */
    updater.doInstall = () => {
      installed.push(fs.readFileSync(updater.installerPath, 'utf8'));
      return true;
    };
    const context = harness({updater, repairUpdateCache});
    context.api.installUpdater();
    assert.equal((await context.api.checkUpdate()).update.version, '3.10.12');
    await context.handlers.get('app:download-update')(context.event);
    await context.handlers.get('app:seen-update')(context.event, 'dismissed');
    assert.equal((await context.api.checkUpdate()).update.status, 'downloaded');
    assert.equal(transfers, 1);
    assert.equal(await repairUpdateCache(updater), true);
    version = '3.11.0';
    const next = await context.api.checkUpdate();
    assert.equal(checks, 3);
    assert.equal(next.update.version, version);
    assert.equal(next.update.status, 'available');
    assert.equal(next.update.prompt, true);
    assert.equal(updater.autoInstallOnAppQuit, false);
    for (const quit of quits) quit(0);
    assert.deepEqual(installed, []);
    await context.handlers.get('app:download-update')(context.event);
    assert.equal(context.api.info().update.status, 'downloaded');
    assert.equal(transfers, 2);
    assert.equal(await repairUpdateCache(updater), true);
    assert.equal(updater.downloadedUpdateHelper.versionInfo.version, version);
    await context.api.prepareExit();
    for (const quit of quits) quit(0);
    assert.deepEqual(installed, ['isolated installer 3.11.0']);
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^heybox-recheck-test-/);
    await disk.rm(root, {recursive: true, force: true});
  }
});
