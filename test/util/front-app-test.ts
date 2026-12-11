import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { type FrontAppProbe, keepFrontAppNote, noteFrontApp, restoreFrontApp, setFrontAppProbe, systemFrontAppProbe } from "../../src/util/front-app";
import { underNeverActivate } from "../helpers/never-activate";

const BUNDLES: Record<string, string> = { terminal: "com.mitchellh.ghostty", mail: "com.superhuman.electron", browser: "com.brave.Browser" };

// The frontmost application is whatever `front` holds; each read may move it on, as a real desktop does under a test.
const desk = (front: string | undefined, onRead?: (reads: number) => string | undefined) => {
  const activated: string[] = [];
  const world = { front, reads: 0, activated };
  const probe: FrontAppProbe = {
    front: () => {
      world.reads++;
      const moved = onRead?.(world.reads);
      if (moved !== undefined) world.front = moved;
      return Promise.resolve(world.front);
    },
    bundleId: (app) => Promise.resolve(BUNDLES[app]),
    activate: (bundleId) => {
      world.activated.push(bundleId);
      return Promise.resolve();
    },
  };
  setFrontAppProbe(probe);
  return world;
};

// A clock the fake sleep advances, so the settle window passes without waiting for it.
const clock = () => {
  const c = { at: 1_000 };
  return { c, now: () => c.at, sleep: (ms: number) => { c.at += ms; return Promise.resolve(); } };
};

afterEach(() => { setFrontAppProbe(undefined); });

describe("putting the frontmost application back", () => {
  test("nothing is read or activated until a probe is installed", async () => {
    await underNeverActivate(async () => {
      await noteFrontApp();
      assert.equal(await restoreFrontApp(), false);
    });
  });

  test("with background mode off the application in front is never read", async () => {
    const world = desk("terminal");
    await noteFrontApp();
    world.front = "browser";
    assert.equal(await restoreFrontApp(), false);
    assert.equal(world.reads, 0);
    assert.deepEqual(world.activated, []);
  });

  test("a browser that came forward after the note is put behind the noted application again", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { now, sleep } = clock();
      await noteFrontApp(now);
      world.front = "browser";
      assert.equal(await restoreFrontApp(now, sleep), true);
      assert.deepEqual(world.activated, ["com.mitchellh.ghostty"]);
    });
  });

  test("the browser is given time to come forward: Chrome reports the new tab before its window is in front", async () => {
    await underNeverActivate(async () => {
      // Read 1 is the note; the browser is in front from the fourth read on.
      const world = desk("terminal", (reads) => (reads >= 4 ? "browser" : undefined));
      const { now, sleep } = clock();
      await noteFrontApp(now);
      assert.equal(await restoreFrontApp(now, sleep), true);
      assert.deepEqual(world.activated, ["com.mitchellh.ghostty"]);
    });
  });

  test("when the browser never comes forward nothing is activated, and the watch ends", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { c, now, sleep } = clock();
      await noteFrontApp(now);
      assert.equal(await restoreFrontApp(now, sleep), false);
      assert.deepEqual(world.activated, []);
      assert.ok(c.at - 1_000 >= 600 && c.at - 1_000 < 1_000, "watched for the settle window and no longer");
    });
  });

  test("the user moving to another application is not undone", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { now, sleep } = clock();
      await noteFrontApp(now);
      world.front = "mail";
      assert.equal(await restoreFrontApp(now, sleep), false);
      assert.deepEqual(world.activated, []);
    });
  });

  test("a browser that was already in front stays there", async () => {
    await underNeverActivate(async () => {
      const world = desk("browser");
      const { now, sleep } = clock();
      await noteFrontApp(now);
      assert.equal(await restoreFrontApp(now, sleep), false);
      assert.deepEqual(world.activated, []);
    });
  });

  test("an old note says nothing about what the user is doing now: they may have gone to the browser themselves", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { c, now, sleep } = clock();
      await noteFrontApp(now);
      c.at += 3_500;
      world.front = "browser";
      assert.equal(await restoreFrontApp(now, sleep), false);
      assert.deepEqual(world.activated, []);
    });
  });

  test("the note's age counts from the end of the tool call, so a page that opens its tab late is still covered", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { c, now, sleep } = clock();
      await noteFrontApp(now);
      c.at += 3_500;
      keepFrontAppNote(now);
      c.at += 1_000;
      world.front = "browser";
      assert.equal(await restoreFrontApp(now, sleep), true);
      assert.deepEqual(world.activated, ["com.mitchellh.ghostty"]);
    });
  });

  test("an application that cannot be identified is left alone", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { now, sleep } = clock();
      await noteFrontApp(now);
      world.front = "unknown-app";
      assert.equal(await restoreFrontApp(now, sleep), false);
      assert.deepEqual(world.activated, []);
    });
  });

  test("several tabs opened at once share one pass", async () => {
    await underNeverActivate(async () => {
      const world = desk("terminal");
      const { now, sleep } = clock();
      await noteFrontApp(now);
      world.front = "browser";
      const results = await Promise.all([restoreFrontApp(now, sleep), restoreFrontApp(now, sleep), restoreFrontApp(now, sleep)]);
      assert.deepEqual(results, [true, true, true]);
      assert.deepEqual(world.activated, ["com.mitchellh.ghostty"]);
    });
  });

  test("the system probe exists on macOS only", () => {
    assert.equal(systemFrontAppProbe("linux"), undefined);
    assert.equal(systemFrontAppProbe("win32"), undefined);
    assert.equal(typeof systemFrontAppProbe("darwin")?.front, "function");
  });
});
