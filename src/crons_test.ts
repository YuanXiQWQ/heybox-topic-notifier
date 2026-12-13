/**
 * @file 本文件验证轮询调度器和 Deno Deploy Cron timeline 判断逻辑。
 */
import {
  createPollScheduler,
  pollingIntervalMs,
  registerCrons,
  shouldPollFromLastStart,
  shouldRunDeployCron,
} from "./crons.ts";
import { assertEquals, assertStrictEquals } from "./test_helpers.ts";

/**
 * 五分钟轮询测试配置。
 */
const fiveMinutes = { intervalUnit: "minute" as const, intervalValue: 5 };
/**
 * 三秒轮询测试配置。
 */
const threeSeconds = { intervalUnit: "second" as const, intervalValue: 3 };

Deno.test("scheduler shutdown drains in-flight work and rejects new per-user and periodic starts", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  const scheduler = createPollScheduler(
    {
      storage: {
        getSettings: () =>
          Promise.resolve({ polling: { enabled: true, ...fiveMinutes } }),
        getLastPollAt: () => Promise.resolve(undefined),
      },
      poller: {
        runOnce: async () => {
          runs++;
          started.resolve();
          await finish.promise;
        },
      },
    } as unknown as Parameters<typeof createPollScheduler>[0],
  );
  const work = scheduler.tick();
  await started.promise;
  let stopped = false;
  const shutdown = scheduler.stop().then(() => {
    stopped = true;
  });
  assertEquals(await scheduler.tick(), false);
  assertEquals(await scheduler.tickUser("other"), false);
  assertEquals(stopped, false);
  finish.resolve();
  assertEquals(await work, true);
  await shutdown;
  assertEquals(stopped, true);
  assertEquals(runs, 1);
});

Deno.test("手动查询与验证重叠时等待原操作落盘，原请求失败也能补查", async () => {
  const manual = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const runs: string[] = [];
  const scheduler = createPollScheduler({
    storage: {
      getSettings: () => Promise.resolve({ polling: { enabled: true, ...fiveMinutes } }),
    },
    poller: {
      runOnce: (_storage: unknown, _settings: unknown, id?: string) => {
        runs.push(id ?? "manual");
        if (!id) return manual.promise;
        done.resolve();
        return Promise.resolve();
      },
    },
    monitor: {
      begin: () => began.resolve(),
      flush: () => Promise.resolve(),
    },
  } as unknown as Parameters<typeof createPollScheduler>[0]);
  const work = scheduler.runManual();
  assertStrictEquals(work, scheduler.runManual());
  scheduler.recover("confirmed");
  await began.promise;
  assertEquals(runs, ["manual"]);
  manual.reject(new Error("manual failed"));
  await work.catch(() => {});
  await done.promise;
  await scheduler.stop();
  assertEquals(runs, ["manual", "confirmed"]);
});

Deno.test("shouldPollFromLastStart runs when no previous poll exists", () => {
  assertEquals(
    shouldPollFromLastStart(
      undefined,
      undefined,
      fiveMinutes,
      new Date("2026-06-30T12:00:00.000Z"),
    ),
    true,
  );
});

Deno.test("shouldPollFromLastStart waits until the configured interval elapses", () => {
  const now = new Date("2026-06-30T12:05:00.000Z");

  assertStrictEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T12:01:00.000Z",
      fiveMinutes,
      now,
    ),
    false,
  );
  assertStrictEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T12:00:00.000Z",
      fiveMinutes,
      now,
    ),
    true,
  );
});

Deno.test("shouldPollFromLastStart starts a fresh interval after polling settings change", () => {
  const polling = {
    ...fiveMinutes,
    intervalStartedAt: "2026-06-30T12:04:00.000Z",
  };

  assertEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T11:00:00.000Z",
      polling,
      new Date("2026-06-30T12:08:59.999Z"),
    ),
    false,
  );
  assertEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T11:00:00.000Z",
      polling,
      new Date("2026-06-30T12:09:00.000Z"),
    ),
    true,
  );
});

Deno.test("shouldPollFromLastStart waits from a new interval even without a previous poll", () => {
  const polling = {
    ...fiveMinutes,
    intervalStartedAt: "2026-06-30T12:04:00.000Z",
  };

  assertEquals(
    shouldPollFromLastStart(
      undefined,
      undefined,
      polling,
      new Date("2026-06-30T12:08:00.000Z"),
    ),
    false,
  );
});

Deno.test("shouldPollFromLastStart supports second intervals", () => {
  const now = new Date("2026-06-30T12:00:03.000Z");

  assertEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T12:00:01.000Z",
      threeSeconds,
      now,
    ),
    false,
  );
  assertStrictEquals(
    shouldPollFromLastStart(
      undefined,
      "2026-06-30T12:00:00.000Z",
      threeSeconds,
      now,
    ),
    true,
  );
});

Deno.test("pollingIntervalMs clamps second intervals to at least three seconds", () => {
  assertEquals(
    pollingIntervalMs({ intervalUnit: "second", intervalValue: 1 }),
    3000,
  );
});

Deno.test("shouldPollFromLastStart runs when previous poll time is invalid", () => {
  assertEquals(
    shouldPollFromLastStart(
      undefined,
      "not-a-date",
      fiveMinutes,
      new Date("2026-06-30T12:00:00.000Z"),
    ),
    true,
  );
});

Deno.test("shouldPollFromLastStart waits from a newer manual poll completion", () => {
  const schedulerStart = new Date("2026-06-30T12:00:00.000Z").getTime();
  const manualPollCompletedAt = "2026-06-30T12:04:00.000Z";

  assertEquals(
    shouldPollFromLastStart(
      schedulerStart,
      manualPollCompletedAt,
      fiveMinutes,
      new Date("2026-06-30T12:05:00.000Z"),
    ),
    false,
  );
  assertEquals(
    shouldPollFromLastStart(
      schedulerStart,
      manualPollCompletedAt,
      fiveMinutes,
      new Date("2026-06-30T12:09:00.000Z"),
    ),
    true,
  );
});

Deno.test("poll scheduler runs one due poll and updates its in-memory start guard", async () => {
  let runs = 0;
  let lastPollAt: string | undefined;
  const scheduler = createPollScheduler(
    {
      poller: {
        runOnce: () => {
          runs += 1;
          lastPollAt = new Date().toISOString();
          return Promise.resolve();
        },
      },
      storage: {
        getAppState: () => {
          throw new Error("getAppState should not be called");
        },
        getLastPollAt: () => Promise.resolve(lastPollAt),
        getSettings: () =>
          Promise.resolve({
            polling: {
              enabled: true,
              intervalUnit: "minute",
              intervalValue: 5,
            },
          }),
      },
    } as unknown as Parameters<typeof createPollScheduler>[0],
  );

  assertStrictEquals(await scheduler.tick(), true);
  assertStrictEquals(await scheduler.tick(), false);
  assertEquals(runs, 1);
});

Deno.test("poll scheduler swallows scheduled poll failures", async () => {
  const scheduler = createPollScheduler(
    {
      poller: {
        runOnce: () => Promise.reject(new Error("network failed")),
      },
      storage: {
        getAppState: () => {
          throw new Error("getAppState should not be called");
        },
        getLastPollAt: () => Promise.resolve(undefined),
        getSettings: () =>
          Promise.resolve({
            polling: {
              enabled: true,
              intervalUnit: "minute",
              intervalValue: 5,
            },
          }),
      },
    } as unknown as Parameters<typeof createPollScheduler>[0],
  );

  assertStrictEquals(await scheduler.tick(), false);
});

Deno.test("deploy cron runs on production and dev timelines", () => {
  assertStrictEquals(shouldRunDeployCron("production"), true);
  assertStrictEquals(shouldRunDeployCron("git-branch/dev"), true);
  assertStrictEquals(shouldRunDeployCron("preview"), false);
  assertStrictEquals(shouldRunDeployCron("preview/abc123"), false);
  assertStrictEquals(shouldRunDeployCron("git-branch/main"), false);
  assertStrictEquals(shouldRunDeployCron(undefined), false);
});

Deno.test("local cron registration starts when default polling is disabled", () => {
  let intervals = 0;

  registerCrons(
    {
      config: {
        defaultSettings: {
          polling: { enabled: false },
        },
      },
      scheduler: {
        tick: () => Promise.resolve(true),
      },
    } as Parameters<typeof registerCrons>[0],
    {
      isDenoDeploy: () => false,
      setInterval: (() => {
        intervals += 1;
        return undefined as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
    },
  );

  assertEquals(intervals, 1);
});

Deno.test("local cron registration starts when polling is enabled", () => {
  let intervals = 0;

  registerCrons(
    {
      config: {
        defaultSettings: {
          polling: { enabled: true },
        },
      },
      scheduler: {
        tick: () => Promise.resolve(true),
      },
    } as Parameters<typeof registerCrons>[0],
    {
      isDenoDeploy: () => false,
      setInterval: (() => {
        intervals += 1;
        return undefined as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
    },
  );

  assertEquals(intervals, 1);
});

Deno.test("scheduler reuses batch settings and does not read per-user configuration", async () => {
  const settings = {
    polling: { enabled: true, intervalUnit: "minute", intervalValue: 3 },
  };
  let reads = 0;
  let runs = 0;
  let completed: string | undefined;
  const userStorage = {};
  const scheduler = createPollScheduler(
    {
      storage: {
        listPollSchedule: () => {
          reads++;
          return Promise.resolve([{
            userId: "alice",
            settings,
            lastPollAt: completed,
          }]);
        },
        forUser: () => userStorage,
        listAccounts: () => {
          throw new Error("must use batch schedule");
        },
      },
      poller: {
        runOnce: (storage: unknown, snapshot: unknown) => {
          assertStrictEquals(storage, userStorage);
          assertStrictEquals(snapshot, settings);
          runs++;
          completed = new Date().toISOString();
          return Promise.resolve();
        },
      },
    } as unknown as Parameters<typeof createPollScheduler>[0],
  );
  assertEquals(await scheduler.tick(), true);
  assertEquals(await scheduler.tick(), false);
  settings.polling.enabled = false;
  assertEquals(await scheduler.tick(), false);
  assertEquals([reads, runs], [3, 1]);
});

Deno.test("scheduler locks a user before asynchronous settings reads", async () => {
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  let runs = 0;
  const scheduler = createPollScheduler(
    {
      storage: {
        getSettings: async () => {
          reads++;
          await gate.promise;
          return {
            polling: {
              enabled: true,
              intervalUnit: "minute",
              intervalValue: 3,
            },
          };
        },
        getLastPollAt: () => Promise.resolve(undefined),
      },
      poller: {
        runOnce: () => {
          runs++;
          return Promise.resolve();
        },
      },
    } as unknown as Parameters<typeof createPollScheduler>[0],
  );
  const first = scheduler.tickUser("alice");
  assertEquals(await scheduler.tickUser("alice"), false);
  gate.resolve();
  assertEquals(await first, true);
  assertEquals([reads, runs], [1, 1]);
});
