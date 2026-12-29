(function installLivePlayer() {
  "use strict";
  if (window !== window.top || location.protocol !== "https:" || location.port) return;
  const twitch = ["www.twitch.tv", "twitch.tv", "m.twitch.tv"].includes(location.hostname);
  if (!twitch && !["kick.com", "www.kick.com"].includes(location.hostname)) return;

  const settings = '[data-a-target="player-settings-button"]';
  const quality = '[data-a-target="player-settings-menu-item-quality"]';
  const options = twitch ? '[data-a-target="player-settings-submenu-quality-option"]'
    : '[role="menuitemradio"], [role="radio"]';
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  let current;
  let selecting = false;
  let lastInteraction = -Infinity;
  function noteInteraction(event) {
    if (event.isTrusted) lastInteraction = performance.now();
  }
  window.addEventListener("pointerdown", noteInteraction, true);
  window.addEventListener("keydown", noteInteraction, true);

  function channelOffline() {
    // Twitch may play a trailer or the latest recording while the channel is offline.
    // Inspect only the channel status or player, never chat or recommendations.
    if (twitch) return !!document.querySelector(".channel-status-info--offline")?.getClientRects().length;
    const badges = document.querySelectorAll('[class~="group/frame"] > .pointer-events-none, [data-testid="offline-banner"]');
    return [...badges].some(badge => badge.getClientRects().length &&
      /^(?:off[ -]?line|fora do ar|desconectado|sin conexión)$/i.test(badge.textContent.trim()));
  }

  function busyWithPage() {
    if (performance.now() - lastInteraction < 30000 ||
        document.activeElement?.matches('input, textarea, [contenteditable="true"]')) return true;
    // Kick's passive cookie banner is also a dialog. Leave its preferences untouched.
    return [...document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], input[type="password"]')]
      .some(node => node.id !== "onetrust-banner-sdk" &&
        node.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  }

  function videoState(video) {
    if (!video) {
      // Twitch can finish navigation with just its initial loading shell.
      if (twitch && document.readyState === "complete" && document.querySelector("#root .shell-loader") &&
          !document.querySelector('video, form, input, [role="dialog"], [contenteditable="true"]') &&
          !document.body.innerText.trim()) return "shell";
      return "missing";
    }
    if (video.error) return "error";
    if (video.ended) return "ended";
    if (video.readyState < 2 || !video.videoHeight) return "buffering";
    return video.paused ? "paused" : "playing";
  }

  function channelVideo() {
    if (!/^\/[a-z0-9_-]+\/?$/i.test(location.pathname)) return null;
    const videos = document.querySelectorAll(twitch
      ? '[data-a-target="video-player"] video, .video-player video, .video-ref video, [data-test-selector="video-player__video-layout"] video'
      : 'video#video-player, #video-player video, [data-testid="video-player"] video');
    if (videos.length < 2) return videos[0] ?? null;
    // Players can retain the previous video while switching feeds or resolutions.
    let best = null;
    let bestScore = -1;
    for (const video of videos) {
      const state = videoState(video);
      const score = (state === "playing" ? 12 : state === "paused" ? 8 : state === "buffering" ? 4 : 0)
        + (video.getClientRects().length ? 2 : 0) + (video === current?.video ? 1 : 0);
      if (score > bestScore) { best = video; bestScore = score; }
    }
    return best;
  }

  function lowestOption(menu) {
    let best = null;
    for (const row of menu.querySelectorAll(options)) {
      if (row.matches(':disabled, [aria-disabled="true"], [data-disabled]')) continue;
      const label = row.textContent.trim() || row.getAttribute("aria-label") || row.labels?.[0]?.textContent.trim() || "";
      const match = /^(\d{2,4})\s*p\s*(\d{2,3})?/i.exec(label);
      if (!match) continue;
      const height = Number(match[1]);
      const fps = Number(match[2] || 30);
      if (height && (!best || height < best.height || (height === best.height && fps < best.fps)))
        best = { height, fps, control: row.querySelector('input[type="radio"]') ?? row };
    }
    return best;
  }

  async function waitFor(read, attempts = 10) {
    for (let i = 0; i < attempts; i++) {
      const result = read();
      if (result) return result;
      await delay(50);
    }
  }

  function kickSettings(video) {
    const frame = video.parentElement;
    return frame?.querySelector('button:has(svg[data-ds-icon="Settings"]), button[aria-label="Configurações"], button[aria-label="Settings"], button[aria-label="Configuración"]') ??
      document.querySelector('[data-testid="player-settings-button"], .z-controls button[aria-haspopup="menu"]');
  }

  function kickQualityEntry(menu) {
    // Kick joins the label and the selected value in textContent (e.g. "QualidadeAuto").
    return [...menu.querySelectorAll('button, [role="menuitem"]')].find(item =>
      /^(quality|qualidade|calidad)/i.test(item.textContent.trim()));
  }

  // Kick mounts controls on movement. Wide players use a dropdown, narrow ones a dialog.
  async function chooseKickQuality(state) {
    const { video } = state;
    if (busyWithPage()) return;
    let button = kickSettings(video);
    if (!button) {
      const rect = video.getBoundingClientRect();
      for (const type of ["pointermove", "mousemove"])
        video.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse",
          clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
      button = await waitFor(() => kickSettings(video));
    }
    if (!button || current !== state || busyWithPage() || button.getAttribute("aria-expanded") === "true") return;
    const interaction = lastInteraction;
    const dropdown = button.getAttribute("aria-haspopup") === "menu";
    const dialogs = '[role="dialog"][data-state="open"], [role="dialog"][aria-modal="true"]:not(#onetrust-banner-sdk)';
    const before = new Set(document.querySelectorAll(dialogs));
    const findMenu = () => document.getElementById(button.getAttribute("aria-controls") || "") ??
      document.querySelector('[data-radix-menu-content][data-state="open"]') ??
      [...document.querySelectorAll(dialogs)].find(node => !before.has(node) && (kickQualityEntry(node) || lowestOption(node)));
    let menu;
    try {
      if (dropdown)
        button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      else button.click();
      menu = await waitFor(findMenu, 20);
      if (!menu || current !== state || lastInteraction !== interaction) return;
      const entry = kickQualityEntry(menu);
      if (entry && !lowestOption(menu)) entry.click();
      const choice = await waitFor(() => {
        menu = findMenu() ?? menu;
        return lowestOption(menu);
      }, 20);
      if (!choice || current !== state || lastInteraction !== interaction || video !== channelVideo()) return;
      if (choice.control.getAttribute("aria-checked") !== "true") choice.control.click();
      state.target = choice.height;
    } finally {
      if (menu?.isConnected && lastInteraction === interaction && menu.getAttribute("data-state") !== "closed")
        menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
  }

  // Only operate menus opened here. Leave a viewer's open controls alone.
  async function chooseQuality(state) {
    if (document.activeElement?.matches('input, textarea, [contenteditable="true"]') ||
        document.querySelector('[role="menu"][data-state="open"], [data-a-target="player-settings-menu"]')) return;
    if (!twitch) return chooseKickQuality(state);
    const button = document.querySelector(settings);
    if (!button || button.getAttribute("aria-expanded") === "true" ||
        document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    try {
      button.click();
      const entry = await waitFor(() => document.querySelector(quality));
      if (!entry || current !== state) return;
      entry.click();
      const choice = await waitFor(() => lowestOption(document));
      if (!choice || current !== state || state.video !== channelVideo()) return;
      const { control, height } = choice;
      if (!control.checked && control.getAttribute("aria-checked") !== "true") control.click();
      state.target = height;
    } finally {
      if (document.querySelector(quality + ', ' + options + ', [data-a-target="player-settings-menu"]'))
        button.click();
    }
  }

  async function update(video) {
    if (!video || video.ended || video.error) { current = null; return; }
    if (current?.video !== video || current.src !== video.currentSrc || current.path !== location.pathname) {
      current = { video, src: video.currentSrc, path: location.pathname, target: 0, next: 0, attempts: 0, started: false };
    }
    if (video.readyState < 1 || !video.videoHeight) return;
    const state = current;
    // Mute belongs to the WebView tab. Some players reset these when changing renditions.
    if (video.muted) video.muted = false;
    if (!video.volume) video.volume = 0.5;
    if (!state.started) {
      state.started = true;
      if (video.paused) video.play().catch(() => { /* The site may require a click. */ });
    }
    if (selecting || Date.now() < state.next ||
        (state.target && video.videoHeight === state.target)) return;
    selecting = true;
    try {
      await chooseQuality(state);
    } finally {
      selecting = false;
      state.next = Date.now() + (state.target ? 8000 : Math.min(60000, 2000 * 2 ** state.attempts++));
    }
  }

  // A page can briefly render signed-out controls before it restores the session.
  // Only inspect the site's own controls. A missing balance says nothing about login.
  let sawLogin = false;
  function signedIn() {
    const visible = selector => document.querySelector(selector)?.checkVisibility({
      opacityProperty: true, visibilityProperty: true
    });
    const login = visible(twitch
      ? '[data-a-target="login-button"], [data-test-selector="anon-user-menu__login-button"]'
      : '[data-testid="login"], [data-testid="login-button"]');
    const confirmed = sawLogin && login;
    sawLogin = !!login;
    if (login) return confirmed ? false : null;
    const account = visible(twitch
      ? '[data-a-target="user-menu-toggle"] img, [data-a-target="user-menu-toggle"] .tw-avatar'
      : 'header [data-testid="user-menu"], header [data-testid="user-avatar"], header [data-testid="profile-menu"]');
    return account ? true : null;
  }

  function balance() {
    const label = document.querySelector(twitch ?
      '[data-test-selector="copo-balance-string"], [data-test-selector="community-points-summary"] [data-a-target="balance-string"]' :
      '[data-testid="channel-points-button"], [data-testid="channel-points-balance"]');
    if (!label) return null;
    // Preserve platform abbreviations and locale. Never turn an unavailable balance into zero.
    for (const value of [label.title, label.getAttribute("aria-label"), label.textContent]) {
      const amount = value?.trim().match(/^(\d[\d.,\s]*(?:k|m|b|mil|mi|mn|mio|milhões)?)\s*(?:points?|pontos?|puntos?)?$/iu);
      if (amount && amount[1].length <= 24) return amount[1].trim();
    }
    return null;
  }

  const bonusSelector = '.claimable-bonus button, button.claimable-bonus, [data-test-selector="claimable-bonus"] button, button[data-test-selector="claimable-bonus"], .claimable-bonus__icon';
  const bonusButton = () => document.querySelector(bonusSelector)?.closest("button");
  let lastClaim = 0;
  let claimedButton = null;
  let pendingChest = null;
  let collectedChest = null;
  // Capture manual and automatic clicks before Twitch removes the button.
  if (twitch) document.addEventListener("click", event => {
    const button = event.target.closest?.("button");
    if (!button || button !== bonusButton() || button.disabled || button.getAttribute("aria-disabled") === "true") return;
    claimedButton = button;
    lastClaim = Date.now();
    pendingChest = { path: location.pathname, at: lastClaim, before: balance(), missing: 0 };
  }, true);

  function bonusAvailable(collect, points, loggedIn) {
    if (!twitch) return false;
    const button = bonusButton();
    if (pendingChest) {
      const { path, at, before } = pendingChest;
      if (path !== location.pathname || Date.now() - at > 20000 || loggedIn === false) pendingChest = null;
      else if (button || !points) pendingChest.missing = 0;
      else {
        // A rounded balance may not visibly increase. Require the chest to stay
        // gone across two samples in that case, with the balance still present.
        const rounded = /\p{L}/u.test(points) || /\p{L}/u.test(before ?? "");
        const value = label => Number(label.replace(/[.,\s]/g, ""));
        if (rounded ? ++pendingChest.missing >= 2 : before && value(points) > value(before)) {
          collectedChest = { path, at, estimated: rounded };
          pendingChest = null;
        }
      }
    }
    if (!button) { claimedButton = null; return false; }
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || !button.getClientRects().length) return false;
    if (collect && claimedButton !== button && Date.now() - lastClaim > 30000) {
      claimedButton = button;
      lastClaim = Date.now();
      button.click();
    }
    return true;
  }

  // Only copy the video frame. Never include chat, sign-in forms or the rest of the page.
  window[Symbol.for("GhostDeck.livePreview")] = (channel) => {
    if (location.pathname.replace(/\/$/, "").toLowerCase() !== channel) return null;
    const video = channelVideo();
    if (!video?.videoWidth || video.paused || video.ended || video.readyState < 2) return null;
    try {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 400 / video.videoWidth, 225 / video.videoHeight);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", .68);
    } catch { return null; }
  };

  window[Symbol.for("GhostDeck.liveStatus")] = ({ channel, autoClaim, background } = {}) => {
    if (channel && location.pathname.replace(/\/$/, "").toLowerCase() !== channel) return null;
    const offline = channelOffline();
    const video = channelVideo();
    if (offline) {
      current = null;
      if (background && video && !video.paused) video.pause();
    } else refreshVideo(video);
    let state = offline ? "offline" : videoState(video);
    if (current && state === "playing") {
      if (current.position !== video.currentTime) {
        current.position = video.currentTime;
        current.advancedAt = performance.now();
      } else if (performance.now() - current.advancedAt > 25000) state = "buffering";
    }
    const playing = state === "playing";
    const points = balance();
    const loggedIn = signedIn();
    return { state, signedIn: loggedIn, height: offline ? 0 : video?.videoHeight ?? 0, target: current?.target ?? 0,
      retryBlocked: !playing && busyWithPage(),
      playing, audio: !!video && !video.muted && video.volume > 0,
      points, bonus: bonusAvailable(playing && autoClaim === true, points, loggedIn),
      chestAt: collectedChest?.path === location.pathname ? collectedChest.at : null,
      chestEstimated: collectedChest?.estimated === true };
  };
  const refreshVideo = video => { void update(video).catch(() => { /* Retry when controls are ready. */ }); };
  const refresh = () => { if (!channelOffline()) refreshVideo(channelVideo()); };
  document.addEventListener("loadedmetadata", refresh, true);
  document.addEventListener("playing", refresh, true);
  // The native status tick already updates the player, including hidden WebViews.
})();
