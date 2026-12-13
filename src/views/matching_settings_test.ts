/** @file 验证匹配设置表单的保存、边界约束、密钥遮罩及主题布局。 */
import { assert, assertEquals } from "../test_helpers.ts";
import { runInNewContext } from "node:vm";
import { getMessages } from "../locales/index.ts";
import { locales } from "../locales/types.ts";
import { defaultAppSettingsFromEnv } from "../services/default_settings.ts";
import { normalizeMatchingSettings } from "../services/matching_settings.ts";
import { createRoutes } from "../routes.ts";
import { settingsFromForm } from "../services/settings_form.ts";
import type { AppContext } from "../services/app_context.ts";
import { testCsrfForm, testCsrfHeaders } from "../test_helpers.ts";
import { renderSettings } from "./settings.ts";
import {
  renderMatchingAdvanced,
  renderMatchingSection,
} from "./matching_settings.ts";

Deno.test("profile copies localize punctuation and share numbering across device languages", async () => {
  const script = await Deno.readTextFile(
    new URL("../../static/matching-profiles.js", import.meta.url),
  );
  const copy = runInNewContext(script + "\nmatchingProfileCopyName");
  const existing = ["社区（1）", "社区 (۲)", "社区(৩)", "社区 (٥)"];
  for (const locale of locales) {
    const pattern = getMessages(locale).profileCopySuffix;
    const digit = new Intl.NumberFormat(locale).format(4);
    const expected = /^(zh|ja)-/.test(locale)
      ? `社区（${digit}）`
      : locale === "ko-KR"
      ? `社区(${digit})`
      : `社区 (${digit})`;
    assertEquals(copy(existing[0], existing, locale, pattern), expected);
  }
  const base = "A".repeat(95) + "🌟XYZ";
  const first = copy(base, [base], "en-US", " ({number})");
  assertEquals(first, "A".repeat(95) + " (1)");
  assertEquals(
    copy(base, [base, first], "en-US", " ({number})"),
    "A".repeat(95) + " (2)",
  );
});

Deno.test("matching settings preserve secrets and clamp user supplied limits", () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      apiKey: "private-key",
      apiUrl: "https://example.com/v1",
    }),
  };
  const result = settingsFromForm({
    matchingMode: "hybrid",
    matchingApiUrl: "https://example.com/v1",
    matchingApiKey: "",
    matchingDailyLimit: "999999",
    matchingMaxInputChars: "-1",
    matchingMaxOutputTokens: "bad",
    matchingCacheMaxEntries: "999999",
    matchingIncludeComments: "on",
  }, settings);
  assertEquals(result.matching?.mode, "hybrid");
  assertEquals(result.matching?.apiKey, "private-key");
  assertEquals(result.matching?.dailyLimit, 10000);
  assertEquals(result.matching?.maxInputChars, 200);
  assertEquals(result.matching?.maxOutputTokens, 160);
  assertEquals(result.matching?.cacheMaxEntries, 50000);
  assertEquals(result.matching?.includeComments, true);
  assertEquals(settingsFromForm({}, settings).matching, settings.matching);
});

Deno.test("matching settings use shared layout and never render saved API secrets", () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      mode: "ai",
      apiKey: "private-key",
      prompt: "</textarea><script>alert(1)</script>",
    }),
  };
  const html = renderSettings({ settings, csrfToken: "test-token" });
  assert(
    html.includes(
      "data-matching-editor",
    ),
  );
  assert(html.includes("data-matching-mode"));
  assert(
    html.includes('name="matchingApiKey" value="" data-secret-hidden-input'),
  );
  assert(!html.includes("private-key"));
  assert(!html.includes("</textarea><script>alert(1)</script>"));
  assert(html.includes("&lt;/textarea&gt;"));
});

Deno.test("matching settings stay between topics and keywords and expose only relevant controls", () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      mode: "ai",
      provider: "openai",
      model: "gpt-4.1",
    }),
  };
  const html = renderSettings({ settings, csrfToken: "test-token" });
  const positions = [
    "data-topic-editor",
    "data-matching-editor",
    "data-advanced-editor",
    "data-keyword-editor",
  ].map((marker) => html.indexOf(marker));
  assert(
    positions.every((position, index) =>
      position >= 0 && (index === 0 || position > positions[index - 1])
    ),
  );
  assert(!html.includes('id="matching-settings-heading"'));
  assert(html.includes('matching-conditional-row"\n      hidden'));
  const basic = renderMatchingSection(settings, "");
  assert(basic.includes("搜索公司"));
  assert(basic.includes("搜索模型"));
  assert(basic.includes("data-matching-url hidden"));
  assert(basic.includes("data-matching-thinking hidden"));
  assert(basic.includes("matchingDailyLimit"));
  assert(!basic.includes("field-hint"));
  const modeRow = basic.slice(
    basic.indexOf('name="matchingMode"'),
    basic.indexOf('data-matching-picker="matchingProvider"'),
  );
  assert(modeRow.includes("data-test-ai-button"));
  assert(modeRow.includes('aria-label="测试连通"'));
  const advanced = renderMatchingAdvanced(settings);
  assert(advanced.includes("matchingDailyLimit"));
  assert(advanced.includes("matchingCacheMaxEntries"));
  assert(!advanced.includes("field-hint"));
  assert(!advanced.includes("话题缓存期限"));
});

Deno.test("AI connection route rejects missing CSRF and cannot use credentials from another provider", async () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      mode: "ai",
      provider: "deepseek",
      model: "deepseek-flash",
      apiKey: "fixture-secret",
    }),
  };
  const app = createRoutes(
    {
      storage: { getSettings: () => Promise.resolve(settings) },
    } as unknown as AppContext,
  );
  const denied = await app.request("/settings/test-ai", {
    method: "POST",
    body: new URLSearchParams(),
  });
  assertEquals(denied.status, 403);
  await denied.body?.cancel();
  const wrongProvider = await app.request("/settings/test-ai", {
    method: "POST",
    headers: testCsrfHeaders(),
    body: testCsrfForm(
      new URLSearchParams({ matchingMode: "ai", matchingProvider: "openai" }),
    ),
  });
  assertEquals(wrongProvider.status, 400);
  assertEquals(await wrongProvider.json(), {
    ok: false,
    error: "configuration",
  });
});

Deno.test("switching company or endpoint cannot reuse another service API key", () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      provider: "deepseek",
      apiKey: "private-key",
    }),
  };
  const switched = settingsFromForm({
    matchingMode: "ai",
    matchingProvider: "openai",
    matchingApiKey: "",
  }, settings);
  assertEquals(switched.matching?.apiKey, "");
  assertEquals(switched.matching?.apiUrl, "https://api.openai.com/v1");
  const replaced = settingsFromForm({
    matchingMode: "ai",
    matchingProvider: "custom",
    matchingApiUrl: "https://other.example/v1",
    matchingApiKey: "new-key",
  }, settings);
  assertEquals(replaced.matching?.apiKey, "new-key");
  assertEquals(replaced.matching?.disableThinking, true);
  assertEquals(
    settingsFromForm(
      { matchingMode: "ai", matchingEnableThinking: "on" },
      settings,
    ).matching?.disableThinking,
    false,
  );
});

Deno.test("model discovery requires CSRF and never reuses saved credentials after provider changes", async () => {
  const settings = {
    ...defaultAppSettingsFromEnv(),
    matching: normalizeMatchingSettings({
      provider: "deepseek",
      apiKey: "fixture-secret",
    }),
  };
  const app = createRoutes(
    {
      storage: { getSettings: () => Promise.resolve(settings) },
    } as unknown as AppContext,
  );
  const forbidden = await app.request("/settings/matching-models", {
    method: "POST",
    body: new URLSearchParams(),
  });
  assertEquals(forbidden.status, 403);
  await forbidden.body?.cancel();
  const missing = await app.request("/settings/matching-models", {
    method: "POST",
    headers: testCsrfHeaders(),
    body: testCsrfForm(new URLSearchParams({ matchingProvider: "openai" })),
  });
  assertEquals(missing.status, 400);
  assertEquals(await missing.json(), { error: "credentials" });
  assertEquals(missing.headers.get("cache-control"), "no-store");
});

Deno.test("profile forms preserve scoped credentials, copies, association and advanced settings", () => {
  const app = defaultAppSettingsFromEnv();
  app.matching = normalizeMatchingSettings({
    provider: "openai",
    apiKey: "fixture-default",
  });
  const from = normalizeMatchingSettings({
    provider: "custom",
    apiUrl: "https://example.org/v1",
    apiKey: "fixture-other",
    model: "example",
    prompt: "B",
    dailyLimit: 77,
  });
  app.matchingProfiles = [{ id: "default", name: "" }, {
    id: "secondary",
    name: "B",
    options: from,
  }];
  const form = {
    matchingProfiles: JSON.stringify([
      {
        id: "default",
        name: "自定义旧名称",
        options: { ...app.matching, apiKey: "" },
      },
      { id: "secondary", name: "B", options: { ...from, apiKey: "" } },
      {
        id: "copy",
        name: "副本",
        source: "secondary",
        options: { ...from, apiKey: "" },
      },
      {
        id: "different",
        name: "其它接口",
        source: "secondary",
        options: { ...from, apiUrl: "https://different.example" },
      },
      { id: "empty", name: "空配置", options: { provider: "openai" } },
    ]),
    topic_0_id: "one",
    topic_0_profileId: "copy",
    topic_1_id: "two",
    topic_1_profileId: "removed",
  };
  const saved = settingsFromForm(form, app);
  assertEquals(saved.matchingProfiles![0].name, "");
  assertEquals(saved.matching!.apiKey, "fixture-default");
  assertEquals(saved.matchingProfiles![2].options, from);
  assertEquals(saved.matchingProfiles![3].options!.apiKey, "");
  assertEquals(saved.matchingProfiles![4].options!.apiKey, "");
  assertEquals(saved.topics.map((t) => t.profileId), ["copy", undefined]);
  const page = renderSettings({ settings: saved, csrfToken: "fixture" });
  assert(!page.includes("fixture-default") && !page.includes("fixture-other"));
  const legacy = settingsFromForm(
    { matchingMode: "rules", topic_0_id: "one" },
    saved,
  );
  assertEquals(legacy.topics[0].profileId, "copy");
  assertEquals(legacy.matchingProfiles, saved.matchingProfiles);
});

Deno.test("每套配置独立保存匹配位置、评论上限和回访间隔", () => {
  const settings = settingsFromForm({
    matchingProfiles: JSON.stringify([
      { id: "default", options: { includeComments: true } },
      { id: "b", name: "B", options: {
        includeTitle: false, includeBody: false, includeReplies: true,
        commentLimit: 38, replyLimit: 8, revisitEnabled: false, revisitMinutes: 75,
        revisitHours: 48, revisitLimit: 9,
      } },
    ]),
  }, defaultAppSettingsFromEnv());
  assertEquals(settings.matching?.includeReplies, true);
  assertEquals(settings.matching?.commentLimit, 20);
  assertEquals(settings.matching?.revisitMinutes, 360);
  const options = settings.matchingProfiles![1].options!;
  assertEquals(options.includeTitle, false);
  assertEquals(options.includeBody, false);
  assertEquals(options.includeReplies, true);
  assertEquals(options.commentLimit, 38);
  assertEquals(options.replyLimit, 8);
  assertEquals(options.revisitEnabled, false);
  assertEquals(settings.matching?.revisitEnabled, true);
  assertEquals(normalizeMatchingSettings({ commentLimit: 36 }).replyLimit, 36);
  assertEquals(normalizeMatchingSettings({ commentLimit: 36, replyLimit: 93 }).replyLimit, 60);
  assertEquals(options.revisitMinutes, 75);
  assertEquals(options.revisitHours, 48);
  assertEquals(options.revisitLimit, 9);
  assertEquals(settings.matching?.revisitHours, 24);
  assertEquals(settings.matching?.revisitLimit, 4);
  assertEquals(normalizeMatchingSettings({ revisitHours: 999 }).revisitHours, 720);
  assertEquals(normalizeMatchingSettings({ revisitLimit: 0 }).revisitLimit, 1);
  assertEquals(normalizeMatchingSettings({ commentLimit: 500 }).commentLimit, 60);
  assertEquals(normalizeMatchingSettings({ revisitMinutes: -1 }).revisitMinutes, 5);
});
