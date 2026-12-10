(function installGameFrameLimit(initialLimit) {
  "use strict";
  if (location.protocol === "chrome-extension:") return;

  const key = Symbol.for("GhostDeck.gameFrameLimit");
  const requestNativeFrame = window.requestAnimationFrame.bind(window);
  const cancelNativeFrame = window.cancelAnimationFrame.bind(window);
  const scheduleTimer = window.setTimeout.bind(window);
  const cancelTimer = window.clearTimeout.bind(window);
  const now = performance.now.bind(performance);
  const isHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden").get.bind(document);
  const pending = new Map();
  let nextHandle = 0;
  let interval = 1000 / initialLimit;
  let foreground = false;
  let nativeFrame = null;
  let timer = null;
  let nextFrame = null;
  let lastFrame = 0;

  // Game code keeps its visible-page behavior even when its WebView is covered.
  Object.defineProperties(document, {
    hidden: { configurable: true, get: () => false },
    visibilityState: { configurable: true, get: () => "visible" }
  });
  window.addEventListener("visibilitychange", (event) => {
    if (!event.isTrusted) return;
    resetSchedule();
    event.stopImmediatePropagation();
  }, true);

  function schedule() {
    if (!pending.size || nativeFrame !== null || timer !== null) return;
    if (foreground && !isHidden()) {
      nativeFrame = requestNativeFrame((timestamp) => {
        nativeFrame = null;
        dispatch(timestamp);
      });
    } else {
      // WebView2 may stop delivering native frames to a covered or minimized view.
      const delay = nextFrame === null ? 0 : Math.max(1, Math.ceil(nextFrame - now()));
      timer = scheduleTimer(() => {
        timer = null;
        dispatch(now());
      }, delay);
    }
  }

  function resetSchedule() {
    if (nativeFrame !== null) cancelNativeFrame(nativeFrame);
    if (timer !== null) cancelTimer(timer);
    nativeFrame = timer = null;
    schedule();
  }

  function dispatch(timestamp) {
    if (nextFrame !== null && timestamp + 0.25 < nextFrame) {
      schedule();
      return;
    }

    timestamp = Math.max(timestamp, lastFrame);
    lastFrame = timestamp;
    // Carry the fractional interval forward without catching up missed frames in a burst.
    nextFrame = nextFrame === null || timestamp >= nextFrame + interval ? timestamp + interval : nextFrame + interval;
    for (const handle of [...pending.keys()]) {
      const callback = pending.get(handle);
      if (!callback) continue;
      pending.delete(handle);
      try { Reflect.apply(callback, window, [timestamp]); }
      catch (error) { window.reportError(error); }
    }
    schedule();
  }

  window.requestAnimationFrame = function requestAnimationFrame(callback) {
    if (typeof callback !== "function") return requestNativeFrame(callback);
    do { nextHandle = (nextHandle + 1) >>> 0; } while (pending.has(nextHandle));
    pending.set(nextHandle, callback);
    schedule();
    return nextHandle;
  };

  window.cancelAnimationFrame = function cancelAnimationFrame(handle) {
    if (arguments.length === 0) return cancelNativeFrame();
    pending.delete(handle >>> 0);
    if (!pending.size) resetSchedule();
  };

  if (typeof window.webkitRequestAnimationFrame === "function") window.webkitRequestAnimationFrame = window.requestAnimationFrame;
  if (typeof window.webkitCancelAnimationFrame === "function") window.webkitCancelAnimationFrame = window.cancelAnimationFrame;

  Object.defineProperty(window, key, {
    value(fps, visible) {
      if (!Number.isInteger(fps) || fps < 15 || fps > 120 || typeof visible !== "boolean") return;
      const duration = 1000 / fps;
      if (interval === duration && foreground === visible) return;
      if (interval !== duration) nextFrame = null;
      interval = duration;
      foreground = visible;
      resetSchedule();
    }
  });
})
