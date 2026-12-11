/** @file 在 KV 与 Turso 存储上验证管理员 TOTP 授权、防重放及失效边界。 */
import { Hono } from "@hono/hono";
import { assert, assertEquals } from "@std/assert";
import { createAdminRoutes } from "./admin_routes.ts";
import { hashPassword } from "./auth/password.ts";
import { redirectWithSession } from "./auth/session.ts";
import { secretDigest } from "./auth/roles.ts";
import {
  encryptTotpSecret,
  generateTotpCode,
  totpConfigFromEnv,
} from "./auth/totp.ts";
import { parseCookies } from "./security/cookies.ts";
import { createKvStorage } from "./storage/kv.ts";
import { createTursoStorage } from "./storage/turso.ts";
import { MemorySqlClient } from "./storage/sqlite_test_helpers.ts";
import { defaultAppSettingsFromEnv } from "./services/default_settings.ts";
import { testCsrfToken } from "./test_helpers.ts";

/**
 * @param {"kv" | "turso"} backend 后端。
 * @return {Promise<object>} 使用随机测试密钥的隔离路由及存储。
 */
async function fixture(backend: "kv" | "turso") {
  const kv = backend === "kv" ? await Deno.openKv(":memory:") : undefined;
  const sql = backend === "turso" ? new MemorySqlClient() : undefined;
  const settings = defaultAppSettingsFromEnv();
  const storage = kv
    ? createKvStorage(settings, { openKv: () => Promise.resolve(kv) })
    : createTursoStorage(settings, { client: sql! });
  const totp = {
    ...totpConfigFromEnv(() => undefined),
    secretEncryptionKey: crypto.randomUUID(),
  };
  const secret = crypto.getRandomValues(new Uint8Array(20));
  const password = "isolated owner password";
  const account = {
    id: "owner",
    username: "owner",
    role: "superadmin" as const,
    roleVersion: 0,
    createdAt: new Date().toISOString(),
    ...await hashPassword(password),
  };
  await storage.saveAccount(account);
  const credential = {
    userId: account.id,
    credentialId: "authenticator",
    enabledAt: new Date().toISOString(),
    secretEncrypted: await encryptTotpSecret(secret, totp.secretEncryptionKey),
    recoveryCodeHashes: [],
  };
  await storage.saveTotpCredential(credential);
  const app = new Hono();
  app.route("/admin", createAdminRoutes(storage, totp));
  /** @return {Promise<string>} 独立登录会话及 CSRF Cookie。 */
  async function session(): Promise<string> {
    const response = await redirectWithSession(
      "http://localhost",
      "/",
      account,
      storage,
      { sessionMaxAgeSeconds: 3600 },
    );
    return response.headers.get("set-cookie")! + "; heybox_csrf=" +
      testCsrfToken;
  }
  /**
   * @param {string} cookie 登录会话。
   * @param {Record<string,string>} values 表单。
   * @return {Promise<Response>} 解锁响应。
   */
  function unlock(
    cookie: string,
    values: Record<string, string>,
  ): Promise<Response> {
    return Promise.resolve(app.request("/admin/unlock", {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({ csrfToken: testCsrfToken, ...values }),
    }));
  }
  /**
   * @param {string} cookie 登录会话。
   * @return {Promise<string>} 授权键。
   */
  async function grantId(cookie: string): Promise<string> {
    return await secretDigest(
      "admin:" + parseCookies(cookie).get("heybox_session"),
    );
  }
  /**
   * @param {string} cookie 登录会话。
   * @return {Promise<boolean>} 是否可访问用户列表。
   */
  async function isUnlocked(cookie: string): Promise<boolean> {
    const response = await app.request("/admin", { headers: { cookie } });
    assertEquals(response.headers.get("cache-control"), "no-store, private");
    assertEquals(response.headers.get("referrer-policy"), "same-origin");
    return (await response.text()).includes('name="role"');
  }
  /** 关闭隔离存储。 */
  function close() {
    kv?.close();
    sql?.close();
  }
  return {
    storage,
    totp,
    secret,
    password,
    account,
    credential,
    app,
    session,
    unlock,
    grantId,
    isUnlocked,
    close,
  };
}

for (const backend of ["kv", "turso"] as const) {
  Deno.test(`${backend}: admin rejects passwords, invalid/expired TOTP and limits attempts`, async () => {
    const f = await fixture(backend);
    try {
      const cookie = await f.session();
      const gate = await f.app.request(
        "/admin?verify=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        { headers: { cookie } },
      );
      assertEquals(
        gate.headers.get("location"),
        "/admin/unlock?verify=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      );
      const page = await (await f.app.request(gate.headers.get("location")!, {
        headers: { cookie },
      })).text();
      assert(!page.includes('action="/admin/invitations"'));
      assert(page.includes('name="totpCode"'));
      assertEquals(
        (await f.app.request("/admin/invitations", {
          method: "POST",
          headers: { cookie },
          body: new URLSearchParams({ csrfToken: testCsrfToken, count: "1" }),
        })).status,
        403,
      );
      assert(!page.includes('name="currentPassword"'));
      assert(!page.includes(f.credential.secretEncrypted));
      const staleCode = await generateTotpCode(
        f.secret,
        f.totp,
        new Date(Date.now() - 300000),
      );
      for (
        const values of [
          { currentPassword: f.password },
          { totpCode: "invalid" },
          { totpCode: staleCode },
          { totpCode: "" },
          { totpCode: "123456789" },
        ] as Record<string, string>[]
      ) {
        assertEquals((await f.unlock(cookie, values)).status, 200);
        assertEquals(await f.isUnlocked(cookie), false);
      }
      assertEquals(
        (await f.unlock(cookie, {
          totpCode: await generateTotpCode(f.secret, f.totp),
        })).status,
        429,
      );
      assertEquals(await f.isUnlocked(cookie), false);
    } finally {
      f.close();
    }
  });

  Deno.test(`${backend}: admin TOTP is atomic across sessions and bound to current credential`, async () => {
    const f = await fixture(backend);
    try {
      const cookies = [await f.session(), await f.session()];
      const code = await generateTotpCode(f.secret, f.totp);
      const responses = await Promise.all(
        cookies.map((cookie) => f.unlock(cookie, { totpCode: code })),
      );
      assertEquals(responses.filter((r) => r.status === 303).length, 1);
      const index = responses.findIndex((r) => r.status === 303);
      const sessionCookie = responses[index].headers.get("set-cookie")!;
      assert(!/Max-Age|Expires/i.test(sessionCookie));
      assert(sessionCookie.includes("HttpOnly"));
      const winner = cookies[index] + "; " + sessionCookie.split(";")[0];
      assertEquals(await f.isUnlocked(cookies[index]), false);
      const loser = cookies[responses.findIndex((r) => r.status !== 303)];
      assertEquals(await f.isUnlocked(winner), true);
      assertEquals(await f.isUnlocked(loser), false);
      assertEquals(
        (await f.unlock(loser, { totpCode: ` ${code} ` })).status,
        200,
      );
      assertEquals(await f.isUnlocked(loser), false);
      const id = await f.grantId(winner);
      const grant = (await f.storage.administration!.getTemporary(id))!;
      assertEquals(grant.method, "totp");
      const remaining = Date.parse(grant.expiresAt) - Date.now();
      assert(remaining <= 1800000 && remaining > 1790000);
      assert(!JSON.stringify(grant).includes(code));
      await f.storage.administration!.putTemporary({
        ...grant,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      assertEquals(await f.isUnlocked(winner), false);
      await f.storage.administration!.putTemporary({
        ...grant,
        roleVersion: 1,
      });
      assertEquals(await f.isUnlocked(winner), false);
      await f.storage.administration!.putTemporary(grant);
      await f.storage.saveTotpCredential({
        ...f.credential,
        secretEncrypted: await encryptTotpSecret(
          crypto.getRandomValues(new Uint8Array(20)),
          f.totp.secretEncryptionKey,
        ),
      });
      assertEquals(await f.isUnlocked(winner), false);
      await f.storage.saveTotpCredential(f.credential);
      assertEquals(await f.isUnlocked(winner), true);
      await f.storage.deleteTotpCredential("owner", f.credential.credentialId);
      assertEquals(await f.isUnlocked(winner), false);
      const page =
        await (await f.app.request("/admin", { headers: { cookie: winner } }))
          .text();
      assert(page.includes("/settings#account-two-step-heading"));
      assert(!page.includes('name="totpCode"'));
      assertEquals((await f.unlock(loser, { totpCode: code })).status, 200);
      assertEquals(await f.isUnlocked(loser), false);
    } finally {
      f.close();
    }
  });

  Deno.test(`${backend}: legacy password grants and missing server TOTP configuration fail closed`, async () => {
    const f = await fixture(backend);
    try {
      const cookie = await f.session();
      const id = await f.grantId(cookie);
      await f.storage.administration!.putTemporary({
        id,
        binding: id,
        userId: "owner",
        roleVersion: 0,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      });
      assertEquals(await f.isUnlocked(cookie), false);
      const code = await generateTotpCode(f.secret, f.totp);
      const disabled = new Hono();
      disabled.route("/admin", createAdminRoutes(f.storage));
      const response = await disabled.request("/admin/unlock", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ csrfToken: testCsrfToken, totpCode: code }),
      });
      assertEquals(response.status, 200);
      assertEquals(await f.isUnlocked(cookie), false);
      const responseWithGrant = await f.unlock(cookie, { totpCode: code });
      assertEquals(responseWithGrant.status, 303);
      assertEquals(
        await f.isUnlocked(
          cookie + "; " +
            responseWithGrant.headers.get("set-cookie")!.split(";")[0],
        ),
        true,
      );
      const page =
        await (await disabled.request("/admin", { headers: { cookie } }))
          .text();
      assert(!page.includes('name="role"'));
    } finally {
      f.close();
    }
  });
}

for (const backend of ["kv", "turso"] as const) {
  Deno.test(
    backend + " 全站验证码提醒遵守权限、阈值、跨账号去重与恢复",
    async () => {
      const f = await fixture(backend);
      try {
        const { createDetailMonitor, visibleIncident } = await import(
          "./services/detail_alert.ts"
        );
        const store = f.storage.administration!;
        const cookie = await f.session();
        const headers = { cookie };
        const status = "/admin/verification/status";
        /**
         * @param {string} path 管理路径。
         * @param {Record<string,string>} values 表单。
         * @param {boolean} autosave 是否使用自动保存响应。
         * @return {Promise<Response>} 写入响应。
         */
        const post = (
          path: string,
          values: Record<string, string>,
          autosave = false,
        ) =>
          Promise.resolve(
            f.app.request("/admin/verification/" + path, {
              method: "POST",
              headers: autosave ? { ...headers, "x-autosave": "1" } : headers,
              body: new URLSearchParams({
                csrfToken: testCsrfToken,
                ...values,
              }),
            }),
          );
        assertEquals((await f.app.request(status, { headers })).status, 403);
        assertEquals((await post("control", { op: "start" })).status, 403);
        assertEquals(
          (await post("settings", { mode: "any" }, true)).status,
          403,
        );
        const unlock = await f.unlock(cookie, {
          totpCode: await generateTotpCode(f.secret, f.totp),
        });
        assertEquals(unlock.status, 303);
        headers.cookie += "; " +
          unlock.headers.get("set-cookie")!.split(";")[0];
        assertEquals(
          (await post(
            "settings",
            { mode: "any", time: "on", minutes: "0" },
            true,
          ))
            .status,
          400,
        );
        assertEquals(
          (await post("settings", {
            mode: "all",
            time: "on",
            minutes: "15",
            count: "on",
            rounds: "2",
            notify: "on",
          }, true)).status,
          204,
        );
        await f.storage.saveAccount({
          ...f.account,
          id: "guest",
          username: "guest",
          role: "user",
        });
        const snapshot = await store.readAlert();
        assertEquals(
          await store.writeAlert(
            { ...snapshot, version: snapshot.version + 1 },
            "guest",
          ),
          false,
        );
        let now = Date.now() - 1200000;
        const sent: string[] = [];
        const monitor = createDetailMonitor(f.storage, {
          sendService: (message, settings, user) => {
            assertEquals(settings.notificationProvider, "disabled");
            sent.push(user + message.path);
            return Promise.resolve({ provider: "disabled", sent: true });
          },
        }, () => now);
        monitor.begin();
        await monitor.observe(["oracle"]);
        await monitor.observe(["aliyun"]);
        await monitor.flush();
        assertEquals((await store.readAlert()).incident?.count, 1);
        now += 1000000;
        await monitor.flush();
        assertEquals(sent.length, 0);
        monitor.begin();
        await monitor.observe(["oracle"]);
        await monitor.flush();
        const incident = visibleIncident(await store.readAlert(), now)!;
        assertEquals(incident.count, 2);
        assertEquals(incident.nodes, ["oracle", "aliyun"]);
        assertEquals(sent, ["owner/admin?verify=" + incident.id]);
        assertEquals(
          (await (await f.app.request(status, { headers })).json()).id,
          incident.id,
        );
        assertEquals(
          (await post("control", { op: "start", id: crypto.randomUUID() }))
            .status,
          410,
        );
        const html = await (await f.app.request("/admin", { headers })).text();
        assert(!html.includes("/admin/verification/dismiss"));
        assertEquals(html.match(/data-verify-link/g)?.length, 1);
        assert(
          html.includes(
            'href="/admin?verify=' + incident.id + '" data-verify-link',
          ),
        );
        const verificationHtml =
          await (await f.app.request("/admin?verify=" + incident.id, {
            headers,
          })).text();
        assert(
          verificationHtml.includes('data-requested="' + incident.id + '"'),
        );
        assert(
          verificationHtml.includes('class="admin-card verification-view"'),
        );
        assertEquals((await post("dismiss", { id: incident.id })).status, 404);
        assertEquals(visibleIncident(await store.readAlert())?.id, incident.id);
        now += 30000;
        await monitor.flush();
        assertEquals(sent.length, 1);
        await monitor.observe(null);
        assertEquals((await store.readAlert()).incident, undefined);
        await post("settings", {
          mode: "any",
          count: "on",
          rounds: "1",
          time: "on",
          minutes: "15",
          notify: "on",
        });
        await monitor.observe(["oracle"]);
        await monitor.flush();
        assertEquals(sent.length, 2);
        assert(sent[0] !== sent[1]);
        const restarted = createDetailMonitor(f.storage, {
          sendService: () => {
            throw new Error("duplicate");
          },
        }, () => now);
        await restarted.flush();
        assertEquals((await store.readAlert()).incident?.sent, ["owner"]);
        await restarted.observe(null);
        assertEquals(
          await (await f.app.request(status, { headers })).json(),
          null,
        );
      } finally {
        f.close();
      }
    },
  );
}

Deno.test("已有版本 12 的数据库升级时创建全站提醒并保留账号", async () => {
  const client = new MemorySqlClient();
  try {
    const settings = defaultAppSettingsFromEnv();
    const original = createTursoStorage(settings, { client });
    await original.saveAccount({
      id: "existing",
      username: "existing",
      createdAt: new Date().toISOString(),
      role: "admin",
    });
    await client.execute("DROP TABLE detail_alert");
    await client.execute("DELETE FROM schema_migrations");
    await client.execute(
      "INSERT INTO schema_migrations VALUES (12,'2026-12-01')",
    );
    const upgraded = createTursoStorage(settings, { client });
    assertEquals(
      (await upgraded.administration!.readAlert()).rules.minutes,
      15,
    );
    assertEquals((await upgraded.getAccountById("existing"))?.role, "admin");
  } finally {
    client.close();
  }
});
