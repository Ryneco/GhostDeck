import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const output = resolve(process.env.IDLEDECK_TEST_OUTPUT ?? ".build-tools");
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(join(output, "smoke-"));
const release = resolve(process.argv[2] ?? "dist/GhostDeck.exe");
let executable;
let data;
let legacy = join(scratch, "empty-legacy");

async function useExecutable(folder) {
  const location = join(scratch, folder);
  await mkdir(location);
  executable = join(location, "GhostDeck.exe");
  await copyFile(release, executable);
  data = join(location, "Dados");
}

await useExecutable("first");
const visits = [];
let siteUnavailable = false;
const game = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const name = url.searchParams.get("account");
  if (url.pathname === "/unfinished-sign-in") {
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end('<title>Login de teste</title><label>Senha <input type="password" autofocus></label>');
    return;
  }
  if (siteUnavailable && (request.method === "HEAD" || name === "alpha")) {
    response.writeHead(503, { "Cache-Control": "no-store" }).end("Temporary outage");
    return;
  }
  if (!name) { response.writeHead(204).end(); return; }
  visits.push({ name, cookie: request.headers.cookie ?? "" });
  response.writeHead(200, {
    "Content-Type": "text/html",
    "Cache-Control": "no-store",
    "Set-Cookie": `idle_session=${name}; Max-Age=3600; Path=/; SameSite=Lax; HttpOnly`
  });
  const color = name === "alpha" ? "#592b40" : "#263e63";
  const signIn = name === "delete-test" ? '<a id="test-sign-in" target="_blank" href="/unfinished-sign-in">Abrir login de teste</a>' : "";
  response.end(`<title>GhostDeck Test – ${name}</title><style>body{background:${color};color:white;font:2em system-ui;padding:1em}a{color:white}</style><h1>Conta ${name}</h1><p>Jogo local de teste</p>${signIn}`);
});
game.listen(0, "127.0.0.1");
await once(game, "listening");
const base = `http://127.0.0.1:${game.address().port}/`;

let app;
let client;

async function until(check, label, timeout = 15000) {
  const finish = Date.now() + timeout;
  while (Date.now() < finish) {
    const result = await check();
    if (result) return result;
    await sleep(150);
  }
  throw new Error(`Timed out: ${label}`);
}

class DebugPage {
  #id = 0;
  #calls = new Map();

  constructor(url) {
    this.socket = new WebSocket(url);
    this.opened = once(this.socket, "open");
    this.errors = [];
    this.socket.addEventListener("close", () => {
      for (const call of this.#calls.values()) {
        clearTimeout(call.timer);
        call.reject(new Error("Debug target closed"));
      }
      this.#calls.clear();
    });
    this.socket.addEventListener("message", ({ data: raw }) => {
      const data = JSON.parse(raw);
      const call = this.#calls.get(data.id);
      if (call) {
        this.#calls.delete(data.id);
        clearTimeout(call.timer);
        if (data.error) call.reject(new Error(data.error.message));
        else call.resolve(data.result);
      }
      if (data.method === "Runtime.exceptionThrown") this.errors.push(data.params.exceptionDetails);
    });
  }

  async command(method, params = {}) {
    await this.opened;
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#calls.delete(id);
        reject(new Error(`Debug command timed out: ${method}`));
      }, 35000);
      this.#calls.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
}

async function findTarget(directory, matches, label, timeout = 30000) {
  const portFile = join(data, directory, "EBWebView", "DevToolsActivePort");
  let observed = [];
  return until(async () => {
    if (app.exitCode !== null) throw new Error(`App exited with ${app.exitCode}`);
    try {
      const debugPort = (await readFile(portFile, "utf8")).split(/\r?\n/)[0];
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1500) });
      observed = (await response.json()).map(({ url, webSocketDebuggerUrl }) => ({ url, webSocketDebuggerUrl }));
      return observed.find((item) => matches(item.url, item));
    } catch { return false; }
  }, label, timeout).catch(async (error) => {
    const startup = await readFile(join(data, "erro-painel.txt"), "utf8").catch(() => "No startup error logged.");
    throw new Error(`${error.message}. Observed targets: ${observed.map((item) => item.url).join(", ")}. ${startup}`);
  });
}

async function start() {
  const argumentsForView = [process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, "--remote-debugging-port=0"].filter(Boolean).join(" ");
  const env = { ...process.env, IDLEDECK_LEGACY_DATA_DIR: legacy, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: argumentsForView };
  delete env.IDLEDECK_DATA_DIR;
  app = spawn(executable, [], {
    env,
    cwd: scratch,
    windowsHide: false,
    stdio: "ignore"
  });
  const target = await findTarget("Painel", (url) => url === "https://idledeck.local/index.html", "packaged WebView2 dashboard");
  client = new DebugPage(target.webSocketDebuggerUrl);
  await client.command("Runtime.enable");
  await until(() => client.evaluate("typeof ready !== 'undefined' && ready"), "dashboard received saved state");
}

function closeProcess(pid) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).CloseMainWindow()`], { windowsHide: true, timeout: 5000 }).toString().trim();
}

async function stop() {
  if (!app || app.exitCode !== null) { client?.socket.close(); return; }
  const exited = once(app, "exit");
  if (closeProcess(app.pid) === "True") {
    try {
      if (client?.socket.readyState === WebSocket.OPEN) {
        await until(async () => app.exitCode !== null || await client.evaluate("document.querySelector('#confirm-action-dialog').open"), "app close prompt", 4200);
        if (app.exitCode === null) await client.evaluate("void setTimeout(() => document.querySelector('#perform-confirmed').click(), 40)");
      }
    } catch { /* A window with no open game can close before CDP answers. */ }
    await Promise.race([exited, sleep(6000)]);
  }
  client?.socket.close();
  if (app.exitCode === null) {
    app.kill();
    await exited;
  }
}

async function click(selector) {
  const toggle = await client.evaluate(`(() => {
    const control = document.querySelector(${JSON.stringify(selector)});
    const action = control.dataset.action;
    const panelButton = ["toggleLibrary", "toggleToolbar", "toggleDetails"].includes(action)
      ? document.querySelector('.top-tools [data-action=' + action + ']')
      : null;
    const pressed = panelButton?.getAttribute("aria-pressed");
    control.click();
    return panelButton ? { action, pressed } : null;
  })()`);
  if (toggle) {
    await until(() => client.evaluate(`document.querySelector('.top-tools [data-action=${toggle.action}]').getAttribute('aria-pressed') !== ${JSON.stringify(toggle.pressed)}`), "panel toggle is applied");
  }
}

async function clickAt(x, y) {
  await client.command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await client.command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

async function dragTab(from, to, after) {
  const points = await client.evaluate(`(async () => {
    const rail = document.querySelector('#desk-tabs');
    const animations = [...rail.children].flatMap(tab => tab.getAnimations().filter(animation => animation.id === 'tab-move'));
    await Promise.allSettled(animations.map(animation => animation.finished));
    const origin = document.querySelector('.desk-tab[data-account="${from}"] .desk-tab-select');
    origin.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const source = origin.getBoundingClientRect();
    const target = document.querySelector('.desk-tab[data-account="${to}"]').getBoundingClientRect();
    const visible = rail.getBoundingClientRect();
    const x = (Math.max(source.left, visible.left) + Math.min(source.right, visible.right)) / 2;
    const destination = ${after} ? Math.min(target.right, visible.right) - 3 : Math.max(target.left, visible.left) + 3;
    return { x, y: source.top + source.height / 2, destination };
  })()`);
  await client.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: points.x, y: points.y });
  await client.command("Input.dispatchMouseEvent", { type: "mousePressed", x: points.x, y: points.y, button: "left", buttons: 1, clickCount: 1 });
  for (const fraction of [0.15, 0.45, 0.75, 1]) {
    await client.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: points.x + (points.destination - points.x) * fraction, y: points.y, button: "left", buttons: 1 });
    await sleep(30);
  }
  await sleep(230);
  await client.command("Input.dispatchMouseEvent", { type: "mouseReleased", x: points.destination, y: points.y, button: "left", buttons: 0, clickCount: 1 });
}

async function value(selector, text) {
  await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).value = ${JSON.stringify(text)}`);
}

async function screenshot(name) {
  const capture = await client.command("Page.captureScreenshot", { format: "png" });
  await writeFile(join(output, name), Buffer.from(capture.data, "base64"));
}

function deck(method, payload = {}) {
  return client.evaluate(`invoke(${JSON.stringify(method)}, ${JSON.stringify(payload)})`);
}

async function selectLanguage(locale) {
  await click("[data-action=language]");
  await until(() => client.evaluate("document.querySelector('#language-dialog').open"), "language dialog opened");
  await click(`#language-dialog [data-language="${locale}"]`);
  await until(() => client.evaluate(`document.documentElement.lang === ${JSON.stringify(locale)} && !document.querySelector('#language-dialog').open`), `language ${locale} applied`);
}

async function addGroup(name) {
  await click(".library-add");
  await value("#group-name", name);
  await click("#save-group");
  await until(() => client.evaluate("!document.querySelector('#group-dialog').open"), `create group ${name}`);
  return (await deck("state")).groups.find((group) => group.name === name);
}

async function add(name, url, groupId) {
  if (groupId) {
    await click(`.group-add[data-group-id="${groupId}"]`);
    assert.equal(await client.evaluate("document.querySelector('#account-group').value"), groupId);
  } else await click("#desk-add");
  await value("#account-name", name);
  await value("#account-url", url);
  await click("#save-account");
  await until(() => client.evaluate(`!document.querySelector('#account-dialog').open && document.querySelector('.desk-tab.active .desk-tab-name')?.textContent === ${JSON.stringify(name)}`), `save and open ${name}`, 25000);
}

async function dragItem(from, to) {
  const [a,b] = await client.evaluate(`[${JSON.stringify(from)},${JSON.stringify(to)}].map(s=>{
    const r=document.querySelector(s).getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2};
  })`);
  await client.command("Input.dispatchMouseEvent",{type:"mousePressed",...a,button:"left",buttons:1,clickCount:1});
  for(const k of [.2,.5,.8,1]){
    await client.command("Input.dispatchMouseEvent",{type:"mouseMoved",x:a.x+(b.x-a.x)*k,y:a.y+(b.y-a.y)*k,button:"left",buttons:1});
    await sleep(50);
  }
  await client.command("Input.dispatchMouseEvent",{type:"mouseReleased",...b,button:"left",buttons:0,clickCount:1});
}

async function testLibrary() {
  process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
  const {randomUUID, generateKeyPairSync, createHash} = await import("node:crypto");
  const groups = ["Floresta","Treino","Arena","Principal","Secundário"].map((name,i) => ({
    id:randomUUID(),name,liveProfileId:i>=3 ? randomUUID():null
  }));
  const accounts = ["Rynex","Luna","Rynex","alpha","beta","delta"].map((name,i) => ({
    id:randomUUID(),name,color:"violet",groupId:groups[i===4?3:i===5?4:i].id,
    url:i>=3 ? "https://www.twitch.tv/"+name : base+"?account="+i,live:i>=3
  }));
  const key=generateKeyPairSync("rsa",{modulusLength:2048}).publicKey.export({type:"spki",format:"der"});
  const id=createHash("sha256").update(key).digest("hex").slice(0,32).replace(/./g,x=>"abcdefghijklmnop"[parseInt(x,16)]);
  const directory=id+"-0000000000000000";
  await mkdir(join(data,"Extensoes",directory),{recursive:true});
  await writeFile(join(data,"Extensoes",directory,"manifest.json"),JSON.stringify({
    manifest_version:3,name:"Marcadores de jogo",version:"1.0.0",key:key.toString("base64")
  }));
  const extensions = [0,1].map(i=>({accountId:accounts[i].id,enabled:i===0,package:{id,directory,version:"1.0.0"}}));
  await writeFile(join(data,"contas.json"),JSON.stringify({accounts,groups,extensions}));
  await start();
  await click("#detail-extensions");
  await until(()=>client.evaluate("!!document.querySelector('[data-action=reuseExtension]')"),"local extension loaded",30000);
  await screenshot("extensions.png");
  await click("[data-action=reuseExtension]");
  await until(()=>client.evaluate("document.querySelector('#reuse-dialog').open"),"reuse picker");
  assert.equal(await client.evaluate("document.querySelectorAll('#reuse-target [name=target]').length"),4);
  for(const i of [1,2]) await click(`#reuse-target [value="${accounts[i].id}"]`);
  await sleep(250);
  await screenshot("targets.png");
  await click("#reuse-submit");
  await until(()=>client.evaluate("!document.querySelector('#reuse-dialog').open"),"reused local extension",25000);
  for(const i of [0,1,2,3])assert.equal((await deck("extensions",{id:accounts[i].id})).installed.some(item=>item.id===id && item.isEnabled),i!==3);
  await click("#extensions-dialog [data-action=close]");
  log("local extension enabled in disabled and new accounts without link, unselected account untouched");
  await sleep(350);
  const title=i=>`.group-title[data-group-id="${groups[i].id}"]`;
  const rail=i=>`.group-shortcut[data-group-id="${groups[i].id}"]`;
  const order=async expected=>until(async()=> (await deck("state")).groups.map(g=>g.name).join()===expected.map(i=>groups[i].name).join(),"group order "+expected);
  await dragItem(title(0),title(2));
  await order([1,2,0,3,4]);
  await click("#library [data-action=toggleLibrary]");
  await sleep(350);
  await dragItem(rail(0),rail(1));
  await order([0,1,2,3,4]);
  await click("#group-rail [data-section=lives]");
  await dragItem(rail(4),rail(3));
  await order([0,1,2,4,3]);
  await click(rail(3));
  await until(()=>client.evaluate("document.querySelectorAll('.live-row').length===2"),"live cards");
  await dragItem(".live-row:first-child .live-cover",".live-row:last-child .live-cover");
  assert.equal(await client.evaluate("document.querySelector('.live-row').dataset.account"),accounts[4].id);
  await click("#group-rail [data-action=toggleLibrary]");
  await sleep(350);
  await dragItem(title(4),title(3));
  await order([0,1,2,3,4]);
  await screenshot("lives.png");
  await stop();
  await start();
  await order([0,1,2,3,4]);
  await until(()=>client.evaluate(`document.querySelector('.live-row')?.dataset.account === "${accounts[4].id}"`),"saved card order");
  log("reordered groups and profiles on both rails and live cards with mouse, saved order after restart");
}

const log = (message) => console.log(`PASS ${message}`);
try {
  if (process.argv.includes("--console")) {
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
    await start();
    const visible = () => client.evaluate("!document.querySelector('#game-console').hidden");
    assert.match(await client.evaluate("document.querySelector('#app-version').textContent"), /^\d+\.\d+$/);
    assert.equal(await visible(), false);
    await add("Alpha", base + "?account=alpha");
    await until(visible, "debug button on game");
    const alpha = (await deck("state")).accounts[0];
    const target = await findTarget("Perfis", url => url.includes("?account=alpha"), "Alpha");
    const gamePage = new DebugPage(target.webSocketDebuggerUrl);
    const tools = async page => (await page.command("Target.getTargets")).targetInfos.filter(t => t.url.startsWith("devtools://"));
    const inspecting = async address => (await tools(gamePage)).some(t => t.title.includes(address));
    await until(() => client.evaluate("gamePlacement().length === 1 && !placingGames"), "game on screen");
    assert.ok(await client.evaluate(`(() => {
      const frame = document.querySelector(".desk-actions-clip");
      const bar = document.querySelector("#desk-actions");
      frame.style.width = "310px";
      const fits = bar.scrollWidth <= bar.clientWidth && document.querySelector("#game-console").offsetWidth > 0;
      frame.style.width = "";
      return fits;
    })()`), "console fits narrow toolbar");
    await click("#game-console");
    await until(() => inspecting("?account=alpha"), "game developer tools");
    assert.equal((await tools(client)).length, 0);
    await click("#library [data-section=lives]");
    await until(async () => !await visible(), "no console on the live board");
    await until(() => client.evaluate("!placingGames && gamePlacement().length === 0"), "empty stage");
    assert.equal(await deck("openDevTools", {id: alpha.id}), false);
    log("short version, visible game toolbar and hidden tab guard");
    const { playerPage } = await import("./live-streams.mjs");
    const url = "https://kick.com/ghostdeck_debug";
    await click("#live-add");
    await value("#live-channel", url);
    await click("#open-live");
    await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "channel added");
    const live = (await deck("state")).accounts.at(-1);
    const stream = await findTarget("Perfis", (url, page) => !url.startsWith("devtools:") &&
      page.webSocketDebuggerUrl !== target.webSocketDebuggerUrl, "live");
    const channel = new DebugPage(stream.webSocketDebuggerUrl);
    await until(() => channel.evaluate("location.href !== 'about:blank' && document.readyState === 'complete'").catch(() => false), "initial channel request");
    channel.socket.addEventListener("message", ({ data }) => {
      const { method, params } = JSON.parse(data);
      if (method === "Fetch.requestPaused") void channel.command("Fetch.fulfillRequest", {
        requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }],
        body: Buffer.from(playerPage(false)).toString("base64")
      });
    });
    await channel.command("Fetch.enable", { patterns: [{ urlPattern: url + "*", resourceType: "Document" }] });
    await channel.command("Page.navigate", { url: url + "?test=debug" });
    await until(() => channel.evaluate("window.chosen && !video.paused && document.hidden").catch(() => false), "hidden stream", 25000);
    assert.equal(await visible(), false);
    assert.equal(await deck("openDevTools", { id: live.id }), false);
    await click(".live-row [data-action=watchLive]");
    await until(() => channel.evaluate("!document.hidden"), "live displayed");
    await until(visible, "console button on displayed live");
    await click("#game-console");
    await until(() => inspecting("kick.com/ghostdeck_debug"), "live developer tools");
    assert.equal((await tools(client)).length, 0);
    log("live console restricted to displayed channel, no dashboard tools");
    channel.socket.close();
    gamePage.socket.close();
  } else if (process.argv.includes("--library")) {
    await testLibrary();
  } else if (process.argv.includes("--banner")) {
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP narutoidleonline.com ~NOTFOUND"';
    await start();
    await client.evaluate(`(async () => {
      const art = new Image();
      art.src = "naruto-idle.jpg";
      await art.decode();
    })()`);
    const group = await addGroup("Meus jogos");
    await add("Teste", base + "?account=banner", group.id);
    const target = await findTarget("Perfis", url => url === base + "?account=banner", "test game");
    const gamePage = new DebugPage(target.webSocketDebuggerUrl);
    const png = await readFile(new URL("../packaging/GhostDeckSymbol.png", import.meta.url), "base64");
    await gamePage.evaluate(`document.head.insertAdjacentHTML("beforeend", '<link rel="icon" href="data:image/png;base64,${png}">')`);
    await until(() => client.evaluate(`(() => {
      const icons = [...document.querySelectorAll(".group-title .site-favicon, .group-shortcut .site-favicon")];
      return icons.length === 2 && icons.every(icon => !icon.hidden && icon.naturalWidth && icon.src === icons[0].src);
    })()`), "same game icon on both rails");
    gamePage.socket.close();
    for (const name of ["Teste 2", "Teste 3", "Teste 4"]) {
      await add(name, base + "?account=" + encodeURIComponent(name), group.id);
    }
    await until(() => client.evaluate("openGames.size === 4"), "all four group accounts open", 25000);
    const checkGroupHeader = async () => {
      assert.ok(await client.evaluate(`(() => {
        const title = document.querySelector(".group-title");
        const count = title.querySelector(".account-group-count");
        const icon = title.querySelector(".account-group-mark");
        const name = title.querySelector(".account-group-name").getBoundingClientRect();
        const badge = count.getBoundingClientRect();
        return count.textContent === "4" && badge.left >= name.right && badge.left - name.right < 10 &&
          badge.right <= title.getBoundingClientRect().right && getComputedStyle(icon).backgroundColor === "rgba(0, 0, 0, 0)";
      })()`));
    };
    await checkGroupHeader();
    const listHeight = () => client.evaluate("document.querySelector('#account-list').clientHeight");
    await until(() => client.evaluate("document.querySelector('#naruto-banner').offsetHeight > 0"), "banner visible");
    await screenshot("banner.png");
    await click("#library [data-action=toggleLibrary]");
    await until(() => client.evaluate("document.querySelector('.naruto-mini').offsetHeight > 0"), "compact banner");
    await sleep(250);
    await screenshot("compact.png");
    await click(".naruto-mini .naruto-play");
    const gameUrl = "https://narutoidleonline.com/?ref=rynex";
    await until(() => client.evaluate(`accountsById.get(selectedGame)?.url === "${gameUrl}" && openGames.has(selectedGame)`), "open internal game with referral", 25000);
    const state = await deck("state");
    const naruto = state.accounts.find(account => account.url === gameUrl);
    assert.equal(state.groups.find(g => g.id === naruto.groupId).name, "Naruto IDLE");
    assert.equal(state.groups.length, 2);
    assert.equal(state.accounts.length, 5);
    await click("#group-rail [data-action=toggleLibrary]");
    await click("#library [data-section=lives]");
    await click("#naruto-banner .naruto-play");
    await until(() => client.evaluate(`layout.section === "games" && selectedGame === "${naruto.id}" && !document.querySelector(".naruto-play").disabled`), "reuse from live section");
    assert.equal((await deck("state")).accounts.length, 5);
    assert.equal((await deck("state")).groups.length, 2);
    for (const [locale, label] of [["en-US", "Play now"], ["es-ES", "Jugar ahora"], ["pt-BR", "Jogar agora"]]) {
      await selectLanguage(locale);
      assert.equal(await client.evaluate("document.querySelector('.naruto-cta').textContent.trim()"), label);
    }
    await client.evaluate("applyTheme('light')");
    await client.command("Emulation.setDeviceMetricsOverride", {width: 740, height: 640, deviceScaleFactor: 1, mobile: false});
    await click(".group-title");
    await client.evaluate("document.querySelector('#account-list').scrollTop = 0");
    await sleep(250);
    await checkGroupHeader();
    await screenshot("banner-light.png");
    assert.ok(await listHeight() > 0);
    await client.command("Emulation.clearDeviceMetricsOverride");
    await sleep(250);
    const before = await listHeight();
    await click("#library [data-action=toggleLibrary]");
    await click(".naruto-mini .naruto-close");
    await click("#group-rail [data-action=toggleLibrary]");
    assert.ok(await listHeight() > before);
    assert.ok(await client.evaluate(`[...document.querySelectorAll(".naruto-banner")].every(b => b.hidden)`));
    await stop();
    await start();
    assert.ok(await client.evaluate(`[...document.querySelectorAll(".naruto-banner")].every(b => b.hidden)`));
    assert.equal((await deck("state")).accounts.filter(a => a.url === gameUrl).length, 1);
    log("shared group icons, both banners, game group creation, referral URL, reuse, translations and persistent dismissal");
  } else if (process.argv.includes("--support")) {
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
    await start();
    // Keep external browser launches out of the test while exercising the modal.
    await client.evaluate(`window.supportClicks = 0;
      const originalInvoke = invoke;
      invoke = (method, payload) => method === 'openSupport'
        ? Promise.resolve(++window.supportClicks) : originalInvoke(method, payload);`);
    const support = "[data-action=support]";
    const closeSupport = "#support-dialog [data-action=close]";
    assert.equal(await client.evaluate("document.querySelector('#library [data-action=support] .rail-link-label').textContent"), "Apoiar");
    assert.equal(await client.evaluate("document.querySelector('#group-rail [data-action=support]').getAttribute('aria-label')"), "Apoiar");
    assert.equal(await client.evaluate("document.querySelector('#support-heading').lastChild.textContent"), "Apoiar");
    await click("#library " + support);
    await until(() => client.evaluate("document.querySelector('#support-dialog').open"), "support modal opens");
    assert.equal(await client.evaluate("window.supportClicks"), 0);
    assert.match(await client.evaluate("document.querySelector('#support-message').textContent"), /gratuito.*voluntária/s);
    await sleep(250);
    await screenshot("apoio.png");
    await click(closeSupport);
    await click("#library [data-action=toggleLibrary]");
    await click("#group-rail " + support);
    await click("#support-dialog [data-action=openSupport]");
    await until(() => client.evaluate("window.supportClicks === 1 && !document.querySelector('#support-dialog').open"), "explicit LivePix action");
    await click("#group-rail [data-action=toggleLibrary]");
    for (const locale of ["en-US", "es-ES", "pt-BR"]) {
      await selectLanguage(locale);
      assert.equal(await client.evaluate("document.querySelectorAll('[data-action=support]:not([hidden])').length"), locale === "pt-BR" ? 2 : 0);
    }
    log("optional support in Brazilian Portuguese on both rails");

    const first = (await deck("addLive", { profileName: "Principal", channel: "alpha", platform: "twitch" })).groups[0].id;
    const second = (await deck("addLive", { profileName: "Outro", channel: "beta", platform: "twitch" })).groups[1].id;
    const archived = await deck("addLive", { profile: second, channel: "archived", platform: "twitch" });
    await deck("archiveAccount", { id: archived.createdId });
    await deck("addLive", { profile: first, channel: "beta", platform: "twitch" });
    await deck("addLive", { profile: first, channel: "alpha", platform: "kick" });
    await client.evaluate("invoke('state').then(applySnapshot)");
    await click("#library [data-section=lives]");
    await click("#live-add");
    const input = async (selector, text, type = "input") => {
      await value(selector, text);
      await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new Event("${type}", {bubbles:true}))`);
    };
    const notice = () => client.evaluate("document.querySelector('#live-recommendation').textContent");
    await input("#live-channel", "gamma");
    assert.match(await notice(), /2 lives na Twitch/);
    await click(".live-services input[value=kick]");
    assert.equal(await notice(), "");
    await input("#live-channel", "https://m.twitch.tv/ALPHA/?ref=demo");
    assert.equal(await notice(), "");
    await input("#live-channel", "@gamma");
    await input("#live-profile", second, "change");
    assert.equal(await notice(), "");
    await input("#live-profile", "", "change");
    assert.equal(await notice(), "");
    await input("#live-profile", first, "change");
    assert.match(await notice(), /2 lives na Twitch/);
    await sleep(250);
    await screenshot("aviso-lives.png");
    await click("#open-live");
    await until(() => client.evaluate("!document.querySelector('#live-dialog').open && !document.querySelector('#open-live').disabled"), "third channel accepted", 30000);
    await deck("addLive", { profile: first, channel: "beta", platform: "kick" });
    await client.evaluate("invoke('state').then(applySnapshot)");
    await click("#live-add");
    await input("#live-channel", "delta");
    assert.match(await notice(), /3 lives na Twitch/);
    await input("#live-channel", "https://kick.com/gamma");
    assert.match(await notice(), /2 lives na Kick/);
    await input("#live-channel", "kick.com/beta");
    assert.equal(await notice(), "");
    assert.deepEqual(client.errors, []);
    log("per-profile and per-platform guidance, archived and repeated channels, third channel allowed");
  } else if (process.argv.includes("--store-window")) {
    await start();
    const pageUrl = base + "?account=store";
    await add("Loja", pageUrl);
    const target = await findTarget("Perfis", url => url === pageUrl, "game with store link");
    const source = new DebugPage(target.webSocketDebuggerUrl);
    const press = async (page, selector) => {
      const point = await page.evaluate(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        button.scrollIntoView({ block: "center" });
        const rect = button.getBoundingClientRect();
        return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
      })()`);
      for (const type of ["mousePressed", "mouseReleased"])
        await page.command("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    };
    const url = "https://chromewebstore.google.com/detail/hunt-analyser-idle-games/kkcpbkmamhdfphlnhkpjdhlakkaocknl";
    try {
      await source.evaluate(`document.body.innerHTML = '<a id="invalid" href="https://idledeck.local/install-extension" target="_blank">Teste</a>'`);
      await press(source, "#invalid");
      await sleep(300);
      assert.ok(await client.evaluate("!document.querySelector('#extensions-dialog').open"), "ordinary pages cannot request installation");
      await source.evaluate(`document.body.innerHTML = '<a id="store" href="${url}" target="_blank">Loja</a>'`);
      await press(source, "#store");
      const popup = await findTarget("Perfis", address => address.startsWith(url), "Chrome Web Store popup");
      const storePage = new DebugPage(popup.webSocketDebuggerUrl);
      try {
        const selector = 'button[jsname="wQO0od"]:not(:disabled)';
        await until(() => storePage.evaluate(`!!document.querySelector('${selector}')`), "store install button", 30000);
        await add("Outra conta", base + "?account=other");
        await press(storePage, selector);
        await until(() => client.evaluate("document.querySelector('#extensions-dialog').open"), "store opens GhostDeck installer");
      } finally { storePage.socket.close(); }
      const [original] = (await deck("state")).accounts;
      assert.equal(await client.evaluate("document.querySelector('#store-link').value"), url);
      assert.deepEqual(await client.evaluate("new FormData(document.querySelector('#install-form')).getAll('target')"), [original.id]);
      assert.equal((await deck("extensions", { id: original.id })).installed.length, 0);
      await sleep(250);
      await screenshot("store-window.png");
      await click("#install-submit");
      await until(() => client.evaluate("!document.querySelector('#install-submit').disabled"), "store install confirmed", 65000);
      assert.match(await client.evaluate("document.querySelector('#install-result').textContent"), /instalada em 1 conta/u);
      assert.ok((await deck("extensions", { id: original.id })).installed.some(item => item.id === url.split("/").at(-1)));
      log("real Chrome store popup forwards to original account and waits for confirmation");
    } finally { source.socket.close(); }
  } else if (process.argv.includes("--extension-targets")) {
    await start();
    await add("Avulsa", `${base}?account=solo`);
    const a = await addGroup("Exploração");
    await add("Rynex", `${base}?account=alpha`, a.id);
    await add("Dwight", `${base}?account=beta`, a.id);
    const b = await addGroup("Farm");
    await add("Rynex", `${base}?account=gamma`, b.id);
    const [solo, alpha, beta, gamma] = (await deck("state")).accounts;
    await click("#detail-extensions");
    await until(() => client.evaluate("document.querySelector('#extensions-dialog').open"), "open installer");
    const selected = () => client.evaluate("new FormData(document.querySelector('#install-form')).getAll('target')");
    const all = '#install-target input[value="all"]';
    const check = account => click(`#install-target input[value="${account.id}"]`);
    assert.deepEqual(await selected(), [gamma.id]);
    assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.install-group-label')].map(n => n.textContent)"),
      ["Exploração", "Farm", "Sem grupo"]);
    await click(all);
    assert.deepEqual(await selected(), [alpha.id, beta.id, gamma.id, solo.id]);
    await click(all);
    assert.deepEqual(await selected(), []);
    assert.ok(await client.evaluate("document.querySelector('#install-submit').disabled"));
    await click(".install-group-label input");
    assert.deepEqual(await selected(), [alpha.id, beta.id]);
    await check(beta);
    await check(gamma);
    assert.ok(await client.evaluate("document.querySelector('.install-group-label input').indeterminate && document.querySelector('.install-all input').indeterminate"));
    await client.evaluate("invoke('state').then(applySnapshot)");
    assert.deepEqual(await selected(), [alpha.id, gamma.id]);
    await screenshot("extension-targets.png");
    await client.evaluate("applyTheme('light')");
    await sleep(300);
    await screenshot("extension-targets-light.png");
    await client.evaluate("applyTheme('dark')");
    log("group and global selection, repeated names, empty selection and state refresh");
    const url = "https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh";
    await assert.rejects(deck("install", { url, targets: [] }), /Selecione pelo menos uma conta/);
    await value("#store-link", url);
    await click("#install-submit");
    await until(() => client.evaluate("!document.querySelector('#install-submit').disabled"), "multi-account install", 65000);
    assert.match(await client.evaluate("document.querySelector('#install-result').textContent"), /instalada em 2 contas/u);
    const installed = async () => JSON.parse(await readFile(join(data, "contas.json"), "utf8")).extensions.map(item => item.accountId);
    assert.deepEqual(await installed(), [alpha.id, gamma.id]);
    assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.extension-group-name')].map(n => n.textContent)"), ["Exploração", "Farm"]);
    await screenshot("extensions-by-group.png");
    await click(all);
    await value("#store-link", url);
    await click("#install-submit");
    await until(() => client.evaluate("!document.querySelector('#install-submit').disabled"), "all accounts install", 65000);
    assert.deepEqual((await installed()).sort(), [solo.id, alpha.id, beta.id, gamma.id].sort());
    log("extension installed only in selected accounts, then in all remaining accounts");
  } else if (process.argv.includes("--counts")) {
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
    const checkCounts = (text) => until(() => client.evaluate(`document.querySelector("#session-count").textContent === ${JSON.stringify(text)}`), text);
    await start();
    await checkCounts("0 jogos abertos · 0 lives abertas");
    await add("Artemis", `${base}?account=alpha`);
    await checkCounts("1 jogo aberto · 0 lives abertas");
    await click("#library [data-section=lives]");
    const checkLiveModes = async (empty) => {
      const modes = await client.evaluate(`[...document.querySelectorAll(".view-modes .mode-button")].map(button => [
        button.dataset.action, button.disabled, getComputedStyle(button).cursor, getComputedStyle(button.querySelector(".icon")).cursor
      ])`);
      const cursor = empty ? "default" : "pointer";
      assert.deepEqual(modes, [
        ["ecoMode", false, "pointer", "pointer"],
        ["singleMode", empty, cursor, cursor],
        ["gridMode", empty, cursor, cursor]
      ]);
    };
    await checkLiveModes(true);
    for (const channel of ["ghostdeck_test", "kick.com/ghostdeck-test"]) {
      await click("#live-add");
      await value("#live-channel", channel);
      await click("#open-live");
      await until(() => client.evaluate("!document.querySelector('#live-dialog').open"), "channel saved");
      await checkCounts(channel.includes("/") ? "1 jogo aberto · 2 lives abertas" : "1 jogo aberto · 1 live aberta");
      await checkLiveModes(false);
    }
    const populatedProfile = await client.evaluate("selectedGroup");
    await addGroup("Perfil vazio");
    await checkLiveModes(true);
    await click(`.group-title[data-group-id="${populatedProfile}"]`);
    await checkLiveModes(false);
    log("view mode buttons and icons use the correct cursor in empty and populated profiles");
    await click("#library [data-section=games]");
    await checkCounts("1 jogo aberto · 2 lives abertas");
    await click("#detail-extensions");
    await until(() => client.evaluate("document.querySelector('#extensions-dialog').open"), "mixed installation targets");
    assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.install-chip')].map(n => n.textContent)"), ["Artemis", "Lives"]);
    await click("#install-target input[value=all]");
    assert.equal(await client.evaluate("new FormData(document.querySelector('#install-form')).getAll('target').length"), 2);
    await click("#extensions-dialog [data-action=close]");
    log("channels with a shared login have a single extension target");
    await add("Orion", `${base}?account=beta`);
    await checkCounts("2 jogos abertos · 2 lives abertas");
    await click(".desk-tab.active [data-action=deleteAccount]");
    await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "delete test game");
    await click("#perform-confirmed");
    await checkCounts("1 jogo aberto · 2 lives abertas");
    await stop();
    await start();
    await checkCounts("1 jogo aberto · 2 lives abertas");
    await selectLanguage("en-US");
    await checkCounts("1 open game · 2 open streams");
    await selectLanguage("es-ES");
    await checkCounts("1 juego abierto · 2 directos abiertos");
    log("game and stream counts across sections, removal, restart and language changes");
    for (const [lang, group, profile, profileName] of [
      ["pt-BR", "Novo grupo", "Novo perfil", "Nome do perfil"],
      ["en-US", "New group", "New profile", "Profile name"],
      ["es-ES", "Nuevo grupo", "Nuevo perfil", "Nombre del perfil"]
    ]) {
      await selectLanguage(lang);
      for (const [section, label] of [["games", group], ["lives", profile]]) {
        await click(`#library [data-section=${section}]`);
        assert.deepEqual(await client.evaluate(`[document.querySelector('.library-add').textContent.trim(),
          document.querySelector('.group-rail-add').title, document.querySelector('.group-rail-add').getAttribute('aria-label')]`),
          [label, label, label]);
        await click("#library .library-add");
        await until(() => client.evaluate("document.querySelector('#group-dialog').open"), "creation dialog");
        assert.equal(await client.evaluate("document.querySelector('#group-dialog-title').textContent"), label);
        await click("#group-dialog [data-action=close]");
      }
      await click("#live-add");
      await until(() => client.evaluate("document.querySelector('#live-dialog').open"), "channel dialog");
      assert.equal(await client.evaluate("document.querySelector('#live-profile option:last-child').textContent"), profile);
      assert.equal(await client.evaluate("document.querySelector('#live-profile-name').previousElementSibling.textContent"), profileName);
      await click("#live-dialog [data-action=close]");
    }
    log("localized group and profile labels on both rails and creation dialogs");
    await selectLanguage("pt-BR");
    await click("#library [data-section=games]");
    const group = await addGroup("Exploração");
    await click("#library .library-add");
    await value("#group-name", group.name);
    await click("#save-group");
    await until(() => client.evaluate("!document.querySelector('#group-error').hidden"), "duplicate group rejected");
    assert.equal(await client.evaluate("document.querySelector('#group-error').textContent"), "Escolha um nome diferente para o grupo.");
    await click("#group-dialog [data-action=close]");
    await click(`[data-action=editGroup][data-id="${group.id}"]`);
    assert.deepEqual(await client.evaluate(`["#group-dialog-title", "#delete-group", "#group-order legend"].map(selector => document.querySelector(selector).textContent)`),
      ["Editar grupo", "Excluir grupo", "Posição do grupo"]);
    await click("#delete-group");
    await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "confirm group deletion");
    assert.equal(await client.evaluate("document.querySelector('#confirm-action-title').textContent"), `Excluir o grupo ${group.name}?`);
    await click("#perform-confirmed");
    await until(() => client.evaluate("!document.querySelector('#group-dialog').open && !document.querySelector('#confirm-action-dialog').open"), "group removed");
    log("game group validation, editing and deletion labels");
    await click("#library [data-section=lives]");
    await click(`.group-title[data-group-id="${populatedProfile}"]`);
    for (const remaining of [1, 0]) {
      await click(".desk-tab.active [data-action=deleteAccount]");
      await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "remove test stream");
      await click("#perform-confirmed");
      await until(() => client.evaluate(`!document.querySelector('#confirm-action-dialog').open &&
        document.querySelectorAll('.live-row').length === ${remaining}`), "stream removed");
      await checkLiveModes(remaining === 0);
    }
    await checkCounts("1 jogo aberto · 0 lives abertas");
    log("disabled modes return to the default cursor after removing the last stream");
  } else if (process.argv.includes("--live-return")) {
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
    await start();
    const { testLiveReturn } = await import("./live-streams.mjs");
    await testLiveReturn({ client, click, value, until, deck, findTarget, DebugPage });
  } else if (process.argv.includes("--lives")) {
    // Keep the test profiles offline until the local player fixtures are installed.
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--host-resolver-rules="MAP *.twitch.tv ~NOTFOUND, MAP kick.com ~NOTFOUND"';
    await start();
    const { testLives } = await import("./live-streams.mjs");
    await testLives({ client, click, value, until, deck, screenshot, findTarget, DebugPage });
    await stop();
    await start();
    await until(() => client.evaluate("document.querySelectorAll('.desk-tab [data-action=gameMute]').length === 2"), "restore live tabs");
    assert.deepEqual((await deck("state")).accounts.map(account => account.muted), [true, false]);
    assert.deepEqual(await client.evaluate("snapshot.accounts.map(account => pointHistory.get(account.id)?.gained)"), [50, 10]);
    assert.deepEqual(await client.evaluate("snapshot.accounts.map(account => pointHistory.get(account.id)?.chests ?? 0)"), [1, 0]);
    log("channel point gains persist after reset and restart");
    await click("#library [data-section=lives]");
    await click("#live-board [data-action=resetAllPoints]");
    await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "confirm reset all");
    await click("#perform-confirmed");
    assert.ok(await client.evaluate("[...readPointHistory().values()].every(item => item.start === item.last && !item.changes.length && !item.gained && !item.chests)"));
    log("reset every channel with one confirmation");
    log("saved live channels and independent tab audio after restart");
    const legacyState = await deck("state");
    assert.equal(legacyState.groups[0].twitchAutoClaim, true, "explicit opt-in survives restart");
    await stop();
    await useExecutable("legacy-live-profiles");
    await mkdir(data);
    const { accounts, groups } = legacyState;
    await writeFile(join(data, "contas.json"), JSON.stringify({ accounts, groups: [{ id: groups[0].id, name: "Lives", autoClaim: true }] }));
    await start();
    const migrated = await deck("state");
    assert.equal(migrated.groups.length, 2);
    for (const account of migrated.accounts) {
      const profile = migrated.groups.find(group => group.id === account.groupId);
      assert.equal(profile.liveProfileId, account.id);
      assert.equal(profile.twitchAutoClaim, false, "legacy settings cannot enable chest collection");
    }
    log("legacy logins keep their original WebView2 profile IDs in separate profiles");
  } else await testWorkspace();
} finally {
  await stop();
  game.closeAllConnections();
  game.close();
}

async function testWorkspace() {
  if (process.env.GHOSTDECK_TEST_PREVIOUS) {
    const primary = { executable, data };
    await useExecutable("rename");
    const renamed = executable;
    executable = join(dirname(renamed), "IdleDeck.exe");
    await copyFile(resolve(process.env.GHOSTDECK_TEST_PREVIOUS), executable);
    await start();
    assert.equal(await client.evaluate("document.title"), "Idle Deck");
    await add("Perfil anterior", `${base}?account=pre-rename`);
    const original = (await deck("state")).accounts[0];
    await until(() => visits.some((visit) => visit.name === "pre-rename"), "old executable loaded the test game");
    await click(".top-tools [data-action=toggleDetails]");
    await stop();
    executable = renamed;
    await start();
    assert.equal(await client.evaluate("document.title"), "GhostDeck");
    assert.equal(await client.evaluate("document.querySelector('#details').inert"), true);
    assert.deepEqual(await client.evaluate("layout.tabOrder"), [original.id]);
    assert.equal((await deck("state")).accounts[0].id, original.id);
    await until(() => visits.some((visit) => visit.name === "pre-rename" && visit.cookie === "idle_session=pre-rename"), "renamed executable preserved the cookie");
    await stop();
    ({ executable, data } = primary);
    log("switching the executable name in place preserves accounts, cookies, and layout");
  }
  await start();
  assert.equal(await client.evaluate("document.documentElement.lang"), "pt-BR");
  assert.equal(await client.evaluate("document.title"), "GhostDeck");
  assert.equal(await client.evaluate("document.querySelector('#library-heading').textContent"), "GhostDeck");
  assert.equal(await client.evaluate("document.querySelector('#library .rail-title').childElementCount"), 2);
  assert.ok(await client.evaluate(`(() => {
    const collapse = document.querySelector("#library [data-action=toggleLibrary]");
    return collapse.getAttribute("aria-label") === "Recolher biblioteca" && !collapse.hasAttribute("title")
      && collapse.getBoundingClientRect().width >= 30 && collapse.getBoundingClientRect().height >= 30;
  })()`));
  await until(() => client.evaluate(`(() => {
    const logo = document.querySelector("#library .rail-title img");
    return logo.naturalWidth > 0 && logo.src === document.querySelector(".group-rail-toggle img").src;
  })()`), "same GhostDeck symbol on both rails");
  assert.equal(await client.evaluate("document.querySelector('.topbar')"), null);
  assert.ok(await client.evaluate("document.querySelector('.desk-header').getBoundingClientRect().top < 18"));
  await until(() => client.evaluate("document.querySelector('.empty-icon').naturalWidth > 0"), "embedded mascot image loaded");
  assert.equal(await client.evaluate("document.querySelector('#empty-accounts').hidden"), false);
  assert.equal(await client.evaluate("getComputedStyle(document.documentElement).backgroundColor"), "rgb(17, 18, 20)");
  assert.equal(await client.evaluate("new Promise((done) => { const img = new Image(); img.onload = () => done(img.naturalWidth > 1000); img.onerror = () => done(false); img.src = 'hero.jpg'; })"), true);
  await screenshot("biblioteca-vazia.png");
  log("single executable, grayscale library, and data path beside the executable");

  await click("#desk-add");
  await value("#account-name", "URL inválida");
  await value("#account-url", "file:///C:/Windows");
  await click("#save-account");
  await until(() => client.evaluate("!document.querySelector('#account-error').hidden"), "URL rejected");
  await click("#account-dialog .dialog-footer [data-action=close]");
  await add("Artemis", `${base}?account=alpha`);
  assert.equal(await client.evaluate("document.querySelector('.account-group-name').textContent"), "Sem grupo");
  const exploration = await addGroup("Exploração");
  const farming = await addGroup("Farm");
  assert.notEqual(exploration.id, farming.id);
  await add("Orion", `${base}?account=beta`, farming.id);
  const [alpha, beta] = (await deck("state")).accounts;
  assert.notEqual(alpha.id, beta.id);
  assert.equal(await client.evaluate("document.querySelectorAll('.account-item').length"), 2);
  assert.equal(alpha.groupId, null);
  assert.deepEqual(await client.evaluate(`[...document.querySelectorAll(".group-shortcut")].map(item => item.title)`), ["Exploração", "Farm", "Sem grupo"]);
  assert.equal(beta.groupId, farming.id);
  await click(`.account-item [data-action=edit][data-id="${alpha.id}"]`);
  await value("#account-group", exploration.id);
  await value("#account-name", "Artemis Prime");
  await click("#save-account");
  await until(() => client.evaluate("document.querySelector('.account-name').textContent === 'Artemis Prime'"), "account renamed");
  assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.account-group-name')].map(item => item.textContent)"), ["Exploração", "Farm"]);
  assert.equal((await deck("state")).accounts.find((account) => account.id === alpha.id).groupId, exploration.id);
  await screenshot("contas.png");
  log("account creation opens and selects the tab, with validation and editing still available");
  const tabs = () => client.evaluate("[...document.querySelectorAll('.desk-tab')].map(tab => tab.dataset.account)");
  assert.deepEqual(await tabs(), [beta.id]);
  await click(`[data-action=editGroup][data-id="${farming.id}"]`);
  await until(() => client.evaluate("document.querySelector('#group-dialog').open"), "group edit opened");
  assert.equal(await client.evaluate("document.querySelector('#group-name').value"), "Farm");
  await value("#group-name", "Farm diário");
  await click("#save-group");
  await until(() => client.evaluate("document.querySelector('.group-title[aria-current=true] .account-group-name').textContent === 'Farm diário'"), "renamed group shown in the library");
  await click('[data-action=editGroup][data-id="' + farming.id + '"]');
  await until(() => client.evaluate("document.querySelector('#group-dialog').open"), "group order controls open");
  const up = '#group-order [data-direction="up"]';
  const down = '#group-order [data-direction="down"]';
  assert.equal(await client.evaluate("document.querySelector('#group-position').textContent"), "2 de 2");
  assert.ok(await client.evaluate("document.querySelector('#group-order [data-direction=down]').disabled"));
  await click(up);
  await until(() => client.evaluate("document.querySelector('#group-position').textContent === '1 de 2'"), "group moves to first position");
  assert.deepEqual((await deck("state")).groups.map((group) => group.id), [farming.id, exploration.id]);
  assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.group-shortcut')].map(control => control.title)"), ["Farm diário", "Exploração"]);
  assert.ok(await client.evaluate("document.querySelector('#group-order [data-direction=up]').disabled"));
  await click(down);
  await until(() => client.evaluate("document.querySelector('#group-position').textContent === '2 de 2'"), "group moves down again");
  await click("#group-dialog .dialog-footer [data-action=close]");
  assert.equal(await client.evaluate("document.querySelector('.desk-tab-area select')"), null);
  await click("#library [data-action=toggleLibrary]");
  assert.deepEqual(await client.evaluate(`[...document.querySelectorAll(".group-shortcut")].map(item => item.title)`), ["Exploração", "Farm diário"]);
  assert.equal(await client.evaluate(`document.querySelector(".group-shortcut[aria-current=true]").title`), "Farm diário");
  assert.ok(await client.evaluate(`!document.querySelector("#group-rail").hidden && document.querySelector("#library").inert`));
  assert.deepEqual(await tabs(), [beta.id]);
  assert.equal(await client.evaluate("JSON.parse(localStorage.getItem(layoutKey)).library"), false);
  const visibleGame = await client.evaluate("gamePlacement()");
  const groupShortcut = `#group-shortcuts [data-group-id="${exploration.id}"]`;
  await click(groupShortcut);
  assert.ok(await client.evaluate(`document.querySelector("#group-menu").matches(":popover-open") && !document.querySelector("#group-rail").hidden`));
  assert.equal(await client.evaluate(`document.querySelector(".group-page-name").textContent`), "Artemis Prime");
  assert.deepEqual(await tabs(), [beta.id]);
  assert.deepEqual(await client.evaluate("gamePlacement()"), visibleGame);
  await until(() => client.evaluate("Boolean(JSON.parse(sentPlacement).overlay)"), "menu placement above native game");
  assert.ok(await client.evaluate(`JSON.parse(sentPlacement).overlay.radius > 0 &&
    JSON.parse(sentPlacement).overlay.radius === Math.round(parseFloat(getComputedStyle(document.querySelector("#group-menu")).borderTopRightRadius) * devicePixelRatio)`));
  const heading = await client.evaluate(`document.querySelector("#group-menu-title").getBoundingClientRect().toJSON()`);
  await clickAt(heading.x + 2, heading.y + 2);
  assert.ok(await client.evaluate('document.querySelector("#group-menu").matches(":popover-open")'));
  const menuClosed = () => client.evaluate(`!document.querySelector("#group-menu").matches(":popover-open") &&
    !document.querySelector('.group-shortcut[aria-expanded="true"]') && !JSON.parse(sentPlacement).overlay`);
  await clickAt(2, 2);
  await until(menuClosed, "outside click closes the group menu and clears the game cutout");
  await click(groupShortcut);
  await until(() => client.evaluate("Boolean(JSON.parse(sentPlacement).overlay)"), "reopen menu over game");
  await client.evaluate('window.dispatchEvent(new Event("blur"))');
  await until(menuClosed, "leaving the dashboard closes the group menu");
  assert.deepEqual(await client.evaluate("gamePlacement()"), visibleGame);
  await click(groupShortcut);
  await click(`.group-page[data-id="${alpha.id}"]`);
  assert.deepEqual(await tabs(), [alpha.id]);
  assert.ok(await client.evaluate(`!document.querySelector("#group-menu").matches(":popover-open") && !document.querySelector("#group-rail").hidden`));
  await until(() => client.evaluate(`JSON.parse(sentPlacement).behind.includes(${JSON.stringify(beta.id)})`), "other group remains running behind the active group");
  await click("#group-rail [data-action=toggleLibrary]");
  assert.equal(await client.evaluate(`document.querySelector(".group-title[aria-current=true] > .account-group-count").textContent`), "1");
  log("compact group menu and preserved game viewports");
  await click(`.group-title[data-group-id="${farming.id}"]`);
  assert.deepEqual(await tabs(), [beta.id]);

  await click(`.account-item [data-action=edit][data-id="${beta.id}"]`);
  await until(() => client.evaluate("document.querySelector('#account-dialog').open"), "move account to the other group");
  await value("#account-group", exploration.id);
  await click("#save-account");
  await until(() => client.evaluate("!document.querySelector('#account-dialog').open"), "account moved");
  assert.deepEqual(await tabs(), []);
  await click(`.group-title[data-group-id="${exploration.id}"]`);
  assert.deepEqual(await tabs(), [alpha.id, beta.id]);
  log("group selection, rename, empty groups, and inactive group sessions");

  await click(".account-launch");
  await until(() => visits.some((visit) => visit.name === "alpha"), "embedded Alpha game loaded", 25000);
  await until(() => client.evaluate("gamePlacement().length === 1"), "integrated game workspace shown");
  const alphaGame = await findTarget("Perfis", (url) => url === `${base}?account=alpha`, "Alpha inside game WebView2");
  const alphaPage = new DebugPage(alphaGame.webSocketDebuggerUrl);
  await alphaPage.evaluate("window.preservedGameState = 'running'");
  await click(`.account-launch[data-id="${beta.id}"]`);
  await until(() => visits.some((visit) => visit.name === "beta"), "embedded Beta game loaded", 25000);
  await until(() => client.evaluate("document.querySelectorAll('.desk-tab').length === 2"), "two account tabs shown");
  await findTarget("Perfis", (url) => url === `${base}?account=beta`, "Beta inside game WebView2");
  assert.equal(visits.find((visit) => visit.name === "beta").cookie, "");
  const inactiveTab = ".desk-tab:not(.active)";
  await client.command("DOM.enable");
  await client.command("CSS.enable");
  const { root } = await client.command("DOM.getDocument");
  const { nodeId } = await client.command("DOM.querySelector", { nodeId: root.nodeId, selector: inactiveTab });
  await client.command("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
  await until(() => client.evaluate(`getComputedStyle(document.querySelector('${inactiveTab}')).backgroundColor === 'rgb(41, 44, 51)'`), "hover fills the tab including behind its close button");
  await client.command("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
  await click("[data-action=gridMode]");
  await until(() => client.evaluate("gamePlacement().length === 2"), "two embedded views placed in the grid");
  const boxes = await client.evaluate("gamePlacement()");
  assert.ok(boxes.every(({ width, height }) => width > 250 && height > 250));
  assert.ok(boxes[0].x + boxes[0].width <= boxes[1].x);
  assert.equal(await client.evaluate("document.querySelector('#desk-tabs').nextElementSibling.id"), "desk-add");
  assert.equal(await client.evaluate("document.querySelector('.desk-header').lastElementChild.className"), "top-tools");
  assert.equal(await client.evaluate("document.querySelector('.top-tools').textContent.trim()"), "");
  assert.deepEqual(await client.evaluate("[...document.querySelector('.top-tools').children].map(button => button.dataset.action).slice(0, 3)"),
    ["toggleLibrary", "toggleToolbar", "toggleDetails"]);
  const tabWidths = await client.evaluate("[...document.querySelectorAll('.desk-tab')].map(tab => tab.getBoundingClientRect().width)");
  assert.ok(tabWidths.every((width) => width === tabWidths[0] && width >= 130));
  await client.evaluate("window.originalTab = document.querySelector('.desk-tab'); window.originalTile = document.querySelector('.game-tile')");
  const libraryOrder = () => client.evaluate(`[...document.querySelectorAll('.account-group[data-account="${exploration.id}"] .account-item')].map(row => row.dataset.account)`);
  assert.deepEqual(await libraryOrder(), [alpha.id, beta.id]);
  await dragTab(alpha.id, beta.id, true);
  await until(() => client.evaluate(`layout.tabOrder[0] === ${JSON.stringify(beta.id)} && gamePlacement()[0]?.id === ${JSON.stringify(beta.id)}`), "drag reordered the tabs and grid");
  assert.deepEqual(await libraryOrder(), [beta.id, alpha.id]);
  assert.equal(await client.evaluate("window.originalTab === document.querySelector('.desk-tab:last-child') && window.originalTile === document.querySelector('.game-tile:last-child')"), true);
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  await dragTab(alpha.id, beta.id, false);
  await until(() => client.evaluate(`layout.tabOrder[0] === ${JSON.stringify(alpha.id)}`), "drag reorders tabs in both directions");
  assert.deepEqual(await libraryOrder(), [alpha.id, beta.id]);
  log("dragging tabs reorders the library and preserves the same game views");
  await click("[data-action=singleMode]");
  await click(".desk-tab [data-action=focusGame]");
  const alphaTab = `.desk-tab-select[data-id="${alpha.id}"]`;
  const betaTab = `.desk-tab-select[data-id="${beta.id}"]`;
  await client.evaluate("window.singleViewport = document.querySelector('.game-viewport')");
  await until(() => client.evaluate(`JSON.parse(sentPlacement).behind.includes(${JSON.stringify(beta.id)}) && !placingGames`), "inactive game stays rendered behind the active game");
  for (const [tab, id] of [[betaTab, beta.id], [alphaTab, alpha.id], [betaTab, beta.id], [alphaTab, alpha.id]]) {
    assert.deepEqual(await client.evaluate(`(() => {
      const tab = document.querySelector(${JSON.stringify(tab)});
      const changes = new MutationObserver(() => {});
      const library = document.querySelector('#account-list');
      changes.observe(library, { attributes: true, childList: true, subtree: true });
      tab.click();
      const viewport = document.querySelector('.game-viewport');
      const edits = changes.takeRecords();
      changes.disconnect();
      const selectionOnly = edits.every((entry) => entry.type === 'attributes' &&
        (entry.attributeName === 'class' || entry.attributeName === 'aria-current'));
      return [viewport === window.singleViewport, viewport.dataset.gameId, viewport.textContent, getComputedStyle(tab).cursor,
        selectionOnly, library.querySelector('.is-selected').dataset.account];
    })()`), [true, id, "", "pointer", true, id]);
    await until(() => client.evaluate(`JSON.parse(sentPlacement).games[0]?.id === ${JSON.stringify(id)} && !placingGames`), "native view receives tab selection");
  }
  assert.equal(await client.evaluate(`(() => {
    const account = document.querySelector('.account-launch[data-id="${beta.id}"]');
    account.click();
    const cursor = getComputedStyle(account).cursor;
    document.querySelector(${JSON.stringify(alphaTab)}).click();
    return cursor;
  })()`), "pointer");
  await until(() => client.evaluate(`!startingGames.has(${JSON.stringify(beta.id)})`), "navigation from the library finishes");
  assert.equal(await client.evaluate("document.querySelector('.desk-tab.active').dataset.account"), alpha.id);
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  log("repeated tab switches reuse the viewport, preserve the game, and keep the pointer cursor in the tabs and library");
  await client.command("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  const testPanelToggle = async (action, dimension) => {
    await until(async () => {
      const bounds = await client.evaluate("!placementFrame && !placingGames ? gamePlacement()[0] : null");
      if (!bounds) return false;
      const [width, height] = await alphaPage.evaluate("[innerWidth * devicePixelRatio, innerHeight * devicePixelRatio]");
      return Math.abs(width - bounds.width) <= 1 && Math.abs(height - bounds.height) <= 1;
    }, "wait for the previous viewport placement");
    await alphaPage.evaluate("window.panelResizeCount = 0");
    const result = await client.evaluate(`new Promise(resolve => {
      const control = document.querySelector('.top-tools [data-action=${action}]');
      const initial = gamePlacement()[0].${dimension};
      const beforeClick = control.getAttribute('aria-pressed');
      control.click();
      const current = gamePlacement()[0].${dimension};
      const changedOnClick = control.getAttribute('aria-pressed') !== beforeClick;
      const cursor = getComputedStyle(control).cursor;
      const deadline = performance.now() + 250;
      let stable = true;
      requestAnimationFrame(function sample() {
        stable &&= gamePlacement()[0].${dimension} === current;
        if (performance.now() < deadline) requestAnimationFrame(sample);
        else resolve({ initial, current, stable, changedOnClick, cursor });
      });
    })`);
    assert.equal(result.cursor, "pointer");
    assert.ok(result.changedOnClick, action + " reacts on click");
    assert.ok(result.current > result.initial && result.stable, action + " expands the game immediately with no intermediate sizes");
    assert.equal(await alphaPage.evaluate("window.panelResizeCount"), 1, action + " resizes the live game once");
  };
  const regular = (await client.evaluate("gamePlacement()"))[0];
  await alphaPage.evaluate("window.addEventListener('resize', () => window.panelResizeCount++);");
  await testPanelToggle("toggleLibrary", "width");
  await until(() => client.evaluate("document.querySelector('#library').inert"), "hide library");
  assert.equal(await client.evaluate("document.querySelector('#details').inert"), false);
  const withoutLibrary = (await client.evaluate("gamePlacement()"))[0];
  assert.ok(withoutLibrary.width > regular.width);
  await click(".top-tools [data-action=toggleLibrary]");
  await testPanelToggle("toggleDetails", "width");
  assert.equal(await client.evaluate("document.querySelector('#details').inert"), true);
  assert.equal(await client.evaluate("document.querySelector('#library').inert"), false);
  const visiblePanels = () => client.evaluate("['library', 'desk-actions', 'details'].filter(id => !document.getElementById(id).inert)");
  assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.top-tools button')].map(button => button.dataset.action)"),
    ["toggleLibrary", "toggleToolbar", "toggleDetails"]);
  await click(".top-tools [data-action=toggleToolbar]");
  await click(".top-tools [data-action=toggleLibrary]");
  assert.deepEqual(await visiblePanels(), []);
  const expanded = (await client.evaluate("gamePlacement()"))[0];
  assert.ok(expanded.width > withoutLibrary.width && expanded.height > regular.height);
  assert.equal(await client.evaluate("document.querySelectorAll('.desk-tab').length"), 2);
  await click(".top-tools [data-action=toggleToolbar]");
  assert.deepEqual(await visiblePanels(), ["desk-actions"]);
  await click(".top-tools [data-action=toggleLibrary]");
  assert.deepEqual(await visiblePanels(), ["library", "desk-actions"]);
  await click("#library [data-action=toggleLibrary]");
  assert.deepEqual(await visiblePanels(), ["desk-actions"]);
  await click(".top-tools [data-action=toggleDetails]");
  assert.deepEqual(await visiblePanels(), ["desk-actions", "details"]);
  await click(".top-tools [data-action=toggleLibrary]");
  assert.deepEqual(await visiblePanels(), ["library", "desk-actions", "details"]);
  await testPanelToggle("toggleToolbar", "height");
  assert.ok(await client.evaluate("document.querySelector('#desk-actions').inert && !document.querySelector('#library').inert && !document.querySelector('#details').inert"));
  await click(".top-tools [data-action=toggleToolbar]");
  assert.equal(await client.evaluate("document.querySelector('#desk-actions').inert"), false);
  await client.command("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await click(".top-tools [data-action=toggleDetails]");
  assert.deepEqual(await visiblePanels(), ["library", "desk-actions"]);
  await click(".top-tools [data-action=toggleDetails]");
  await client.command("Emulation.setEmulatedMedia", { features: [] });
  log("all three panels toggle immediately, with one live viewport resize and no intermediate sizes");
  await click("#detail-edit");
  await until(() => client.evaluate("document.querySelector('#account-dialog').open && gamePlacement().length === 0"), "modal layered over game");
  await value("#account-name", "Unsaved draft");
  await clickAt(2, 2);
  await until(() => client.evaluate("!document.querySelector('#account-dialog').open"), "clicking the backdrop closes the edit modal");
  assert.equal((await deck("state")).accounts[0].name, "Artemis Prime");
  await until(() => client.evaluate("gamePlacement().length === 1"), "game restored after modal");
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  await selectLanguage("en-US");
  assert.equal(await client.evaluate("document.querySelector('#library-heading').textContent"), "GhostDeck");
  assert.equal(await client.evaluate("document.querySelector('.library-sections').getAttribute('aria-label')"), "Library");
  assert.equal(await client.evaluate("document.querySelector('#details-heading').textContent"), "Account details");
  assert.equal(await client.evaluate("document.querySelector('#detail-status').textContent"), "Tab open");
  assert.equal(await client.evaluate("document.querySelector('.top-tools [data-action=toggleDetails]').title"), "Toggle account details");
  await click("#desk-add");
  await until(() => client.evaluate("document.querySelector('#account-dialog').open"), "English account dialog");
  assert.equal(await client.evaluate("document.querySelector('#account-dialog-title').textContent"), "New account");
  await value("#account-name", "Invalid URL");
  await value("#account-url", "file:///C:/Windows");
  await click("#save-account");
  await until(() => client.evaluate("!document.querySelector('#account-error').hidden"), "localized URL validation");
  assert.match(await client.evaluate("document.querySelector('#account-error').textContent"), /^Enter a valid game URL/u);
  await click("#account-dialog .dialog-footer [data-action=close]");
  await selectLanguage("es-ES");
  assert.equal(await client.evaluate("document.querySelector('#details-heading').textContent"), "Detalles de la cuenta");
  assert.equal(await client.evaluate("document.querySelector('#detail-status').textContent"), "Pestaña abierta");
  assert.equal(await client.evaluate("document.querySelector('#language-code').textContent"), "ES");
  await selectLanguage("pt-BR");
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  log("Portuguese, English, and Spanish switch live, including tooltips, dialogs, errors, and account status");
  assert.equal(await client.evaluate("document.querySelector('#zoom-value').textContent"), "100%");
  const defaultRatio = await alphaPage.evaluate("devicePixelRatio");
  await click("[data-action=zoomUp]");
  await until(() => alphaPage.evaluate(`Math.abs(devicePixelRatio / ${defaultRatio} - 1.1) < 0.035`), "native zoom 110 percent");
  await click("[data-zoom='75']");
  await until(() => alphaPage.evaluate(`Math.abs(devicePixelRatio / ${defaultRatio} - 0.75) < 0.035`), "native zoom 75 percent");
  await click("[data-zoom='100']");
  await until(() => alphaPage.evaluate(`Math.abs(devicePixelRatio / ${defaultRatio} - 1) < 0.035`), "native zoom reset");
  await click("#detail-audio");
  await until(() => client.evaluate(`gameStatus.get(${JSON.stringify(alpha.id)})?.muted === true`), "native audio muted");
  await click("#detail-pause");
  await until(() => client.evaluate("document.querySelector('#detail-pause').textContent.includes('Retomar') && gamePlacement().length === 0"), "WebView suspended");
  await click("#detail-pause");
  await until(() => client.evaluate("gamePlacement().length === 1"), "WebView resumed");
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  await click("#detail-detach");
  await until(() => client.evaluate("document.querySelector('#detail-detach').textContent.includes('Reintegrar') && gamePlacement().length === 0"), "WebView detached");
  await click("#detail-detach");
  await until(() => client.evaluate("gamePlacement().length === 1"), "WebView attached again");
  assert.equal(await alphaPage.evaluate("window.preservedGameState"), "running");
  await until(() => client.evaluate("/MiB/.test(document.querySelector('#tab-ram').textContent) && /%/.test(document.querySelector('#tab-cpu').textContent)"), "RAM and CPU from real processes", 22000);
  await screenshot("detalhes.png");
  alphaPage.socket.close();
  await click("[data-action=gameReload]");
  await until(() => visits.some((visit) => visit.name === "alpha" && visit.cookie === "idle_session=alpha"), "Alpha session retained");
  log("single-screen tabs and grid, independent rails, focus mode, and game state across overlays");
  log("native 75–110% zoom, per-account audio, real CPU/RAM, pause, and detachable WebView without reloading");

  siteUnavailable = true;
  await click(".desk-actions [data-action=gameReload]");
  await until(() => client.evaluate("document.querySelector('#detail-status').textContent.includes('Reconectando')"), "temporary outage detected");
  siteUnavailable = false;
  await until(() => client.evaluate("document.querySelector('#activity-reconnect').textContent.includes('1 recuperação')"), "automatic reconnection and activity counter", 19000);
  assert.match(await client.evaluate("document.querySelector('#activity-reconnect').textContent"), /1 interrupção/u);
  log("automatic reconnect after real HTTP 503 keeps cookies and records interruption and recovery");

  if (process.env.IDLEDECK_TEST_PROBE) {
    siteUnavailable = true;
    await until(() => client.evaluate("document.querySelector('#detail-status').textContent.includes('Reconectando')"), "health check notices the outage on an already-loaded page", 55000);
    siteUnavailable = false;
    await until(() => client.evaluate("document.querySelector('#activity-reconnect').textContent.includes('2 recuperações')"), "health check recovery", 18000);
    log("background health check detects a site outage without user navigation and reconnects on recovery");
  }

  const betaClose = `.desk-tab [data-action=deleteAccount][data-id="${beta.id}"]`;
  await click(betaClose);
  await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "tab X opens the permanent deletion warning");
  await clickAt(2, 2);
  await until(() => client.evaluate("!document.querySelector('#confirm-action-dialog').open"), "outside click cancels account deletion");
  assert.equal(await client.evaluate("document.querySelectorAll('.desk-tab').length"), 2);
  assert.ok((await deck("state")).accounts.some((account) => account.id === beta.id));
  await add("Descartável", `${base}?account=delete-test`);
  const disposableAccount = (await deck("state")).accounts.find((account) => account.name === "Descartável");
  await until(() => visits.some((visit) => visit.name === "delete-test"), "disposable account has a loaded game and session cookie");
  const disposableProfile = join(data, "Perfis", "EBWebView", `WV2Profile_conta${disposableAccount.id.replaceAll("-", "")}`);
  await access(disposableProfile);
  const loginGame = await findTarget("Perfis", (url) => url === `${base}?account=delete-test`, "disposable game for unfinished sign-in");
  await until(() => client.evaluate(`!placingGames && JSON.parse(sentPlacement).games.some(game => game.id === "${disposableAccount.id}")`), "sign-in game placed in the viewport");
  const loginPage = new DebugPage(loginGame.webSocketDebuggerUrl);
  await until(() => loginPage.evaluate("Boolean(document.querySelector('#test-sign-in'))"), "sign-in link rendered");
  const link = await loginPage.evaluate("(() => { const box = document.querySelector('#test-sign-in').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()");
  await loginPage.command("Input.dispatchMouseEvent", { type: "mousePressed", ...link, button: "left", clickCount: 1 });
  await loginPage.command("Input.dispatchMouseEvent", { type: "mouseReleased", ...link, button: "left", clickCount: 1 });
  const signInPopup = await findTarget("Perfis", (url) => url === `${base}unfinished-sign-in`, "unfinished sign-in popup");
  const passwordPage = new DebugPage(signInPopup.webSocketDebuggerUrl);
  assert.equal(await passwordPage.evaluate("document.querySelector('input[type=password]').value"), "");
  const disposableClose = `.desk-tab [data-action=deleteAccount][data-id="${disposableAccount.id}"]`;
  await click(disposableClose);
  await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "permanent-delete warning on the disposable game's X");
  assert.match(await client.evaluate("document.querySelector('#confirm-action-title').textContent"), /Descartável/);
  assert.match(await client.evaluate("document.querySelector('#confirm-action-dialog').textContent"), /logins.*permanente/s);
  await click("#confirm-action-dialog [data-action=close]");
  assert.equal((await deck("state")).accounts.length, 3);
  assert.equal(await passwordPage.evaluate("document.querySelector('input[type=password]').value"), "");
  await click(disposableClose);
  await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open"), "second permanent-delete warning");
  await click("#perform-confirmed");
  await until(() => client.evaluate("document.querySelectorAll('.desk-tab').length === 2 && document.querySelectorAll('.account-item').length === 2"), "confirmed X removes the account from the workspace and library");
  assert.deepEqual((await deck("state")).accounts.map((account) => account.id), [alpha.id, beta.id]);
  await until(() => passwordPage.socket.readyState === WebSocket.CLOSED && loginPage.socket.readyState === WebSocket.CLOSED, "both game and sign-in windows close after deletion");
  assert.equal(app.exitCode, null);
  const backup = await readFile(join(data, "contas.json.bak"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  assert.ok(!backup.includes(disposableAccount.id), "deleted identity must not be restored from a settings backup");
  await click(".desk-tab [data-action=focusGame]");
  log("the tab X safely closes an unfinished login and permanently deletes the profile after confirmation");

  const disposableGroup = await addGroup("Grupo descartável");
  await add("Sessão descartável A", `${base}?account=group-test-a`, disposableGroup.id);
  await add("Sessão descartável B", `${base}?account=group-test-b`, disposableGroup.id);
  const groupAccounts = (await deck("state")).accounts.filter(account => account.groupId === disposableGroup.id);
  assert.equal(groupAccounts.length, 2);
  const groupGameTarget = await findTarget("Perfis", url => url === `${base}?account=group-test-a`, "disposable group has a running profile");
  const groupGamePage = new DebugPage(groupGameTarget.webSocketDebuggerUrl);
  await groupGamePage.opened;
  await click(`[data-action=editGroup][data-id="${disposableGroup.id}"]`);
  await until(() => client.evaluate("document.querySelector('#group-dialog').open"), "edit disposable group");
  await click("#delete-group");
  assert.match(await client.evaluate("document.querySelector('#confirm-action-description').textContent"), /2 contas/u);
  await click("#confirm-action-dialog [data-action=close]");
  assert.equal((await deck("state")).accounts.filter(account => account.groupId === disposableGroup.id).length, 2);
  await click("#delete-group");
  await click("#perform-confirmed");
  await until(async () => !(await deck("state")).groups.some(group => group.id === disposableGroup.id), "remove group and its accounts");
  assert.deepEqual((await deck("state")).accounts.map(account => account.id), [alpha.id, beta.id]);
  await until(() => groupGamePage.socket.readyState === WebSocket.CLOSED, "deleted group's page closed");
  log("group deletion confirms the count and removes the associated accounts and profiles");

  await click("#detail-extensions");
  await until(() => client.evaluate("document.querySelector('#extensions-dialog').open"), "extensions modal opened over workspace");
  assert.equal(await client.evaluate("gamePlacement().length"), 0);
  await value("#store-link", "https://example.com/detail/test/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  await click("#install-submit");
  await until(() => client.evaluate("document.querySelector('#install-result').classList.contains('is-error')"), "untrusted store URL rejected");
  const chromeUrl = "https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh";
  const edgeUrl = "https://microsoftedge.microsoft.com/addons/detail/ublock-origin-lite/cimighlppcgcoapaliogpjjdehbnofhn";
  await value("#store-link", chromeUrl);
  await click('#install-target input[value="all"]');
  await click("#install-submit");
  await until(() => client.evaluate("!document.querySelector('#install-submit').disabled"), "bulk Chrome Web Store installation", 60000);
  assert.match(await client.evaluate("document.querySelector('#install-result').textContent"), /instalada em 2 contas/u);
  const bulk = JSON.parse(await readFile(join(data, "contas.json"), "utf8")).extensions;
  assert.deepEqual(bulk.map((item) => item.accountId), [alpha.id, beta.id]);
  const chromeId = "ddkjiahejlhfcafbddmgiahcphecmpfh";
  const edgeId = "cimighlppcgcoapaliogpjjdehbnofhn";
  const first = (await deck("extensions", { id: alpha.id })).installed.find((item) => item.id === chromeId);
  assert.equal(first.isEnabled, true);
  assert.equal(first.hasPopup, true);
  assert.equal(first.hasOptions, true);
  await until(() => client.evaluate("document.querySelector('.extension-mark img')?.naturalWidth > 0"), "installed extension icon loaded");
  assert.equal(await client.evaluate("document.querySelector('#extension-count').textContent"), "1");
  assert.equal(await client.evaluate("document.querySelector('#extension-account')"), null);
  const chromeChip = (id) => `#extension-list [data-action=toggleExtension][data-extension-id="${chromeId}"][data-id="${id}"]`;
  const enabled = (id) => client.evaluate(`document.querySelector(${JSON.stringify(chromeChip(id))})?.getAttribute('aria-pressed')`);
  const chromeBulk = `#extension-list [data-action=setExtensionAll][data-extension-id="${chromeId}"]`;
  assert.equal(await enabled(alpha.id), "true");
  assert.equal(await enabled(beta.id), "true");
  await click(chromeChip(alpha.id));
  await until(async () => (await enabled(alpha.id)) === "false", "disable only Alpha on its extension chip");
  assert.equal(await enabled(beta.id), "true");
  await click(chromeBulk);
  await until(async () => (await enabled(beta.id)) === "false", "disable the extension in all accounts from a mixed state");
  assert.equal(await enabled(alpha.id), "false");
  await click(chromeBulk);
  await until(async () => (await enabled(alpha.id)) === "true" && (await enabled(beta.id)) === "true", "enable the extension in all installed accounts");
  await click(`.extension-row [data-action=manageExtension][data-extension-id="${chromeId}"]`);
  await click(`#extension-profile-list [data-action=popup][data-id="${alpha.id}"]`);
  const popup = await findTarget("Perfis", (url) => url.startsWith(`chrome-extension://${chromeId}/`) && url.includes("popup"), "extension popup opened in the app");
  const popupPage = new DebugPage(popup.webSocketDebuggerUrl);
  assert.equal(await popupPage.evaluate("typeof chrome.runtime.getManifest === 'function'"), true);
  await popupPage.evaluate("void setTimeout(() => window.close(), 50)");
  popupPage.socket.close();
  await click(`#extension-profile-list [data-action=options][data-id="${alpha.id}"]`);
  const options = await findTarget("Perfis", (url) => url.startsWith(`chrome-extension://${chromeId}/`) && !url.includes("popup"), "extension options opened in the app");
  const optionsPage = new DebugPage(options.webSocketDebuggerUrl);
  assert.match(await optionsPage.evaluate("chrome.runtime.getManifest().version"), /^\d/);
  await optionsPage.evaluate("void setTimeout(() => window.close(), 50)");
  optionsPage.socket.close();
  await click("#extension-accounts-dialog [data-action=close]");

  const single = await deck("install", { url: edgeUrl, target: beta.id });
  assert.equal(single.installed, 1, JSON.stringify(single));
  assert.equal((await deck("extensions", { id: alpha.id })).installed.some((item) => item.id === edgeId), false);
  assert.equal((await deck("extensions", { id: beta.id })).installed.some((item) => item.id === edgeId), true);
  assert.equal((await deck("extensionToggle", { id: beta.id, extensionId: edgeId })).installed.find((item) => item.id === edgeId).isEnabled, false);
  assert.equal((await deck("extensionToggle", { id: beta.id, extensionId: edgeId })).installed.find((item) => item.id === edgeId).isEnabled, true);
  await screenshot("extensoes.png");
  log("signed Chrome and Edge store packages, one or all accounts, popup and options pages, and per-profile enable/disable");

  await click("#extensions-dialog [data-action=close]");
  await until(() => client.evaluate("document.querySelector('#extension-shortcuts img')?.naturalWidth > 0"), "toolbar installed extension icon loaded");
  assert.equal(await client.evaluate("document.querySelector('.zoom-controls').nextElementSibling.id"), "extension-shortcuts");
  await click(`#extension-shortcuts [data-extension-id="${chromeId}"]`);
  const direct = await findTarget("Perfis", (url) => url === options.url, "clicking toolbar icon opens or focuses the extension settings");
  const directPage = new DebugPage(direct.webSocketDebuggerUrl);
  assert.match(await directPage.evaluate("chrome.runtime.getManifest().version"), /^\d/);
  await directPage.evaluate("void setTimeout(() => window.close(), 50)");
  directPage.socket.close();
  await click(`.desk-tab [data-action=focusGame][data-id="${beta.id}"]`);
  await until(() => client.evaluate("document.querySelectorAll('#extension-shortcuts button').length === 2"), "toolbar changes with the active account");
  await click(".desk-actions [data-action=extensions]");
  const edgeToggle = `#extension-list [data-action=toggleExtension][data-extension-id="${edgeId}"]`;
  await until(() => client.evaluate(`Boolean(document.querySelector(${JSON.stringify(edgeToggle)}))`), "selected account extension list");
  await click(edgeToggle);
  await until(() => client.evaluate("document.querySelectorAll('#extension-shortcuts button').length === 1"), "toolbar hides disabled extension");
  await until(() => client.evaluate(`document.querySelector(${JSON.stringify(edgeToggle)})?.getAttribute('aria-pressed') === 'false'`), "disabled extension control refreshed");
  await click(edgeToggle);
  await until(() => client.evaluate("document.querySelectorAll('#extension-shortcuts button').length === 2"), "toolbar restores enabled extension");
  await click("#extensions-dialog [data-action=close]");
  await click(`.desk-tab [data-action=focusGame][data-id="${alpha.id}"]`);
  log("extension icons are between zoom and the manager, scoped to the active tab, and open real options");

  const cockpitId = "olccbpdjdkbfgondiiaicmlifhbcggmk";
  await click(".desk-actions [data-action=extensions]");
  await until(() => client.evaluate("document.querySelector('#extensions-dialog').open"), "open extension manager for the standalone panel");
  await value("#store-link", `https://chromewebstore.google.com/detail/rotom-sniper/${cockpitId}`);
  await click("#install-submit");
  await until(() => client.evaluate("!document.querySelector('#install-submit').disabled"), "install Rotom Sniper from the store", 65000);
  const cockpit = (await deck("extensions", { id: alpha.id })).installed.find((item) => item.id === cockpitId);
  assert.equal(cockpit?.hasPanel, true);
  assert.equal(cockpit.hasOptions, false);
  assert.equal(cockpit.hasPopup, false);
  const cockpitManagement = `#extension-list [data-action=manageExtension][data-extension-id="${cockpitId}"]`;
  await until(() => client.evaluate(`Boolean(document.querySelector(${JSON.stringify(cockpitManagement)}))`), "the standalone extension is listed");
  await click(cockpitManagement);
  const panel = `#extension-profile-list [data-action=options][data-extension-id="${cockpitId}"][data-id="${alpha.id}"]`;
  await until(() => client.evaluate(`document.querySelector(${JSON.stringify(panel)})?.textContent === 'Abrir painel'`), "standalone panel is listed in the manager");
  await click(panel);
  const panelPage = await findTarget("Perfis", (url) => url === `chrome-extension://${cockpitId}/cockpit.html`, "open the packaged cockpit page");
  const cockpitPage = new DebugPage(panelPage.webSocketDebuggerUrl);
  assert.equal(await cockpitPage.evaluate("chrome.runtime.id"), cockpitId);
  assert.match(await cockpitPage.evaluate("document.title"), /Cockpit/u);
  cockpitPage.socket.close();
  await click("#extension-accounts-dialog [data-action=close]");
  await click("#extensions-dialog [data-action=close]");
  const shortcut = `#extension-shortcuts [data-extension-id="${cockpitId}"]`;
  await until(() => client.evaluate(`document.querySelector(${JSON.stringify(shortcut + " img")})?.naturalWidth > 0`), "the standalone panel has an extension icon");
  await click(shortcut);
  const focusedPanel = await findTarget("Perfis", (url) => url === panelPage.url, "toolbar reuses the cockpit window");
  assert.equal(focusedPanel.webSocketDebuggerUrl, panelPage.webSocketDebuggerUrl);
  log("Rotom Sniper opens its own verified panel from the manager and the toolbar even without a declared popup");

  await click(".account-item [data-action=edit]");
  await click("#archive-account");
  await click("#confirm-dialog [data-action=archive]");
  await until(() => client.evaluate("document.querySelectorAll('.account-item').length === 1 && !document.querySelector('#account-dialog').open"), "archive applied");
  assert.ok((await deck("state")).accounts[0].archived);
  await click("#archive-button");
  await click("#archive-list [data-action=restore]");
  await until(() => client.evaluate("document.querySelectorAll('.account-item').length === 2 && document.querySelectorAll('.desk-tab').length === 2"), "restoring a profile opens its tab again");
  assert.equal((await deck("state")).accounts[0].id, alpha.id);
  assert.deepEqual(client.errors, []);
  log("archiving and restoring preserve the same browser profile");

  await click(`.desk-tab [data-action=focusGame][data-id="${alpha.id}"]`);
  await dragTab(alpha.id, beta.id, true);
  await until(() => client.evaluate(`layout.tabOrder[0] === ${JSON.stringify(beta.id)}`), "reordered tabs persisted");
  await click(".top-tools [data-action=toggleDetails]");
  await click(".top-tools [data-action=toggleToolbar]");
  await client.evaluate("localStorage.setItem(layoutKey, JSON.stringify({ ...layout, focus: true, focusPanels: ['details'] }))");
  await click(".statusbar [data-action=exit]");
  await until(() => client.evaluate("document.querySelector('#confirm-action-dialog').open && document.querySelector('#confirm-action-title').textContent.includes('GhostDeck')"), "closing the app prompts while sessions are open");
  await click("#confirm-action-dialog [data-action=close]");
  assert.equal(app.exitCode, null);
  log("closing the main window warns when game tabs are open and can be cancelled");
  await selectLanguage("es-ES");
  await stop();
  await until(() => access(disposableProfile).then(() => false, (error) => {
    if (error.code !== "ENOENT") throw error;
    return true;
  }), "deleted WebView2 profile was removed from the portable data folder");
  const before = visits.length;
  await start();
  assert.equal(await client.evaluate("layout.tabOrder[0]"), beta.id);
  assert.equal(await client.evaluate("document.querySelector('.desk-tab.active').dataset.account"), alpha.id);
  assert.deepEqual(await client.evaluate("[...document.querySelectorAll('.desk-tab')].map(tab => tab.dataset.account)"), [beta.id, alpha.id]);
  assert.deepEqual(await libraryOrder(), [beta.id, alpha.id]);
  assert.deepEqual(await visiblePanels(), ["library"]);
  assert.equal(await client.evaluate("'focus' in layout || 'focusPanels' in layout"), false);
  assert.equal(await client.evaluate("document.querySelector('#details').inert"), true);
  assert.equal(await client.evaluate("document.querySelector('#desk-actions').inert"), true);
  assert.equal(await client.evaluate("document.querySelector('[data-action=toggleToolbar]').getAttribute('aria-pressed')"), "false");
  const restored = await deck("state");
  assert.equal(restored.language, "es-ES");
  assert.equal(await client.evaluate("document.querySelector('#language-code').textContent"), "ES");
  await selectLanguage("pt-BR");
  assert.equal(restored.accounts.length, 2);
  assert.equal(restored.accounts[0].name, "Artemis Prime");
  assert.equal(restored.accounts[0].muted, true);
  assert.equal(restored.accounts[0].zoom, 100);
  assert.equal((await deck("extensions", { id: beta.id })).installed.filter((item) => [chromeId, edgeId].includes(item.id)).length, 2);
  assert.equal((await deck("extensionRemove", { id: beta.id, extensionId: edgeId })).installed.some((item) => item.id === edgeId), false);
  assert.equal((await deck("extensions", { id: alpha.id })).installed.some((item) => item.id === chromeId), true);
  await until(() => ["alpha", "beta"].every((name) => visits.slice(before).some((visit) => visit.name === name && visit.cookie === `idle_session=${name}`)), "both games restart automatically with isolated cookies");
  assert.ok(!visits.slice(before).some((visit) => visit.name === "delete-test"));
  assert.deepEqual(client.errors, []);
  await deck("extensionToggle", { id: beta.id, extensionId: chromeId });
  log("restart preserves portable accounts, cookies, extensions, and layout preferences");

  await stop();
  legacy = data;
  const legacySettings = join(legacy, "contas.json");
  const old = JSON.parse(await readFile(legacySettings, "utf8"));
  const oldEntry = old.extensions.find((item) => item.accountId === alpha.id);
  delete oldEntry.boundRoot;
  delete oldEntry.enabled;
  const originalJson = JSON.stringify(old);
  await writeFile(legacySettings, originalJson);
  await useExecutable("update");
  const beforeImportPlay = visits.length;
  await start();
  assert.equal((await deck("state")).accounts[0].id, alpha.id);
  await until(() => visits.slice(beforeImportPlay).some((visit) => visit.cookie === "idle_session=alpha"), "cookie from legacy profile");
  assert.equal((await deck("extensions", { id: alpha.id })).installed.find((item) => item.id === chromeId).isEnabled, true);
  assert.equal((await deck("extensions", { id: beta.id })).installed.find((item) => item.id === chromeId).isEnabled, false);
  const portable = JSON.parse(await readFile(join(data, "contas.json"), "utf8"));
  assert.ok(portable.extensions.every((item) => item.boundRoot === data));
  assert.equal(await readFile(legacySettings, "utf8"), originalJson);
  log("first launch imports the old layout of data and rebinds extensions to their portable paths");

  if (process.env.GHOSTDECK_TEST_POKEIDLE) {
    const site = "https://pokeidle.io/";
    await add("PokéIdle sem login", site);
    const gameAccount = (await deck("state")).accounts.find((account) => account.name === "PokéIdle sem login");
    const gameTarget = await findTarget("Perfis", (url) => url.startsWith(site), "signed-out PokéIdle page");
    const gamePage = new DebugPage(gameTarget.webSocketDebuggerUrl);
    const otherTarget = await findTarget("Perfis", (url) => url === `${base}?account=beta`, "unrelated account for extension filtering");
    const otherPage = new DebugPage(otherTarget.webSocketDebuggerUrl);
    await otherPage.evaluate("window.unrelatedPageStayedLoaded = true");
    const attached = "typeof window.getRotomItem === 'function'";
    const readGame = async (expression) => gamePage.evaluate(expression).catch(() => false);
    await until(() => readGame("document.readyState === 'complete'"), "game fully loaded before extension installation");
    assert.equal(await readGame(attached), false);
    const installed = await deck("install", { url: `https://chromewebstore.google.com/detail/rotom-sniper/${cockpitId}`, target: "all" });
    assert.equal(installed.failures.length, 0);
    await until(() => readGame(attached), "Rotom Sniper attaches to the existing game page without a manual reload", 25000);
    assert.equal(await otherPage.evaluate("window.unrelatedPageStayedLoaded"), true);
    await deck("extensionOptions", { id: gameAccount.id, extensionId: cockpitId });
    const panelTarget = await findTarget("Perfis", (url) => url === `chrome-extension://${cockpitId}/cockpit.html`, "panel for the signed-out game");
    const panelDebug = new DebugPage(panelTarget.webSocketDebuggerUrl);
    await until(() => panelDebug.evaluate("!!document.querySelector('#aviso-sem-jogo')").catch(() => false), "panel scripts ready");
    const response = await panelDebug.evaluate(`new Promise(resolve => {
      chrome.tabs.query({}, tabs => {
        const game = tabs.find(tab => tab.url?.startsWith('https://pokeidle.io/'));
        if (!game) return resolve(null);
        chrome.tabs.sendMessage(game.id, { action: 'UPDATE_SNIPER_RULES', rules: [] }, result => {
          if (chrome.runtime.lastError) return resolve(null);
          resolve(result);
        });
      });
    })`);
    assert.deepEqual(response, { ok: true });
    await panelDebug.evaluate("void setTimeout(() => window.close(), 50)");
    panelDebug.socket.close();
    await deck("extensionToggle", { id: gameAccount.id, extensionId: cockpitId });
    await until(() => readGame("document.readyState === 'complete' && typeof window.getRotomItem === 'undefined'"), "disabling the extension clears its injected scripts", 45000);
    await deck("extensionToggle", { id: gameAccount.id, extensionId: cockpitId });
    await until(() => readGame(attached), "enabling the extension restores its page connection", 60000);
    await deck("extensionRemove", { id: gameAccount.id, extensionId: cockpitId });
    await until(() => readGame("document.readyState === 'complete' && typeof window.getRotomItem === 'undefined'"), "removing the extension clears its injected scripts", 45000);
    gamePage.socket.close();
    otherPage.socket.close();
    log("Rotom Sniper connects to the signed-out game on install and enable and leaves unrelated pages loaded");
  }
}
