/** @file 验证主节点失联、到期移除、三路预算与列表和详情的独立恢复。 */
import { assertEquals, assertRejects } from "../test_helpers.ts";
import type { TopicPost } from "../models.ts";
import type { TopicSource } from "./topic_source.ts";
import { withSourceFailover } from "./heybox_source_failover.ts";

/** 不含真实身份与凭据的完整帖子。 */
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
/** 所有列表用例使用同一正常查询。 */
const listOptions = { limit: 10, sort: "publishTime" as const };

/**
 * 构造独立的三路故障、验证码、空列表和时钟，替代真实网络。
 * @param {number} budget 三路详情合计的滚动预算。
 * @return {object} 可控制来源、调用记录与时间的夹具。
 */
function fixture(budget = 3) {
  let time = 1000;
  const calls: string[] = [];
  const state = Object.fromEntries(
    ["aliyun", "oracle", "deno"].map((name) => [name, {
      list: "ok",
      detail: "ok",
      listUntil: 0,
      detailUntil: 0,
    }]),
  );
  const routes = Object.keys(state).map((name) => ({
    name,
    source: {
      listRetryAfter: () => Math.max(0, (state[name].listUntil - time) / 1000),
      detailRetryAfter: () =>
        Math.max(0, (state[name].detailUntil - time) / 1000),
      listLatestPosts: () => {
        calls.push(`${name}:list`);
        if (state[name].list === "down") {
          return Promise.reject(
            new Error("offline"),
          );
        }
        if (state[name].list === "captcha") {
          state[name].listUntil = time + 900000;
          return Promise.reject(new Error("show_captcha"));
        }
        return Promise.resolve(
          state[name].list === "empty" ? [] : [{ ...post, title: name }],
        );
      },
      getPostDetails: (p: TopicPost) => {
        calls.push(`${name}:detail:${p.id}`);
        if (state[name].detail === "down") {
          return Promise.reject(
            new Error("offline"),
          );
        }
        if (state[name].detail === "captcha") {
          state[name].detailUntil = time + 900000;
          return Promise.resolve({ ...p, detailsComplete: false });
        }
        return Promise.resolve({ ...p, body: name, detailsComplete: true });
      },
    } satisfies TopicSource,
  }));
  return {
    calls,
    state,
    routes,
    client: withSourceFailover(routes, {
      now: () => time,
      requestsPerMinute: budget,
    }),
    /** 推进测试时钟。@param {number} ms 前进的毫秒数。 */
    advance: (ms: number) => {
      time += ms;
    },
  };
}

Deno.test("healthy primary serves both interfaces without contacting backups and deduplicates lists", async () => {
  const f = fixture();
  const lists = await Promise.all([
    f.client.listLatestPosts("12099", listOptions),
    f.client.listLatestPosts("12099", listOptions),
  ]);
  lists[0][0].comments.push("local");
  assertEquals(lists[1][0].comments, []);
  assertEquals((await f.client.getPostDetails!(post)).body, "aliyun");
  assertEquals(f.calls, ["aliyun:list", "aliyun:detail:sample"]);
});

Deno.test("expired primary falls back on lists and details and only probes again after cooldown", async () => {
  const f = fixture();
  f.state.aliyun.list = f.state.aliyun.detail = "down";
  assertEquals(
    (await f.client.listLatestPosts("12099", listOptions))[0].title,
    "oracle",
  );
  assertEquals((await f.client.getPostDetails!(post)).body, "oracle");
  await f.client.listLatestPosts("12000", listOptions);
  assertEquals(f.calls.filter((c) => c.startsWith("aliyun:")), [
    "aliyun:list",
    "aliyun:detail:sample",
  ]);
  f.advance(60000);
  f.state.aliyun.list = f.state.aliyun.detail = "ok";
  assertEquals(
    (await f.client.listLatestPosts("12099", listOptions))[0].title,
    "aliyun",
  );
  assertEquals(
    (await f.client.getPostDetails!({ ...post, id: "recovered" })).body,
    "aliyun",
  );
  assertEquals(f.calls.some((c) => c.startsWith("deno:")), false);
});

Deno.test("three detail routes use one budget and do not spend Deno quota until both earlier routes fail", async () => {
  const f = fixture(2);
  f.state.aliyun.detail = f.state.oracle.detail = "captcha";
  const waiting = await f.client.getPostDetails!(post);
  assertEquals(waiting.detailsComplete, false);
  assertEquals(waiting.detailDeferredUntil, 61000);
  assertEquals(f.calls, ["aliyun:detail:sample", "oracle:detail:sample"]);
  f.advance(60000);
  const result = await f.client.getPostDetails!(waiting);
  assertEquals(result.body, "deno");
  assertEquals(result.detailDeferredUntil, undefined);
  assertEquals(f.calls.at(-1), "deno:detail:sample");
  assertEquals((await f.client.getPostDetails!(post)).body, "deno");
  assertEquals(f.calls.length, 3);
});

Deno.test("captcha on one interface does not cool down the other and empty lists are successful", async () => {
  const f = fixture();
  f.state.aliyun.detail = "captcha";
  assertEquals((await f.client.getPostDetails!(post)).body, "oracle");
  assertEquals(
    (await f.client.listLatestPosts("12099", listOptions))[0].title,
    "aliyun",
  );
  f.state.aliyun.list = "empty";
  assertEquals(await f.client.listLatestPosts("12000", listOptions), []);
  assertEquals(f.calls.filter((c) => c.endsWith(":list")), [
    "aliyun:list",
    "aliyun:list",
  ]);
});

Deno.test("all failed lists remain errors and simultaneous calls do not repeat a cooling primary", async () => {
  const f = fixture();
  for (const value of Object.values(f.state)) value.list = "captcha";
  await Promise.all(["12099", "12000", "12001"].map((id) =>
    assertRejects(
      () => f.client.listLatestPosts(id, listOptions),
      "All Heybox list sources are unavailable or cooling down",
    )
  ));
  assertEquals(f.calls, ["aliyun:list", "oracle:list", "deno:list"]);
  assertEquals(f.client.listRetryAfter!(), 900);
  assertEquals((await f.client.getPostDetails!(post)).body, "aliyun");
});

Deno.test("removing the primary restores Oracle and Deno with no primary request or recovery wait", async () => {
  const f = fixture();
  const client = withSourceFailover(f.routes.slice(1));
  assertEquals(
    (await client.listLatestPosts("12099", listOptions))[0].title,
    "oracle",
  );
  f.state.oracle.detail = "captcha";
  assertEquals((await client.getPostDetails!(post)).body, "deno");
  assertEquals(f.calls, [
    "oracle:list",
    "oracle:detail:sample",
    "deno:detail:sample",
  ]);
});
