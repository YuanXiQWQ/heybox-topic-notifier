/** @file 无 SDK 文件权限的回环服务，按需启动沙箱浏览器，短期回执仅交给同机 SDK。 */
import { type Browser, chromium, type Page } from "npm:playwright@1.64.0";
import { officialPage } from "./official_page.ts";
import { requireControl } from "../../src/services/detail_verification.ts";
import { readLimited } from "../../src/services/heybox_detail_relay.ts";
import { timingSafeEqual } from "node:crypto";

/** 专用回环密钥，不传给浏览器子进程。 */
const token = Deno.env.get("HEYBOX_VERIFICATION_TOKEN") ?? "";
if (token.length < 32) throw new Error("Missing worker key");
Deno.env.delete("HEYBOX_VERIFICATION_TOKEN");
/** 单一浏览器，空闲、离开与超时自动清理。 */
type Session = {
  id: string;
  expires: number;
  last: number;
  browser?: Browser;
  page?: Page;
  proof?: unknown;
  pending: number;
};
let current: Session | undefined;
/**
 * @param {Session} session 仅释放本次会话。
 * @return {Promise<void>} 浏览器已关闭。
 */
async function close(session: Session) {
  if (current === session) current = undefined;
  session.proof = undefined;
  await session.browser?.close().catch(() => {});
}
setInterval(() => {
  const s = current;
  if (s && (s.expires <= Date.now() || Date.now() - s.last > 45000)) {
    void close(s);
  }
}, 5000);

/**
 * @param {Session} session 已预留的独占会话。
 * @param {string} appId 上游应用号。
 * @return {Promise<void>} 官方页面就绪。
 */
async function launch(session: Session, appId: string) {
  const html = officialPage(appId);
  const browser = await chromium.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: true,
    chromiumSandbox: true,
    args: ["--disable-dev-shm-usage"],
  });
  session.browser = browser;
  if (current !== session) return await close(session);
  const page = await browser.newPage({
    viewport: { width: 960, height: 720 },
    acceptDownloads: false,
    serviceWorkers: "block",
  });
  const target = "http://127.0.0.1:28793/captcha";
  await page.route("**/*", (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.href === target) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: html,
      });
    }
    if (
      url.protocol !== "https:" ||
      request.isNavigationRequest() && request.frame() === page.mainFrame()
    ) return route.abort();
    return route.continue();
  });
  page.on("popup", (popup) => void popup.close());
  await page.exposeBinding("captchaCallback", ({ frame }, result) => {
    if (
      frame !== page.mainFrame() || current !== session || session.proof ||
      result?.ret !== 0 || typeof result.ticket !== "string" ||
      typeof result.randstr !== "string" || result.ticket.length > 4096 ||
      result.randstr.length > 512
    ) return;
    session.proof = {
      ticket: result.ticket,
      randstr: result.randstr,
      receivedAt: Date.now(),
    };
  });
  await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25000 });
  session.page = page;
}

/** 仅固定接口可以通过认证读取画面或转交用户的输入。 */
const server = Deno.serve({
  hostname: "127.0.0.1",
  port: 28794,
  onListen: () => {},
}, async (request) => {
  const auth = new TextEncoder().encode(
    request.headers.get("authorization") ?? "",
  );
  const expected = new TextEncoder().encode("Bearer " + token);
  if (
    request.method !== "POST" ||
    new URL(request.url).pathname !== "/v1/verification" ||
    auth.length !== expected.length || !timingSafeEqual(auth, expected)
  ) return new Response(null, { status: 403 });
  let data, command;
  try {
    data = JSON.parse(await readLimited(request.body, 2048));
    command = requireControl(data);
  } catch {
    return new Response(null, { status: 400 });
  }
  const { session: id, op, input } = command;
  if (op === "start" && !current) {
    const s: Session = {
      id,
      expires: Date.now() + 300000,
      last: Date.now(),
      pending: 0,
    };
    current = s;
    try {
      await launch(s, data.appId);
    } catch (error) {
      if (current === s) {
        console.warn(JSON.stringify({
          event: "verification_browser_start_failed",
          stage: s.browser ? "page" : "browser",
          timeout: error instanceof Error && error.name === "TimeoutError",
        }));
      }
      await close(s);
      return new Response(null, { status: 503 });
    }
  }
  const s = current;
  if (!s || s.id !== id || s.expires <= Date.now()) {
    return new Response(null, { status: 409 });
  }
  s.last = Date.now();
  try {
    if (op === "stop") await close(s);
    else if (!s.page) return new Response(null, { status: 409 });
    else if (op === "frame") {
      if (s.proof) {
        const response = Response.json({ proof: s.proof }, {
          headers: { "cache-control": "no-store" },
        });
        await close(s);
        return response;
      }
      const image = await s.page.screenshot({ type: "png", timeout: 5000 });
      return new Response(new Uint8Array(image).buffer, {
        headers: { "content-type": "image/png", "cache-control": "no-store" },
      });
    } else if (input && !s.proof) {
      if (s.pending) return new Response(null, { status: 429 });
      s.pending++;
      try {
        if (input.kind === "key") {
          if (input.key!.length === 1) {
            await s.page.keyboard.insertText(input.key!);
          } else await s.page.keyboard.press(input.key!);
        } else {
          await s.page.mouse.move(input.x!, input.y!);
          if (input.kind === "down") await s.page.mouse.down();
          if (input.kind === "up") await s.page.mouse.up();
        }
      } finally {
        s.pending--;
      }
    }
    return Response.json({ ready: true });
  } catch {
    await close(s);
    return new Response(null, { status: 503 });
  }
});
Deno.addSignalListener("SIGTERM", async () => {
  if (current) await close(current);
  await server.shutdown();
  Deno.exit();
});
