"use strict";

const $ = (selector) => document.querySelector(selector);

const languageCodes = { "pt-BR": "PT", "en-US": "EN", "es-ES": "ES" };
const staticLabels = [];
let translations = Object.create(null);
let language = "pt-BR";

const bridge = window.chrome?.webview;
const calls = new Map();
const colors = ["ember", "violet", "ocean", "fern", "ochre", "rose"];
const nameParts = new Intl.Segmenter(undefined, { granularity: "grapheme" });
let requestId = 0;
let extensionLoad = 0;
let snapshot = { accounts: [], groups: [] };
let accountList = [];
let accountsById = new Map();
let extensionOverview = [];
let managedExtensionId = "";
let editingAccount = null;
let editingGroupId = "";
let movingGroup = false;
let groupsById = new Map();
const groupTabs = new Map();
const layoutKey = "idledeck.layout";
const layout = readLayout();
let selectedGame = layout.activeTab;
let selectedGroup = layout.activeGroup;
let renderedGroup = null;
let groupMenuAnchor = null;
const hiddenPlacement = { games: [], behind: [] };
const hiddenPlacementKey = JSON.stringify(hiddenPlacement);
let sentPlacement = "";
let placementFrame = 0;
let placingGames = false;
let placementQueued = false;
let hidingGames = false;
let extensionToRemove = null;
let confirmation = null;
let gameStatus = new Map();
let statusFrame = 0;
let chartFrame = 0;
let backgroundReady = [];
let backgroundKey = "";
let savedActivity = new Map();
let detailId = "";
let shortcutAccount = "";
let shortcutLoad = 0;
let revealedGame = "";
let tabDrag = null;
let dragFrame = 0;
let ignoreTabClickUntil = 0;
const resourceHistory = new Map();
const paintedCharts = new WeakMap();
let countFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
const openGames = new Set();
const favicons = new Map();
const startingGames = new Map();
const failedGames = new Map();
let ready = false;
let windowsStartup;
let startupPending = false;
let savingTheme = false;
let gameFpsLimit = 60;
let closeAction = "confirm";

bridge?.addEventListener("message", ({ data }) => {
  if (data.event === "faviconChanged") {
    if (!accountsById.has(data.id)) return;
    if (data.favicon) favicons.set(data.id, data.favicon);
    else favicons.delete(data.id);
    const tabIcon = $(`.desk-tab[data-account="${CSS.escape(data.id)}"] .site-favicon`);
    if (tabIcon) setFavicon(tabIcon, data.favicon);
    updateGroupFavicons();
    return;
  }
  if (data.event === "gameStatus") {
    gameStatus = new Map(data.games.map((game) => [game.id, game]));
    savedActivity = new Map(data.activity.map((activity) => [activity.accountId, activity]));
    if (data.sampled) for (const game of data.games) collectResources(game);
    setText($("#total-usage"), `RAM ${memoryText(data.usage?.bytes)} · CPU ${cpuText(data.usage?.cpu)}`);
    if (!statusFrame) {
      statusFrame = requestAnimationFrame(() => {
        statusFrame = 0;
        updateGameStatus();
      });
    }
    return;
  }
  if (data.event === "confirmExit") {
    void askConfirmation(t("Fechar o GhostDeck?"), t("As abas abertas serão encerradas. Suas contas e configurações ficam salvas."), t("Fechar app"), "exit").catch((error) => toast(t(error.message)));
    return;
  }
  if (data.event === "gameFocused") {
    closeGroupMenu();
    return;
  }
  if (data.event === "activated") {
    if ($("#extensions-dialog").open) void refreshExtensions();
    if ($("#settings-dialog").open) void refreshWindowsStartup();
    return;
  }
  const call = calls.get(data.id);
  if (!call) return;
  clearTimeout(call.timer);
  calls.delete(data.id);
  if (data.ok) call.resolve(data.data);
  else call.reject(new Error(data.error));
});


async function loadTranslations() {
  const response = await fetch("translations.json");
  if (!response.ok) throw new Error("Não foi possível carregar os idiomas.");
  translations = await response.json();

  // Keep references to the dashboard's original labels, before accounts are rendered.
  const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    const initial = node.data;
    const source = initial.trim();
    if (Object.hasOwn(translations, source))
      staticLabels.push(() => { node.data = initial.replace(source, () => t(source)); });
  }
  for (const node of document.querySelectorAll("[aria-label], [title], [placeholder]")) {
    for (const attribute of ["aria-label", "title", "placeholder"]) {
      const source = node.getAttribute(attribute);
      if (Object.hasOwn(translations, source))
        staticLabels.push(() => node.setAttribute(attribute, t(source)));
    }
  }
}

function t(source, ...args) {
  const message = translations[source]?.[language] ?? source;
  return args.length ? message.replace(/\{(\d+)\}/g, (_, index) => String(args[index])) : message;
}

function applyLanguage(value) {
  language = Object.hasOwn(languageCodes, value) ? value : "pt-BR";
  document.documentElement.lang = language;
  countFormat = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });
  for (const update of staticLabels) update();
  setText($("#language-code"), languageCodes[language]);
  for (const option of $("#language-dialog").querySelectorAll("[data-language]"))
    option.setAttribute("aria-pressed", option.dataset.language === language);
}

function invoke(method, payload = {}) {
  if (!bridge) return Promise.reject(new Error(t("Abra o GhostDeck pelo executável para acessar suas contas.")));
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(new Error(t("O painel está demorando a responder. Tente novamente.")));
    }, 60000);
    calls.set(id, { resolve, reject, timer });
    try {
      bridge.postMessage({ id, method, payload });
    } catch (error) {
      clearTimeout(timer);
      calls.delete(id);
      reject(error);
    }
  });
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setText(node, text) {
  const value = String(text);
  if (node.textContent !== value) node.textContent = value;
}

function reconcile(container, accounts, create, update) {
  const remaining = new Map([...container.children].map((node) => [node.dataset.account, node]));
  let position = container.firstElementChild;
  for (const account of accounts) {
    const node = remaining.get(account.id) ?? create(account);
    if (node.dataset.account !== account.id) node.dataset.account = account.id;
    remaining.delete(account.id);
    update(node, account);
    if (node !== position) container.insertBefore(node, position);
    position = node.nextElementSibling;
  }
  for (const node of remaining.values()) node.remove();
}

function icon(name) {
  const symbol = element("span", `icon i-${name}`);
  symbol.setAttribute("aria-hidden", "true");
  return symbol;
}

function button(action, label, style = "secondary", symbol, accountId = "") {
  const node = element("button", `button button-${style}`);
  node.type = "button";
  node.dataset.action = action;
  if (accountId) node.dataset.id = accountId;
  if (symbol) node.append(icon(symbol));
  if (style === "icon") {
    node.title = label;
    node.setAttribute("aria-label", label);
  } else node.append(document.createTextNode(label));
  return node;
}

function activeAccounts() {
  return accountList;
}

function initials(name) {
  const words = name.split(/\s+/u);
  return words.slice(0, 2).map((word) => nameParts.segment(word).containing(0)?.segment ?? "").join("").toLocaleUpperCase(language);
}

function localHost(url) {
  return new URL(url).host;
}

function readLayout() {
  try {
    const saved = JSON.parse(localStorage.getItem(layoutKey) ?? "{}");
    return { library: saved.library !== false, details: saved.details !== false, toolbar: saved.toolbar !== false,
      mode: saved.mode === "grid" ? "grid" : "single",
      activeTab: typeof saved.activeTab === "string" ? saved.activeTab : "",
      activeGroup: typeof saved.activeGroup === "string" ? saved.activeGroup : null,
      tabOrder: Array.isArray(saved.tabOrder) ? [...new Set(saved.tabOrder.filter((id) => typeof id === "string"))] : [] };
  } catch { return { library: true, details: true, toolbar: true, mode: "single", activeTab: "", activeGroup: null, tabOrder: [] }; }
}

function saveLayout() {
  try { localStorage.setItem(layoutKey, JSON.stringify(layout)); }
  catch (error) { toast(t(error.message)); }
}

function accountItem(account) {
  const row = element("div", "account-item");
  const launch = element("button", "account-launch");
  launch.type = "button";
  launch.dataset.action = "play";
  launch.dataset.id = account.id;
  const mark = element("span", "account-mark");
  mark.setAttribute("aria-hidden", "true");
  const label = element("span", "account-text");
  label.append(element("span", "account-name"), element("span", "account-state"));
  launch.append(mark, label);
  const options = button("edit", t("Opções da conta {0}", account.name), "icon", "more", account.id);
  options.classList.add("library-options");
  row.append(launch, options);
  return row;
}

function setOptions(select, options, fallback = "") {
  const previous = select.value;
  select.replaceChildren(...options.map(({ value, label, disabled }) => {
    const item = element("option", "", label);
    item.value = value;
    item.disabled = Boolean(disabled);
    return item;
  }));
  if (options.some((item) => item.value === previous && !item.disabled)) select.value = previous;
  else if (fallback) select.value = fallback;
}

function accountGroup(group) {
  const card = element("section", "account-group");
  const header = element("header", "account-group-header");
  const mark = element("span", "account-group-mark");
  mark.append(icon("folder"));
  const title = button("focusGroup", "", "quiet");
  title.classList.add("group-title");
  title.dataset.groupId = group.id;
  title.append(mark, element("span", "account-group-name", group.name), element("span", "account-group-count"));
  header.append(title);
  if (group.id) {
    const options = button("editGroup", t("Opções do grupo {0}", group.name), "icon", "more", group.id);
    options.classList.add("library-options");
    header.append(options);
  }
  const add = button("add", t("Nova conta"), "quiet", "plus");
  add.classList.add("group-add");
  add.dataset.groupId = group.id;
  add.setAttribute("aria-label", t("Nova conta em {0}", group.name));
  card.append(header, element("div", "account-group-list"), add);
  return card;
}

function markSelected(item, className, active) {
  item.classList.toggle(className, active);
  const control = item.firstElementChild;
  if (active) {
    if (!control.hasAttribute("aria-current")) control.setAttribute("aria-current", "true");
  } else control.removeAttribute("aria-current");
}

function selectAccountIn(container, selector, activeClass, id) {
  const previous = container.querySelector(`${selector}.${activeClass}`);
  const next = id ? container.querySelector(`${selector}[data-account="${CSS.escape(id)}"]`) : null;
  if (previous === next) return;
  if (previous) markSelected(previous, activeClass, false);
  if (next) markSelected(next, activeClass, true);
}

function markGroupSelection() {
  const groupId = CSS.escape(selectedGroup ?? "");
  for (const container of [$("#account-list"), $("#group-shortcuts")]) {
    const previous = container.querySelector('[data-group-id][aria-current="true"]');
    const current = container.querySelector(`[data-action=focusGroup][data-group-id="${groupId}"], .group-shortcut[data-group-id="${groupId}"]`);
    if (current === previous) continue;
    previous?.removeAttribute("aria-current");
    current?.setAttribute("aria-current", "true");
  }
}

function accountGroupId(account) {
  return groupsById.has(account?.groupId) ? account.groupId : "";
}

function faviconImage() {
  const image = element("img", "site-favicon");
  image.alt = "";
  image.hidden = true;
  return image;
}

function setFavicon(image, favicon) {
  if (image.hidden === !favicon && image.getAttribute("src") === (favicon || null)) return;
  if (favicon) image.src = favicon;
  else image.removeAttribute("src");
  image.hidden = !favicon;
}

function updateGroupFavicons() {
  const first = new Map();
  for (const id of layout.tabOrder) {
    const account = accountsById.get(id);
    if (!account || !openGames.has(id)) continue;
    const groupId = accountGroupId(account);
    if (!first.has(groupId)) first.set(groupId, id);
  }
  for (const control of $("#group-shortcuts").children)
    setFavicon(control.querySelector(".site-favicon"), favicons.get(first.get(control.dataset.groupId)));
}

function renderAccounts(accounts, focused) {
  setText($("#account-count"), accounts.length);
  const groups = new Map(snapshot.groups.map((group) => [group.id, { ...group, accounts: [] }]));
  const ungrouped = { id: "", name: t("Sem grupo"), accounts: [] };
  for (const account of accounts) (groups.get(accountGroupId(account)) ?? ungrouped).accounts.push(account);
  if (ungrouped.accounts.length) groups.set(ungrouped.id, ungrouped);
  $("#library-empty").hidden = groups.size > 0;
  reconcile($("#account-list"), groups.values(), accountGroup, (card, group) => {
    const title = card.querySelector(".group-title");
    setText(title.querySelector(".account-group-name"), group.name);
    title.title = group.name;
    const editGroup = card.querySelector("[data-action=editGroup]");
    if (editGroup) {
      editGroup.title = t("Opções do grupo {0}", group.name);
      editGroup.setAttribute("aria-label", editGroup.title);
    }
    const add = card.querySelector(".group-add");
    add.lastChild.data = t("Nova conta");
    add.setAttribute("aria-label", t("Nova conta em {0}", group.name));
    const count = card.querySelector(".account-group-count");
    setText(count, group.accounts.length);
    count.title = group.accounts.length === 1 ? t("1 conta") : t("{0} contas", group.accounts.length);
    reconcile(card.querySelector(".account-group-list"), group.accounts, accountItem, (row, account) => {
      const active = account.id === focused?.id;
      row.className = `account-item tone-${account.color}${active ? " is-selected" : ""}`;
      row.firstElementChild.setAttribute("aria-label", t("Abrir {0}", account.name));
      markSelected(row, "is-selected", active);
      setText(row.querySelector(".account-mark"), initials(account.name));
      const name = row.querySelector(".account-name");
      setText(name, account.name);
      name.title = `${account.name} · ${localHost(account.url)}`;
      const edit = row.lastElementChild;
      edit.title = t("Opções da conta {0}", account.name);
      edit.setAttribute("aria-label", edit.title);
    });
  });
  reconcile($("#group-shortcuts"), groups.values(), (group) => {
    const control = button("openGroupMenu", "", "icon", group.id ? undefined : "folder");
    control.classList.add("group-shortcut");
    control.dataset.groupId = group.id;
    control.setAttribute("popovertarget", "group-menu");
    control.setAttribute("aria-controls", "group-menu");
    control.setAttribute("aria-expanded", "false");
    if (group.id) control.append(element("span", "group-shortcut-label"));
    control.append(faviconImage());
    return control;
  }, (control, group) => {
    control.title = group.name;
    control.setAttribute("aria-label", group.name);
    if (group.id) setText(control.firstElementChild, initials(group.name));
  });
  updateGroupFavicons();
  const archived = snapshot.accounts.filter((account) => account.archived).length;
  $("#archive-button").hidden = archived === 0;
  $("#archive-count").textContent = archived;
  markGroupSelection();
}

function renderDetails(account) {
  detailId = account?.id ?? "";
  $("#no-details").hidden = Boolean(account);
  $("#account-details").hidden = !account;
  if (!account) return;
  const open = openGames.has(account.id);
  $("#detail-profile").className = `detail-profile tone-${account.color}`;
  $("#detail-avatar").textContent = initials(account.name);
  $("#detail-name").textContent = account.name;
  $("#detail-host").textContent = localHost(account.url);
  $("#detail-host").title = account.url;
  $("#detail-reload").hidden = !open;
  $("#detail-home").hidden = !open;
  $("#detail-detach").hidden = !open;
  $("#detail-pause").hidden = !open;
  $("#detail-audio").setAttribute("aria-pressed", account.muted === true);
  $("#detail-audio .icon").className = `icon i-${account.muted ? "muted" : "audio"}`;
  $("#detail-audio span:last-child").textContent = account.muted ? t("Sem áudio") : t("Áudio ligado");
  $("#detail-audio").title = account.muted ? t("Ativar áudio da conta") : t("Silenciar áudio da conta");
  document.querySelectorAll(".detail-controls [data-action]").forEach((control) => { control.dataset.id = account.id; });
}

function memoryText(bytes) {
  return Number.isFinite(bytes) ? `${countFormat.format(Math.round(bytes / (1024 * 1024)))} MB` : "—";
}

function cpuText(cpu) {
  return Number.isFinite(cpu) ? `${countFormat.format(cpu)}%` : "—";
}

function collectResources(game) {
  if (!game.usage) return;
  const points = resourceHistory.get(game.id) ?? [];
  points.push(game.usage);
  if (points.length > 24) points.shift();
  resourceHistory.set(game.id, points);
}

function drawHistory(canvas, values, maximum) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpi = window.devicePixelRatio;
  const key = `${width}:${height}:${dpi}:${document.documentElement.dataset.theme}:${values.join(",")}`;
  if (paintedCharts.get(canvas) === key) return;
  paintedCharts.set(canvas, key);
  const pixelWidth = Math.round(width * dpi);
  const pixelHeight = Math.round(height * dpi);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const context = canvas.getContext("2d");
  context.setTransform(dpi, 0, 0, dpi, 0, 0);
  context.clearRect(0, 0, width, height);
  const palette = getComputedStyle(canvas);
  context.strokeStyle = palette.getPropertyValue("--chart-axis").trim();
  context.beginPath();
  context.moveTo(0, height - 1);
  context.lineTo(width, height - 1);
  context.stroke();
  if (values.length < 2) return;
  const scale = Math.max(maximum, ...values);
  context.beginPath();
  context.strokeStyle = palette.getPropertyValue("--chart-line").trim();
  values.forEach((point, index) => {
    const x = index * (width - 1) / (values.length - 1);
    const y = height - 2 - point / scale * (height - 4);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.stroke();
}

function activityText(seconds) {
  const minutes = Math.floor((seconds || 0) / 60);
  return minutes < 60 ? t("{0} min ativa", minutes) : t("{0} h {1} min ativa", Math.floor(minutes / 60), minutes % 60);
}

function connectionText(game) {
  if (game?.state === "recovering") return game.retrySeconds ? t("Reconectando em {0}s", game.retrySeconds) : t("Reconectando…");
  if (game?.state === "paused") return t("Aba pausada");
  if (game?.state === "loading") return t("Carregando…");
  if (game?.state === "error") return t("Falha ao carregar");
  return game?.detached ? t("Janela destacada") : t("Aba aberta");
}

function scheduleCharts() {
  if (chartFrame || !layout.details) return;
  chartFrame = requestAnimationFrame(() => {
    chartFrame = 0;
    if (!layout.details || !detailId) return;
    const trend = openGames.has(detailId) ? resourceHistory.get(detailId) ?? [] : [];
    drawHistory($("#ram-chart"), trend.map((point) => point.bytes).filter(Number.isFinite), 128 * 1024 * 1024);
    drawHistory($("#cpu-chart"), trend.map((point) => point.cpu).filter(Number.isFinite), 5);
  });
}

function updateSidebarStatus() {
  for (const row of $("#account-list").querySelectorAll(".account-item")) {
    const id = row.dataset.account;
    const game = gameStatus.get(id);
    const opened = openGames.has(id);
    const failed = failedGames.has(id);
    const loading = startingGames.has(id);
    const state = opened ? game?.state ?? "ready" : failed ? "error" : loading ? "loading" : "idle";
    const label = row.querySelector(".account-state");
    if (label.dataset.state !== state) label.dataset.state = state;
    setText(label, opened ? connectionText(game) : failed ? t("Falha ao abrir") : loading ? t("Carregando…") : t("Aguardando"));
  }
}

function updateGameStatus(updateAccounts = true) {
  if (updateAccounts) updateSidebarStatus();
  const game = gameStatus.get(detailId);
  const opened = openGames.has(detailId);
  if (detailId) {
    setText($("#detail-status"), opened ? connectionText(game) : failedGames.has(detailId) ? t("Falha ao abrir") : t("Carregando…"));
    const detailStatus = $(".detail-status");
    const state = opened ? game?.state ?? "ready" : failedGames.has(detailId) ? "error" : "loading";
    if (detailStatus.dataset.state !== state) detailStatus.dataset.state = state;
    setText($("#detail-detach span:last-child"), game?.detached ? t("Reintegrar") : t("Destacar"));
    const paused = game?.state === "paused";
    const pauseIcon = $("#detail-pause .icon");
    const pauseClass = `icon i-${paused ? "play" : "pause"}`;
    if (pauseIcon.className !== pauseClass) pauseIcon.className = pauseClass;
    setText($("#detail-pause span:last-child"), paused ? t("Retomar") : t("Pausar"));
    const pause = $("#detail-pause");
    if (pause.getAttribute("aria-pressed") !== String(paused)) pause.setAttribute("aria-pressed", paused);
    setText($("#tab-ram"), memoryText(game?.usage?.bytes));
    setText($("#tab-cpu"), cpuText(game?.usage?.cpu));
    const activity = game?.activity ?? savedActivity.get(detailId);
    setText($("#activity-time"), activityText(activity?.seconds));
    const interrupted = activity?.interruptions ?? 0;
    const recovered = activity?.recoveries ?? 0;
    setText($("#activity-reconnect"), [t(interrupted === 1 ? "{0} interrupção" : "{0} interrupções", interrupted),
      t(recovered === 1 ? "{0} recuperação" : "{0} recuperações", recovered)].join(" · "));
    scheduleCharts();
  }
  let placementChanged = false;
  for (const tile of $("#game-stage").querySelectorAll("[data-game-id]")) {
    const id = tile.dataset.gameId;
    const status = gameStatus.get(id);
    const state = status?.state;
    const open = openGames.has(id);
    const failure = failedGames.get(id);
    let key = open ? "page" : "opening";
    if (failure) key = "failed";
    else if (open && status?.detached) key = "detached";
    else if (open && (state === "paused" || state === "recovering")) key = state;
    if (tile.dataset.cover === key && tile.dataset.language === language) {
      if (key === "recovering") setText(tile.querySelector(".retry-countdown"), connectionText(status));
      continue;
    }
    tile.dataset.cover = key;
    tile.dataset.language = language;
    tile.toggleAttribute("data-covered", key !== "page");
    placementChanged = true;
    if (key === "page" || key === "opening") {
      tile.textContent = key === "opening" ? t("Carregando jogo…") : "";
      continue;
    }
    const notice = element("div", "game-overlay");
    const title = key === "failed" ? t("Não foi possível abrir o jogo") : key === "detached" ? t("Janela destacada") : key === "paused" ? t("Aba pausada") : t("Conexão interrompida");
    notice.append(element("strong", "", title));
    if (key === "failed") {
      notice.append(element("span", "", t(failure)), button("play", t("Tentar novamente"), "secondary", "refresh", id));
    } else if (key === "detached") notice.append(button("gameDetach", t("Reintegrar aba"), "secondary", "detach", id));
    else if (key === "paused") notice.append(button("gamePause", t("Retomar"), "secondary", "play", id));
    else {
      notice.append(element("span", "retry-countdown", connectionText(status)));
      notice.append(button("gameReload", t("Tentar agora"), "secondary", "refresh", id));
    }
    tile.replaceChildren(notice);
  }
  const ready = [...openGames].filter((id) => {
    const status = gameStatus.get(id);
    return status?.state === "ready" && !status.detached;
  });
  const key = ready.join(",");
  if (key !== backgroundKey) {
    backgroundKey = key;
    backgroundReady = ready;
    placementChanged = true;
  }
  if (placementChanged) schedulePlacement();
}

function renderLayout(updateAccounts = true) {
  const { library, details, toolbar } = layout;
  const showToolbar = toolbar && openGames.has(selectedGame);
  const desk = $("#desk-layout");
  desk.classList.toggle("has-library", library);
  desk.classList.toggle("has-details", details);
  desk.classList.toggle("has-toolbar", showToolbar);
  $("#library").inert = !library;
  $("#group-rail").hidden = library;
  if (library) closeGroupMenu();
  $("#details").inert = !details;
  $("#desk-actions").inert = !showToolbar;
  $(".top-tools [data-action=toggleLibrary]").setAttribute("aria-pressed", library);
  $(".top-tools [data-action=toggleDetails]").setAttribute("aria-pressed", details);
  $(".top-tools [data-action=toggleToolbar]").setAttribute("aria-pressed", toolbar);
  updateGameStatus(updateAccounts);
  schedulePlacement();
}

function renderInstallTargets(preferred = $("#install-target input:checked")?.value) {
  const accounts = activeAccounts();
  $("#extension-tools").hidden = accounts.length === 0;
  $("#empty-extensions").hidden = !ready || accounts.length > 0;
  const targets = [{ id: "all", name: t("Todas as contas") }, ...accounts];
  const selected = targets.some((item) => item.id === preferred) ? preferred : accounts[0]?.id;
  $("#install-target").replaceChildren(...targets.map(({ id, name }) => {
    const label = element("label", "install-chip");
    const input = element("input", "sr-only");
    input.type = "radio";
    input.name = "target";
    input.value = id;
    input.checked = id === selected;
    input.required = true;
    label.append(input, element("span", "", name));
    return label;
  }));
}

function applySnapshot(data) {
  snapshot = data;
  groupsById = new Map(snapshot.groups.map((group) => [group.id, group]));
  accountList = snapshot.accounts.filter((account) => !account.archived);
  accountsById = new Map(accountList.map((account) => [account.id, account]));
  renderInstallTargets();
  const activeIds = new Set(accountsById.keys());
  const knownIds = new Set(snapshot.accounts.map((account) => account.id));
  const order = layout.tabOrder.filter((id) => knownIds.has(id));
  const orderedIds = new Set(order);
  for (const id of activeIds) if (!orderedIds.has(id)) order.push(id);
  if (order.length !== layout.tabOrder.length || order.some((id, index) => id !== layout.tabOrder[index])) {
    layout.tabOrder = order;
    saveLayout();
  }
  for (const id of openGames) if (!activeIds.has(id)) openGames.delete(id);
  for (const id of favicons.keys()) if (!activeIds.has(id)) favicons.delete(id);
  for (const id of failedGames.keys()) if (!activeIds.has(id)) failedGames.delete(id);
  for (const id of resourceHistory.keys()) if (!activeIds.has(id)) resourceHistory.delete(id);
  renderWorkspace();
}

async function showExtensions(accountId) {
  renderInstallTargets(accountId || selectedGame);
  showExtensionIssues([]);
  await showDialog($("#extensions-dialog"));
  await refreshExtensions(true);
}

function createTab(account) {
  const tab = element("div", "desk-tab");
  const select = button("focusGame", "", "quiet", null, account.id);
  select.classList.add("desk-tab-select");
  select.setAttribute("aria-keyshortcuts", "Alt+Shift+ArrowLeft Alt+Shift+ArrowRight");
  const avatar = element("span", "desk-avatar");
  avatar.setAttribute("aria-hidden", "true");
  avatar.append(element("span"), faviconImage());
  select.replaceChildren(avatar, element("span", "desk-tab-name"));
  tab.append(select, button("deleteAccount", "", "icon", "close", account.id));
  return tab;
}

function updateTab(tab, account) {
  tab.className = `desk-tab tone-${account.color}${account.id === selectedGame ? " active" : ""}`;
  const select = tab.firstElementChild;
  select.title = account.name;
  markSelected(tab, "active", account.id === selectedGame);
  setText(tab.querySelector(".desk-avatar > span"), initials(account.name));
  setFavicon(tab.querySelector(".site-favicon"), favicons.get(account.id));
  setText(tab.querySelector(".desk-tab-name"), account.name);
  const close = tab.lastElementChild;
  close.title = t("Excluir conta de {0}", account.name);
  close.setAttribute("aria-label", close.title);
}

function createTile(account) {
  const tile = element("article", "game-tile");
  const viewport = element("div", "game-viewport", t("Carregando jogo…"));
  viewport.dataset.gameId = account.id;
  tile.append(element("h2", "tile-heading"), viewport);
  return tile;
}

function rememberTabOrder(rail) {
  const current = [...rail.children].map((tab) => tab.dataset.account);
  const opened = new Set(current);
  let index = 0;
  layout.tabOrder = layout.tabOrder.map((id) => opened.has(id) ? current[index++] : id);
  saveLayout();
  renderWorkspace();
}

function moveTab(rail, tab, before, dragged = null) {
  if (tab.nextElementSibling === before) return;
  const animated = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const previous = animated ? [...rail.children].filter((item) => item !== dragged)
    .map((item) => [item, item.getBoundingClientRect().left]) : [];
  rail.insertBefore(tab, before);
  for (const [item, left] of previous) {
    for (const animation of item.getAnimations()) if (animation.id === "tab-move") animation.cancel();
    const shift = left - item.getBoundingClientRect().left;
    if (Math.abs(shift) < 1) continue;
    item.animate([{ transform: `translateX(${shift}px)` }, { transform: "translateX(0)" }],
      { id: "tab-move", duration: 160, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}

function paintTabDrag() {
  dragFrame = 0;
  const drag = tabDrag;
  if (!drag?.active) return;
  const { rail, tab, x, grab } = drag;
  const bounds = rail.getBoundingClientRect();
  const scrollBefore = rail.scrollLeft;
  const edge = 22;
  if (x < bounds.left + edge) rail.scrollLeft -= 10;
  else if (x > bounds.right - edge) rail.scrollLeft += 10;

  const origin = bounds.left - rail.scrollLeft;
  const center = x - grab + tab.offsetWidth / 2;
  const before = [...rail.children].find((item) => item !== tab && center < origin + item.offsetLeft + item.offsetWidth / 2) ?? null;
  moveTab(rail, tab, before, tab);
  const left = Math.max(bounds.left - 18, Math.min(bounds.right - tab.offsetWidth + 18, x - grab));
  tab.style.transform = `translateX(${left - origin - tab.offsetLeft}px)`;
  if (rail.scrollLeft !== scrollBefore) dragFrame = requestAnimationFrame(paintTabDrag);
}

function finishTabDrag(commit) {
  const drag = tabDrag;
  tabDrag = null;
  if (!drag?.active) return;
  if (dragFrame) cancelAnimationFrame(dragFrame);
  dragFrame = 0;
  const { rail, tab, pointer, original } = drag;
  if (rail.hasPointerCapture(pointer)) rail.releasePointerCapture(pointer);
  tab.style.removeProperty("transform");
  tab.classList.remove("is-dragged");
  rail.classList.remove("is-dragging");
  ignoreTabClickUntil = performance.now() + 130;
  if (commit) rememberTabOrder(rail);
  else for (const node of original) rail.append(node);
}

function setupTabReordering() {
  const rail = $("#desk-tabs");
  rail.addEventListener("pointerdown", (event) => {
    const tab = event.target.closest(".desk-tab-select")?.closest(".desk-tab");
    if (!tab || event.button !== 0 || !event.isPrimary || rail.children.length < 2) return;
    tabDrag = { rail, tab, start: event.clientX, x: event.clientX, grab: event.clientX - tab.getBoundingClientRect().left,
      pointer: event.pointerId, original: [...rail.children], active: false };
  });
  document.addEventListener("pointermove", (event) => {
    const drag = tabDrag;
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    if (!drag.active) {
      if (Math.abs(drag.x - drag.start) < 5) return;
      drag.active = true;
      rail.setPointerCapture(drag.pointer);
      drag.tab.classList.add("is-dragged");
      rail.classList.add("is-dragging");
    }
    if (!dragFrame) dragFrame = requestAnimationFrame(paintTabDrag);
  });
  document.addEventListener("pointerup", (event) => {
    if (tabDrag?.pointer !== event.pointerId) return;
    if (tabDrag.active && dragFrame) {
      cancelAnimationFrame(dragFrame);
      paintTabDrag();
    }
    finishTabDrag(true);
  });
  document.addEventListener("pointercancel", (event) => { if (tabDrag?.pointer === event.pointerId) finishTabDrag(false); });
  rail.addEventListener("lostpointercapture", (event) => { if (tabDrag?.pointer === event.pointerId) finishTabDrag(false); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && tabDrag?.active) {
      event.preventDefault();
      finishTabDrag(false);
    }
  });
  rail.addEventListener("keydown", (event) => {
    if (!event.altKey || !event.shiftKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const select = event.target.closest(".desk-tab-select");
    const tab = select?.closest(".desk-tab");
    if (!tab) return;
    const previous = event.key === "ArrowLeft";
    const neighbor = previous ? tab.previousElementSibling : tab.nextElementSibling;
    if (!neighbor) return;
    event.preventDefault();
    moveTab(rail, tab, previous ? neighbor : neighbor.nextElementSibling);
    rememberTabOrder(rail);
    select.focus({ preventScroll: true });
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

function renderWorkspace({ selectionOnly = false } = {}) {
  const allGames = layout.tabOrder.map((id) => accountsById.get(id)).filter(Boolean);
  const requested = accountsById.get(selectedGame);
  const ungroupedAvailable = !groupsById.size || allGames.some((account) => !accountGroupId(account));
  if (!groupsById.has(selectedGroup) && (selectedGroup !== "" || !ungroupedAvailable)) {
    selectedGroup = requested ? accountGroupId(requested) : snapshot.groups[0]?.id ?? "";
  }
  const games = allGames.filter((account) => accountGroupId(account) === selectedGroup);
  const active = requested && accountGroupId(requested) === selectedGroup ? requested : games[0] ?? null;
  selectedGame = active?.id ?? "";
  if (selectedGame) groupTabs.set(selectedGroup, selectedGame);
  if (layout.activeTab !== selectedGame || layout.activeGroup !== selectedGroup) {
    layout.activeTab = selectedGame;
    layout.activeGroup = selectedGroup;
    saveLayout();
  }

  const groupChanged = renderedGroup !== selectedGroup;
  renderedGroup = selectedGroup;
  if (!selectionOnly) {
    renderAccounts(allGames, active);
    setText($("#session-count"), allGames.length === 1 ? t("1 conta aberta") : t("{0} contas abertas", allGames.length));
  } else {
    selectAccountIn($("#account-list"), ".account-item", "is-selected", selectedGame);
    if (groupChanged) markGroupSelection();
  }
  if (groupChanged && tabDrag?.active) finishTabDrag(false);
  if (!tabDrag?.active) {
    if (groupChanged || !selectionOnly) reconcile($("#desk-tabs"), games, createTab, updateTab);
    else selectAccountIn($("#desk-tabs"), ".desk-tab", "active", selectedGame);
  }
  renderDetails(active);
  $("#desk-host").textContent = active ? localHost(active.url) : "";
  $("#desk-host").title = active?.url ?? "";
  const zoom = active?.zoom || 100;
  $("#zoom-value").textContent = `${zoom}%`;
  document.querySelectorAll("[data-action=zoomPreset]").forEach((control) => control.setAttribute("aria-pressed", Number(control.dataset.zoom) === zoom));
  $("[data-action=singleMode]").setAttribute("aria-pressed", layout.mode === "single");
  $("[data-action=gridMode]").setAttribute("aria-pressed", layout.mode === "grid");
  if (revealedGame !== selectedGame) {
    revealedGame = selectedGame;
    $(".desk-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const stage = $("#game-stage");
  const grid = layout.mode === "grid" && games.length > 1;
  $("#empty-accounts").hidden = Boolean(active);
  stage.hidden = !active;
  stage.classList.toggle("is-grid", grid);
  stage.classList.toggle("is-dense", grid && games.length > 4);
  if (!grid && active && stage.children.length === 1) {
    const tile = stage.firstElementChild;
    if (tile.dataset.account !== active.id) {
      tile.dataset.account = active.id;
      const viewport = tile.querySelector(".game-viewport");
      viewport.dataset.gameId = active.id;
      delete viewport.dataset.cover;
    }
  }
  if (!grid || !selectionOnly || groupChanged) {
    reconcile(stage, grid ? games : active ? [active] : [], createTile, (tile, account) => {
      tile.className = `game-tile tone-${account.color}`;
      const heading = tile.firstElementChild;
      setText(heading, account.name);
      heading.hidden = !grid;
    });
  }
  renderLayout(!selectionOnly);
  void refreshShortcuts();
}

function physicalBounds(node) {
  const bounds = node.getBoundingClientRect();
  const scale = window.devicePixelRatio;
  const x = Math.round(bounds.left * scale);
  const y = Math.round(bounds.top * scale);
  return { x, y, width: Math.round(bounds.right * scale) - x, height: Math.round(bounds.bottom * scale) - y };
}

function gamePlacement() {
  if (hidingGames || document.querySelector("dialog[open]")) return [];
  return [...document.querySelectorAll("[data-game-id]:not([data-covered])")]
    .map((node) => ({ id: node.dataset.gameId, ...physicalBounds(node) }));
}

function applyPlacement() {
  if (placingGames) { placementQueued = true; return; }
  const games = gamePlacement();
  const foreground = new Set(games.map((game) => game.id));
  const behind = hidingGames || document.querySelector("dialog[open]") ? []
    : backgroundReady.filter((id) => !foreground.has(id));
  const menu = $("#group-menu");
  const placement = { games, behind, overlay: menu.matches(":popover-open") ? physicalBounds(menu) : undefined };
  const key = JSON.stringify(placement);
  if (key === sentPlacement) return;
  sentPlacement = key;
  placingGames = true;
  void invoke("placeGames", placement).catch((error) => {
    if (sentPlacement === key) sentPlacement = "";
    if (ready) toast(t(error.message));
  }).finally(() => {
    placingGames = false;
    if (placementQueued) {
      placementQueued = false;
      schedulePlacement();
    }
  });
}

function schedulePlacement() {
  if (placingGames) { placementQueued = true; return; }
  if (placementFrame) return;
  placementFrame = requestAnimationFrame(() => {
    placementFrame = 0;
    applyPlacement();
  });
}

async function showDialog(dialog) {
  if (dialog.open) return;
  closeGroupMenu();
  try {
    if (gamePlacement().length > 0 || (sentPlacement && sentPlacement !== hiddenPlacementKey)) {
      hidingGames = true;
      sentPlacement = hiddenPlacementKey;
      await invoke("placeGames", hiddenPlacement);
    }
    dialog.showModal();
  } finally {
    hidingGames = false;
    schedulePlacement();
  }
}

async function askConfirmation(title, description, label, command, id) {
  const dialog = $("#confirm-action-dialog");
  if (dialog.open) return;
  confirmation = { command, id };
  $("#confirm-action-title").textContent = title;
  $("#confirm-action-description").textContent = description;
  $("#confirm-action-error").hidden = true;
  const control = $("#perform-confirmed");
  control.textContent = label;
  control.classList.toggle("is-danger", command === "deleteAccount" || command === "deleteGroup");
  await showDialog(dialog);
}

async function showAccountDialog(account, requestedGroup) {
  if (!ready) return;
  editingAccount = account ?? null;
  const form = $("#account-form");
  form.reset();
  $("#account-dialog-title").textContent = account ? t("Editar conta") : t("Nova conta");
  $("#save-account").textContent = account ? t("Salvar alterações") : t("Criar conta");
  $("#archive-account").hidden = !account;
  $("#account-error").hidden = true;
  $("#account-name").value = account?.name ?? "";
  const groups = snapshot.groups;
  const groupId = account ? accountGroupId(account) : requestedGroup ?? selectedGroup ?? "";
  const group = $("#account-group");
  setOptions(group, [{ value: "", label: t("Sem grupo") }, ...groups.map(({ id, name }) => ({ value: id, label: name }))]);
  group.value = groups.some(({ id }) => id === groupId) ? groupId : "";
  $("#account-group-field").hidden = groups.length === 0;
  $("#account-url").value = account?.url ?? activeAccounts().findLast((item) => (item.groupId ?? "") === group.value)?.url ?? "";
  const color = account?.color ?? colors[activeAccounts().length % colors.length];
  form.elements.color.value = color;
  await showDialog($("#account-dialog"));
}

function renderArchives() {
  const rows = snapshot.accounts.filter((account) => account.archived).map((account) => {
    const row = element("div", "archive-row");
    const label = element("div", "");
    label.append(element("h3", "", account.name), element("p", "", localHost(account.url)));
    row.append(label, button("restore", t("Restaurar"), "secondary", null, account.id),
      button("deleteAccount", t("Excluir {0}", account.name), "icon", "trash", account.id));
    return row;
  });
  $("#archive-list").replaceChildren(...rows);
  if (rows.length === 0 && $("#archive-dialog").open) $("#archive-dialog").close();
}

function startGame(id, automatic = false) {
  if (!accountsById.has(id)) return;
  const starting = startingGames.get(id);
  if (starting) return automatic ? starting.catch(() => {}) : starting;
  if (failedGames.delete(id)) updateGameStatus();
  const pending = invoke("openGame", { id, automatic }).then(() => {
    if (accountsById.has(id)) openGames.add(id);
  }).catch((error) => {
    if (accountsById.has(id)) failedGames.set(id, error.message);
    if (!automatic) throw error;
  }).finally(() => {
    startingGames.delete(id);
    updateGroupFavicons();
    if (id === selectedGame) {
      renderDetails(accountsById.get(id));
      renderLayout();
      void refreshShortcuts();
    } else updateGameStatus();
  });
  startingGames.set(id, pending);
  return pending;
}

function closeGroupMenu() {
  const menu = $("#group-menu");
  if (menu.matches(":popover-open")) menu.hidePopover();
  groupMenuAnchor?.setAttribute("aria-expanded", "false");
  groupMenuAnchor = null;
}

function positionGroupMenu() {
  if (!groupMenuAnchor) return;
  const anchor = groupMenuAnchor.getBoundingClientRect();
  const shortcuts = $("#group-shortcuts").getBoundingClientRect();
  if (anchor.bottom <= shortcuts.top || anchor.top >= shortcuts.bottom) {
    closeGroupMenu();
    return;
  }
  const menu = $("#group-menu");
  menu.style.left = `${$("#group-rail").getBoundingClientRect().right + 8}px`;
  menu.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - menu.offsetHeight - 36))}px`;
  schedulePlacement();
}

function openGroupMenu(anchor) {
  const sameGroup = groupMenuAnchor === anchor && $("#group-menu").matches(":popover-open");
  closeGroupMenu();
  if (sameGroup) return;

  const id = anchor.dataset.groupId;
  const accounts = layout.tabOrder.map((accountId) => accountsById.get(accountId))
    .filter((account) => account && accountGroupId(account) === id);
  $("#group-menu-title").textContent = anchor.title;
  $("#group-menu-empty").hidden = accounts.length !== 0;
  const pages = accounts.map((account) => {
    const control = button("playGroupPage", "", "quiet", undefined, account.id);
    control.classList.add("group-page", `tone-${account.color}`);
    if (account.id === selectedGame) control.setAttribute("aria-current", "page");
    const mark = element("span", "account-mark", initials(account.name));
    mark.setAttribute("aria-hidden", "true");
    const label = element("span", "group-page-label");
    label.append(element("span", "group-page-name", account.name), element("span", "group-page-host", localHost(account.url)));
    control.replaceChildren(mark, label);
    return control;
  });
  $("#group-menu-pages").replaceChildren(...pages);

  const menu = $("#group-menu");
  groupMenuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  menu.showPopover({ source: anchor });
  positionGroupMenu();
  (menu.querySelector('[aria-current="page"]') ?? pages[0] ?? menu.querySelector("[data-action=closeGroupMenu]")).focus();
}

function selectGroup(id) {
  if (id === selectedGroup) return;
  selectedGroup = id;
  selectedGame = groupTabs.get(id) ?? "";
  renderWorkspace({ selectionOnly: true });
}

async function playAccount(id) {
  const account = accountsById.get(id);
  if (!account) return;
  selectedGroup = accountGroupId(account);
  selectedGame = id;
  renderWorkspace({ selectionOnly: true });
  await startGame(id);
}

function renderGroupOrder() {
  const index = snapshot.groups.findIndex((group) => group.id === editingGroupId);
  $("#group-order").hidden = index < 0;
  if (index < 0) return;
  setText($("#group-position"), t("{0} de {1}", index + 1, snapshot.groups.length));
  $('#group-order [data-direction="up"]').disabled = movingGroup || index === 0;
  $('#group-order [data-direction="down"]').disabled = movingGroup || index === snapshot.groups.length - 1;
}

function showGroupDialog(group) {
  editingGroupId = group?.id ?? "";
  $("#group-form").reset();
  setText($("#group-dialog-title"), group ? t("Editar grupo") : t("Novo grupo"));
  setText($("#save-group"), group ? t("Salvar alterações") : t("Criar grupo"));
  $("#group-name").value = group?.name ?? "";
  $("#delete-group").hidden = !group;
  $("#group-error").hidden = true;
  renderGroupOrder();
  return showDialog($("#group-dialog"));
}

async function restoreTabs() {
  const order = [selectedGame, ...layout.tabOrder.filter((id) => id !== selectedGame)];
  for (const id of order) if (id && !openGames.has(id)) await startGame(id, true);
}

function selectedZoom() {
  return activeAccounts().find((account) => account.id === selectedGame)?.zoom || 100;
}

async function setZoom(value) {
  if (!selectedGame) return;
  applySnapshot(await invoke("zoomGame", { id: selectedGame, zoom: Math.max(50, Math.min(200, value)) }));
}

function toast(message) {
  const item = element("div", "toast", message);
  $("#toasts").replaceChildren(item);
  setTimeout(() => item.remove(), 5700);
}

function extensionControl(extension, action, title, style, symbol, accountId = "") {
  const control = button(action, title, style, symbol, accountId);
  control.dataset.extensionId = extension.id;
  return control;
}

function extensionRow(extension) {
  const row = element("article", "extension-row");
  row.dataset.extensionId = extension.id;
  const identity = element("div", "extension-identity");
  const mark = element("span", "extension-mark");
  mark.append(icon("puzzle"));
  if (extension.icon) {
    const image = element("img", "");
    image.alt = "";
    image.draggable = false;
    image.addEventListener("load", () => mark.replaceChildren(image), { once: true });
    image.src = extension.icon;
  }
  const label = element("div", "extension-label");
  label.append(element("h3", "", extension.name));
  if (extension.versions.length) {
    const caption = extension.versions.length === 1 ? t("Versão") : t("Versões");
    label.append(element("p", "extension-version", `${caption} ${extension.versions.join(", ")}`));
  }
  identity.append(mark, label);

  const chips = element("div", "extension-chips");
  chips.setAttribute("role", "group");
  chips.setAttribute("aria-label", t("Contas com {0}", extension.name));
  for (const profile of extension.profiles) {
    const toggle = extensionControl(extension, "toggleExtension", "", "quiet", null, profile.accountId);
    toggle.classList.add("extension-chip");
    toggle.title = profile.title;
    toggle.setAttribute("aria-label", profile.title);
    toggle.setAttribute("aria-pressed", profile.isEnabled);
    toggle.append(element("span", "chip-dot"), element("span", "chip-name", profile.accountName));
    chips.append(toggle);
  }

  const tools = element("div", "extension-row-tools");
  const anyEnabled = extension.profiles.some((profile) => profile.isEnabled);
  const bulk = extensionControl(extension, "setExtensionAll", anyEnabled ? t("Desativar em todas") : t("Ativar em todas"), "secondary");
  bulk.dataset.enabled = String(!anyEnabled);
  bulk.title = t("Aplica às contas em que a extensão está instalada");
  tools.append(bulk, extensionControl(extension, "manageExtension", t("Gerenciar"), "quiet", "settings"));
  row.append(identity, chips, tools);
  return row;
}

function renderExtensionProfiles() {
  const dialog = $("#extension-accounts-dialog");
  const extension = extensionOverview.find((item) => item.id === managedExtensionId);
  if (!extension) {
    dialog.close();
    return;
  }
  setText($("#managed-extension-name"), extension.name);
  const rows = extension.profiles.map((profile) => {
    const label = element("div", "extension-profile-label");
    label.append(element("h3", "", profile.accountName), element("p", "", profile.context));
    const actions = element("div", "extension-actions");
    if (profile.hasPopup && profile.isEnabled)
      actions.append(extensionControl(extension, "popup", t("Abrir"), "quiet", "detach", profile.accountId));
    if ((profile.hasOptions || profile.hasPanel) && profile.isEnabled)
      actions.append(extensionControl(extension, "options", profile.hasOptions ? t("Opções") : t("Abrir painel"), "quiet", "settings", profile.accountId));
    actions.append(extensionControl(extension, "confirmRemoveExtension", t("Remover de {0}", profile.accountName), "icon", "trash", profile.accountId));
    const row = element("div", "extension-profile");
    row.append(label, actions);
    return row;
  });
  $("#extension-profile-list").replaceChildren(...rows);
}

function showExtensionIssues(failures) {
  const message = $("#extension-launch-error");
  setText(message, failures.map(({ account, reason }) => `${account} — ${t(reason)}`).join("\n"));
  message.hidden = failures.length === 0;
}

async function setExtensionState(control, enabled, all = false) {
  showExtensionIssues([]);
  const { id, extensionId, action } = control.dataset;
  const result = await invoke("extensionSetState", { id, extensionId, enabled, target: all ? "all" : "account" });
  await Promise.all([refreshExtensions(), refreshShortcuts(true)]);
  if (result.failures.length) showExtensionIssues(result.failures);
  const current = [...$("#extension-list").querySelectorAll("button[data-extension-id]")].find(({ dataset }) =>
    dataset.extensionId === extensionId && dataset.id === id && dataset.action === action);
  current?.focus({ preventScroll: true });
}

async function refreshShortcuts(force = false) {
  const account = openGames.has(selectedGame) ? selectedGame : "";
  if (!force && shortcutAccount === account) return;
  const bar = $("#extension-shortcuts");
  if (shortcutAccount !== account) {
    bar.replaceChildren();
    bar.hidden = true;
  }
  shortcutAccount = account;
  const load = ++shortcutLoad;
  if (!account) return;
  try {
    const { installed } = await invoke("extensions", { id: account });
    if (load !== shortcutLoad) return;
    const shortcuts = installed.filter((item) => item.isEnabled && (item.hasOptions || item.hasPanel || item.hasPopup)).map((item) => {
      const label = item.hasOptions ? t("Opções de {0}", item.name) : item.hasPanel ? t("Abrir painel de {0}", item.name) : t("Abrir {0}", item.name);
      const shortcut = button(item.hasOptions || item.hasPanel ? "options" : "popup", label, "icon", "puzzle", account);
      shortcut.classList.add("extension-shortcut");
      shortcut.dataset.extensionId = item.id;
      if (item.icon) {
        const image = element("img", "");
        image.alt = "";
        image.draggable = false;
        image.addEventListener("load", () => shortcut.replaceChildren(image), { once: true });
        image.src = item.icon;
      }
      return shortcut;
    });
    bar.replaceChildren(...shortcuts);
    bar.hidden = shortcuts.length === 0;
  } catch {
    if (load === shortcutLoad) {
      shortcutAccount = "";
      bar.replaceChildren();
      bar.hidden = true;
    }
  }
}

async function refreshExtensions(showLoading = false) {
  if (!$("#extensions-dialog").open) return;
  const load = ++extensionLoad;
  const list = $("#extension-list");
  const count = $("#extension-count");
  if (!activeAccounts().length) {
    extensionOverview = [];
    return;
  }
  if (showLoading) {
    count.hidden = true;
    list.replaceChildren(element("p", "list-empty", t("Carregando extensões…")));
  }
  try {
    const { installed, failures } = await invoke("extensionOverview");
    if (load !== extensionLoad || !$("#extensions-dialog").open) return;
    const accounts = new Map(activeAccounts().map((account) => [account.id, account]));
    const groups = new Map(snapshot.groups.map((group) => [group.id, group.name]));
    extensionOverview = installed.map((extension) => ({
      ...extension,
      profiles: extension.profiles.flatMap((profile) => {
        const account = accounts.get(profile.accountId);
        if (!account) return [];
        const context = [groups.get(account.groupId), localHost(account.url)].filter(Boolean).join(" · ");
        return [{ ...profile, accountName: account.name, context, title: `${account.name} · ${context}` }];
      })
    })).filter((extension) => extension.profiles.length);
    const rows = extensionOverview.map(extensionRow);
    list.replaceChildren(...(rows.length ? rows : [element("p", "list-empty", t("Nenhuma extensão instalada."))]));
    setText(count, rows.length);
    count.hidden = false;
    if (failures.length) showExtensionIssues(failures);
    if ($("#extension-accounts-dialog").open) renderExtensionProfiles();
  } catch (error) {
    if (load === extensionLoad) {
      count.hidden = true;
      list.replaceChildren(element("p", "list-empty", t(error.message)));
    }
  }
}

function showInstallResult(result) {
  const output = $("#install-result");
  output.classList.toggle("is-error", !result.installed && !result.existing && result.failures.length > 0);
  const notes = [];
  if (result.installed) notes.push(result.installed === 1 ? t("Extensão instalada em 1 conta.")
    : t("Extensão instalada em {0} contas.", result.installed));
  if (result.existing) notes.push(result.existing === 1 ? t("A versão atual já está instalada em 1 conta.")
    : t("A versão atual já está instalada em {0} contas.", result.existing));
  output.replaceChildren(document.createTextNode(notes.join(" ")));
  if (result.failures.length) {
    const issues = element("ul", "");
    for (const failure of result.failures) issues.append(element("li", "", `${failure.account} — ${t(failure.reason)}`));
    output.append(issues);
  }
  output.hidden = false;
}

async function runInstall(url, target) {
  const output = $("#install-result");
  try {
    output.classList.remove("is-error");
    output.textContent = t("Baixando e verificando a extensão…");
    output.hidden = false;
    const response = await invoke("install", { url, target });
    showInstallResult(response);
    await Promise.all([refreshExtensions(), refreshShortcuts(true)]);
    return response;
  } catch (error) {
    output.classList.add("is-error");
    output.textContent = t(error.message);
    output.hidden = false;
    return null;
  }
}

async function refreshWindowsStartup(method = "windowsStartup", payload) {
  if (startupPending) return;
  startupPending = true;
  const toggle = $("#startup-toggle");
  const message = $("#startup-message");
  const failure = $("#windows-startup-error");
  toggle.disabled = true;
  failure.hidden = true;
  try {
    windowsStartup = await invoke(method, payload);
    setText(message, windowsStartup.message ? t(windowsStartup.message) : "");
    message.hidden = !windowsStartup.message;
  } catch (error) {
    setText(failure, t(error.message));
    failure.hidden = false;
  } finally {
    toggle.checked = windowsStartup?.enabled ?? false;
    toggle.disabled = !(windowsStartup?.canChange ?? false);
    startupPending = false;
  }
}

function togglePanel(panel) {
  layout[panel] = !layout[panel];
  saveLayout();
  renderLayout();
}

const layoutActions = new Set(["toggleLibrary", "toggleDetails", "toggleToolbar", "openGroupMenu", "closeGroupMenu"]);
const actions = {
  toggleLibrary: (control) => {
    const inLibrary = control.closest(".library-slot");
    togglePanel("library");
    if (inLibrary) {
      const visibleRail = layout.library ? "#library" : "#group-rail";
      $(`${visibleRail} [data-action=toggleLibrary]`).focus();
    }
  },
  toggleDetails: () => togglePanel("details"),
  toggleToolbar: () => togglePanel("toolbar"),
  extensions: (control) => showExtensions(control.dataset.id),
  data: () => invoke("openData"),
  exit: () => invoke("requestExit"),
  settings: async () => {
    await showDialog($("#settings-dialog"));
    await refreshWindowsStartup();
  },
  openWindowsStartupSettings: () => invoke("openWindowsStartupSettings"),
  language: () => showDialog($("#language-dialog")),
  setLanguage: async (control) => {
    const data = await invoke("setLanguage", { language: control.dataset.language });
    applyLanguage(data.language);
    $("#language-dialog").close();
    applySnapshot(data);
    void refreshShortcuts(true);
  },
  add: (control) => showAccountDialog(null, control.dataset.groupId),
  addGroup: () => showGroupDialog(),
  editGroup: (control) => showGroupDialog(groupsById.get(control.dataset.id)),
  moveGroup: async (control) => {
    if (movingGroup || !editingGroupId) return;
    const id = editingGroupId;
    $("#group-error").hidden = true;
    movingGroup = true;
    renderGroupOrder();
    try {
      applySnapshot(await invoke("moveGroup", { id, direction: control.dataset.direction }));
    } finally {
      movingGroup = false;
      renderGroupOrder();
      if ($("#group-dialog").open && editingGroupId === id) {
        const focus = control.disabled ? $("#group-order button:not(:disabled)") : control;
        focus?.focus({ preventScroll: true });
      }
    }
  },
  focusGroup: (control) => selectGroup(control.dataset.groupId),
  openGroupMenu,
  closeGroupMenu,
  playGroupPage: (control) => {
    const anchor = groupMenuAnchor;
    closeGroupMenu();
    anchor?.focus({ preventScroll: true });
    return playAccount(control.dataset.id);
  },
  deleteGroup: () => {
    const group = groupsById.get(editingGroupId);
    if (!group) return;
    const count = snapshot.accounts.filter((account) => account.groupId === group.id).length;
    const description = count === 0 ? t("O grupo será excluído permanentemente.")
      : t("O grupo e {0} serão excluídos do GhostDeck. As abas, os logins e os dados locais dessas contas serão apagados.",
        count === 1 ? t("1 conta") : t("{0} contas", count));
    return askConfirmation(t("Excluir o grupo {0}?", group.name), description, t("Excluir grupo"), "deleteGroup", group.id);
  },
  edit: (control) => showAccountDialog(activeAccounts().find((account) => account.id === control.dataset.id)),
  close: (control) => control.closest("dialog").close(),
  archives: async () => { renderArchives(); await showDialog($("#archive-dialog")); },
  confirmArchive: () => showDialog($("#confirm-dialog")),
  archive: async () => {
    applySnapshot(await invoke("archiveAccount", { id: editingAccount.id }));
    $("#confirm-dialog").close();
    $("#account-dialog").close();
    if ($("#extensions-dialog").open) await refreshExtensions(true);
    toast(t("Conta arquivada."));
  },
  restore: async (control) => {
    const id = control.dataset.id;
    applySnapshot(await invoke("restoreAccount", { id }));
    renderArchives();
    toast(t("Conta restaurada."));
    void startGame(id, true);
  },
  play: (control) => playAccount(control.dataset.id),
  focusGame: (control) => {
    const id = control.dataset.id;
    if (id !== selectedGame) {
      selectedGame = id;
      renderWorkspace({ selectionOnly: true });
    }
    if (!openGames.has(id) && !failedGames.has(id)) return startGame(id, true);
  },
  deleteAccount: (control) => {
    const account = snapshot.accounts.find((item) => item.id === control.dataset.id);
    if (!account) return;
    return askConfirmation(t("Excluir a conta {0}?", account.name), t("A conta, os logins e os dados locais deste perfil serão apagados do GhostDeck. A aba será fechada. Essa ação é permanente."), t("Excluir conta"), "deleteAccount", account.id);
  },
  confirmAction: async () => {
    const { command, id } = confirmation;
    const dialog = $("#confirm-action-dialog");
    try {
      if (command === "exit") {
        await invoke("confirmExit");
        return;
      }
      const result = await invoke(command, { id });
      applySnapshot(result);
      if (result.failures?.length) throw new Error(t("Ainda faltam excluir estas contas: {0}. Tente novamente.", result.failures.join(", ")));
      dialog.close();
      if (command === "deleteGroup") $("#group-dialog").close();
      if ($("#archive-dialog").open) renderArchives();
      toast(command === "deleteGroup" ? t("Grupo excluído.") : t("Conta excluída."));
    } catch (error) {
      const message = $("#confirm-action-error");
      message.firstElementChild.textContent = t(error.message);
      message.hidden = false;
    }
  },
  singleMode: () => { layout.mode = "single"; saveLayout(); renderWorkspace(); },
  gridMode: () => { layout.mode = "grid"; saveLayout(); renderWorkspace(); },
  gameReload: (control) => invoke("reloadGame", { id: control.dataset.id || selectedGame }),
  gameHome: (control) => invoke("homeGame", { id: control.dataset.id || selectedGame }),
  gameMute: async (control) => applySnapshot(await invoke("muteGame", { id: control.dataset.id })),
  gamePause: (control) => invoke("pauseGame", { id: control.dataset.id }),
  gameDetach: (control) => invoke("detachGame", { id: control.dataset.id }),
  zoomDown: () => setZoom(selectedZoom() - 10),
  zoomUp: () => setZoom(selectedZoom() + 10),
  zoomPreset: (control) => setZoom(Number(control.dataset.zoom)),
  popup: (control) => invoke("extensionPopup", { ...control.dataset }),
  options: (control) => invoke("extensionOptions", { ...control.dataset }),
  toggleExtension: (control) => setExtensionState(control, control.getAttribute("aria-pressed") !== "true"),
  setExtensionAll: (control) => setExtensionState(control, control.dataset.enabled === "true", true),
  manageExtension: (control) => {
    managedExtensionId = control.dataset.extensionId;
    $("#extension-accounts-dialog .inline-error").hidden = true;
    renderExtensionProfiles();
    return showDialog($("#extension-accounts-dialog"));
  },
  confirmRemoveExtension: (control) => {
    extensionToRemove = { id: control.dataset.id, extensionId: control.dataset.extensionId };
    const extension = extensionOverview.find((item) => item.id === extensionToRemove.extensionId);
    const profile = extension?.profiles.find((item) => item.accountId === extensionToRemove.id);
    $("#remove-extension-name").textContent = [extension?.name, profile?.accountName].filter(Boolean).join(" · ");
    $("#extension-remove-error").hidden = true;
    return showDialog($("#remove-extension-dialog"));
  },
  removeExtension: async () => {
    await invoke("extensionRemove", extensionToRemove);
    $("#remove-extension-dialog").close();
    await Promise.all([refreshExtensions(), refreshShortcuts(true)]);
    toast(t("Extensão removida da conta."));
  }
};

document.addEventListener("click", async (event) => {
  const control = event.target.closest("button[data-action]");
  if (!control || control.disabled) return;
  const name = control.dataset.action;
  if (name === "focusGame" && event.detail > 0 && performance.now() < ignoreTabClickUntil) return;
  const action = actions[name];
  if (!action) return;
  if (name === "openGroupMenu") event.preventDefault();
  const waitForAction = !["focusGame", "play", "moveGroup"].includes(name) && !layoutActions.has(name);
  if (waitForAction) control.disabled = true;
  try { await action(control); }
  catch (error) {
    const dialog = control.closest("#extensions-dialog, #extension-accounts-dialog, #remove-extension-dialog, #group-dialog");
    const message = dialog?.querySelector(".inline-error");
    if (message) {
      setText(message, t(error.message));
      message.hidden = false;
      if (dialog.id === "remove-extension-dialog") $("#extension-remove-error").hidden = false;
    } else toast(t(error.message));
  }
  finally { if (waitForAction) control.disabled = false; }
});

function applyTheme(theme) {
  const value = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = value;
  $('#theme-options input[value="' + value + '"]').checked = true;
  scheduleCharts();
}

$("#theme-options").addEventListener("change", async (event) => {
  if (savingTheme) return;
  savingTheme = true;
  const previous = document.documentElement.dataset.theme;
  const failure = $("#theme-error");
  failure.hidden = true;
  try {
    const data = await invoke("setTheme", { theme: event.target.value });
    applyTheme(data.theme);
  } catch (error) {
    applyTheme(previous);
    setText(failure, t(error.message));
    failure.hidden = false;
  } finally {
    savingTheme = false;
  }
});

$("#game-fps-limit").addEventListener("change", async (event) => {
  const control = event.currentTarget;
  const failure = $("#game-fps-error");
  failure.hidden = true;
  control.disabled = true;
  try {
    const result = await invoke("setGameFpsLimit", { fps: Number(control.value) });
    gameFpsLimit = result.gameFpsLimit;
  } catch (error) {
    setText(failure, t(error.message));
    failure.hidden = false;
  } finally {
    control.value = String(gameFpsLimit);
    control.disabled = false;
  }
});

$("#close-action").addEventListener("change", async (event) => {
  const control = event.currentTarget;
  const failure = $("#close-action-error");
  failure.hidden = true;
  control.disabled = true;
  try {
    const result = await invoke("setCloseAction", { closeAction: control.value });
    closeAction = result.closeAction;
  } catch (error) {
    setText(failure, t(error.message));
    failure.hidden = false;
  } finally {
    control.value = closeAction;
    control.disabled = false;
  }
});

$("#startup-toggle").addEventListener("change", (event) => {
  void refreshWindowsStartup("setWindowsStartup", { enabled: event.currentTarget.checked });
});

$("#group-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#save-group");
  if (submit.disabled) return;
  submit.disabled = true;
  const errorLabel = $("#group-error");
  errorLabel.hidden = true;
  try {
    applySnapshot(await invoke("saveGroup", {
      ...Object.fromEntries(new FormData(event.currentTarget)), id: editingGroupId
    }));
    $("#group-dialog").close();
  } catch (error) {
    setText(errorLabel, t(error.message));
    errorLabel.hidden = false;
  } finally { submit.disabled = false; }
});

$("#account-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const submit = $("#save-account");
  const errorLabel = $("#account-error");
  if (submit.disabled) return;
  submit.disabled = true;
  errorLabel.hidden = true;
  try {
    const data = await invoke("saveAccount", { ...Object.fromEntries(form), id: editingAccount?.id ?? "" });
    applySnapshot(data);
    $("#account-dialog").close();
    if ($("#extensions-dialog").open) await refreshExtensions(true);
    if (data.createdId) {
      if ($("#extensions-dialog").open) $("#extensions-dialog").close();
      void playAccount(data.createdId).catch((error) => toast(`${t("Conta criada.")} ${t(error.message)}`));
    } else toast(t("Alterações salvas."));
  } catch (error) {
    errorLabel.textContent = t(error.message);
    errorLabel.hidden = false;
  } finally { submit.disabled = false; }
});

$("#install-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const submit = $("#install-submit");
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const result = await runInstall(form.get("url"), form.get("target"));
    if (result && (result.installed || result.existing) && !result.failures.length) $("#store-link").value = "";
  } finally { submit.disabled = false; }
});

const resizeObserver = new ResizeObserver(() => {
  if (placementFrame) cancelAnimationFrame(placementFrame);
  placementFrame = 0;
  applyPlacement();
});
resizeObserver.observe($("#game-stage"));
$("#group-menu").addEventListener("toggle", () => {
  if (!$("#group-menu").matches(":popover-open")) closeGroupMenu();
  schedulePlacement();
});
$("#group-shortcuts").addEventListener("scroll", positionGroupMenu, { passive: true });
window.addEventListener("resize", () => {
  positionGroupMenu();
  schedulePlacement();
  scheduleCharts();
});
document.querySelectorAll("dialog").forEach((dialog) => {
  dialog.addEventListener("close", schedulePlacement);
  if ("closedBy" in HTMLDialogElement.prototype) return;
  let outsidePointer = null;
  const outside = (event) => {
    if (event.target !== dialog) return false;
    const bounds = dialog.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX >= bounds.right || event.clientY < bounds.top || event.clientY >= bounds.bottom;
  };
  dialog.addEventListener("pointerdown", (event) => { outsidePointer = outside(event) ? event.pointerId : null; });
  dialog.addEventListener("pointerup", (event) => {
    if (outsidePointer === event.pointerId && outside(event)) dialog.close();
    outsidePointer = null;
  });
});
setupTabReordering();

async function initialize() {
  try {
    const [data] = await Promise.all([invoke("state"), loadTranslations()]);
    applyLanguage(data.language);
    applyTheme(data.theme);
    const version = $("#app-version");
    setText(version, data.appVersion ?? "");
    version.hidden = !data.appVersion;
    gameFpsLimit = data.gameFpsLimit ?? 60;
    $("#game-fps-limit").value = String(gameFpsLimit);
    closeAction = data.closeAction ?? "confirm";
    $("#close-action").value = closeAction;
    ready = true;
    if (!selectedGame) {
      const recent = data.accounts.filter((account) => !account.archived && account.lastOpened)
        .sort((left, right) => Date.parse(right.lastOpened) - Date.parse(left.lastOpened))[0];
      selectedGame = recent?.id ?? "";
    }
    applySnapshot(data);
  } catch (error) {
    ready = false;
    const failure = $("#startup-error");
    failure.hidden = false;
    failure.textContent = t(error.message);
  }
  if (bridge) {
    await new Promise((resolve) => {
      const fallback = setTimeout(resolve, 250);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve();
      }));
    });
    try { await invoke("showDashboard"); }
    catch (error) { toast(t(error.message)); }
  }
  if (ready) void restoreTabs();
}

void initialize();
