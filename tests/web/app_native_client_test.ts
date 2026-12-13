/** @file 验证原生桥的请求生命周期、更新反馈和导航保存屏障。 */
import { runInNewContext } from "node:vm";
import { assertEquals, assertRejects } from "@std/assert";

/**
 * 在受控时钟和最小页面中运行真实桥接脚本，不请求安装或真实下载。
 * @param {boolean} updateControls 是否提供关于页的手动更新控件。
 * @param {object} initial 首次读取的原生状态。
 * @return {Promise<object>} 原生请求、时钟及响应入口。
 */
async function harness(updateControls = false, initial = {}) {
  let now = 0, serial = 0, fail = false;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const requests: { id: string; method: string }[] = [];
  const native: {
    postMessage: (message: string) => void;
    onmessage?: (message: { data: string }) => void;
  } = {
    postMessage(message) {
      if (fail) throw new Error("Port closed");
      requests.push(JSON.parse(message));
    },
  };
  const state = {
    platform: "android",
    version: "0.1.0",
    notifications: { enabled: false },
    update: { status: "idle", version: null },
    ...initial,
  };
  let checkClick!: () => Promise<void>;
  const check = {
    disabled: false,
    textContent: "",
    addEventListener: (_event: string, listener: () => Promise<void>) => {
      checkClick = listener;
    },
  };
  const status = { textContent: "", hidden: true };
  const visibilityListeners: (() => void)[] = [];
  const elements: Element[] = [];
  class Element {
    dataset: Record<string, string> = {};
    childNodes: Element[] = [];
    listeners = new Map<string, () => unknown>();
    className = "";
    open = false;
    append(...children: Element[]) {
      this.childNodes.push(...children);
    }
    setAttribute() {}
    addEventListener(name: string, listener: () => unknown) {
      this.listeners.set(name, listener);
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.listeners.get("close")?.();
    }
    querySelector(selector: string): Element | null {
      const key = selector === "[data-app-update-confirm]"
        ? "appUpdateConfirm"
        : "appUpdateTarget";
      for (const child of this.childNodes) {
        if (key in child.dataset) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    }
  }
  const createElement = () => {
    const element = new Element();
    elements.push(element);
    return element;
  };
  const context = {
    Error,
    HeyboxNative: native,
    document: {
      visibilityState: "visible",
      addEventListener: (_name: string, listener: () => void) => {
        visibilityListeners.push(listener);
      },
      createElement,
      createElementNS: createElement,
      getElementById: () => ({
        textContent: JSON.stringify({
          updateChecking: "正在检查更新",
          updateCurrent: "已是最新版本",
          updateFailed: "检查失败",
          checkUpdate: "检查更新",
          updateDownloading: "正在下载…",
          updateReady: "更新已就绪",
        }),
      }),
      querySelector: (selector: string) =>
        updateControls
          ? selector === "[data-app-check-update]"
            ? check
            : selector === "[data-app-update-status]"
            ? status
            : null
          : null,
      documentElement: { dataset: {} },
      dispatchEvent() {},
      body: { dataset: { appUserId: "alice" }, append() {} },
    },
    location: {
      pathname: "/",
      href: "https://example.com/settings",
      assign: (_target: string) => {},
    },
    history: { back() {} },
    applicationSync: { prepareForExit: () => Promise.resolve() },
    CustomEvent: class {},
    setTimeout(fn: () => void, delay: number) {
      timers.set(++serial, { at: now + delay, fn });
      return serial;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  };
  const api = runInNewContext(
    await Deno.readTextFile(
      new URL("../../static/app-native.js", import.meta.url),
    ) +
      "\n({native:appNative,ready:applicationNativeReady,navigate:applicationNavigate})",
    context,
  );
  native.onmessage!({
    data: JSON.stringify({ id: requests[0].id, value: state }),
  });
  await api.ready;
  return {
    api: api.native,
    navigate: api.navigate,
    context,
    requests,
    timers,
    elements,
    visibility(hidden: boolean) {
      context.document.visibilityState = hidden ? "hidden" : "visible";
      for (const listener of visibilityListeners) listener();
    },
    check,
    status,
    clickCheck: () => checkClick(),
    failPort() {
      fail = true;
    },
    /** @param {number} milliseconds 前进时长。 */
    advance(milliseconds: number) {
      now += milliseconds;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    /**
     * @param {string} status 原生更新状态。
     * @param {number} progress 下载百分比。
     * @param {string | null} version 目标版本。
     */
    progress(status: string, progress = 0, version: string | null = null) {
      native.onmessage!({
        data: JSON.stringify({
          type: "state",
          value: {
            ...state,
            update: { ...state.update, status, progress, version },
          },
        }),
      });
    },
    /**
     * @param {string} id 请求编号。
     * @param {unknown} value 原生回复。
     */
    respond(id: string, value: unknown = state) {
      native.onmessage!({ data: JSON.stringify({ id, value }) });
    },
  };
}

Deno.test("native update results stay quiet until a manual check and show progress immediately", async () => {
  const bridge = await harness(true);
  bridge.progress("current");
  assertEquals(bridge.status.hidden, true);
  const pending = bridge.clickCheck();
  assertEquals(bridge.check.disabled, true);
  assertEquals(bridge.status.textContent, "正在检查更新");
  assertEquals(bridge.status.hidden, false);
  const request = bridge.requests.at(-1)!;
  assertEquals(request.method, "checkUpdate");
  bridge.respond(request.id, {
    platform: "android",
    version: "0.1.0",
    update: { status: "current", version: null },
  });
  await pending;
  assertEquals(bridge.check.disabled, false);
  assertEquals(bridge.status.textContent, "已是最新版本");
});

Deno.test("native manual update check can be retried after bridge failure", async () => {
  const bridge = await harness(true);
  bridge.failPort();
  await bridge.clickCheck();
  assertEquals(bridge.status.textContent, "检查失败");
  assertEquals(bridge.status.hidden, false);
  assertEquals(bridge.check.disabled, false);
  assertEquals(bridge.timers.size, 0);
});

Deno.test("电脑端就绪链接只向负责保存的主进程交接一次", async () => {
  const bridge = await harness(true, {
    platform: "windows",
    savesBeforeUpdate: true,
    update: { status: "downloaded", version: "3.14.0" },
  });
  bridge.context.applicationSync.prepareForExit = () => {
    throw new Error("桌面保存由主进程执行");
  };
  const first = bridge.clickCheck();
  const second = bridge.clickCheck();
  assertEquals(
    bridge.requests.filter((request) => request.method === "installUpdate")
      .length,
    1,
  );
  bridge.respond(bridge.requests.at(-1)!.id);
  await Promise.all([first, second]);
  assertEquals(bridge.check.disabled, false);
  assertEquals(bridge.elements.length, 0);
});

Deno.test("未声明原生保存能力的桌面客户端等待页面落盘", async () => {
  const bridge = await harness(true, {
    platform: "windows",
    update: { status: "downloaded", version: "3.14.0" },
  });
  let save!: () => void;
  bridge.context.applicationSync.prepareForExit = () => new Promise<void>((resolve) => { save = resolve; });
  const pending = bridge.clickCheck();
  assertEquals(bridge.requests.some((request) => request.method === "installUpdate"), false);
  save();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const request = bridge.requests.at(-1)!;
  assertEquals(request.method, "installUpdate");
  bridge.respond(request.id);
  await pending;
});

Deno.test("手机确认更新立即关闭弹窗，原生下载尚未回应时仍可操作页面", async () => {
  const bridge = await harness(true, {
    update: { status: "available", version: "3.14.0", prompt: true },
  });
  const dialog = bridge.elements.find((element) =>
    element.className.includes("app-update-dialog")
  )!;
  assertEquals(dialog.open, true);
  const pending = dialog.querySelector("[data-app-update-confirm]")!.listeners
    .get("click")!();
  assertEquals(dialog.open, false);
  const download = bridge.requests.find((request) =>
    request.method === "downloadUpdate"
  )!;
  bridge.progress("downloading", 37, "3.14.0");
  assertEquals(bridge.status.textContent, "正在下载… 37%");
  assertEquals(dialog.open, false);
  const dismissed = bridge.requests.find((request) =>
    request.method === "seenUpdate"
  )!;
  bridge.respond(dismissed.id, {
    platform: "android",
    update: {
      status: "downloading",
      progress: 37,
      version: "3.14.0",
      prompt: false,
    },
  });
  bridge.respond(download.id, {
    platform: "android",
    update: {
      status: "downloading",
      progress: 37,
      version: "3.14.0",
      prompt: false,
    },
  });
  await pending;
  assertEquals(dialog.open, false);
});

Deno.test("下载中进入关于页立即显示共享进度，后台完成后回到前台才交接安装", async () => {
  const bridge = await harness(true, {
    update: { status: "downloading", progress: 63, version: "3.14.0" },
  });
  assertEquals(bridge.status.textContent, "正在下载… 63%");
  bridge.visibility(true);
  bridge.progress("downloaded", 100, "3.14.0");
  assertEquals(
    bridge.requests.some((request) => request.method === "installUpdate"),
    false,
  );
  bridge.visibility(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const install = bridge.requests.at(-1)!;
  assertEquals(install.method, "installUpdate");
  bridge.respond(install.id);
  bridge.visibility(false);
  assertEquals(
    bridge.requests.filter((request) => request.method === "installUpdate")
      .length,
    1,
  );
});

Deno.test("页面恰在下载完成后重建仍接续安装流程", async () => {
  const bridge = await harness(true, {
    update: {
      status: "downloaded",
      progress: 100,
      version: "3.14.0",
      installPending: true,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const install = bridge.requests.at(-1)!;
  assertEquals(install.method, "installUpdate");
  bridge.respond(install.id);
});

Deno.test("native about page displays download progress and ready version only once", async () => {
  const bridge = await harness(true);
  bridge.progress("downloading", 45, "3.14.0");
  assertEquals(bridge.check.textContent, "检查更新");
  assertEquals(bridge.check.disabled, true);
  assertEquals(bridge.status.textContent, "正在下载… 45%");
  assertEquals(bridge.status.hidden, false);
  bridge.progress("current");
  const pending = bridge.clickCheck();
  bridge.respond(bridge.requests.at(-1)!.id, {
    platform: "windows",
    version: "3.13.0",
    update: { status: "current", version: null },
  });
  await pending;
  bridge.progress("downloaded", 100, "3.14.0");
  assertEquals(bridge.check.textContent, "更新已就绪 3.14.0");
  assertEquals(bridge.check.disabled, false);
  assertEquals(bridge.status.textContent, "");
  assertEquals(bridge.status.hidden, true);
  bridge.progress("error");
  assertEquals(bridge.check.textContent, "检查更新");
  assertEquals(bridge.check.disabled, false);
  assertEquals(bridge.status.textContent, "检查失败");
  assertEquals(bridge.status.hidden, false);
});

Deno.test("native download progress renews the idle timeout beyond two minutes", async () => {
  const bridge = await harness();
  const pending = bridge.api.downloadUpdate();
  bridge.advance(90000);
  bridge.progress("downloading");
  bridge.advance(90000);
  assertEquals(bridge.timers.size, 1);
  bridge.respond(bridge.requests.at(-1)!.id);
  assertEquals((await pending).platform, "android");
  assertEquals(bridge.timers.size, 0);
});

Deno.test("native Android completion requests installation before the download reply arrives", async () => {
  const bridge = await harness();
  const download = bridge.api.downloadUpdate();
  const request = bridge.requests.at(-1)!;
  bridge.progress("downloading");
  bridge.progress("downloaded");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const install = bridge.requests.at(-1)!;
  assertEquals(install.method, "installUpdate");
  assertEquals(
    bridge.requests.filter((item) => item.method === "installUpdate").length,
    1,
  );
  bridge.respond(install.id);
  bridge.respond(request.id);
  await download;
  assertEquals(bridge.timers.size, 0);
});

Deno.test("native Google login button uses the shared Android dispatcher without replacing progress listeners", async () => {
  const bridge = await harness();
  const dispatcher = bridge.context.HeyboxNative.onmessage;
  let click!: () => Promise<void>;
  const button = {
    type: "",
    className: "",
    textContent: "",
    disabled: false,
    addEventListener: (_name: string, callback: () => Promise<void>) => {
      click = callback;
    },
  };
  const root = {
    hidden: true,
    dataset: { googleLabel: "Google", googleFailed: "Failed" },
    append() {},
  };
  const source = await Deno.readTextFile(
    new URL("../../static/app-native-auth.js", import.meta.url),
  );
  runInNewContext(source, {
    appNative: bridge.api,
    HeyboxNative: bridge.context.HeyboxNative,
    document: { querySelector: () => root, createElement: () => button },
  });
  assertEquals(root.hidden, false);
  const login = click();
  const request = bridge.requests.at(-1)!;
  assertEquals(request.method, "login");
  bridge.respond(request.id, { code: "ABCD1234" });
  await login;
  assertEquals(button.textContent, "Google · ABCD1234");
  assertEquals(bridge.context.HeyboxNative.onmessage, dispatcher);
  const check = bridge.api.checkUpdate();
  bridge.respond(bridge.requests.at(-1)!.id);
  assertEquals((await check).platform, "android");
});

Deno.test("standalone Android login forwards unrelated messages and restores its dispatcher on failure and success", async () => {
  let click!: () => Promise<void>, unrelated = 0, fail = true;
  const timers = new Set<() => void>();
  const button = {
    textContent: "",
    disabled: false,
    addEventListener: (_name: string, callback: () => Promise<void>) => {
      click = callback;
    },
  };
  const receive = (_event: { data: string }) => {
    unrelated++;
  };
  const native = {
    onmessage: receive,
    postMessage(message: string) {
      if (fail) throw new Error("Port closed");
      const request = JSON.parse(message);
      native.onmessage({ data: JSON.stringify({ type: "state" }) });
      native.onmessage({
        data: JSON.stringify({ id: request.id, value: { code: "CODE" } }),
      });
    },
  };
  runInNewContext(
    await Deno.readTextFile(
      new URL("../../static/app-native-auth.js", import.meta.url),
    ),
    {
      HeyboxNative: native,
      crypto,
      setTimeout: (fn: () => void) => {
        timers.add(fn);
        return fn;
      },
      clearTimeout: (fn: () => void) => {
        timers.delete(fn);
      },
      document: {
        querySelector: () => ({
          dataset: { googleLabel: "Google", googleFailed: "Failed" },
          append() {},
        }),
        createElement: () => button,
      },
    },
  );
  await click();
  assertEquals(button.textContent, "Failed");
  assertEquals(button.disabled, false);
  assertEquals(native.onmessage, receive);
  assertEquals(timers.size, 0);
  fail = false;
  await click();
  assertEquals(button.textContent, "Google · CODE");
  assertEquals(unrelated, 1);
  assertEquals(native.onmessage, receive);
  assertEquals(timers.size, 0);
});

Deno.test("native back and notification navigation wait for saves, merge repeated taps and retain failed edits", async () => {
  const bridge = await harness();
  const visited: string[] = [];
  bridge.context.history.back = () => {
    visited.push("back");
  };
  bridge.context.location.assign = (path) => {
    visited.push(path);
  };
  let saved!: () => void;
  bridge.context.applicationSync.prepareForExit = () =>
    new Promise<void>((resolve) => {
      saved = resolve;
    });
  const first = bridge.navigate("back");
  const second = bridge.navigate("back");
  assertEquals(visited, []);
  saved();
  await Promise.all([first, second]);
  assertEquals(visited, ["back"]);
  bridge.context.applicationSync.prepareForExit = () =>
    Promise.reject(new Error("Disk full"));
  await assertRejects(
    () => bridge.navigate("/history", "alice"),
    Error,
    "Disk full",
  );
  assertEquals(visited, ["back"]);
  bridge.context.applicationSync.prepareForExit = () => {
    bridge.context.document.body.dataset.appUserId = "bob";
    return Promise.resolve();
  };
  await bridge.navigate("/history", "alice");
  assertEquals(visited, ["back"]);
  await bridge.navigate("/settings", "bob");
  assertEquals(visited, ["back", "/settings"]);
  await assertRejects(
    () => bridge.navigate("https://evil.example/"),
    Error,
    "Invalid application route",
  );
});

Deno.test("native stalled request times out and late replies do not revive it", async () => {
  const bridge = await harness();
  const pending = bridge.api.downloadUpdate();
  const rejected = assertRejects(() => pending, Error, "timed out");
  bridge.advance(120001);
  await rejected;
  bridge.respond(bridge.requests.at(-1)!.id);
  assertEquals(bridge.timers.size, 0);
});

Deno.test("native failed message send removes its timeout immediately", async () => {
  const bridge = await harness();
  bridge.failPort();
  await assertRejects(() => bridge.api.checkUpdate(), Error, "Port closed");
  assertEquals(bridge.timers.size, 0);
});
