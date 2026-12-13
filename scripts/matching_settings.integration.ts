/** @file 在静音、断网的隔离浏览器中核对匹配设置和多层抽屉。 */
import { chromium } from "npm:playwright@1.64.0";
import { assert, assertEquals } from "@std/assert";
import { renderSettings } from "../src/views/settings.ts";
import { defaultAppSettingsFromEnv } from "../src/services/default_settings.ts";
import { normalizeMatchingSettings } from "../src/services/matching_settings.ts";

Deno.test("匹配设置沿用表单样式和分配置保存，收起时清理嵌套抽屉", async () => {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--mute-audio"],
  });
  try {
    for (
      const [width, locale, darkMode] of [
        [1280, "zh-CN", false],
        [375, "zh-CN", true],
        [390, "ar-SA", true],
        [1280, "ar-SA", false],
      ] as const
    ) {
      const page = await browser.newPage({
        viewport: { width, height: 940 },
        colorScheme: darkMode ? "dark" : "light",
        reducedMotion: width < 500 ? "reduce" : "no-preference",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(4500);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const html = renderSettings({
        csrfToken: "test-token",
        settings: {
          ...defaultAppSettingsFromEnv(),
          locale,
          darkMode,
          matching: normalizeMatchingSettings({
            mode: "ai",
            apiKey: "",
            provider: "custom",
          }),
          matchingProfiles: [{ id: "default", name: "" }, {
            id: "second",
            name: "B",
            options: normalizeMatchingSettings({ commentLimit: 9 }),
          }],
        },
      });
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://demo.invalid") return route.abort();
        if (
          url.pathname === "/settings" && route.request().method() === "GET"
        ) {
          return route.fulfill({ contentType: "text/html", body: html });
        }
        if (/^\/static\/[\w./-]+\.(js|css)$/.test(url.pathname)) {
          return route.fulfill({ path: "." + url.pathname });
        }
        await route.fulfill({ json: { ok: true, records: [] } });
      });
      await page.goto("https://demo.invalid/settings");
      const parent = page.locator('[data-action="toggle-matchings"]');
      const advanced = page.locator('[data-action="toggle-advanceds"]');
      const examples = page.locator('[data-action="toggle-counterexamples"]');
      const panel = page.locator("[data-matching-panel]");
      await parent.click();
      assertEquals(errors, []);
      const commentLimit = page.locator("[name=matchingCommentLimit]");
      const replyLimit = page.locator("[name=matchingReplyLimit]");
      const revisit = page.locator("[name=matchingRevisitEnabled]");
      const interval = page.locator("[name=matchingRevisitMinutes]");
      assert(!await commentLimit.isVisible() && !await replyLimit.isVisible());
      const hours = page.locator("[name=matchingRevisitHours]");
      const checks = page.locator("[name=matchingRevisitLimit]");
      assertEquals(await page.locator("[name^=matchingRevisit]").count(), 4);
      assertEquals(await page.locator("[name=matchingDailyLimit]").count(), 1);
      assertEquals(await hours.inputValue(), "24");
      assertEquals(await checks.inputValue(), "4");
      await hours.fill("12");
      await checks.fill("6");
      await revisit.uncheck();
      await interval.waitFor({ state: "hidden" });
      for (const input of [hours, checks]) {
        await input.waitFor({ state: "hidden" });
      }
      await page.locator("[name=matchingIncludeBody]").uncheck();
      await revisit.waitFor({ state: "hidden" });
      await page.locator("[name=matchingIncludeComments]").check();
      await commentLimit.fill("32");
      assert(!await replyLimit.isVisible());
      await revisit.check();
      await page.locator("[name=matchingRevisitMinutes]").fill("90");
      await page.locator("[name=matchingIncludeReplies]").check();
      await replyLimit.fill("12");
      await page.locator("[name=matchingIncludeComments]").uncheck();
      await commentLimit.waitFor({ state: "hidden" });
      await page.locator("[name=matchingIncludeTitle]").uncheck();
      await page.locator("[name=matchingIncludeReplies]").click();
      const profiles = JSON.parse(
        await page.locator("[name=matchingProfiles]").inputValue(),
      );
      assertEquals(profiles[0].options.commentLimit, 32);
      assertEquals(profiles[0].options.replyLimit, 12);
      assertEquals(profiles[0].options.revisitEnabled, true);
      assertEquals(profiles[0].options.revisitMinutes, 90);
      assertEquals(profiles[0].options.revisitHours, 12);
      assertEquals(profiles[0].options.revisitLimit, 6);
      assertEquals(profiles[1].options.revisitLimit, 4);
      assertEquals(profiles[1].options.revisitHours, 24);
      assertEquals(profiles[0].options.includeReplies, true);
      assertEquals(profiles[0].options.includeTitle, false);
      assertEquals(profiles[1].options.commentLimit, 9);
      const locations = page.locator("[data-matching-locations]");
      await locations.scrollIntoViewIfNeeded();
      assertEquals(await locations.locator("input").count(), 4);
      assert(
        await locations.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      assert(
        await page.evaluate(() =>
          document.documentElement.scrollWidth <= innerWidth + 1
        ),
      );
      await advanced.click();
      await examples.click();
      await page.locator(".example-table [data-example-picker]").first()
        .click();
      await page.locator(".example-history").waitFor({ state: "visible" });
      await parent.click();
      await panel.waitFor({ state: "hidden" });
      await parent.click();
      await panel.waitFor({ state: "visible" });
      for (const child of [advanced, examples]) {
        assertEquals(await child.getAttribute("aria-expanded"), "false");
      }
      assertEquals(await page.locator(".example-history").isVisible(), false);
      assertEquals(
        await page.evaluate(() =>
          localStorage.getItem("heybox-notifier.settings.dropdown.advanceds")
        ),
        "closed",
      );
      await examples.click();
      assertEquals(await page.locator(".example-history").isVisible(), false);
      await advanced.click();
      await page.locator("[data-profile-toggle]").click();
      await page.locator("[data-profile-list]").waitFor({ state: "visible" });
      await parent.click();
      await panel.locator("[name=matchingReplyLimit]").waitFor({
        state: "visible",
      });
      assertEquals(await advanced.getAttribute("aria-expanded"), "false");
      assertEquals(await examples.getAttribute("aria-expanded"), "false");
      assertEquals(
        await page.locator("[name=matchingCommentLimit]").inputValue(),
        "32",
      );
      assertEquals(await replyLimit.inputValue(), "12");
      assert(!await commentLimit.isVisible());
      await page.locator("[name=matchingMode]").selectOption("hybrid");
      await commentLimit.waitFor({ state: "visible" });
      await page.locator("[name=matchingMode]").selectOption("rules");
      await replyLimit.waitFor({ state: "visible" });
      assert(await checks.isVisible() && await hours.isVisible());
      await page.locator("[name=matchingMode]").selectOption("hybrid");
      assertEquals(await checks.inputValue(), "6");
      assertEquals(await hours.inputValue(), "12");
      assertEquals(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
