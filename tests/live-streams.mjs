// Run with node tests/smoke.mjs dist/GhostDeck.exe --lives
import assert from "node:assert/strict";

export function playerPage(twitch, compact = false) {
  const controls = twitch
    ? '<button id="settings" data-a-target="player-settings-button">Settings</button>'
    : compact ? '<button id="settings" aria-label="Configurações">Settings</button>'
    : '<button id="settings" aria-label="Configurações" aria-haspopup="menu" aria-controls="choices">Settings</button>';
  return `<!doctype html><meta charset="utf-8"><div class="video-player"><video id="video-player" muted></video>${controls}</div>
  ${twitch ? '<span data-test-selector="copo-balance-string">42,8&nbsp;mil</span><div class="claimable-bonus"><button onclick="window.claims++">Bonus</button></div>'
    : '<button data-testid="channel-points-button">2 mil</button>'}
  <script>
    window.claims = 0;
    const video = document.querySelector("video");
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext("2d");
    const gradient = context.createLinearGradient(0, 0, 620, 160);
    gradient.addColorStop(0, "${twitch ? "#1b1737" : "#0b242b"}");
    gradient.addColorStop(.6, "${twitch ? "#64419d" : "#146957"}");
    gradient.addColorStop(1, "#12141f");
    setInterval(() => {
      context.fillStyle = gradient;
      context.fillRect(0, 0, 640, canvas.height);
    }, 60);
    const stream = canvas.captureStream(10);
    const sound = new AudioContext();
    stream.addTrack(sound.createMediaStreamDestination().stream.getAudioTracks()[0]);
    // A channel may defer initialization until the WebView has been shown once.
    function loadVideo() {
      if (document.hidden || video.srcObject) return;
      video.srcObject = stream;
    }
    document.addEventListener("visibilitychange", loadVideo);
    loadVideo();
    video.volume = 0;
    const settings = document.querySelector("#settings");
    if (!${twitch}) {
      settings.remove();
      video.addEventListener("pointermove", () => video.after(settings), { once: true });
    }
    const menu = document.createElement("div");
    menu.id = "choices";
    function closeMenu() {
      menu.remove();
      settings.setAttribute("aria-expanded", "false");
    }
    function showOptions() {
      menu.replaceChildren();
      for (const label of ["Auto", "720p60", "Audio only", "${twitch ? 160 : 140}p", "360p"]) {
        const row = document.createElement("label");
        row.textContent = label;
        if (${twitch}) {
          row.dataset.aTarget = "player-settings-submenu-quality-option";
          const radio = document.createElement("input");
          radio.type = "radio";
          row.append(radio);
        } else row.setAttribute("role", "${compact ? "radio" : "menuitemradio"}");
        row.onclick = () => {
          window.chosen = label;
          canvas.height = parseInt(label);
          closeMenu();
        };
        menu.append(row);
      }
    }
    settings.addEventListener("${twitch || compact ? "click" : "pointerdown"}", () => {
      settings.setAttribute("aria-expanded", "true");
      settings.after(menu);
      if (${compact}) {
        menu.setAttribute("role", "dialog");
        menu.setAttribute("aria-modal", "true");
      }
      if (!${twitch}) {
        const entry = document.createElement("button");
        entry.setAttribute("role", "menuitem");
        entry.innerHTML = "<span>Qualidade</span><span>Auto</span>";
        entry.onclick = showOptions;
        menu.replaceChildren(entry);
        return;
      }
      const button = document.createElement("button");
      button.dataset.aTarget = "player-settings-menu-item-quality";
      button.onclick = showOptions;
      menu.replaceChildren(button);
    });
  </script>`;
}

export async function testLiveReturn({ client, click, value, until, deck, findTarget, DebugPage }) {
  const pages = [];
  try {
    await click("#library [data-section=lives]");
    for (const twitch of [true, false]) {
      const url = twitch ? "https://www.twitch.tv/ghostdeck_return" : "https://kick.com/ghostdeck-return";
      await until(() => client.evaluate("!document.querySelector('#open-live').disabled"), "previous tab started");
      await click("#live-add");
      await value("#live-channel", url);
      await click("#open-live");
      await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "channel added");
      const account = (await deck("state")).accounts.at(-1);
      const target = await findTarget("Perfis", (_, page) => !pages.some(p => p.url === page.webSocketDebuggerUrl), "profile");
      const player = new DebugPage(target.webSocketDebuggerUrl);
      const tab = { url: target.webSocketDebuggerUrl, channel: url, player, id: account.id, loads: 0 };
      pages.push(tab);
      const fixtureUrl = url + "?test=return";
      await until(() => player.evaluate("location.href !== 'about:blank' && document.readyState === 'complete'").catch(() => false), "initial page");
      player.socket.addEventListener("message", ({ data }) => {
        const { method, params } = JSON.parse(data);
        if (method !== "Fetch.requestPaused") return;
        tab.loads++;
        void player.command("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html" }],
          body: Buffer.from(playerPage(twitch, !twitch) + (!twitch && tab.loads > 1
            ? '<div id="onetrust-banner-sdk" role="dialog" aria-modal="true">Cookies</div>' : "")).toString("base64")
        }).catch(error => player.errors.push(error.message));
      });
      await player.command("Fetch.enable", { patterns: [{ urlPattern: url + "*", resourceType: "Document" }] });
      await player.command("Page.navigate", { url: fixtureUrl });
      await until(() => player.evaluate("window.chosen && !video.paused && document.hidden"), "initial background playback", 25000);
    }
    const [twitch, kick] = pages;
    const check = (tab, state) => client.evaluate(`gameStatus.get("${tab.id}")?.playback?.state === "${state}"`);
    await twitch.player.evaluate(`document.body.insertAdjacentHTML("beforeend", '<span class="channel-status-info--offline">Offline</span>')`);
    await until(() => check(twitch, "offline"), "Twitch recording recognized as offline");
    assert.ok(await twitch.player.evaluate("video.paused"));
    await twitch.player.evaluate(`document.querySelector(".channel-status-info--offline").remove()`);
    await until(() => check(twitch, "playing"), "live returned without navigation");
    assert.equal(twitch.loads, 1);
    await click("#live-claim");
    await until(() => twitch.player.evaluate("window.claims === 1"), "Twitch bonus enabled");
    await twitch.player.evaluate(`video.pause(); Object.defineProperty(video, "ended", {value:true})`);
    await kick.player.evaluate(`video.remove(); document.body.insertAdjacentHTML("beforeend",
      '<div class="group/frame"><div class="pointer-events-none">OFFLINE</div></div><div id="onetrust-banner-sdk" role="dialog" aria-modal="true">Cookies</div><dialog open><input type="password"></dialog>')`);
    await until(() => check(twitch, "ended"), "Twitch stream ended");
    await until(() => check(kick, "offline"), "Kick stream offline");
    assert.equal(await kick.player.evaluate("window[Symbol.for('GhostDeck.liveStatus')]().retryBlocked"), true);
    await click("#library [data-section=games]");
    await until(() => twitch.loads === 2, "automatic channel reload in background", 65000);
    await until(() => twitch.player.evaluate("window.chosen === '160p' && window.claims === 1 && !video.paused && !video.muted").catch(() => false), "audio, quality and bonus restored");
    assert.equal(kick.loads, 1, "login dialog protected");
    await kick.player.evaluate("document.querySelector('dialog').remove()");
    assert.equal(await kick.player.evaluate("window[Symbol.for('GhostDeck.liveStatus')]().retryBlocked"), false, "cookie banner allows retry");
    await until(() => kick.loads === 2, "automatic Kick return", 18000);
    await until(() => kick.player.evaluate("window.chosen === '140p' && !video.paused && !video.muted").catch(() => false), "Kick audio and quality restored");
    for (const tab of pages) {
      await until(() => check(tab, "playing"), "live playing again");
      assert.ok(await client.evaluate(`gameStatus.get("${tab.id}").muted`));
      assert.equal(tab.loads, 2);
      assert.deepEqual(tab.player.errors, []);
    }
    console.log("PASS Twitch and Kick return after offline/ended, hidden playback, login protection, mute, quality and bonus");
    for (const tab of pages) {
      await tab.player.evaluate(`history.pushState({}, "", "/another_streamer?referrer=raid");
        document.body.insertAdjacentHTML("beforeend", '<dialog open><input type="password"></dialog>')`);
      await until(() => check(tab, "redirected"), "detect redirected stream");
      assert.equal(tab.loads, 2);
      assert.equal(await client.evaluate(`gameStatus.get("${tab.id}").playback.points`), null);
      await tab.player.evaluate("document.querySelector('dialog').remove()");
      await until(() => tab.loads === 3, "return to registered channel after raid", 25000);
      await until(() => check(tab, "playing"), "original channel plays again", 25000);
      assert.equal(await tab.player.evaluate("location.href"), tab.channel);
    }
    console.log("PASS Twitch and Kick raid return, login protection, no cross-channel points");
  } finally {
    for (const tab of pages) tab.player.socket.close();
  }
}

export async function testLives({ client, click, value, until, deck, screenshot, findTarget, DebugPage }) {
  async function openDialog() {
    await click("#library [data-section=lives]");
    assert.ok(await client.evaluate("document.querySelector('#live-add').offsetHeight > 0 && document.querySelector('#desk-add').hidden"));
    await click("#live-add");
    await until(() => client.evaluate("document.querySelector('#live-dialog').open"), "live dialog");
  }
  await openDialog();
  await screenshot("lives.png");
  for (const invalid of ["https://twitch.tv.example.org/name", "https://kick.com/videos/1", "https://twitch.tv@kick.com/user"]) {
    await value("#live-channel", invalid);
    await click("#open-live");
    await until(() => client.evaluate("!document.querySelector('#live-error').hidden"), "reject invalid channel");
  }
  assert.equal((await deck("state")).accounts.length, 0);
  const pages = [];
  try {
    for (const twitch of [true, false]) {
      const url = twitch ? "https://www.twitch.tv/ghostdeck_test" : "https://kick.com/ghostdeck-test";
      if (!twitch) await openDialog();
      await value("#live-channel", twitch ? "@GhostDeck_Test" : url + "?ref=demo");
      await click("#open-live");
      await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "channel saved");
      const state = await deck("state");
      const account = state.accounts.at(-1);
      assert.equal(account.url, url);
      assert.ok(account.live && account.muted);
      assert.equal(state.groups.length, 1);
      assert.equal(account.groupId, state.groups[0].id);
      const target = await findTarget("Perfis", (address, page) => !pages.some(p => p.url === page.webSocketDebuggerUrl)
        && (address === url || address === "about:blank" || address.startsWith("chrome-error:")), "live profile");
      const player = new DebugPage(target.webSocketDebuggerUrl);
      await player.command("Runtime.enable");
      pages.push({ url: target.webSocketDebuggerUrl, player });
      player.socket.addEventListener("message", ({ data }) => {
        const { method, params } = JSON.parse(data);
        if (method !== "Fetch.requestPaused") return;
        void player.command("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html" }],
          body: Buffer.from(playerPage(twitch)).toString("base64")
        }).catch(error => {
          if (!error.message.includes("Invalid InterceptionId")) player.errors.push(error.message);
        });
      });
      await player.command("Fetch.enable", { patterns: [{ urlPattern: url + "*" }] });
      await player.command("Page.navigate", { url });
      const height = twitch ? 160 : 140;
      await until(() => player.evaluate(`window.chosen === "${height}p"`), "choose lowest video quality");
      await until(() => client.evaluate(`document.querySelector("#live-resolution").textContent === "${height}p"`), "actual resolution");
      assert.ok(await client.evaluate("!document.querySelector('#live-board').hidden && gamePlacement().length === 0"));
      assert.equal(await client.evaluate("document.querySelector('#live-points').textContent"), twitch ? "42,8\u00a0mil" : "2 mil");
      if (twitch) {
        assert.equal(await player.evaluate("window.claims"), 0);
        assert.equal(await client.evaluate("document.querySelector('#live-claim').checked"), false);
        assert.equal((await deck("state")).groups[0].twitchAutoClaim, false);
        await click("#live-claim");
        await until(() => player.evaluate("window.claims === 1"), "opt-in channel bonus");
        assert.equal(await player.evaluate("window[Symbol.for('GhostDeck.liveStatus')]().chestAt"), null, "a click alone is not a collection");
        await player.evaluate("document.querySelector('.claimable-bonus').remove()");
        await until(() => client.evaluate("pointHistory.get(selectedGame)?.chests === 1"), "rounded balance chest collected");
        await player.evaluate("localStorage.setItem('test-session', 'primary')");
      }
      assert.ok(await player.evaluate("!video.muted && !video.paused && video.volume > 0 && stream.getAudioTracks()[0].enabled"));
      await until(() => player.evaluate("document.hidden && !video.paused"), "running player returns to economy mode");
      const initial = await player.evaluate("video.currentTime");
      await until(() => player.evaluate(`video.currentTime > ${initial} + 0.5`), "video advances while hidden");
      await player.evaluate(`{
        const stale = document.createElement("div");
        stale.dataset.testid = "video-player";
        stale.append(document.createElement("video"));
        video.before(stale);
      }`);
      assert.ok(await player.evaluate(`window[Symbol.for("GhostDeck.liveStatus")]().playing &&
        window[Symbol.for("GhostDeck.livePreview")](location.pathname)?.startsWith("data:image/jpeg")`));
      await player.evaluate("video.pause()");
      await until(() => client.evaluate(`document.querySelector(".live-row.selected .live-state").textContent === "Vídeo pausado"`), "paused video is not reported as loading");
      await player.evaluate("video.play()");
      await until(() => client.evaluate(`document.querySelector(".live-row.selected .live-state").textContent === "Em reprodução"`), "active second video is detected");
      assert.ok(await player.evaluate("!window[Symbol.for('GhostDeck.gameFrameLimit')]"));
      await click(".desk-tab.active [data-action=gameMute]");
      await until(async () => !(await deck("state")).accounts.at(-1).muted, "unmute tab");
      await click(".desk-tab.active [data-action=gameMute]");
      await until(() => client.evaluate("gameStatus.get(selectedGame).muted"), "mute native view");
      assert.ok(await player.evaluate("!video.muted && !video.paused && video.volume > 0"));
      await player.evaluate("window.chosen = null; canvas.height = 720");
      await until(() => player.evaluate(`window.chosen === "${height}p"`), "recover lowest quality after reset");
      await until(() => player.evaluate(`video.videoHeight === ${height}`), "resolution restored");
      if (!twitch) {
        await click(".desk-tab.active [data-action=gameMute]");
        await until(() => client.evaluate("!gameStatus.get(selectedGame).muted"), "independent audio");
      }
      assert.deepEqual(player.errors, []);
      console.log("PASS", twitch ? "Twitch" : "Kick", height, "tab mute, playback and quality recovery");
    }
    await until(() => client.evaluate("[...gameStatus.values()].every(s => s.usage?.bytes > 0 && Number.isFinite(s.usage.cpu))"), "per-channel metrics");
    await until(() => client.evaluate(`[...document.querySelectorAll(".live-preview")].filter(img => img.naturalWidth > 0).length === 2`), "two video thumbnails");
    assert.ok(await client.evaluate(`(() => {
      const [a,b] = document.querySelectorAll(".live-row");
      return a.offsetTop === b.offsetTop && b.offsetLeft > a.offsetLeft &&
        document.querySelectorAll(".live-metrics").length === 2 && !document.querySelector(".account-item");
    })()`));
    await until(() => client.evaluate(`document.querySelectorAll(".live-quality")[1].textContent === "140p"`), "current resolution on card");
    assert.ok(await client.evaluate(`(() => {
      const cards = document.querySelectorAll(".live-row");
      const last = cards[cards.length - 1].getBoundingClientRect();
      const add = document.querySelector("#live-add").getBoundingClientRect();
      return Math.abs(add.width - last.width) < 1 && Math.abs(add.height - last.height) < 1 &&
        (add.left >= last.right || add.top >= last.bottom) && document.querySelector("#live-claim").checked;
    })()`));
    await pages[1].player.evaluate(`document.querySelector('[data-testid="channel-points-button"]').textContent = ""`);
    await until(() => client.evaluate(`[document.querySelector('[data-platform="Kick"] .live-points strong'), document.querySelector("#live-points")]
      .every(node => node.textContent === "0" && node.title)`), "unavailable Kick points show zero with explanation");
    await screenshot("economico.png");
    assert.ok(await client.evaluate("document.querySelector('#live-login-notices').hidden"), "missing points are not a sign-out");
    const kickPage = pages[1].player;
    await kickPage.evaluate(`{
      const button = document.querySelector('[data-testid="channel-points-button"]');
      button.innerHTML = '<span data-testid="channel-points-value">2&nbsp;mil</span><span>+100</span>';
      button.insertAdjacentHTML("afterend", '<div role="tooltip">7.777 Pontos de canal</div>');
      window.kickPoints = "2.015";
      window.rewardClicks = 0;
      button.onclick = () => window.rewardClicks++;
      button.onpointermove = () => {
        window.kickTimer = setTimeout(() => {
          button.setAttribute("aria-describedby", "kick-tip");
          document.body.insertAdjacentHTML("beforeend", '<span role="tooltip" id="kick-tip">' + window.kickPoints + ' Pontos de canal</span>');
        }, 100);
      };
      button.onpointerleave = () => {
        clearTimeout(window.kickTimer);
        document.getElementById("kick-tip")?.remove();
        button.removeAttribute("aria-describedby");
      };
    }`);
    await until(() => client.evaluate(`[document.querySelector('[data-platform="Kick"] .live-points strong'), document.querySelector("#live-points")]
      .every(node => node.textContent === "2.015" && !node.title)`), "reported Kick points replace zero", 25000);
    console.log("PASS add tile, Twitch switch and Kick balance fallback");
    const updateBalance = async (text, expected) => {
      await pages[1].player.evaluate(`document.querySelector('[data-testid="channel-points-button"]').textContent = ${JSON.stringify(text)}`);
      await until(() => client.evaluate(`document.querySelector("#points-last").textContent === "${expected}"`), "point history update");
    };
    await click('[data-platform="Kick"] .points-history');
    await until(() => client.evaluate("document.querySelector('#points-dialog').open"), "history dialog");
    assert.ok(await client.evaluate("document.querySelector('#points-chests').hidden"));
    assert.equal(await client.evaluate("document.querySelector('#points-start').textContent"), "2.015");
    assert.equal(await client.evaluate("document.querySelector('#points-gained').textContent"), "+0");
    await kickPage.evaluate('window.kickPoints = "2.025"');
    await until(() => client.evaluate("document.querySelector('#points-last').textContent === '2.025'"), "Kick refresh while the visible value remains 2 mil", 30000);
    assert.equal(await client.evaluate("document.querySelector('#points-gained').textContent"), "+10");
    assert.ok(await kickPage.evaluate('document.hidden && window.rewardClicks === 0 && !document.getElementById("kick-tip")'));
    await screenshot("kick-saldo.png");
    console.log("PASS Kick abbreviated balance, accurate background refresh, reward animation excluded and no clicks");
    await updateBalance("2.000", "2.000");
    await updateBalance("2.020", "2.020");
    assert.equal(await client.evaluate("document.querySelector('#points-gained').textContent"), "+30");
    assert.equal(await client.evaluate("document.querySelectorAll('#points-changes li').length"), 3);
    assert.equal(await client.evaluate("readPointHistory().get(selectedGame).gained"), 30);
    await screenshot("historico.png");
    await click("#points-dialog [data-action=resetPoints]");
    assert.equal(await client.evaluate("document.querySelector('#points-start').textContent"), "2.020");
    assert.equal(await client.evaluate("document.querySelector('#points-gained').textContent"), "+0");
    assert.equal(await client.evaluate("document.querySelectorAll('#points-changes li').length"), 0);
    await updateBalance("2.030", "2.030");
    await click("#points-dialog [data-action=close]");
    assert.equal(await client.evaluate("document.querySelector('[data-platform=Kick] .points-history strong').textContent"), "+10");
    assert.equal(await client.evaluate("document.querySelector('[data-platform=Twitch] .points-history strong').textContent"), "≈+0");
    await screenshot("ganhos.png");
    await click('[data-platform="Twitch"] .points-history');
    const chestCount = () => client.evaluate("document.querySelector('#points-chests strong').textContent");
    assert.equal(await chestCount(), "≈1");
    assert.equal(await client.evaluate("document.querySelector('#points-changes .chest').textContent"), "≈ Baú coletado");
    const twitchPage = pages[0].player;
    assert.deepEqual(await twitchPage.evaluate(`(() => {
      const label = document.querySelector('[data-test-selector=copo-balance-string]');
      const status = window[Symbol.for("GhostDeck.liveStatus")];
      const values = ["42", "0 Bit, 42 Points", "0", "42.840"].map(value => {
        label.title = value;
        return status().points;
      });
      label.removeAttribute("title");
      return values;
    })()`), ["42,8\u00a0mil", "42,8\u00a0mil", "42,8\u00a0mil", "42.840"]);
    assert.deepEqual(await client.evaluate(`(() => {
      const id = document.querySelector("#points-dialog").dataset.id;
      const original = pointHistory.get(id);
      try {
        pointHistory.delete(id);
        for (const points of ["48.560", "48.630", "48", "48", "48.630", "0", "48.640", "48,6 mil", "48.690"])
          recordPoints(id, {points});
        const fresh = pointHistory.get(id);
        pointHistory.set(id, { ...original, start: 48560, last: 48690, gained: 48712, gainsVersion: undefined,
          changes: Array.from({length: 5}, () => ({ at: Date.now(), delta: 10 })) });
        savePointHistory();
        const repaired = readPointHistory().get(id);
        migratePointGains(repaired);
        const spent = {start: 2015, last: 2020, gained: 30, changes: [{delta: 20}, {delta: -25}, {delta: 10}]};
        migratePointGains(spent);
        return [fresh.last, fresh.gained, fresh.changes.map(c => c.delta), repaired.gained,
          repaired.previousGained, repaired.chests, spent.gained];
      } finally {
        pointHistory.set(id, original);
        savePointHistory();
        renderPointHistory();
      }
    })()`), [48690, 130, [50, 10, 70], 130, 48712, 1, 30]);
    console.log("PASS truncated balances, transient zero, old inflated earnings, real spending and chest preservation");
    await twitchPage.evaluate(`{
      const label = document.querySelector('[data-test-selector=copo-balance-string]');
      const button = document.createElement("button");
      button.id = "points";
      label.replaceWith(button);
      button.append(label);
      label.innerHTML = '<span title="42840">42,8&nbsp;mil</span>';
      button.setAttribute("aria-label", "Saldos de Pontos e Bits");
      document.body.insertAdjacentHTML('beforeend', '<div role="tooltip">9.999 Pontos de canal</div>');
    }`);
    const lastPoints = () => client.evaluate("document.querySelector('#points-last').textContent");
    const gains = () => client.evaluate("document.querySelector('#points-gained').textContent");
    await until(async () => await lastPoints() === "42.840", "full nested title");
    assert.equal(await client.evaluate("document.querySelector('[data-platform=Twitch] .live-points strong').textContent"), "42.840");
    assert.equal(await gains(), "+0", "refining a rounded balance cannot give free points");
    await twitchPage.evaluate(`{
      const button = document.querySelector("#points");
      const label = button.firstElementChild.cloneNode(true);
      label.innerHTML = "42,8&nbsp;mil";
      button.replaceChildren(label);
      button.onmouseover = () => {
        window.tooltipTimer = setTimeout(() => {
          document.body.insertAdjacentHTML("beforeend", '<div role="tooltip" class="ReactModal__Content" id="exact"><span>0 Bit</span> ,&nbsp; <span>42.850 Example Points</span></div>');
        }, 70);
      };
      button.onmouseout = () => {clearTimeout(window.tooltipTimer); document.querySelector("#exact")?.remove()};
    }`);
    await until(async () => await lastPoints() === "42.850", "combined Twitch Bits and channel points tooltip", 25000);
    assert.equal(await gains(), "+10");
    assert.ok(await twitchPage.evaluate("!document.querySelector('#exact') && document.hidden"));
    assert.equal(await twitchPage.evaluate(`(() => {
      document.querySelector("#points").setAttribute("aria-label", "1.500 Bits, 42.850 Moedas");
      document.querySelector("#points").firstElementChild.textContent = "26";
      return window[Symbol.for('GhostDeck.liveStatus')]().points;
    })()`), "42.850", "Bits must not affect channel points");
    await twitchPage.evaluate(`document.querySelector("#points").setAttribute("aria-label", "42.855 Pontos de canal")`);
    await until(async () => await lastPoints() === "42.855", "full accessible label");
    assert.equal(await gains(), "+15");
    await screenshot("saldo-exato.png");
    console.log("PASS Twitch title, dynamic tooltip, accessible label and exact history without rounding gains");
    await click("#points-dialog [data-action=resetPoints]");
    assert.equal(await gains(), "+0");
    assert.equal(await chestCount(), "0");
    await client.evaluate("recordPoints(document.querySelector('#points-dialog').dataset.id, gameStatus.get(document.querySelector('#points-dialog').dataset.id).playback)");
    assert.equal(await chestCount(), "0", "reset prevents replay");
    await twitchPage.evaluate(`{
      const chest = document.createElement("button");
      chest.className = "claimable-bonus";
      document.body.append(chest);
      chest.click();
      chest.remove();
    }`);
    assert.equal(await twitchPage.evaluate("window[Symbol.for('GhostDeck.liveStatus')]().chestAt"), await client.evaluate("gameStatus.get(document.querySelector('#points-dialog').dataset.id).playback.chestAt"));
    await twitchPage.evaluate(`document.querySelector("#points").setAttribute("aria-label", "42.905 Pontos de canal")`);
    await until(async () => await gains() === "+50", "Twitch gains after history reset");
    await until(async () => await chestCount() === "1", "manual Twitch chest");
    assert.equal(await client.evaluate("document.querySelectorAll('#points-changes .chest').length"), 1);
    await screenshot("baus.png");
    await click("#points-dialog [data-action=close]");
    console.log("PASS automatic and manual Twitch chest history, deduplication, reset and Kick isolation");
    console.log("PASS local point history, spending, reset, storage and channel isolation");
    const loginLabels = () => client.evaluate(`[...document.querySelectorAll(".live-login-notice span")].map(el => el.textContent)`);
    await pages[0].player.evaluate(`document.body.insertAdjacentHTML('afterbegin', '<nav><button data-a-target="login-button">Log in</button></nav>')`);
    await pages[1].player.evaluate(`document.body.insertAdjacentHTML('afterbegin', '<header><button data-testid="login">Entrar</button></header>')`);
    await until(async () => (await loginLabels()).length === 2, "both platforms signed out");
    assert.deepEqual((await loginLabels()).sort(), ["Sem login na Kick", "Sem login na Twitch"]);
    assert.ok(await client.evaluate(`document.querySelector(".group-title.login-needed") && !!document.querySelector(".group-shortcut.login-needed")`));
    await screenshot("login.png");
    await click('.live-login-notice[data-account="Twitch"] button');
    await until(() => client.evaluate(`gamePlacement().length === 1 && livePlatform(accountsById.get(selectedGame)) === "Twitch"`), "warning opens the right platform");
    await pages[0].player.evaluate(`document.querySelector("nav").innerHTML = '<button data-a-target="user-menu-toggle"><span class="tw-avatar">Me</span></button>'`);
    await until(async () => (await loginLabels()).length === 1, "Twitch login clears only Twitch");
    assert.deepEqual(await loginLabels(), ["Sem login na Kick"]);
    await pages[1].player.evaluate(`document.querySelector("header").innerHTML = '<button hidden data-testid="login">Entrar</button><button data-testid="user-menu">Me</button>'`);
    await until(() => client.evaluate("document.querySelector('#live-login-notices').hidden && !document.querySelector('.login-needed')"), "Kick login clears badges");
    await click(".view-modes [data-action=ecoMode]");
    console.log("PASS independent Twitch and Kick login warnings, channel shortcut and sign-in detection");
    await click(".live-row [data-action=liveOptions]");
    await click("#live-options [data-action=edit]");
    await until(() => client.evaluate('document.querySelector("#account-dialog").open'), "edit channel from card");
    assert.ok(await client.evaluate('document.querySelector("#account-group").disabled && document.querySelector("#account-dialog-title").textContent === "Editar canal"'));
    await click("#account-dialog [data-action=close]");
    await click(".live-row [data-action=liveOptions]");
    assert.ok(await client.evaluate('document.querySelector("#live-options").matches(":popover-open")'));
    await click("#live-options [data-action=deleteAccount]");
    await until(() => client.evaluate('document.querySelector("#confirm-action-dialog").open'), "safe removal from card");
    await click("#confirm-action-dialog [data-action=close]");
    assert.equal(await pages[0].player.evaluate("window.claims"), 1);
    await click(".live-row [data-action=watchLive]");
    await until(() => client.evaluate("gamePlacement().length === 1"), "open channel for login");
    await click(".view-modes [data-action=ecoMode]");
    await until(() => client.evaluate("gamePlacement().length === 0"), "return to economy mode");
    await openDialog();
    await screenshot("canais.png");
    await value("#live-channel", "twitch.tv/GhostDeck_Test/");
    await click("#open-live");
    await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "existing channel");
    assert.equal((await deck("state")).accounts.length, 2);
    const primary = (await deck("state")).groups[0];
    for (const shared of [true, false]) {
      await openDialog();
      if (!shared) {
        await client.evaluate("document.querySelector('#live-profile').value = ''; updateLiveProfile()");
        await value("#live-profile-name", "Segunda conta");
      }
      await value("#live-channel", "ghostdeck_extra");
      await click("#open-live");
      await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "add channel to profile");
      const extra = (await deck("state")).accounts.at(-1);
      assert.equal(extra.groupId === primary.id, shared);
      assert.equal((await deck("state")).groups.find(group => group.id === extra.groupId).twitchAutoClaim, shared);
      const target = await findTarget("Perfis", (address, page) => !pages.some(p => p.url === page.webSocketDebuggerUrl)
        && (address === extra.url || address === "about:blank" || address.startsWith("chrome-error:")), "additional live");
      const player = new DebugPage(target.webSocketDebuggerUrl);
      pages.push({ url: target.webSocketDebuggerUrl, player });
      // Count only fixture navigations, even if WebView2 is still opening the channel.
      const fixtureUrl = extra.url + "?ghostdeck_fixture=1";
      await player.command("Fetch.enable", { patterns: [{ urlPattern: extra.url + "*ghostdeck_fixture=1", resourceType: "Document" }] });
      let attempts = 0;
      player.socket.addEventListener("message", ({ data }) => {
        const { method, params } = JSON.parse(data);
        if (method !== "Fetch.requestPaused") return;
        const html = ++attempts === 1 && shared
          ? '<title>Loading</title><div id="root"><div class="shell-loader"></div></div>'
          : '<title>Session</title>';
        void player.command("Fetch.fulfillRequest",
          { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }],
            body: Buffer.from(html).toString("base64") }).catch(error => player.errors.push(error.message));
      });
      await until(() => player.evaluate("location.href !== 'about:blank' && document.readyState === 'complete'").catch(() => false), "initial channel navigation");
      await player.command("Page.navigate", { url: fixtureUrl });
      if (shared) {
        await until(() => client.evaluate(`gameStatus.get("${extra.id}")?.playback?.state === "shell"`), "stalled Twitch page detected");
      }
      await until(() => player.evaluate("document.title === 'Session'"), "local channel fixture", 35000);
      assert.equal(attempts, shared ? 2 : 1);
      assert.equal(await player.evaluate("localStorage.getItem('test-session')"), shared ? "primary" : null);
      await player.evaluate(`document.body.insertAdjacentHTML('afterbegin', '<button data-a-target="login-button">Entrar</button>')`);
      await until(() => client.evaluate(`gameStatus.get("${extra.id}")?.playback?.signedIn === false`), "extra channel signed out");
      if (shared) {
        assert.deepEqual(await loginLabels(), [], "an authenticated profile overrides a stale login button");
        await pages[0].player.evaluate(`document.querySelector("nav").innerHTML = '<button data-a-target="login-button">Entrar</button>'`);
        await until(() => client.evaluate(`[...gameStatus.values()].filter(s => s.playback?.signedIn === false).length === 2`), "both Twitch tabs signed out");
        assert.deepEqual(await loginLabels(), ["Sem login na Twitch"], "one notice per profile and platform");
        await pages[0].player.evaluate(`document.querySelector("nav").innerHTML = '<button data-a-target="user-menu-toggle"><span class="tw-avatar">Me</span></button>'`);
        await until(async () => !(await loginLabels()).length, "login shared across Twitch tabs");
      }
      if (!shared) {
        assert.deepEqual(await loginLabels(), ["Sem login na Twitch"], "separate profile signed out");
        assert.equal(await client.evaluate("document.querySelectorAll('.live-row').length"), 1);
        await click(".live-row [data-action=watchLive]");
        await click(`.group-title[data-group-id="${primary.id}"]`);
        assert.deepEqual(await loginLabels(), [], "no warning in connected profile");
        assert.equal(await client.evaluate("document.querySelector('.group-title.login-needed').dataset.groupId"), extra.groupId);
        assert.ok(await client.evaluate("!document.querySelector('#live-board').hidden && document.querySelectorAll('.live-row').length === 2 && !gamePlacement().length"));
        await screenshot("perfis.png");
        await click("#library [data-section=games]");
        assert.ok(await client.evaluate("!document.querySelector('.account-group, .live-row, .desk-tab')"));
        await click("#library .library-add");
        await value("#group-name", primary.name);
        await click("#save-group");
        await until(() => client.evaluate("!document.querySelector('#group-dialog').open"), "independent group names");
        const gameGroup = (await deck("state")).groups.find(g => !g.liveProfileId);
        await click("#library [data-section=lives]");
        assert.equal(await client.evaluate("selectedGroup"), primary.id);
        await click("#library [data-action=toggleLibrary]");
        await click(`.group-shortcut[data-group-id="${extra.groupId}"]`);
        assert.equal(await client.evaluate("document.querySelector('.live-row').dataset.account"), extra.id);
        await click("#group-rail [data-section=games]");
        assert.equal(await client.evaluate("selectedGroup"), gameGroup.id);
        await click("#group-rail [data-section=lives]");
        assert.equal(await client.evaluate("selectedGroup"), extra.groupId);
        await click("#group-rail [data-action=toggleLibrary]");
        await click("#library .library-add");
        await value("#group-name", primary.name);
        await click("#save-group");
        await until(() => client.evaluate("!document.querySelector('#group-error').hidden"), "duplicate profile rejected");
        assert.equal(await client.evaluate("document.querySelector('#group-error').textContent"), "Escolha um nome diferente para o perfil.");
        await value("#group-name", "Terceira conta");
        await click("#save-group");
        await until(() => client.evaluate("!document.querySelector('#group-dialog').open"), "create standalone profile");
        const empty = (await deck("state")).groups.at(-1);
        assert.ok(empty.liveProfileId && empty.liveProfileId !== primary.liveProfileId);
        assert.equal(await client.evaluate("selectedGroup"), empty.id);
        assert.ok(await client.evaluate("document.querySelector('#live-add').offsetHeight > 0 && !document.querySelector('.live-row') && document.querySelector('.claim-option').hidden"));
        await click("#live-add");
        await until(() => client.evaluate("document.querySelector('#live-dialog').open"), "add to empty profile");
        assert.equal(await client.evaluate("document.querySelector('#live-profile').value"), empty.id);
        await click("#live-dialog [data-action=close]");
        await click(`[data-action=editGroup][data-id="${empty.id}"]`);
        assert.deepEqual(await client.evaluate(`["#group-dialog-title", "#delete-group", "#group-order legend"].map(selector => document.querySelector(selector).textContent)`),
          ["Editar perfil", "Excluir perfil", "Posição do perfil"]);
        await click('#group-order [data-direction=up]');
        await until(() => client.evaluate("document.querySelector('#group-position').textContent === '2 de 3'"), "move profile across game group");
        assert.deepEqual((await deck("state")).groups.map(g => g.id), [primary.id, empty.id, gameGroup.id, extra.groupId]);
        await click("#delete-group");
        await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "confirm profile deletion");
        assert.equal(await client.evaluate("document.querySelector('#confirm-action-title').textContent"), `Excluir o perfil ${empty.name}?`);
        await click("#perform-confirmed");
        await until(() => client.evaluate("!document.querySelector('#group-dialog').open && !document.querySelector('#confirm-action-dialog').open"), "profile removed");
        await client.evaluate(`invoke("deleteGroup", {id:"${gameGroup.id}"}).then(applySnapshot)`);
        console.log("PASS stream cards, separate libraries and remembered profiles on both rails");
      }
      await click(`.group-title[data-group-id="${extra.groupId}"]`);
      await click(`.live-row[data-account="${extra.id}"] [data-action=liveOptions]`);
      await click("#live-options [data-action=deleteAccount]");
      await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "remove channel");
      await click("#perform-confirmed");
      await until(() => client.evaluate("!document.querySelector('#confirm-action-dialog').open"), "channel removed");
      assert.ok(await client.evaluate("!document.querySelector('.login-needed') && document.querySelector('#live-login-notices').hidden"));
      assert.equal(await client.evaluate("document.querySelector('#toasts').textContent"), "Live removida.");
      if (!shared) await client.evaluate(`invoke("deleteGroup", {id:"${extra.groupId}"}).then(applySnapshot)`);
      assert.equal(await pages[0].player.evaluate("localStorage.getItem('test-session')"), "primary");
    }
    console.log("PASS shared storage, isolated profiles, safe removal, channel balances and opt-in bonus");
    assert.ok(await pages[1].player.evaluate("!video.paused && !video.muted"));
    assert.deepEqual(client.errors, []);
  } finally {
    for (const { player } of pages) player.socket.close();
  }
}
