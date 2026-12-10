/** @file 验证列表冷却跨实例恢复、请求前保护和持久化失败时停止取数。 */
import { assertEquals, assertRejects } from "../test_helpers.ts";
import { withPersistentListRetry } from "./heybox_list_retry.ts";

Deno.test("list captcha deadline survives recreation and is persisted before upstream access", async () => {
  let time = 1000, saved = 0, calls = 0;
  const values: number[] = [];
  const source = {
    listRetryAfter: () => 0,
    listLatestPosts: () => {
      calls++;
      assertEquals(saved, time + 930000);
      if (time < 901000) throw new Error("show_captcha");
      return Promise.resolve([]);
    },
  };
  let cooling = false;
  const original = {
    ...source,
    listRetryAfter: () => cooling ? 900 : 0,
    listLatestPosts: () => {
      cooling = true;
      return source.listLatestPosts();
    },
  };
  const checkpoint = {
    retryAt: 0,
    persist: (v: number) => {
      saved = v;
      values.push(v);
      return Promise.resolve();
    },
  };
  const first = withPersistentListRetry(original, checkpoint, () => time);
  await assertRejects(
    () => first.listLatestPosts("12099", { limit: 10, sort: "smart" }),
    "List source unavailable",
  );
  assertEquals(values, [931000, 901000]);
  const restored = withPersistentListRetry(source, {
    ...checkpoint,
    retryAt: saved,
  }, () => time);
  await assertRejects(
    () => restored.listLatestPosts("12099", { limit: 10, sort: "smart" }),
    "List source cooling down",
  );
  assertEquals(calls, 1);
  time = 901000;
  assertEquals(
    await restored.listLatestPosts("12099", { limit: 10, sort: "smart" }),
    [],
  );
  assertEquals(saved, 0);
});

Deno.test("failed list checkpoint write prevents upstream access and subsequent retries", async () => {
  let calls = 0;
  const source = withPersistentListRetry({
    listLatestPosts: () => {
      calls++;
      return Promise.resolve([]);
    },
  }, { retryAt: 0, persist: () => Promise.reject(new Error("disk full")) });
  await assertRejects(
    () => source.listLatestPosts("12099", { limit: 10, sort: "smart" }),
    "List retry checkpoint unavailable",
  );
  await assertRejects(
    () => source.listLatestPosts("12099", { limit: 10, sort: "smart" }),
    "List source cooling down",
  );
  assertEquals(calls, 0);
  assertEquals(source.listRetryAfter!(), 900);
});
