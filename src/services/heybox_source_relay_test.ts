/** @file 验证私有取数协议的鉴权、参数边界、冷却传递和主节点配置移除与替换。 */
import { assertEquals, assertRejects } from "../test_helpers.ts";
import { assertThrows } from "@std/assert";
import type { TopicPost } from "../models.ts";
import { createDetailRelayHandler } from "./heybox_detail_relay.ts";
import { createRemoteTopicSource } from "./heybox_source_relay.ts";
import { createPollingTopicSource } from "./heybox_polling_source.ts";
import { createHeyboxTopicSource } from "./heybox_topic_source.ts";

/** 测试鉴权只在内存使用，不对应任何部署。 */
const token = "test-only-source-relay-token-0000000000";
/** 列表样本不能携带服务端业务状态。 */
const post: TopicPost = {
  id: "sample",
  title: "标题",
  body: "正文",
  excerpt: "摘要",
  comments: [],
  commentReplies: [],
  publishedAt: "2026-12-10",
  url: "https://www.xiaoheihe.cn/app/bbs/link/sample",
};
/** 合法的受限列表请求。 */
const query = { topicId: "12099", limit: 10, sort: "smart" as const };

/**
 * 构造固定接口的鉴权请求。
 * @param {unknown} body 请求正文。
 * @param {string} credential 测试令牌。
 * @return {Request} 发送至列表协议的请求。
 */
function request(body: unknown = query, credential = token): Request {
  return new Request("http://127.0.0.1:8790/v1/lists", {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
    body: JSON.stringify(body),
  });
}

Deno.test("list relay checks authentication and strict fields before touching its source", async () => {
  let called = 0;
  const handler = createDetailRelayHandler({
    token,
    lists: true,
    source: {
      getPostDetails: (p) => Promise.resolve({ ...p, detailsComplete: true }),
      listLatestPosts: () => {
        called++;
        return Promise.resolve([post]);
      },
    },
  });
  assertEquals((await handler(request(query, "wrong"))).status, 401);
  for (
    const invalid of [
      null,
      [],
      {},
      { ...query, url: "http://169.254.169.254" },
      { ...query, cookie: "private" },
      { ...query, limit: 501 },
      { ...query, limit: 0 },
      { ...query, sort: "unknown" },
      { ...query, topicId: "../other" },
    ]
  ) {
    assertEquals((await handler(request(invalid))).status, 400);
  }
  assertEquals(called, 0);
  const response = await handler(request());
  assertEquals(response.status, 200);
  assertEquals((await response.json()).posts[0].id, "sample");
  assertEquals(called, 1);
  assertEquals((await handler(request({ ...query, limit: 500 }))).status, 200);
});

Deno.test("list relay rejects oversized results and strips false detail state and foreign URLs", async () => {
  let big = false;
  const handler = createDetailRelayHandler({
    token,
    lists: true,
    source: {
      getPostDetails: (p) => Promise.resolve(p),
      listLatestPosts: () =>
        Promise.resolve([{
          ...post,
          body: big ? "x".repeat(1024 * 1024) : post.body,
          url: "https://evil.example",
          detailsComplete: true,
          detailUnavailable: "deleted",
          detailDeferredUntil: Date.now() + 60000,
        }]),
    },
  });
  const clean = (await (await handler(request())).json()).posts[0];
  assertEquals(clean.url, post.url);
  assertEquals(clean.detailsComplete, false);
  assertEquals(clean.detailUnavailable, undefined);
  assertEquals(clean.detailDeferredUntil, undefined);
  big = true;
  assertEquals((await handler(request())).status, 502);
});

Deno.test("remote list cooldown is independent of details and preserves upstream retry time", async () => {
  let time = 1000, listCalls = 0;
  const handler = createDetailRelayHandler({
    token,
    lists: true,
    source: {
      listRetryAfter: () => time < 901000 ? 900 : 0,
      listLatestPosts: () => {
        listCalls++;
        return Promise.resolve([post]);
      },
      getPostDetails: (p) =>
        Promise.resolve({ ...p, body: "完整正文", detailsComplete: true }),
    },
  });
  const client = createRemoteTopicSource({
    url: "http://127.0.0.1:8790",
    token,
    local: true,
    now: () => time,
    fetchFn: (url, init) => handler(new Request(url, init)),
  });
  await assertRejects(
    () => client.listLatestPosts(query.topicId, query),
    "List relay unavailable",
  );
  assertEquals(client.listRetryAfter!(), 900);
  assertEquals(listCalls, 0);
  assertEquals((await client.getPostDetails!(post)).detailsComplete, true);
  time = 901000;
  assertEquals(
    (await client.listLatestPosts(query.topicId, query))[0].id,
    "sample",
  );
  assertEquals(listCalls, 1);
});

Deno.test("old detail-only endpoints fail lists explicitly while retaining working details", async () => {
  const handler = createDetailRelayHandler({
    token,
    source: {
      getPostDetails: (p) => Promise.resolve({ ...p, detailsComplete: true }),
    },
  });
  const client = createRemoteTopicSource({
    url: "https://relay.example/v1/details",
    token,
    fetchFn: (url, init) => handler(new Request(url, init)),
  });
  await assertRejects(
    () => client.listLatestPosts(query.topicId, query),
    "List relay unavailable",
  );
  assertEquals((await client.getPostDetails!(post)).detailsComplete, true);
});

Deno.test("remote client rejects unsafe endpoints and malformed or oversized list responses", async () => {
  for (
    const url of [
      "http://remote.example",
      "https://user:private@relay.example",
      "https://relay.example?secret=value",
      "https://relay.example/other",
    ]
  ) {
    assertThrows(() => createRemoteTopicSource({ url, token }));
  }
  assertThrows(() =>
    createRemoteTopicSource({ url: "http://10.0.0.1:8790", token, local: true })
  );
  for (
    const payload of [
      { posts: null },
      { posts: [{ ...post, id: "../wrong" }] },
      { posts: [post, post] },
    ]
  ) {
    const client = createRemoteTopicSource({
      url: "https://relay.example",
      token,
      fetchFn: () => Promise.resolve(Response.json(payload)),
    });
    await assertRejects(
      () => client.listLatestPosts(query.topicId, query),
      "List relay unavailable",
    );
  }
  const large = createRemoteTopicSource({
    url: "https://relay.example",
    token,
    fetchFn: () =>
      Promise.resolve(
        Response.json({ posts: [{ ...post, body: "x".repeat(1024 * 1024) }] }),
      ),
  });
  await assertRejects(
    () => large.listLatestPosts(query.topicId, query),
    "List relay unavailable",
  );
});

Deno.test("production assembly survives an offline primary and removing or replacing it requires only configuration", async () => {
  const values: Record<string, string> = {
    HEYBOX_DEVICE_ID: "fixed-test-oracle-device",
    HEYBOX_PRIMARY_SOURCE_URL: "http://127.0.0.1:8790",
    HEYBOX_PRIMARY_SOURCE_TOKEN: token,
    HEYBOX_GUEST_DETAIL_URL: "http://127.0.0.1:8788/v1/details",
    HEYBOX_GUEST_DETAIL_TOKEN: token,
    HEYBOX_DETAIL_RELAY_URL: "https://relay.example/v1/details",
    HEYBOX_DETAIL_RELAY_TOKEN: token,
  };
  const calls: string[] = [];
  const handler = createDetailRelayHandler({
    token,
    lists: true,
    source: {
      listLatestPosts: () => Promise.resolve([post]),
      getPostDetails: (p) => Promise.resolve({ ...p, detailsComplete: true }),
    },
  });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    calls.push(url.origin + url.pathname);
    if (url.port === "8790") {
      return Promise.reject(new TypeError("Connection refused"));
    }
    if (url.hostname === "api.xiaoheihe.cn") {
      return Promise.resolve(
        Response.json({ status: "ok", result: { links: [] } }),
      );
    }
    return handler(new Request(input, init));
  };
  const environment = { get: (name: string) => values[name] };
  const offline = createPollingTopicSource(environment, { fetchFn });
  assertEquals(calls, []);
  assertEquals(await offline.listLatestPosts(query.topicId, query), []);
  assertEquals((await offline.getPostDetails!(post)).detailsComplete, true);
  assertEquals(calls, [
    "http://127.0.0.1:8790/v1/lists",
    "https://api.xiaoheihe.cn/bbs/app/topic/feeds",
    "http://127.0.0.1:8790/v1/details",
    "http://127.0.0.1:8788/v1/details",
  ]);
  calls.length = 0;
  delete values.HEYBOX_PRIMARY_SOURCE_URL;
  delete values.HEYBOX_PRIMARY_SOURCE_TOKEN;
  const removed = createPollingTopicSource(environment, { fetchFn });
  await removed.listLatestPosts(query.topicId, query);
  await removed.getPostDetails!(post);
  assertEquals(calls.length, 2);
  assertEquals(calls.some((url) => url.includes("8790")), false);
  calls.length = 0;
  values.HEYBOX_PRIMARY_SOURCE_URL = "http://127.0.0.1:8791";
  values.HEYBOX_PRIMARY_SOURCE_TOKEN = token;
  values.HEYBOX_PRIMARY_SOURCE_NAME = "replacement";
  const replaced = createPollingTopicSource(environment, { fetchFn });
  assertEquals(
    (await replaced.listLatestPosts(query.topicId, query)).length,
    1,
  );
  await replaced.getPostDetails!(post);
  assertEquals(calls, [
    "http://127.0.0.1:8791/v1/lists",
    "http://127.0.0.1:8791/v1/details",
  ]);
  delete values.HEYBOX_PRIMARY_SOURCE_TOKEN;
  assertThrows(
    () => createPollingTopicSource(environment, { fetchFn }),
    Error,
    "Configure both HEYBOX_PRIMARY_SOURCE_URL and HEYBOX_PRIMARY_SOURCE_TOKEN",
  );
});

Deno.test("direct list captcha cools all topics but does not pause details or replace the fixed identity", async () => {
  let time = 1000, listCalls = 0;
  const source = createHeyboxTopicSource({
    deviceId: "fixed-test-device",
    now: () => new Date(time),
    fetchFn: (input) => {
      const url = new URL(String(input));
      assertEquals(url.searchParams.get("imei"), "fixed-test-device");
      if (url.pathname.endsWith("feeds")) {
        listCalls++;
        return Promise.resolve(Response.json(
          time < 901000
            ? { status: "show_captcha" }
            : { status: "ok", result: { links: [] } },
        ));
      }
      return Promise.resolve(
        Response.json({
          status: "ok",
          result: { link: { linkid: "sample", content: "完整正文" } },
        }),
      );
    },
  });
  await assertRejects(
    () => source.listLatestPosts(query.topicId, query),
    "Heybox topic feed request failed",
  );
  await assertRejects(
    () => source.listLatestPosts("12000", query),
    "Heybox topic feed cooling down",
  );
  assertEquals(listCalls, 1);
  assertEquals(source.listRetryAfter!(), 900);
  assertEquals((await source.getPostDetails!(post)).detailsComplete, true);
  time = 901000;
  assertEquals(await source.listLatestPosts(query.topicId, query), []);
  assertEquals(listCalls, 2);
});
