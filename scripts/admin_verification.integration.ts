/** @file 在隔离浏览器中验证管理员面板启动、取消和官方组件慢加载，不访问外部节点。 */
import { chromium } from "npm:playwright@1.64.0";
import { assert, assertEquals } from "@std/assert";
import { officialPage } from "../tools/native-sdk/official_page.ts";
import { renderAdmin } from "../src/views/admin.ts";
import { defaultAppSettingsFromEnv } from "../src/services/default_settings.ts";
import { defaultAlert } from "../src/services/detail_alert.ts";

Deno.test("验证组件未响应时仍能显示首帧，加载失败后可原地重试", async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const gate = Promise.withResolvers<void>();
  try {
    const page = await browser.newPage();
    let attempts = 0;
    await page.route("**/*", async (route) => {
      if (
        route.request().url() !==
          "https://turing.captcha.qcloud.com/TCaptcha.js"
      ) {
        return route.abort();
      }
      if (++attempts === 1) {
        await gate.promise;
        return route.abort();
      }
      return route.fulfill({
        contentType: "text/javascript",
        body: "window.TencentCaptcha = class {};",
      });
    });
    await page.setContent(officialPage("123456"), {
      waitUntil: "domcontentloaded",
      timeout: 4000,
    });
    assert(await page.locator("#show").isDisabled());
    assert((await page.screenshot({ timeout: 4000 })).length > 0);
    gate.resolve();
    await page.getByText("验证组件加载失败，点击重试").click({ timeout: 4000 });
    await page.getByText("打开验证").waitFor({ timeout: 4000 });
    assertEquals(attempts, 2);
  } finally {
    gate.resolve();
    await browser.close();
  }
});

Deno.test("重复点击卡片共用启动请求，离开页面时可取消尚未返回节点名的会话", async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const gate = Promise.withResolvers<void>();
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 720 },
    });
    const html = renderAdmin({
      account: {
        id: "owner",
        role: "superadmin",
        username: "owner",
        createdAt: new Date().toISOString(),
      },
      settings: defaultAppSettingsFromEnv(),
      csrfToken: "test",
      invitations: [],
      codes: [],
      error: "",
      saved: false,
      alert: {
        ...defaultAlert(),
        incident: {
          id: crypto.randomUUID(),
          since: 0,
          count: 3,
          nodes: ["oracle"],
          sent: [],
          round: "",
        },
      },
    });
    const commands: URLSearchParams[] = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      switch (new URL(request.url()).pathname) {
        case "/admin":
          return route.fulfill({ contentType: "text/html", body: html });
        case "/static/admin.js":
          return route.fulfill({
            contentType: "text/javascript",
            body: await Deno.readTextFile("static/admin.js"),
          });
        case "/admin/verification/control": {
          const form = new URLSearchParams(request.postData() ?? "");
          commands.push(form);
          if (form.get("op") === "start") await gate.promise;
          return route.fulfill({ json: { node: "oracle" } });
        }
        default:
          return route.abort();
      }
    });
    await page.goto("https://admin.test/admin");
    const link = page.locator("[data-verify-link]");
    const started = page.waitForRequest("**/verification/control", {
      timeout: 4000,
    });
    await link.click();
    await started;
    await link.click();
    assertEquals(page.url(), "https://admin.test/admin");
    const stopped = page.waitForResponse("**/verification/control", {
      timeout: 4000,
    });
    await page.evaluate(() => dispatchEvent(new Event("pagehide")));
    await stopped;
    assertEquals(commands.map((c) => c.get("op")), ["start", "stop"]);
    assertEquals(commands[1].get("node"), "");
    assertEquals(commands[1].get("tab"), commands[0].get("tab"));
  } finally {
    gate.resolve();
    await browser.close();
  }
});
