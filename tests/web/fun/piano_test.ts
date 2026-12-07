/** @file 月光女神的手动输入、工作中响起警报、并发出逃与原声资源回归。 */
import { assert, assertEquals } from "@std/assert";
import { installLobotomyCorpAlertHarness } from "./test_harness.ts";
import { findAllByClass, flushMicrotasks, requireByClass } from "./event_test_helpers.ts";
import { lobotomyCorpAssetResponse } from "../../../src/easter_egg_assets.ts";
import {
  pianoId,
  pianoSounds,
} from "../../../static/fun/lobotomy-corp/Events/Piano.js";

for (
  const trigger of [
    "工作中输入",
    "工作中响起一级危急警报",
    "工作中直接响起四级警报",
  ] as const
) {
  Deno.test(`月光女神：${trigger}，收琴后可开始下一轮`, async () => {
    const h = installLobotomyCorpAlertHarness({ pollingIntervalValue: "5" });
    try {
      await h.reload();
      const api = h.api();
      const cancelled = api.prepareDisplayName(pianoId);
      cancelled.dispose();
      await api.prepareDisplayName(pianoId).commit();
      const work = h.AudioMock.items.findLast((a) =>
        a.src.endsWith(pianoSounds[0])
      )!;
      const escape = h.AudioMock.items.findLast((a) =>
        a.src.endsWith(pianoSounds[1])
      )!;
      assertEquals(api.getDangerScore(), 0);
      assert(!work.loop && !work.muted);
      const warmCount = escape.playCount;
      const pauses = work.pauseCount;
      await api.setDangerScore(1);
      assertEquals(escape.playCount, warmCount);
      let beforeBreach = 1;
      if (trigger === "工作中输入") {
        void api.prepareDisplayName(pianoId).commit();
      } else if (trigger === "工作中响起一级危急警报") {
        beforeBreach = 10;
        void api.setDangerScore(beforeBreach);
      } else void api.activate("fourth trumpet");
      await flushMicrotasks();
      const third = h.AudioMock.items.findLast((a) =>
        a.src.endsWith(pianoSounds[1])
      )!;
      assert(third.loop && !third.muted);
      assertEquals(third.currentTime, 0);
      assert(work.pauseCount > pauses);
      assertEquals(api.getDangerScore(), beforeBreach + 12);
      const plays = third.playCount;
      const deadline = h.pendingTimer(95000)!;
      assert(deadline);
      await api.commitDisplayName(pianoId);
      assertEquals(third.playCount, plays);
      assertEquals(h.pendingTimer(95000), deadline);
      h.setNow(95000);
      deadline.callback();
      h.setNow(95750);
      h.pendingTimer(20)!.callback();
      assertEquals(third.volume, 0.5);
      await api.commitDisplayName(pianoId);
      h.setNow(96500);
      h.pendingTimer(20)!.callback();
      await api.prepareDisplayName(pianoId).commit();
      assert(h.pendingTimer(95000));
      assert(h.AudioMock.items.findLast((a) => a.src.endsWith(pianoSounds[1])) !== third);
      assertEquals(api.getDangerScore(), beforeBreach + 12);
      const restarted = api.restartDay();
      h.pendingTimer(550)?.callback();
      await restarted;
      assertEquals(h.pendingTimer(95000), undefined);
    } finally {
      h.restore();
    }
  });
}

for (const ending of ["自然曲终", "曲终跨页", "跨页时乐章到期", "旧版等待记录", "播放已暂停", "曲终事件待派发"]) {
  Deno.test(`月光女神：${ending}后保存从第一乐章开始，曲中再保存才出逃`, async () => {
    const h = installLobotomyCorpAlertHarness();
    try {
      await h.reload();
      await h.api().prepareDisplayName(pianoId).commit();
      const previous = h.AudioMock.items.find((a) => a.src.endsWith(pianoSounds[0]))!;
      if (ending === "播放已暂停") previous.pause();
      else if (ending === "曲终事件待派发") Object.defineProperty(previous, "ended", { value: true });
      else if (ending === "跨页时乐章到期") {
        h.setNow(60000);
        await h.reload();
      } else if (ending === "旧版等待记录") {
        h.storage.setItem("warmnest.lobotomy-corp-piano", JSON.stringify({ phase: "waiting", since: 0 }));
        await h.reload();
      } else {
        previous.dispatch("ended");
        if (ending === "曲终跨页") await h.reload();
      }
      await h.api().prepareDisplayName(pianoId).commit();
      const next = h.AudioMock.items.findLast((a) => a.src.endsWith(pianoSounds[0]))!;
      assert(next && next !== previous && !next.paused && !next.muted);
      assertEquals(next.currentTime, 0);
      assertEquals(h.api().getDangerScore(), 0);
      assertEquals(h.pendingTimer(95000), undefined);
      previous.dispatch("ended");
      await h.api().commitDisplayName(pianoId);
      assert(h.pendingTimer(95000));
      assertEquals(h.api().getDangerScore(), 60 / 11);
    } finally {
      h.restore();
    }
  });
}

Deno.test("月光女神：原作音轨支持完整及分段读取", async () => {
  for (const file of pianoSounds) {
    const path = "Assets/" + file;
    const full = await lobotomyCorpAssetResponse(path);
    assertEquals(full.status, 200);
    const bytes = new Uint8Array(await full.arrayBuffer());
    assertEquals(new TextDecoder().decode(bytes.subarray(0, 4)), "OggS");
    const header = await lobotomyCorpAssetResponse(path, "bytes=0-3");
    assertEquals(header.status, 206);
    assertEquals(await header.text(), "OggS");
  }
});

for (const alert of [10, 50, 80, "fourth trumpet"] as const) {
  Deno.test(`月光女神：已有警报 ${alert} 时首次保存直接出逃`, async () => {
    const h = installLobotomyCorpAlertHarness();
    try {
      await h.reload();
      const api = h.api();
      if (typeof alert === "number") void api.setDangerScore(alert);
      else void api.activate(alert);
      const before = api.getDangerScore();
      const submission = api.prepareDisplayName(pianoId);
      assertEquals(h.pendingTimer(95000), undefined);
      void submission.commit();
      assert(h.pendingTimer(95000));
      assertEquals(api.getDangerScore(), before + 60 / 11);
      assert(!h.AudioMock.items.some((a) => a.src.endsWith(pianoSounds[0])));
      const third = h.AudioMock.items.findLast((a) => a.src.endsWith(pianoSounds[1]))!;
      assert(third.loop && !third.muted && !third.paused);
    } finally {
      h.restore();
    }
  });
}

Deno.test("月光女神：沉默乐团出逃引发升档，两场同时运行并各计一次分", async () => {
  const h = installLobotomyCorpAlertHarness({ pollingIntervalValue: "5" });
  try {
    await h.reload();
    const api = h.api();
    await api.prepareDisplayName(pianoId).commit();
    const restartClass = "lobotomy-corp-top-panel-action-button";
    const restart = requireByClass(h.body, restartClass);
    assertEquals(restart.parentElement?.className, "lobotomy-corp-top-panel-frame-outter");
    assert(requireByClass(h.body, "lobotomy-corp-top-panel").styleProperties.has("--lobotomy-corp-unity-canvas-scale"));
    void api.prepareDisplayName("T-01-31").commit();
    await flushMicrotasks();
    assert(
      h.createdElements().some((node) =>
        node.className === "lobotomy-orchestra" && !node.removed
      ),
    );
    assert(h.pendingTimer(95000));
    const buttons = findAllByClass(h.body, restartClass);
    assertEquals(buttons.length, 1);
    assert(buttons[0] === restart);
    assertEquals(api.getDangerScore(), (75 + 60) / 5);
    void api.commitDisplayName(pianoId);
    assertEquals(api.getDangerScore(), 27);
  } finally {
    h.restore();
  }
});
