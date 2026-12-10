import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../src/IdleDeck/ui/game-frame-rate.js", import.meta.url), "utf8").trim();

function browser(initialLimit, foreground = true) {
  const frames = new Map();
  const timers = new Map();
  let id = 0;
  let now = 0;
  let hidden = false;
  let visibilityChanged;
  let nativeRequests = 0;
  class Document {
    get hidden() { return hidden; }
    get visibilityState() { return hidden ? "hidden" : "visible"; }
  }
  const document = new Document();
  const window = {
    requestAnimationFrame(callback) {
      assert.equal(typeof callback, "function");
      nativeRequests++;
      frames.set(++id, callback);
      return id;
    },
    cancelAnimationFrame(handle) { frames.delete(handle); },
    setTimeout(callback, wait) {
      timers.set(++id, { callback, deadline: now + wait });
      return id;
    },
    clearTimeout(handle) { timers.delete(handle); },
    addEventListener(name, callback) {
      assert.equal(name, "visibilitychange");
      visibilityChanged = callback;
    },
    reportError(error) { throw error; }
  };
  window.webkitRequestAnimationFrame = window.requestAnimationFrame;
  window.webkitCancelAnimationFrame = window.cancelAnimationFrame;
  runInNewContext(`${script}(${initialLimit});`, { window, document, Document, location: { protocol: "https:" }, performance: { now: () => now } });
  const setMode = (fps, visible) => window[Symbol.for("GhostDeck.gameFrameLimit")](fps, visible);
  setMode(initialLimit, foreground);
  return {
    window, document, setMode,
    get nativeRequests() { return nativeRequests; },
    pendingWork: () => frames.size + timers.size,
    hide() {
      hidden = true;
      let suppressed = false;
      visibilityChanged({ isTrusted: true, stopImmediatePropagation() { suppressed = true; } });
      assert.ok(suppressed);
    },
    tick(timestamp, display = true) {
      for (;;) {
        const item = [...timers].sort((left,right) => left[1].deadline - right[1].deadline)[0];
        if (!item || item[1].deadline > timestamp) break;
        const [handle, { callback, deadline }] = item;
        timers.delete(handle);
        now = deadline;
        callback();
      }
      now = timestamp;
      if (!display) return;
      for (const [handle, callback] of [...frames]) {
        if (frames.delete(handle)) callback.call(window, now);
      }
    }
  };
}

for (const hz of [60, 75, 120, 144, 200, 240]) {
  for (const limit of [15, 30, 45, 60, 90, 120]) {
    const { window, tick } = browser(limit);
    let delivered = 0;
    window.requestAnimationFrame(function draw(timestamp) {
      assert.equal(this, window);
      assert.ok(timestamp >= 0);
      delivered++;
      window.requestAnimationFrame(draw);
    });
    const seconds = 6;
    for (let index = 0; index < hz * seconds; index++) tick(index * 1000 / hz);
    const expected = Math.min(hz, limit) * seconds;
    assert.ok(Math.abs(delivered - expected) <= 1, `${hz} Hz at ${limit} FPS: ${delivered} frames`);
  }
}

const active = browser(15);
const delivered = [];
const draw = (timestamp) => delivered.push(timestamp);
active.window.requestAnimationFrame(draw);
active.tick(0);
const cancelled = active.window.webkitRequestAnimationFrame(draw);
active.tick(16.7);
active.window.webkitCancelAnimationFrame(cancelled);
active.tick(70);
assert.deepEqual(delivered, [0], "Cancelling after a skipped browser frame cancels the callback");
active.window.requestAnimationFrame(() => active.window.cancelAnimationFrame(second));
const second = active.window.requestAnimationFrame(draw);
active.tick(100);
assert.deepEqual(delivered, [0], "One callback can cancel another scheduled for the same frame");
active.window.requestAnimationFrame(draw);
active.tick(110);
active.setMode(120, true);
active.tick(120);
assert.deepEqual(delivered, [0, 120], "A live FPS change resets the frame deadline");

const background = browser(60);
let ran = 0;
const handles = [];
for (let i = 0; i < 6; i++) {
  handles[i] = background.window.requestAnimationFrame(function loop() {
    ran++;
    handles[i] = background.window.requestAnimationFrame(loop);
  });
}
assert.equal(background.nativeRequests, 1, "Open callbacks share a native frame request");
background.tick(0);
background.setMode(60, false);
background.tick(1000, false);
assert.ok(ran >= 350, "Background games advance without native frames");
assert.equal(background.nativeRequests, 2, "Background work does not poll the display");
background.setMode(60, true);
background.hide();
background.tick(2000, false);
assert.equal(background.document.hidden, false, "A covered game retains its visible-page behavior");
assert.equal(background.document.visibilityState, "visible");
assert.ok(ran >= 710, "A hidden game continues when the browser stops native frames");
for (const handle of handles) background.window.cancelAnimationFrame(handle);
assert.equal(background.pendingWork(), 0, "No wake-ups remain after the last callback cancels");

console.log("PASS FPS cadence, callback cancellation, grouped render requests, and games without native frames");
