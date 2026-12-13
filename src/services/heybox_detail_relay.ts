/** @file 在独立出口读取小黑盒详情，限定请求目标并去重；不持有账号数据库或通知凭据。 */
import type { TopicPost } from "../models.ts";
import { maxCommentPages, type TopicSource } from "./topic_source.ts";
import {
  requireTopicListPosts,
  requireTopicListRequest,
} from "./heybox_list_protocol.ts";

/** 只接受帖子标识和有界页码，禁止把中继变成任意 URL 代理。 */
const postIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
/** 单条详情的传输上限，避免异常响应耗尽内存。 */
const maxResponseBytes = 1024 * 1024;
/** 短期详情缓存合并同轮匹配、记录保存和不同账号的重复访问。 */
export const detailCacheMs = 120000;
/** 进程内缓存上限；缓存失效不影响 Oracle 上的业务记录。 */
const maxCacheEntries = 128;

/** 详情客户端的固定出口与独立鉴权配置。 */
export type DetailRelayConfig = {
  url: string;
  token: string;
  /** 仅允许显式配置的本机回环 HTTP 服务，并给首次匿名初始化留出时间。 */
  local?: boolean;
  requestsPerMinute?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
};

/**
 * 读取有长度上限的正文；超限时取消传输。
 * @param {ReadableStream<Uint8Array> | null} body 请求或响应正文。
 * @param {number} limit 最大字节数。
 * @return {Promise<string>} UTF-8 正文。
 */
export async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string> {
  if (!body) throw new Error("Missing body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.length;
      if (size > limit) throw new Error("Body limit exceeded");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

/**
 * 校验详情响应与请求帖子一致，且只包含可展示的字符串字段。
 * @param {unknown} value 中继 JSON。
 * @param {string} id 请求的帖子标识。
 * @return {boolean} 是否为完整、有效的详情。
 */
function validPost(value: unknown, id: string): value is TopicPost {
  if (!value || typeof value !== "object") return false;
  const p = value as TopicPost;
  return p.id === id && p.detailsComplete === true &&
    [p.title, p.body, p.excerpt, p.publishedAt].every((v) =>
      typeof v === "string"
    ) &&
    (p.replyParents === undefined || (Array.isArray(p.replyParents) &&
      Array.isArray(p.commentReplies) && p.replyParents.length === p.commentReplies.length &&
      p.replyParents.every((v) => typeof v === "string" && v.length <= 160))) &&
    [p.comments, p.commentReplies].every((v) =>
      Array.isArray(v) && v.every((t) => typeof t === "string")
    );
}

/**
 * 创建有界缓存和在途去重层，完整内容和明确删除状态短期复用，临时故障不缓存。
 * @param {(id: string, page: number) => Promise<TopicPost>} fetchPost 实际详情请求。
 * @param {() => number} now 当前时间。
 * @return {(id: string, page?: number) => Promise<TopicPost>} 按帖子和页码去重的读取函数。
 */
export function cachedDetails(
  fetchPost: (id: string, page: number) => Promise<TopicPost>,
  now: () => number,
) {
  const cached = new Map<string, { expires: number; post: TopicPost }>();
  const pending = new Map<string, Promise<TopicPost>>();
  /**
   * 读取缓存或复用同一帖的在途请求。
   * @param {string} id 帖子标识。
   * @param {number} [page] 评论页码。
   * @return {Promise<TopicPost>} 独立拷贝的详情。
   */
  return (id: string, page = 1): Promise<TopicPost> => {
    if (!Number.isInteger(page) || page < 1 || page > maxCommentPages) {
      return Promise.reject(new Error("Invalid comment page"));
    }
    const key = id + ":" + page;
    const hit = cached.get(key);
    if (hit && hit.expires > now()) {
      return Promise.resolve(structuredClone(hit.post));
    }
    cached.delete(key);
    let request = pending.get(key);
    if (!request) {
      if (pending.size >= 8) {
        return Promise.reject(new Error("Detail relay busy"));
      }
      request = fetchPost(id, page).then((post) => {
        if (post.detailsComplete || post.detailUnavailable === "deleted") {
          if (
            new TextEncoder().encode(JSON.stringify(post)).length >
              maxResponseBytes
          ) throw new Error("Detail limit exceeded");
          cached.set(key, {
            expires: now() + detailCacheMs,
            post: structuredClone(post),
          });
          while (cached.size > maxCacheEntries) {
            cached.delete(cached.keys().next().value!);
          }
        }
        return post;
      }).finally(() => pending.delete(key));
      pending.set(key, request);
    }
    return request.then((post) => structuredClone(post));
  };
}

/**
 * 检查中继地址和鉴权，不允许明文跨主机传输、URL 凭据或查询参数。
 * @param {DetailRelayConfig} config 出口配置。
 * @return {URL} 已校验的固定接口地址。
 */
export function requireDetailRelayEndpoint(config: DetailRelayConfig): URL {
  const endpoint = new URL(config.url);
  if (
    (config.local
      ? endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1"
      : endpoint.protocol !== "https:") ||
    endpoint.username || endpoint.password ||
    endpoint.search || endpoint.hash || config.token.length < 32
  ) {
    throw new Error("Invalid detail relay configuration");
  }
  return endpoint;
}

/**
 * 保留原列表来源，将详情访问交给固定的 HTTPS 出口或显式启用的本机回环服务。
 * @param {TopicSource} source 话题列表来源。
 * @param {DetailRelayConfig} config 独立出口与请求依赖。
 * @return {TopicSource} 共享详情缓存的数据源。
 */
export function withDetailRelay(
  source: TopicSource,
  config: DetailRelayConfig,
): TopicSource {
  const endpoint = requireDetailRelayEndpoint(config);
  const fetchFn = config.fetchFn ?? fetch;
  const now = config.now ?? Date.now;
  const requestLimit = config.requestsPerMinute;
  if (
    requestLimit !== undefined &&
    (!Number.isInteger(requestLimit) || requestLimit < 1 || requestLimit > 60)
  ) throw new Error("Invalid detail relay request budget");
  /** 全部账号共享滚动窗口；缓存命中不占用真实出口请求预算。 */
  const requestTimes: number[] = [];
  let retryAt = 0;
  let failures = 0;
  const read = cachedDetails(async (id, page) => {
    if (now() < retryAt) throw new Error("Detail relay cooling down");
    const started = now();
    if (requestLimit !== undefined) {
      while (requestTimes.length && requestTimes[0] <= started - 60000) {
        requestTimes.shift();
      }
      if (requestTimes.length >= requestLimit) {
        return {
          id,
          title: "",
          body: "",
          excerpt: "",
          comments: [],
          commentReplies: [],
          publishedAt: "",
          url: "",
          detailsComplete: false,
          detailDeferredUntil: requestTimes[0] + 60000,
        };
      }
      requestTimes.push(started);
    }
    try {
      const response = await fetchFn(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(config.local ? 60000 : 15000),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.token}`,
        },
        body: JSON.stringify(page === 1 ? { id } : { id, page }),
      });
      if (!response.ok) {
        if (response.status === 410) {
          const payload = JSON.parse(await readLimited(response.body, 1024));
          if (payload.id !== id || payload.reason !== "deleted") {
            throw new Error("Invalid deleted detail response");
          }
          return {
            id,
            title: "",
            body: "",
            excerpt: "",
            comments: [],
            commentReplies: [],
            publishedAt: "",
            url: "",
            detailsComplete: false,
            detailUnavailable: "deleted",
          };
        }
        if (response.status === 422) {
          await response.body?.cancel();
          return {
            id,
            title: "",
            body: "",
            excerpt: "",
            comments: [],
            commentReplies: [],
            publishedAt: "",
            url: "",
            detailsComplete: false,
          };
        }
        const seconds = Number(response.headers.get("retry-after"));
        // 并发响应只能延长冷却，不能以较短的服务故障覆盖已有的限流状态。
        retryAt = Math.max(
          retryAt,
          now() +
            (response.status === 401 || response.status === 403 ||
                response.status === 429
              ? 900000
              : Math.min(
                900,
                Math.max(60, Number.isFinite(seconds) ? seconds : 60),
              ) * 1000),
        );
        await response.body?.cancel();
        console.warn(
          JSON.stringify({
            event: "heybox_detail_relay_failed",
            status: response.status,
          }),
        );
        if (
          response.status === 503 &&
          response.headers.get("x-detail-status") === "show_captcha"
        ) {
          return {
            id,
            title: "",
            body: "",
            excerpt: "",
            comments: [],
            commentReplies: [],
            publishedAt: "",
            url: "",
            detailsComplete: false,
            detailCaptcha: true,
          };
        }
        throw new Error("Detail relay unavailable");
      }
      const text = await readLimited(response.body, maxResponseBytes);
      const post: unknown = JSON.parse(text);
      if (!validPost(post, id)) {
        throw new Error("Invalid detail relay response");
      }
      console.info(
        JSON.stringify({
          event: "heybox_detail_relay_success",
          bytes: new TextEncoder().encode(text).length,
          elapsedMs: now() - started,
        }),
      );
      failures = 0;
      return post;
    } catch {
      failures = Math.min(failures + 1, 5);
      retryAt = Math.max(
        retryAt,
        now() + Math.min(900000, 60000 * 2 ** (failures - 1)),
      );
      console.warn(
        JSON.stringify({
          event: "heybox_detail_relay_cooldown",
          retryAt: new Date(retryAt).toISOString(),
        }),
      );
      throw new Error("Detail relay unavailable");
    }
  }, now);
  return {
    listRetryAfter: source.listRetryAfter,
    /** 官方确认已用原身份成功取数，解除本地中继退避。 */
    verificationAccepted() {
      retryAt = 0;
      failures = 0;
    },
    /**
     * 返回备用出口的独立冷却状态，供主服务避开已受限的出口。
     * @return {number} 剩余冷却秒数。
     */
    detailRetryAfter: () => Math.max(0, Math.ceil((retryAt - now()) / 1000)),
    /**
     * 沿用主服务的话题列表访问与排序。
     * @param {string} id 话题标识。
     * @param {import("./topic_source.ts").TopicListOptions} options 列表选项。
     * @return {Promise<TopicPost[]>} 列表帖子。
     */
    listLatestPosts: (id, options) => source.listLatestPosts(id, options),
    /**
     * 补充完整详情；预算耗尽时返回排队时间，出口失败时保留原帖并标记未完成。
     * @param {TopicPost} post 列表帖子。
     * @param {number} [page] 评论页码。
     * @return {Promise<TopicPost>} 完整详情或待重试的列表帖子。
     */
    async getPostDetails(post: TopicPost, page = 1): Promise<TopicPost> {
      const original = { ...post };
      delete original.detailDeferredUntil;
      delete original.detailUnavailable;
      try {
        if (!postIdPattern.test(post.id)) throw new Error("Invalid post id");
        const detail = await read(post.id, page);
        if (!detail.detailsComplete) {
          return {
            ...original,
            detailsComplete: false,
            ...(detail.detailCaptcha ? { detailCaptcha: true } : {}),
            ...(detail.detailUnavailable === "deleted"
              ? { detailUnavailable: "deleted" as const }
              : {}),
            ...(detail.detailDeferredUntil
              ? { detailDeferredUntil: detail.detailDeferredUntil }
              : {}),
          };
        }
        delete detail.detailDeferredUntil;
        return {
          ...original,
          ...detail,
          url: post.url,
          title: detail.title || post.title,
        };
      } catch {
        return { ...original, detailsComplete: false };
      }
    },
  };
}

/**
 * 创建固定帖子查询的鉴权中继；可显式开启列表与私有验证协议，不接受任意地址或上游 Cookie。
 * @param {{token: string; source: Partial<TopicSource>; now?: () => number; lists?: boolean}} options 独立密钥、来源和时钟；开启列表时必须提供列表能力。
 * @return {(request: Request) => Promise<Response>} HTTP 请求处理函数。
 */
export function createDetailRelayHandler(
  options: {
    token: string;
    source: Partial<TopicSource>;
    now?: () => number;
    lists?: boolean;
    verification?: import("./detail_verification.ts").VerificationHandler;
  },
) {
  if (options.token.length < 32) {
    throw new Error("Detail relay token must contain at least 32 characters");
  }
  if (!options.source.getPostDetails) {
    throw new Error("Detail relay requires a detail source");
  }
  if (options.lists && !options.source.listLatestPosts) {
    throw new Error("List relay requires a list source");
  }
  let listsPending = 0;
  let listQueue: Promise<void> = Promise.resolve();
  const encoder = new TextEncoder();
  const expected = crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`Bearer ${options.token}`),
  );
  const read = cachedDetails(async (id, page) => {
    const post: TopicPost = {
      id,
      title: "",
      body: "",
      excerpt: "",
      comments: [],
      commentReplies: [],
      publishedAt: "",
      url: `https://www.xiaoheihe.cn/app/bbs/link/${id}`,
    };
    return await options.source.getPostDetails!(post, page);
  }, options.now ?? Date.now);
  /**
   * 在读取请求正文及访问上游前验证固定路由与独立密钥。
   * @param {Request} request HTTP 请求。
   * @return {Promise<Response>} 完整详情或不含凭据的失败状态。
   */
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/healthz") {
      return Response.json({ ok: true });
    }
    const isList = options.lists === true && path === "/v1/lists";
    const verification = path === "/v1/verification"
      ? options.verification
      : undefined;
    if (
      request.method !== "POST" ||
      (path !== "/v1/details" && !isList && !verification)
    ) {
      return new Response("Not found", { status: 404 });
    }
    const authorization = request.headers.get("authorization") ?? "";
    if (authorization.length > 512) {
      return new Response("Unauthorized", { status: 401 });
    }
    const actual = new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(authorization)),
    );
    const wanted = new Uint8Array(await expected);
    let difference = 0;
    for (let index = 0; index < wanted.length; index++) {
      difference |= actual[index] ^ wanted[index];
    }
    if (difference !== 0) return new Response("Unauthorized", { status: 401 });
    if (verification) {
      try {
        const { requireControl } = await import("./detail_verification.ts");
        return await verification(
          requireControl(JSON.parse(await readLimited(request.body, 2048))),
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (isList) {
      let query;
      try {
        query = requireTopicListRequest(
          JSON.parse(await readLimited(request.body, 1024)),
        );
      } catch {
        return new Response("Invalid request", { status: 400 });
      }
      if (listsPending >= 8) {
        return new Response("List relay busy", { status: 503 });
      }
      listsPending++;
      const result = listQueue.then(async () => {
        if ((options.source.listRetryAfter?.() ?? 0) > 0) {
          throw new Error("List source cooling down");
        }
        return requireTopicListPosts(
          await options.source.listLatestPosts!(query.topicId, query),
          query.limit,
        );
      });
      listQueue = result.then(() => {}, () => {});
      try {
        const body = JSON.stringify({ posts: await result });
        if (encoder.encode(body).length > maxResponseBytes) {
          return new Response("Response too large", { status: 502 });
        }
        return new Response(body, {
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        });
      } catch {
        const seconds = options.source.listRetryAfter?.() ?? 60;
        return new Response("Upstream lists unavailable", {
          status: 503,
          headers: {
            "retry-after": String(
              Number.isFinite(seconds)
                ? Math.min(900, Math.max(60, Math.ceil(seconds)))
                : 900,
            ),
          },
        });
      } finally {
        listsPending--;
      }
    }
    let id: string;
    let page = 1;
    try {
      const payload = JSON.parse(await readLimited(request.body, 1024));
      if (
        typeof payload.id !== "string" || !postIdPattern.test(payload.id) ||
        Object.keys(payload).some((k) => k !== "id" && k !== "page") ||
        ("page" in payload && (!Number.isInteger(payload.page) ||
          payload.page < 1 || payload.page > maxCommentPages))
      ) throw new Error("Invalid request");
      id = payload.id;
      page = payload.page ?? 1;
    } catch {
      return new Response("Invalid request", { status: 400 });
    }
    try {
      const post = await read(id, page);
      if (post.id === id && post.detailUnavailable === "deleted") {
        return Response.json({ id, reason: "deleted" }, {
          status: 410,
          headers: { "cache-control": "no-store" },
        });
      }
      const captcha = post.detailCaptcha;
      if (!validPost(post, id)) {
        const retryAfter = options.source.detailRetryAfter?.() ?? 0;
        return new Response("Upstream details unavailable", {
          status: retryAfter > 0 ? 503 : 422,
          headers: retryAfter > 0
            ? {
              "retry-after": String(Math.min(900, Math.ceil(retryAfter))),
              ...(captcha ? { "x-detail-status": "show_captcha" } : {}),
            }
            : {},
        });
      }
      const body = JSON.stringify(post);
      if (encoder.encode(body).length > maxResponseBytes) {
        return new Response("Response too large", { status: 502 });
      }
      return new Response(body, {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    } catch {
      return new Response("Upstream unavailable", { status: 503 });
    }
  };
}
