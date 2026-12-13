/** @file 验证 Oracle 优先、Deno 备用的额度、去重、独立冷却和恢复切回行为。 */
import { assertEquals } from "../test_helpers.ts";
import type { TopicPost } from "../models.ts";
import type { TopicSource } from "./topic_source.ts";
import { withDetailFailover } from "./heybox_detail_failover.ts";
import { createHeyboxTopicSource } from "./heybox_topic_source.ts";
import {
  createDetailRelayHandler,
  withDetailRelay,
} from "./heybox_detail_relay.ts";

/** 用于验证摘要保留的公开帖子样例。 */
const post: TopicPost = {
  id: "sample",
  title: "怎么通过",
  body: "列表摘要",
  excerpt: "摘要",
  comments: [],
  commentReplies: [],
  publishedAt: "2026-11-05",
  url: "https://www.xiaoheihe.cn/app/bbs/link/sample",
};

/**
 * 构造可独立控制的出口与时钟。
 * @param {number} limit 两路共享的每分钟请求预算。
 * @return {object} 出口、调用记录与故障控制。
 */
function fixture(limit = 3) {
  let time = 1000;
  const calls: string[] = [];
  const state = {
    oracle: "success",
    deno: "success",
    oracleBlocked: 0,
    denoBlocked: 0,
  };
  /**
   * 模拟有独立故障状态的实际详情来源。
   * @param {"oracle" | "deno"} name 出口名称。
   * @return {TopicSource} 可控来源。
   */
  function source(name: "oracle" | "deno"): TopicSource {
    const blocked = name === "oracle" ? "oracleBlocked" : "denoBlocked";
    return {
      listLatestPosts: () => {
        calls.push(`${name}:list`);
        return Promise.resolve([post]);
      },
      detailRetryAfter: () => Math.max(0, (state[blocked] - time) / 1000),
      getPostDetails: (value) => {
        calls.push(`${name}:${value.id}`);
        if (state[name] === "throw") {
          return Promise.reject(new Error("network"));
        }
        if (state[name] === "captcha") {
          state[blocked] = time + 900000;
          return Promise.resolve({ ...value, detailsComplete: false });
        }
        if (state[name] === "deleted") {
          return Promise.resolve({
            ...value,
            detailsComplete: false,
            detailUnavailable: "deleted",
          });
        }
        return Promise.resolve({
          ...value,
          body: `${name}正文`,
          detailsComplete: true,
        });
      },
    };
  }
  const primary = source("oracle");
  const backup = source("deno");
  const client = withDetailFailover(primary, backup, {
    now: () => time,
    requestsPerMinute: limit,
  });
  return {
    client,
    state,
    calls,
    /** 推进时钟。@param {number} ms 毫秒数。 */
    advance: (ms: number) => {
      time += ms;
    },
  };
}

Deno.test("healthy Oracle handles lists and details without spending Deno requests", async () => {
  const f = fixture();
  await f.client.listLatestPosts("topic", { limit: 10, sort: "publishTime" });
  const result = await f.client.getPostDetails!(post);
  assertEquals(result.body, "oracle正文");
  assertEquals(result.title, post.title);
  assertEquals(result.url, post.url);
  await f.client.getPostDetails!(post);
  assertEquals(f.calls, ["oracle:list", "oracle:sample"]);
});

Deno.test("Oracle restriction selects Deno and Oracle resumes priority after cooldown", async () => {
  const f = fixture();
  f.state.oracle = "captcha";
  assertEquals((await f.client.getPostDetails!(post)).body, "deno正文");
  assertEquals(
    (await f.client.getPostDetails!({ ...post, id: "next" })).body,
    "deno正文",
  );
  assertEquals(f.calls, ["oracle:sample", "deno:sample", "deno:next"]);
  assertEquals(f.client.detailRetryAfter!(), 0);
  f.advance(900000);
  f.state.oracle = "success";
  assertEquals(
    (await f.client.getPostDetails!({ ...post, id: "recovered" })).body,
    "oracle正文",
  );
  assertEquals(f.calls.at(-1), "oracle:recovered");
  assertEquals(f.calls.filter((call) => call.startsWith("deno:")).length, 2);
});

Deno.test("both restricted routes remain failed without ping-pong or budget deferral", async () => {
  const f = fixture();
  f.state.oracle = f.state.deno = "captcha";
  for (let index = 0; index < 5; index++) {
    const result = await f.client.getPostDetails!({ ...post, id: `p${index}` });
    assertEquals(result.detailsComplete, false);
    assertEquals(result.body, post.body);
    assertEquals(result.detailDeferredUntil, undefined);
    assertEquals(result.detailUnavailable, undefined);
    f.advance(60000);
  }
  assertEquals(f.calls, ["oracle:p0", "deno:p0"]);
  assertEquals(f.client.detailRetryAfter!(), 600);
});

Deno.test("network and captcha cooldowns are independent and only due routes are probed", async () => {
  const f = fixture();
  f.state.oracle = "throw";
  f.state.deno = "captcha";
  await f.client.getPostDetails!(post);
  f.advance(60000);
  await f.client.getPostDetails!({ ...post, id: "probe" });
  assertEquals(f.calls, ["oracle:sample", "deno:sample", "oracle:probe"]);
  f.state.oracle = "success";
  f.advance(120000);
  const result = await f.client.getPostDetails!({ ...post, id: "restored" });
  assertEquals(result.body, "oracle正文");
  assertEquals(f.calls.filter((call) => call.startsWith("deno:")).length, 1);
});

Deno.test("fallback consumes the same request budget and resumes without stale deferral", async () => {
  const f = fixture(1);
  f.state.oracle = "captcha";
  const waiting = await f.client.getPostDetails!(post);
  assertEquals(waiting.detailDeferredUntil, 61000);
  assertEquals(f.calls, ["oracle:sample"]);
  f.advance(60000);
  const resumed = await f.client.getPostDetails!(waiting);
  assertEquals(resumed.body, "deno正文");
  assertEquals(resumed.detailDeferredUntil, undefined);
  assertEquals(f.calls, ["oracle:sample", "deno:sample"]);
});

Deno.test("concurrent posts share a single recovery probe and rolling budget", async () => {
  const f = fixture();
  f.state.oracle = "captcha";
  const results = await Promise.all(
    ["a", "b", "c", "d"].map((id) => f.client.getPostDetails!({ ...post, id })),
  );
  assertEquals(f.calls, ["oracle:a", "deno:a", "deno:b"]);
  assertEquals(results.map((r) => r.detailsComplete), [
    true,
    true,
    false,
    false,
  ]);
  assertEquals(results[2].detailDeferredUntil, 61000);
});

Deno.test("identical concurrent posts reuse fallback and copied cache results", async () => {
  const f = fixture();
  f.state.oracle = "captcha";
  const results = await Promise.all([
    f.client.getPostDetails!(post),
    f.client.getPostDetails!(post),
  ]);
  results[0].comments.push("local");
  assertEquals(results[1].comments, []);
  assertEquals(f.calls, ["oracle:sample", "deno:sample"]);
});

Deno.test("confirmed deletion is terminal and does not spend the backup quota", async () => {
  const f = fixture();
  f.state.oracle = "deleted";
  const result = await f.client.getPostDetails!(post);
  assertEquals(result.detailUnavailable, "deleted");
  assertEquals(result.body, post.body);
  await f.client.getPostDetails!(post);
  assertEquals(f.calls, ["oracle:sample"]);
  assertEquals(f.client.detailRetryAfter!(), 0);
});

Deno.test("a missing post through both real adapters does not cool down healthy routes", async () => {
  const calls: string[] = [];
  /** 构造只对单个帖子返回缺失响应的上游。 */
  const upstream = (name: string) =>
    createHeyboxTopicSource({
      now: () => new Date(1000),
      fetchFn: (input) => {
        const id = new URL(String(input)).searchParams.get("link_id");
        calls.push(`${name}:${id}`);
        return Promise.resolve(
          id === "missing"
            ? new Response(null, { status: 404 })
            : Response.json({
              status: "ok",
              result: { link: { linkid: id, content: "完整正文" } },
            }),
        );
      },
    });
  const primary = upstream("oracle");
  const token = "test-only-detail-relay-token-00000000";
  const handler = createDetailRelayHandler({ token, source: upstream("deno") });
  const client = withDetailFailover(
    primary,
    withDetailRelay(primary, {
      url: "https://relay.example/v1/details",
      token,
      now: () => 1000,
      fetchFn: (url, init) => handler(new Request(url, init)),
    }),
    { now: () => 1000 },
  );
  const missing = await client.getPostDetails!({ ...post, id: "missing" });
  assertEquals(missing.detailsComplete, false);
  assertEquals(missing.detailUnavailable, undefined);
  assertEquals(client.detailRetryAfter!(), 0);
  assertEquals((await client.getPostDetails!(post)).detailsComplete, true);
  assertEquals(calls, ["oracle:missing", "deno:missing", "oracle:sample"]);
});

Deno.test("route budget deferral stays queued without triggering fallback or cooldown", async () => {
  let time = 1000;
  let calls = 0;
  const primary: TopicSource = {
    listLatestPosts: () => Promise.resolve([]),
    detailRetryAfter: () => 0,
    getPostDetails: (value) => {
      calls++;
      return Promise.resolve(
        time < 61000
          ? { ...value, detailsComplete: false, detailDeferredUntil: 61000 }
          : { ...value, detailsComplete: true, body: "恢复的详情" },
      );
    },
  };
  const backup: TopicSource = {
    listLatestPosts: primary.listLatestPosts,
    getPostDetails: () => {
      throw new Error("Unexpected backup request");
    },
  };
  const client = withDetailFailover(primary, backup, { now: () => time });
  const waiting = await client.getPostDetails!(post);
  assertEquals(waiting.detailDeferredUntil, 61000);
  assertEquals(client.detailRetryAfter!(), 0);
  time = 61000;
  const complete = await client.getPostDetails!(waiting);
  assertEquals(complete.detailsComplete, true);
  assertEquals(complete.detailDeferredUntil, undefined);
  assertEquals(calls, 2);
});

Deno.test("a single configured route still shares cache, rolling budget and queue recovery", async () => {
  let now = 1000, requests = 0;
  const primary: TopicSource = {
    listLatestPosts: () => Promise.resolve([post]),
    detailRetryAfter: () => 0,
    getPostDetails: (value) => {
      requests++;
      return Promise.resolve({
        ...value,
        body: "完整正文",
        detailsComplete: true,
      });
    },
  };
  const client = withDetailFailover(primary, undefined, { now: () => now });
  const results = await Promise.all(
    ["a", "b", "c", "d"].map((id) => client.getPostDetails!({ ...post, id })),
  );
  assertEquals(requests, 3);
  assertEquals(results.map((result) => result.detailsComplete), [
    true,
    true,
    true,
    false,
  ]);
  assertEquals(results[3].detailDeferredUntil, 61000);
  assertEquals(client.detailRetryAfter!(), 0);
  assertEquals(
    (await client.getPostDetails!({ ...post, id: "a" })).detailsComplete,
    true,
  );
  assertEquals(requests, 3);
  now = 61000;
  const resumed = await client.getPostDetails!(results[3]);
  assertEquals(resumed.detailsComplete, true);
  assertEquals(resumed.detailDeferredUntil, undefined);
  assertEquals(requests, 4);
});

Deno.test("两层鉴权中继只传递真实验证类别，回退成功、冷却和缓存不重复告警", async () => {
  const { withOrderedDetailFailover } = await import(
    "./heybox_detail_failover.ts"
  );
  let time = 1000, backupWorks = true;
  const outcomes: (string[] | null)[] = [];
  const monitor = {
    begin: () => {},
    flush: () => Promise.resolve(),
    pending: () => false,
    incident: () => "incident",
    resolved: () => {},
    /** @param {string[] | null} nodes 记录实际取数结果。 @return {Promise<void>} 结果已收集。 */
    observe(nodes: string[] | null) {
      outcomes.push(nodes);
      return Promise.resolve();
    },
  };
  const primary = createHeyboxTopicSource({
    now: () => new Date(time),
    fetchFn: () =>
      Promise.resolve(
        Response.json({
          status: "show_captcha",
          result: { appid: "12345678" },
        }),
      ),
  });
  /** @param {TopicSource} source 真实适配器。 @return {TopicSource} 模拟服务间鉴权传输。 */
  function relay(source: TopicSource) {
    const token = crypto.randomUUID();
    const handler = createDetailRelayHandler({
      token,
      source,
      now: () => time,
    });
    return withDetailRelay(primary, {
      url: "http://127.0.0.1:8788/v1/details",
      token,
      local: true,
      now: () => time,
      fetchFn: (url, init) => handler(new Request(url, init)),
    });
  }
  const source = withOrderedDetailFailover([{
    name: "aliyun",
    source: relay(relay(primary)),
  }, {
    name: "oracle",
    source: {
      listLatestPosts: () => Promise.resolve([]),
      getPostDetails: (p) =>
        Promise.resolve({
          ...p,
          detailsComplete: backupWorks,
          detailCaptcha: !backupWorks,
        }),
    },
  }], { now: () => time, monitor });
  await source.getPostDetails!(post);
  assertEquals(outcomes, [null]);
  time += 1000000;
  backupWorks = false;
  const result = await source.getPostDetails!(post);
  assertEquals(result.detailCaptcha, undefined);
  assertEquals(outcomes, [null, ["aliyun", "oracle"]]);
  assertEquals(source.verificationIncident?.(), "incident");
  await source.getPostDetails!({ ...post, id: "waiting" });
  assertEquals(source.verificationIncident?.(), "incident");
  assertEquals(outcomes.length, 2);
  backupWorks = true;
  time += 1000000;
  await source.getPostDetails!(post);
  await source.getPostDetails!(post);
  assertEquals(outcomes, [null, ["aliyun", "oracle"], null]);
});

Deno.test("出口恢复重试时若仅有网络错误，不再沿用验证退避", async () => {
  const { withOrderedDetailFailover } = await import("./heybox_detail_failover.ts");
  let time = 0;
  const source = withOrderedDetailFailover([{
    name: "oracle",
    source: {
      listLatestPosts: () => Promise.resolve([]),
      getPostDetails: (item) => time === 0
        ? Promise.resolve({ ...item, detailsComplete: false, detailCaptcha: true })
        : Promise.reject(new Error("offline")),
    },
  }], {
    now: () => time,
    monitor: {
      begin: () => {}, flush: () => Promise.resolve(), pending: () => true,
      observe: () => Promise.resolve(), incident: () => "incident", resolved: () => {},
    },
  });
  await source.getPostDetails!(post);
  assertEquals(source.verificationIncident?.(), "incident");
  time += 61000;
  await source.getPostDetails!(post);
  assertEquals(source.verificationIncident?.(), undefined);
});
