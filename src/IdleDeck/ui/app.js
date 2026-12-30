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
const pointHistoryKey = "idledeck.livePoints";
const pointHistory = readPointHistory();
const pendingBalances = new WeakMap();
const paintedCharts = new WeakMap();
let countFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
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
  if (data.event === "storeInstall") {
    if (!accountsById.has(data.accountId)) return toast(t("Escolha uma conta válida."));
    if ($(".install-target").disabled) return toast(t("Aguarde a operação de extensões em andamento."));
    $("#store-link").value = data.url;
    $("#install-result").hidden = true;
    void showExtensions(data.accountId).catch(error => toast(t(error.message)));
    return;
  }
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
    for (const game of data.games) {
      if (accountsById.get(game.id)?.live) recordPoints(game.id, game.state === "ready" ? game.playback : null);
    }
    savedActivity = new Map(data.activity.map((activity) => [activity.accountId, activity]));
    if (data.sampled) for (const game of data.games) collectResources(game);
    setText($("#total-usage"), `RAM ${usageText(data.usage, true)} · CPU ${usageText(data.usage, false)}`);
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
  if (data.event === "debugShortcut") {
    const control = $("#game-console");
    if (!control.hidden && !hidingGames && !document.querySelector("dialog[open], :popover-open"))
      control.click();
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
  countFormat = new Intl.NumberFormat(language, { maximumFractionDigits: 2 });
  for (const update of staticLabels) update();
  setText($("#language-code"), languageCodes[language]);
  for (const button of document.querySelectorAll('[data-action="support"]')) button.hidden = language !== "pt-BR";
  if (language !== "pt-BR" && $("#support-dialog").open) $("#support-dialog").close();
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
      section: ["games", "lives"].includes(saved.section) ? saved.section : null,
      lastGroups: { games: saved.lastGroups?.games, lives: saved.lastGroups?.lives },
      liveDetails: saved.liveDetails === true,
      narutoDismissed: saved.narutoDismissed === true,
      liveMode: ["grid", "single"].includes(saved.liveMode) ? saved.liveMode : "eco",
      activeTab: typeof saved.activeTab === "string" ? saved.activeTab : "",
      activeGroup: typeof saved.activeGroup === "string" ? saved.activeGroup : null,
      tabOrder: Array.isArray(saved.tabOrder) ? [...new Set(saved.tabOrder.filter((id) => typeof id === "string"))] : [] };
  } catch { return { library: true, details: true, toolbar: true, mode: "single", lastGroups: {}, liveDetails: false, activeTab: "", activeGroup: null, tabOrder: [] }; }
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
  mark.setAttribute("aria-hidden", "true");
  mark.append(element("span", "group-shortcut-label"), faviconImage());
  const title = button("focusGroup", "", "quiet");
  title.classList.add("group-title");
  title.dataset.groupId = group.id;
  title.append(mark, element("span", "account-group-name", group.name), element("span", "account-group-count"));
  header.append(title);
  if (group.id) {
    const options = button("editGroup", "", "icon", "more", group.id);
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

function liveGroup(group) {
  return Boolean(group?.liveProfileId);
}

function sectionGroups() {
  return snapshot.groups.filter(group => liveGroup(group) === (layout.section === "lives"));
}

function sectionArchives() {
  return snapshot.accounts.filter(account => account.archived && Boolean(account.live) === (layout.section === "lives"));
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
  if (layout.section === "lives") return;
  const first = new Map();
  for (const id of layout.tabOrder) {
    const account = accountsById.get(id);
    if (!account || account.live || !openGames.has(id) || !favicons.has(id)) continue;
    const groupId = accountGroupId(account);
    if (!first.has(groupId)) first.set(groupId, favicons.get(id));
  }
  for (const control of document.querySelectorAll(".group-title, .group-shortcut"))
    setFavicon(control.querySelector(".site-favicon"), first.get(control.dataset.groupId));
}

function renderAccounts(accounts, focused) {
  const streams = layout.section === "lives";
  for (const item of document.querySelectorAll("[data-action=selectSection]"))
    item.setAttribute("aria-pressed", item.dataset.section === layout.section);
  const label = streams ? t("Novo perfil") : t("Novo grupo");
  $(".library-add").lastChild.data = label;
  $(".group-rail-add").title = label;
  $(".group-rail-add").setAttribute("aria-label", label);
  $("#group-rail").setAttribute("aria-label", streams ? t("Atalhos de perfis") : t("Atalhos de grupos"));
  $("#desk-tabs").setAttribute("aria-label", streams ? t("Abas das lives") : t("Abas das contas"));
  setText($("#details-heading"), streams ? t("Detalhes da live") : t("Detalhes da conta"));
  setText($("#no-details"), streams ? t("Selecione uma live no perfil.") : t("Selecione uma conta na biblioteca."));
  setText($("#library-empty"), streams ? t("Crie um perfil para organizar suas lives.") : t("Crie um grupo para organizar suas contas."));
  $("#workspace-page").setAttribute("aria-label", streams ? t("Lives") : t("Área de jogos"));
  $(".view-modes").setAttribute("aria-label", streams ? t("Organização das lives") : t("Organização dos jogos"));
  $("#archive-button .rail-link-label").textContent = streams ? t("Lives arquivadas") : t("Contas arquivadas");
  const groups = new Map(sectionGroups().map((group) => [group.id, { ...group, accounts: [] }]));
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
      editGroup.title = streams ? t("Opções do perfil {0}", group.name) : t("Opções do grupo {0}", group.name);
      editGroup.setAttribute("aria-label", editGroup.title);
    }
    card.classList.toggle("is-live", streams);
    setText(title.querySelector(".group-shortcut-label"), initials(group.name));
    const add = card.querySelector(".group-add");
    add.hidden = streams;
    add.lastChild.data = t("Nova conta");
    add.setAttribute("aria-label", t("Nova conta em {0}", group.name));
    const count = card.querySelector(".account-group-count");
    setText(count, group.accounts.length);
    count.title = streams ? t("Canais salvos") : group.accounts.length === 1 ? t("1 conta") : t("{0} contas", group.accounts.length);
    reconcile(card.querySelector(".account-group-list"), streams ? [] : group.accounts, accountItem, (row, account) => {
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
    const control = button(streams ? "focusGroup" : "openGroupMenu", "", "icon");
    control.classList.add("group-shortcut");
    control.dataset.groupId = group.id;
    if (!streams) {
      control.setAttribute("popovertarget", "group-menu");
      control.setAttribute("aria-controls", "group-menu");
      control.setAttribute("aria-expanded", "false");
    }
    control.append(element("span", "group-shortcut-label"), faviconImage());
    return control;
  }, (control, group) => {
    control.title = group.name;
    control.setAttribute("aria-label", group.name);
    setText(control.firstElementChild, initials(group.name));
  });
  updateGroupFavicons();
  const archived = sectionArchives().length;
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
  $("#live-summary").hidden = !account.live;
  setText($("#detail-delete .detail-action-label"), account.live ? t("Remover live") : t("Excluir"));
  if (account.live) setText($("#live-platform"), livePlatform(account));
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
  $("#detail-audio").title = account.live ? tabAudioLabel(account) : account.muted ? t("Ativar áudio da conta") : t("Silenciar áudio da conta");
  document.querySelectorAll(".detail-controls [data-action]").forEach((control) => { control.dataset.id = account.id; });
}

function memoryText(bytes) {
  return Number.isFinite(bytes) ? `${countFormat.format(Math.round(bytes / (1024 * 1024) * 10) / 10)} MiB` : "—";
}

function cpuText(cpu) {
  if (cpu > 0 && cpu < 0.01) return "<" + countFormat.format(0.01) + "%";
  return Number.isFinite(cpu) ? `${countFormat.format(cpu)}%` : "—";
}

function usageText(usage, memory) {
  const value = memory ? memoryText(usage?.bytes) : cpuText(usage?.cpu);
  return (usage?.shared || usage?.partial) && value !== "—" ? "≈" + value : value;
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
  if (chartFrame || $("#details").inert) return;
  chartFrame = requestAnimationFrame(() => {
    chartFrame = 0;
    if ($("#details").inert || !detailId) return;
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
    const playback = state === "ready" && game?.playback;
    setText(label, playback?.playing && playback.height ? `${livePlatform(accountsById.get(id))} · ${playback.height}p`
      : opened ? connectionText(game) : failed ? t("Falha ao abrir") : loading ? t("Carregando…") : t("Aguardando"));
  }
}

function updateGameStatus(updateAccounts = true) {
  if (updateAccounts) updateSidebarStatus();
  updateLoginNotices();
  if (!$("#live-board").hidden) updateLiveRows();
  const game = gameStatus.get(detailId);
  const opened = openGames.has(detailId);
  if (detailId) {
    if (!$("#live-summary").hidden) {
      const playback = game?.state === "ready" ? game.playback : null;
      setText($("#live-resolution"), playback?.height ? playback.height + "p" : "—");
      renderLivePoints($("#live-points"), playback?.points, detailId);
      renderPointButton($("#live-summary .points-history"), detailId);
      setText($("#live-playback"), playback?.state === "paused" ? t("Inicie a reprodução no canal.") :
        !playback?.playing ? livePlaybackLabel(playback) :
        !playback.audio ? t("Ative o som no player.") :
        playback.target === playback.height && playback.target ? t("Menor resolução disponível") :
        playback.target ? t("Ajustando para {0}p", playback.target) : t("Verificando qualidade"));
    }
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
    setText($("#tab-ram"), usageText(game?.usage, true));
    setText($("#tab-cpu"), usageText(game?.usage, false));
    const activity = game?.activity ?? savedActivity.get(detailId);
    setText($("#activity-time"), activityText(activity?.seconds));
    const interrupted = activity?.interruptions ?? 0;
    const recovered = activity?.recoveries ?? 0;
    setText($("#activity-reconnect"), [t(interrupted === 1 ? "{0} interrupção" : "{0} interrupções", interrupted),
      t(recovered === 1 ? "{0} recuperação" : "{0} recuperações", recovered)].join(" · "));
    scheduleCharts();
  }
  let placementChanged = false;
  let canDebug = false;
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
    if (id === selectedGame && key === "page") canDebug = true;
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
  $("#game-console").hidden = !canDebug;
  const ready = [...openGames].filter((id) => {
    const status = gameStatus.get(id);
    return status?.state === "ready" && !status.detached && !accountsById.get(id)?.live;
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
  const { library, toolbar } = layout;
  const details = $("#live-board").hidden ? layout.details : layout.liveDetails;
  $(".top-tools [data-action=toggleToolbar]").hidden = !$("#live-board").hidden;
  const showToolbar = toolbar && openGames.has(selectedGame) && $("#live-board").hidden;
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

function extensionGroups() {
  const groups = new Map(snapshot.groups.map(group => [group.id, { name: group.name, accounts: [] }]));
  groups.set("", { name: t("Sem grupo"), accounts: [] });
  for (const account of activeAccounts()) groups.get(accountGroupId(account)).accounts.push(account);
  // Live channels share a WebView2 profile. Use one representative per profile.
  const lives = { name: t("Perfis de lives"), accounts: [] };
  for (const group of snapshot.groups.filter(liveGroup)) {
    const [channel] = groups.get(group.id).accounts;
    if (channel) lives.accounts.push({ ...channel, name: group.name });
    groups.delete(group.id);
  }
  return [...groups.values(), lives].filter(group => group.accounts.length);
}

function installChoice(name, value, style) {
  const label = element("label", style);
  const input = element("input");
  input.type = "checkbox";
  input.value = value;
  label.append(input, element("span", "", name));
  return label;
}

function syncInstallTargets(root = $("#install-target")) {
  function update(scope, checkbox) {
    const total = scope.querySelectorAll('input[name="target"]').length;
    const selected = scope.querySelectorAll('input[name="target"]:checked').length;
    checkbox.checked = selected > 0 && selected === total;
    checkbox.indeterminate = selected > 0 && selected < total;
    return { total, selected };
  }
  for (const group of root.querySelectorAll(".install-group"))
    update(group, group.querySelector(".install-group-label input"));
  const { selected, total } = update(root, root.querySelector('input[value="all"]'));
  setText(root.querySelector("output"), t("{0} de {1} selecionadas", selected, total));
  root.closest("form").querySelector('[type="submit"]').disabled = !selected || root.closest("fieldset").disabled;
}

for (const root of document.querySelectorAll(".install-target-options")) root.addEventListener("change", event => {
  const input = event.target;
  if (!input.name) {
    const scope = input.closest(".install-group") ?? event.currentTarget;
    for (const target of scope.querySelectorAll('input[name="target"]')) target.checked = input.checked;
  }
  syncInstallTargets(root);
});

function renderInstallTargets(preferred) {
  const root = $("#install-target");
  const groups = extensionGroups();
  $("#extension-tools").hidden = !groups.length;
  $("#empty-extensions").hidden = !ready || groups.length > 0;
  renderTargetChoices(root, groups, preferred);
}

function renderTargetChoices(root, groups, preferred) {
  const selected = new Set([...root.querySelectorAll('input[name="target"]:checked')].map(input => input.value));
  const current = accountsById.get(preferred);
  const header = element("div", "install-summary");
  const count = element("output");
  count.id = root.id === "install-target" ? "install-count" : "reuse-count";
  header.append(installChoice(t("Todas as contas"), "all", "install-all"), count);
  const list = element("div", "install-groups");
  for (const group of groups) {
    const row = element("div", "install-group");
    const toggle = installChoice(group.name, "group", "install-group-label");
    toggle.title = t("Selecionar todo o grupo {0}", group.name);
    const chips = element("div", "extension-chips");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", group.name);
    for (const account of group.accounts) {
      const chip = installChoice(account.name, account.id, "install-chip");
      const input = chip.firstElementChild;
      input.name = "target";
      input.checked = preferred === undefined ? selected.has(account.id)
        : current?.live ? account.groupId === current.groupId : account.id === preferred;
      chip.title = account.live ? account.name : account.name + " · " + localHost(account.url);
      chips.append(chip);
    }
    row.append(toggle, chips);
    list.append(row);
  }
  root.replaceChildren(header, list);
  syncInstallTargets(root);
}

function renderSessionCount() {
  let lives = 0;
  for (const id of openGames) if (accountsById.get(id)?.live) lives++;
  const games = openGames.size - lives;
  const gameLabel = games === 1 ? t("1 jogo aberto") : t("{0} jogos abertos", games);
  const liveLabel = lives === 1 ? t("1 live aberta") : t("{0} lives abertas", lives);
  setText($("#session-count"), `${gameLabel} · ${liveLabel}`);
}

function applySnapshot(data) {
  snapshot = data;
  groupsById = new Map(snapshot.groups.map((group) => [group.id, group]));
  accountList = snapshot.accounts.filter((account) => !account.archived);
  accountsById = new Map(accountList.map((account) => [account.id, account]));
  if ($("#extensions-dialog").open) renderInstallTargets();
  const activeIds = new Set(accountsById.keys());
  const knownIds = new Set(snapshot.accounts.map((account) => account.id));
  const previousSize = pointHistory.size;
  for (const [id, item] of pointHistory) {
    // The editor can replace the channel while keeping the same card and profile.
    if (!knownIds.has(id) || (activeIds.has(id) && accountsById.get(id).url !== item.url))
      pointHistory.delete(id);
  }
  if (pointHistory.size !== previousSize) savePointHistory();
  const order = layout.tabOrder.filter((id) => knownIds.has(id));
  const orderedIds = new Set(order);
  for (const id of activeIds) if (!orderedIds.has(id)) order.push(id);
  if (order.length !== layout.tabOrder.length || order.some((id, index) => id !== layout.tabOrder[index])) {
    layout.tabOrder = order;
    saveLayout();
  }
  for (const id of openGames) if (!activeIds.has(id)) openGames.delete(id);
  renderSessionCount();
  for (const id of favicons.keys()) if (!activeIds.has(id)) favicons.delete(id);
  for (const id of failedGames.keys()) if (!activeIds.has(id)) failedGames.delete(id);
  for (const id of resourceHistory.keys()) if (!activeIds.has(id)) resourceHistory.delete(id);
  renderWorkspace();
}

async function showExtensions(accountId) {
  renderInstallTargets(accountId || selectedGame || activeAccounts()[0]?.id);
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
  tab.append(select);
  if (account.live) tab.append(button("gameMute", "", "icon", "audio", account.id));
  tab.append(button("deleteAccount", "", "icon", "close", account.id));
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
  if (account.live) {
    const audio = tab.querySelector("[data-action=gameMute]");
    audio.title = tabAudioLabel(account);
    audio.setAttribute("aria-label", audio.title);
    audio.setAttribute("aria-pressed", account.muted);
    audio.firstElementChild.className = `icon i-${account.muted ? "muted" : "audio"}`;
  }
  const close = tab.lastElementChild;
  close.title = account.live ? t("Remover {0}?", account.name) : t("Excluir conta de {0}", account.name);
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
  const current = accountsById.get(selectedGame);
  if (!layout.section) {
    const previous = groupsById.get(selectedGroup);
    const wasLive = previous ? liveGroup(previous) : current ? current.live : liveGroup(snapshot.groups[0]);
    layout.section = wasLive ? "lives" : "games";
  }
  const streams = layout.section === "lives";
  const allGames = layout.tabOrder.map(id => accountsById.get(id)).filter(account => account && Boolean(account.live) === streams);
  const requested = current && Boolean(current.live) === streams ? current : null;
  const groups = sectionGroups();
  const ungroupedAvailable = !streams && allGames.some(account => !accountGroupId(account));
  if (!groups.some(group => group.id === selectedGroup) && (selectedGroup !== "" || !ungroupedAvailable)) {
    selectedGroup = requested ? accountGroupId(requested) : groups[0]?.id ?? "";
  }
  const games = allGames.filter((account) => accountGroupId(account) === selectedGroup);
  const profile = groupsById.get(selectedGroup);
  const mode = streams ? (layout.liveMode ?? "eco") : layout.mode;
  const eco = streams && (!games.length || mode === "eco");
  const groupKey = layout.section + "/" + selectedGroup;
  const groupChanged = renderedGroup !== groupKey;
  renderedGroup = groupKey;
  if (groupChanged || !eco) {
    $("#live-options").hidePopover();
    $("#live-board").scrollTop = 0;
  }
  $("#live-board").hidden = !eco;
  if (eco) renderLiveBoard(profile, games);
  else if ($("#live-rows").childElementCount) $("#live-rows").replaceChildren();
  for (const [action, label] of [["singleMode", streams ? t("Uma live por vez") : t("Um jogo por vez")],
    ["gridMode", streams ? t("Mostrar lives em grade") : t("Mostrar jogos em grade")]]) {
    const control = $(".view-modes [data-action=" + action + "]");
    control.title = label;
    control.setAttribute("aria-label", label);
    control.disabled = streams && !games.length;
  }
  $(".view-modes [data-action=ecoMode]").hidden = !streams;
  $(".view-modes [data-action=ecoMode]").setAttribute("aria-pressed", eco);
  $("#live-summary [data-action=ecoMode]").hidden = eco;
  const add = $("#desk-add");
  add.hidden = eco;
  add.dataset.action = streams ? "lives" : "add";
  add.title = streams ? t("Abrir live") : t("Nova conta");
  add.setAttribute("aria-label", add.title);
  const active = requested && accountGroupId(requested) === selectedGroup ? requested : games[0] ?? null;
  selectedGame = active?.id ?? "";
  if (selectedGame) groupTabs.set(selectedGroup, selectedGame);
  if (layout.activeTab !== selectedGame || layout.activeGroup !== selectedGroup || layout.lastGroups[layout.section] !== selectedGroup) {
    layout.lastGroups[layout.section] = selectedGroup;
    layout.activeTab = selectedGame;
    layout.activeGroup = selectedGroup;
    saveLayout();
  }

  if (!selectionOnly) {
    renderAccounts(allGames, active);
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
  $("[data-action=singleMode]").setAttribute("aria-pressed", !eco && mode === "single");
  $("[data-action=gridMode]").setAttribute("aria-pressed", !eco && mode === "grid");
  if (revealedGame !== selectedGame) {
    revealedGame = selectedGame;
    $(".desk-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const stage = $("#game-stage");
  const grid = mode === "grid" && games.length > 1;
  $("#empty-accounts").hidden = eco || Boolean(active);
  stage.hidden = eco || !active;
  if (eco) {
    if (stage.childElementCount) stage.replaceChildren();
    renderLayout(!selectionOnly);
    return;
  }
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
  const overlay = menu.matches(":popover-open") ? {
    ...physicalBounds(menu),
    radius: Math.round(parseFloat(getComputedStyle(menu).borderTopRightRadius) * window.devicePixelRatio)
  } : undefined;
  const placement = { games, behind, overlay };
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
  control.classList.toggle("is-danger", ["deleteAccount", "deleteGroup", "resetAllPoints"].includes(command));
  await showDialog(dialog);
}

async function showAccountDialog(account, requestedGroup) {
  if (!ready) return;
  editingAccount = account ?? null;
  const form = $("#account-form");
  form.reset();
  $("#account-dialog-title").textContent = account?.live ? t("Editar canal") : account ? t("Editar conta") : t("Nova conta");
  setText($("#account-dialog-title + p"), account?.live
    ? t("Os canais do mesmo perfil compartilham um login por plataforma.")
    : t("Cada conta guarda seus próprios logins e extensões."));
  setText($("#account-name").previousElementSibling, account?.live ? t("Nome do canal") : t("Nome da conta"));
  setText($("#account-form .color-field legend"), account?.live ? t("Cor do canal") : t("Cor da conta"));
  $("#account-name").placeholder = account?.live ? t("Nome do canal") : t("Ex. Minha conta principal");
  $("#account-url").placeholder = account?.live ? account.url : t("https://endereco-do-jogo.com");
  $("#save-account").textContent = account ? t("Salvar alterações") : t("Criar conta");
  $("#archive-account").hidden = !account;
  setText($("#archive-account"), account?.live ? t("Arquivar live") : t("Arquivar conta"));
  setText($("#confirm-dialog-title"), account?.live ? t("Arquivar live?") : t("Arquivar conta?"));
  setText($("#confirm-dialog-title + p"), account?.live ? t("Você poderá restaurar esta live no mesmo perfil.") : t("Você poderá restaurar a conta com seus logins e extensões."));
  $("#account-error").hidden = true;
  $("#account-name").value = account?.name ?? "";
  setText($("#account-url").previousElementSibling, account?.live ? t("Link do canal") : t("Endereço do jogo"));
  const groups = snapshot.groups.filter(group => !liveGroup(group));
  const groupId = account ? accountGroupId(account) : requestedGroup ?? selectedGroup ?? "";
  const group = $("#account-group");
  setOptions(group, [{ value: "", label: t("Sem grupo") }, ...groups.map(({ id, name }) => ({ value: id, label: name }))]);
  group.value = groups.some(({ id }) => id === groupId) ? groupId : "";
  $("#account-group-field").hidden = account?.live || groups.length === 0;
  group.disabled = Boolean(account?.live);
  $("#account-url").value = account?.url ?? activeAccounts().findLast((item) => !item.live && (item.groupId ?? "") === group.value)?.url ?? "";
  const color = account?.color ?? colors[activeAccounts().length % colors.length];
  form.elements.color.value = color;
  await showDialog($("#account-dialog"));
}

function renderArchives() {
  const streams = layout.section === "lives";
  setText($("#archive-dialog-title"), streams ? t("Lives arquivadas") : t("Contas arquivadas"));
  setText($("#archive-dialog-title + p"), streams ? t("Restaure uma live para voltar a vê-la no perfil.") : t("Restaure uma conta para voltar a usá-la no painel."));
  const rows = sectionArchives().map((account) => {
    const row = element("div", "archive-row");
    const label = element("div", "");
    const subtitle = streams ? groupsById.get(account.groupId)?.name + " · " + livePlatform(account) : localHost(account.url);
    label.append(element("h3", "", account.name), element("p", "", subtitle));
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
    if (accountsById.has(id) && !openGames.has(id)) {
      openGames.add(id);
      renderSessionCount();
    }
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
  if (layout.section === "lives") {
    layout.liveMode = "eco";
    saveLayout();
  } else if (id === selectedGroup) return;
  selectedGroup = id;
  selectedGame = groupTabs.get(id) ?? "";
  renderWorkspace({ selectionOnly: layout.section === "games" });
}

function selectSection(section) {
  closeGroupMenu();
  layout.section = section;
  if (section === "lives") layout.liveMode = "eco";
  selectedGroup = layout.lastGroups[section] ?? null;
  selectedGame = groupTabs.get(selectedGroup) ?? "";
  renderWorkspace();
  saveLayout();
}

async function playAccount(id) {
  const account = accountsById.get(id);
  if (!account) return;
  const section = account.live ? "lives" : "games";
  const selectionOnly = layout.section === section;
  layout.section = section;
  selectedGroup = accountGroupId(account);
  selectedGame = id;
  renderWorkspace({ selectionOnly });
  await startGame(id);
}

function renderGroupOrder() {
  const groups = sectionGroups();
  const index = groups.findIndex((group) => group.id === editingGroupId);
  $("#group-order").hidden = index < 0;
  if (index < 0) return;
  setText($("#group-position"), t("{0} de {1}", index + 1, groups.length));
  $('#group-order [data-direction="up"]').disabled = movingGroup || index === 0;
  $('#group-order [data-direction="down"]').disabled = movingGroup || index === groups.length - 1;
}

function showGroupDialog(group) {
  editingGroupId = group?.id ?? "";
  $("#group-form").reset();
  const streams = layout.section === "lives";
  setText($("#group-dialog-title"), streams ? (group ? t("Editar perfil") : t("Novo perfil")) : (group ? t("Editar grupo") : t("Novo grupo")));
  setText($("#group-name").previousElementSibling, streams ? t("Nome do perfil") : t("Nome do grupo"));
  setText($("#group-order legend"), streams ? t("Posição do perfil") : t("Posição do grupo"));
  setText($("#delete-group"), streams ? t("Excluir perfil") : t("Excluir grupo"));
  setText($("#save-group"), group ? t("Salvar alterações") : streams ? t("Criar perfil") : t("Criar grupo"));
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

function availableTargets(extension) {
  const active = new Set(extension.profiles.filter(p => p.isEnabled).map(p => p.accountId));
  return extensionGroups().map(group => ({ ...group, accounts: group.accounts.filter(a => !active.has(a.id)) }))
    .filter(group => group.accounts.length);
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

  const groups = element("div", "extension-groups");
  groups.setAttribute("role", "group");
  groups.setAttribute("aria-label", t("Contas com {0}", extension.name));
  let chips;
  let previous;
  for (const profile of extension.profiles) {
    if (profile.group !== previous) {
      previous = profile.group;
      chips = element("div", "extension-chips");
      chips.append(element("span", "extension-group-name", profile.group.name));
      groups.append(chips);
    }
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
  if (extension.canReuse && availableTargets(extension).length)
    tools.append(extensionControl(extension, "reuseExtension", t("Ativar em outras contas"), "secondary", "plus"));
  tools.append(bulk, extensionControl(extension, "manageExtension", t("Gerenciar"), "quiet", "settings"));
  row.append(identity, groups, tools);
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
    const groups = extensionGroups();
    extensionOverview = installed.map(extension => {
      const installedById = new Map(extension.profiles.map(profile => [profile.accountId, profile]));
      const profiles = [];
      for (const group of groups) {
        for (const account of group.accounts) {
          const profile = installedById.get(account.id);
          if (!profile) continue;
          const context = account.live ? group.name : group.name + " · " + localHost(account.url);
          profiles.push({ ...profile, group, accountName: account.name, context, title: account.name + " · " + context });
        }
      }
      return { ...extension, profiles };
    }).filter(extension => extension.profiles.length);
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

async function runInstall(url, targets) {
  const output = $("#install-result");
  try {
    output.classList.remove("is-error");
    output.textContent = t("Baixando e verificando a extensão…");
    output.hidden = false;
    const response = await invoke("install", { url, targets });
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
  if (panel === "details" && !$("#live-board").hidden) panel = "liveDetails";
  layout[panel] = !layout[panel];
  saveLayout();
  renderLayout();
}

function setMode(mode) {
  if (layout.section === "lives") layout.liveMode = mode;
  else layout.mode = mode;
  saveLayout();
  renderWorkspace();
}

const layoutActions = new Set(["toggleLibrary", "toggleDetails", "toggleToolbar", "openGroupMenu", "closeGroupMenu"]);
const actions = {
  selectSection: control => selectSection(control.dataset.section),
  liveOptions: showLiveOptions,
  pointHistory: (control) => {
    const dialog = $("#points-dialog");
    dialog.dataset.id = control.dataset.id;
    renderPointHistory();
    return showDialog(dialog);
  },
  resetPoints: () => {
    const item = pointHistory.get($("#points-dialog").dataset.id);
    if (item) resetHistories([item]);
  },
  resetAllPoints: () => askConfirmation(t("Zerar todos os históricos?"),
    t("Reinicia os ganhos e os baús de todos os canais da Twitch e da Kick em todos os perfis. Os saldos das plataformas não mudam."),
    t("Zerar todos"), "resetAllPoints"),
  lives: showLiveDialog,
  watchLive: async (control) => {
    const id = control.dataset.id;
    if (gameStatus.get(id)?.state === "paused") await invoke("pauseGame", { id });
    if (gameStatus.get(id)?.detached) await invoke("detachGame", { id });
    layout.liveMode = "single";
    saveLayout();
    await playAccount(id);
  },
  selectLive: (control) => {
    $("#live-dialog").close();
    layout.liveMode = "eco";
    return playAccount(control.dataset.id);
  },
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
  openNarutoIdle: async () => {
    closeGroupMenu();
    const data = await invoke("openNarutoIdle");
    applySnapshot(data);
    await playAccount(data.createdId);
    $(layout.library ? ".group-title[aria-current=true]" : ".group-shortcut[aria-current=true]")
      ?.scrollIntoView({ block: "nearest" });
  },
  dismissNaruto: () => {
    layout.narutoDismissed = true;
    for (const banner of document.querySelectorAll(".naruto-banner")) banner.hidden = true;
    saveLayout();
    const tools = layout.library ? ".rail-footer" : ".group-rail-tools";
    $(`${tools} button:not([hidden])`).focus({ preventScroll: true });
  },
  support: () => {
    if (language !== "pt-BR") return;
    $("#support-error").hidden = true;
    return showDialog($("#support-dialog"));
  },
  openSupport: async () => {
    if (language !== "pt-BR") return;
    await invoke("openSupport");
    $("#support-dialog").close();
  },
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
    const description = liveGroup(group) ? t("Todos os canais, logins e dados locais deste perfil serão apagados.")
      : count === 0 ? t("O grupo será excluído permanentemente.")
      : t("O grupo e {0} serão excluídos do GhostDeck. As abas, os logins e os dados locais dessas contas serão apagados.",
        count === 1 ? t("1 conta") : t("{0} contas", count));
    const title = liveGroup(group) ? t("Excluir o perfil {0}?", group.name) : t("Excluir o grupo {0}?", group.name);
    return askConfirmation(title, description, $("#delete-group").textContent, "deleteGroup", group.id);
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
    toast(layout.section === "lives" ? t("Live arquivada.") : t("Conta arquivada."));
  },
  restore: async (control) => {
    const id = control.dataset.id;
    applySnapshot(await invoke("restoreAccount", { id }));
    renderArchives();
    toast(layout.section === "lives" ? t("Live restaurada.") : t("Conta restaurada."));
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
    if (account.live) return askConfirmation(t("Remover {0}?", account.name), t("Apenas esta live será removida. O login do perfil será mantido."), t("Remover live"), "deleteAccount", account.id);
    return askConfirmation(t("Excluir a conta {0}?", account.name), t("A conta, seus logins e seus dados locais serão apagados do GhostDeck. A aba será fechada. Essa ação é permanente."), t("Excluir conta"), "deleteAccount", account.id);
  },
  confirmAction: async () => {
    const { command, id } = confirmation;
    const dialog = $("#confirm-action-dialog");
    try {
      if (command === "exit") {
        await invoke("confirmExit");
        return;
      }
      if (command === "resetAllPoints") {
        resetHistories(pointHistory.values());
        dialog.close();
        toast(t("Históricos zerados."));
        return;
      }
      const result = await invoke(command, { id });
      applySnapshot(result);
      if (result.failures?.length) {
        const names = result.failures.join(", ");
        throw new Error(layout.section === "lives" ? t("Não foi possível remover os canais {0}. Tente novamente.", names)
          : t("Ainda faltam excluir estas contas: {0}. Tente novamente.", names));
      }
      dialog.close();
      if (command === "deleteGroup") $("#group-dialog").close();
      if ($("#archive-dialog").open) renderArchives();
      if (layout.section === "lives") toast(command === "deleteGroup" ? t("Perfil excluído.") : t("Live removida."));
      else toast(command === "deleteGroup" ? t("Grupo excluído.") : t("Conta excluída."));
    } catch (error) {
      const message = $("#confirm-action-error");
      message.firstElementChild.textContent = t(error.message);
      message.hidden = false;
    }
  },
  singleMode: () => setMode("single"),
  gridMode: () => setMode("grid"),
  ecoMode: () => setMode("eco"),
  gameReload: (control) => invoke("reloadGame", { id: control.dataset.id || selectedGame }),
  gameConsole: async () => {
    if (!await invoke("openDevTools", { id: selectedGame })) toast(t("Não foi possível abrir o console desta aba."));
  },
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
  reuseExtension: control => {
    const extension = extensionOverview.find(item => item.id === control.dataset.extensionId);
    if (!extension?.canReuse) return;
    $("#reuse-form").dataset.extensionId = extension.id;
    setText($("#reuse-name"), extension.name);
    $("#reuse-form .inline-error").hidden = true;
    renderTargetChoices($("#reuse-target"), availableTargets(extension), null);
    return showDialog($("#reuse-dialog"));
  },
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
  if (control.closest("#live-options")) $("#live-options").hidePopover();
  if (name === "focusGame" && event.detail > 0 && performance.now() < ignoreTabClickUntil) return;
  const action = actions[name];
  if (!action) return;
  if (name === "openGroupMenu") event.preventDefault();
  const waitForAction = !["focusGame", "play", "moveGroup"].includes(name) && !layoutActions.has(name);
  if (waitForAction) control.disabled = true;
  try { await action(control); }
  catch (error) {
    const dialog = control.closest("#extensions-dialog, #extension-accounts-dialog, #remove-extension-dialog, #group-dialog, #support-dialog");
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

function livePlatform(account) {
  return localHost(account.url) === "kick.com" ? "Kick" : "Twitch";
}

function updateLoginNotices() {
  // Each profile shares one session per platform. An authenticated tab can
  // coexist with an older channel page that still shows its sign-in button.
  const sessions = new Map();
  for (const id of openGames) {
    const account = accountsById.get(id);
    if (!account?.live) continue;
    const status = gameStatus.get(id);
    const signedIn = status?.playback?.signedIn;
    if (status?.state !== "ready" || signedIn == null) continue;
    const platform = livePlatform(account);
    const key = account.groupId + "/" + platform;
    if (signedIn) sessions.set(key, null);
    else if (!sessions.has(key) || (sessions.get(key) && id === selectedGame))
      sessions.set(key, { id: platform, account });
  }
  const missing = new Map();
  for (const session of sessions.values()) {
    if (!session) continue;
    const profile = session.account.groupId;
    if (!missing.has(profile)) missing.set(profile, []);
    missing.get(profile).push(session);
  }
  const streams = layout.section === "lives";
  const notices = $("#live-login-notices");
  const current = streams ? missing.get(selectedGroup) ?? [] : [];
  if (notices.hidden !== !current.length) notices.hidden = !current.length;
  reconcile(notices, current, () => {
    const notice = element("div", "live-login-notice");
    notice.append(element("span"), button("watchLive", "", "quiet"));
    return notice;
  }, (notice, { id: platform, account }) => {
    setText(notice.firstElementChild, t("Sem login na {0}", platform));
    const open = notice.lastElementChild;
    const viewing = layout.liveMode === "single" && selectedGame === account.id && !gameStatus.get(account.id)?.detached;
    if (open.hidden !== viewing) open.hidden = viewing;
    if (open.dataset.id !== account.id) open.dataset.id = account.id;
    setText(open, t("Abrir canal"));
    const label = t("Abrir {0} para entrar na {1}", account.name, platform);
    if (open.getAttribute("aria-label") !== label) open.setAttribute("aria-label", label);
  });

  for (const control of document.querySelectorAll('[data-action="selectSection"][data-section="lives"]')) {
    const hasWarning = missing.size > 0;
    control.classList.toggle("login-needed", hasWarning);
    const label = hasWarning ? t("Lives") + " · " + t("Há lives abertas sem login.") : t("Lives");
    const title = hasWarning || control.closest("#group-rail") ? label : "";
    if (control.title !== title) control.title = title;
    if (control.getAttribute("aria-label") !== label) control.setAttribute("aria-label", label);
  }
  if (!streams) return;
  for (const control of document.querySelectorAll(".group-title, .group-shortcut")) {
    const group = groupsById.get(control.dataset.groupId);
    if (!group) continue;
    const warnings = missing.get(group.id) ?? [];
    control.classList.toggle("login-needed", warnings.length > 0);
    const label = [group.name, ...warnings.map(item => t("Sem login na {0}", item.id))].join(" · ");
    if (control.title !== label) control.title = label;
    if (control.getAttribute("aria-label") !== label) control.setAttribute("aria-label", label);
  }
}

function tabAudioLabel(account) {
  return account.muted ? t("Ouvir a aba {0}", account.name) : t("Silenciar a aba {0}", account.name);
}

function showLiveOptions(control) {
  const menu = $("#live-options");
  const id = control.dataset.id;
  const paused = gameStatus.get(id)?.state === "paused";
  menu.replaceChildren(
    button("gamePause", paused ? t("Retomar") : t("Pausar"), "quiet", paused ? "play" : "pause", id),
    button("gameReload", t("Recarregar"), "quiet", "refresh", id),
    button("edit", t("Editar canal"), "quiet", "edit", id),
    button("deleteAccount", t("Remover live"), "quiet", "trash", id));
  const rect = control.getBoundingClientRect();
  menu.showPopover();
  menu.style.left = Math.max(6, rect.right - menu.offsetWidth) + "px";
  menu.style.top = (rect.bottom + menu.offsetHeight + 10 < innerHeight
    ? rect.bottom + 4 : Math.max(6, rect.top - menu.offsetHeight - 4)) + "px";
  menu.firstElementChild.focus({ preventScroll: true });
}

$("#live-board").addEventListener("scroll", () => $("#live-options").hidePopover(), { passive: true });

function resetHistories(items) {
  const since = Date.now();
  for (const item of items) {
    pendingBalances.delete(item);
    delete item.previousGained;
    delete item.largeDrop;
    Object.assign(item, { start: item.last, since, gained: 0, changes: [], chests: 0, lastChestAt: since,
      approximate: item.lastApproximate ?? item.approximate, estimatedChests: false });
  }
  savePointHistory();
  if ($("#points-dialog").open) renderPointHistory();
  updateGameStatus();
}

function migratePointGains(item) {
  if (item.gainsVersion === 3) return;
  item.gainsVersion = 3;
  // Only five events survive in older histories. Work backwards from the last
  // balance and keep genuine purchases, even when the net increase is smaller.
  let balance = item.last;
  let spent = 0;
  const changes = item.changes.filter(change => Number.isSafeInteger(change?.delta));
  for (let i = 0; i < changes.length; i++) {
    const rise = changes[i], drop = changes[i + 1];
    const low = balance - rise.delta;
    if (balance >= 1000 && low >= 0 && low < balance * .1 && drop?.delta < 0 &&
        Math.abs(rise.delta + drop.delta) <= Math.max(100, balance * .01) && rise.at - drop.at <= 180000) {
      const net = rise.delta + drop.delta;
      item.previousGained ??= item.gained;
      item.gained -= rise.delta - Math.max(0, net);
      item.changes = item.changes.filter(event => event !== rise && event !== drop);
      if (net) item.changes.push({ at: rise.at, delta: net });
      spent += Math.max(0, -net);
      balance -= net;
      i++;
      continue;
    }
    spent += Math.max(0, -rise.delta);
    balance = low;
  }
  // Multiple near-empty readings can inflate even a v2 total. The old
  // history only retained five events. Preserve known spending and chests.
  const unexplained = item.gained - (item.last - item.start) - spent;
  const cycles = Math.round(unexplained / Math.max(1, (item.start + item.last) / 2));
  if (item.start >= 1000 && item.last >= item.start && item.last <= item.start * 1.5 &&
      cycles >= 1 && unexplained >= cycles * item.start * .98 && unexplained <= cycles * item.last * 1.02) {
    item.previousGained ??= item.gained;
    item.gained -= unexplained;
    item.changes = item.changes.filter(change => !(change.delta > item.last * .9 && change.delta > item.gained));
  }
  item.changes.sort((a, b) => b.at - a.at);
}

function readPointHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem(pointHistoryKey) || "[]");
    const history = new Map(saved.filter(([, item]) => Number.isSafeInteger(item?.last) &&
      Number.isSafeInteger(item.start) && Number.isSafeInteger(item.gained) && Array.isArray(item.changes)));
    for (const item of history.values()) migratePointGains(item);
    return history;
  } catch { return new Map(); }
}

function savePointHistory() {
  try { localStorage.setItem(pointHistoryKey, JSON.stringify([...pointHistory])); }
  catch { toast(t("Não foi possível salvar o histórico de pontos.")); }
}

function parsePoints(label) {
  const match = /^(\d[\d.,]*)(milhões|mio|mil|mi|mn|k|m|b)?$/u.exec(label.toLowerCase().replace(/\s/g, ""));
  if (!match) return null;
  const [, digits, unit] = match;
  const multiplier = !unit ? 1 : /^(k|mil)$/.test(unit) ? 1e3 : unit === "b" ? 1e9 : 1e6;
  if (!unit && !/^\d+(?:[.,]\d{3})*$/.test(digits)) return null;
  const amount = Math.round(Number(unit ? digits.replace(",", ".") : digits.replace(/[.,]/g, "")) * multiplier);
  return Number.isSafeInteger(amount) ? { amount, approximate: !!unit } : null;
}

function confirmedBalance(item, amount, delta) {
  // Several UI updates can repeat one player sample. Wait across player polls,
  // and across a tooltip refresh for large jumps or a near-empty wallet.
  const large = Math.abs(delta) >= Math.max(100, item.last / 2);
  if (!large && delta >= 0) {
    pendingBalances.delete(item);
    return true;
  }
  const pending = pendingBalances.get(item);
  const now = performance.now();
  if (pending?.amount !== amount) {
    pendingBalances.set(item, { amount, since: now });
    return false;
  }
  const wait = large && delta < 0 ? 90000 : large ? 16000 : 4000;
  if (now - pending.since < wait) return false;
  pendingBalances.delete(item);
  return true;
}

function recordPoints(id, playback) {
  const previous = pointHistory.get(id);
  const sample = playback?.points && playback.signedIn !== false && parsePoints(playback.points);
  if (!sample) {
    if (previous) pendingBalances.delete(previous);
    return false;
  }
  const { amount, approximate } = sample;
  const account = accountsById.get(id);
  const item = previous ?? { url: account.url, start: amount, last: amount, since: Date.now(), gained: 0, changes: [], approximate, gainsVersion: 3 };
  // Old histories stored only the overall precision. Switching from 1.7K to
  // 1,730 establishes a precise baseline, not a 30-point reward.
  const wasRounded = item.lastApproximate ?? item.approximate;
  const refined = wasRounded && !approximate;
  const difference = wasRounded === approximate ? amount - item.last : 0;
  let delta = confirmedBalance(item, amount, difference) ? difference : 0;
  // An unrelated wallet can stay visible longer than the confirmation delay.
  // Compare a return to the last stable balance, even across a restart.
  const drop = item.largeDrop;
  const returned = delta > 0 && drop && Date.now() - drop.at < 900000 &&
    Math.abs(amount - drop.before) <= Math.max(100, drop.before * .02);
  if (returned) {
    delta = amount - drop.before;
    item.gained = drop.gained;
    item.changes = item.changes.filter(change => change.chest || change.at < drop.at);
    item.last = amount;
    delete item.largeDrop;
  }
  // The player repeats the latest collection on every status tick.
  const chest = playback.chestAt > (item.lastChestAt ?? 0) && livePlatform(account) === "Twitch";
  if (previous && !delta && !chest && !refined && !returned) return false;
  if (refined) {
    if (item.start === item.last && !item.gained && !item.changes.some(change => change.delta)) {
      item.start = amount;
      item.approximate = false;
    }
    item.last = amount;
  }
  item.lastApproximate = wasRounded && approximate;
  if (delta) {
    const at = Date.now();
    if (amount < item.last * .1 && item.last >= 100)
      item.largeDrop = { at, before: item.last, gained: item.gained };
    else if (drop && (at - drop.at >= 900000 || amount >= drop.before / 2)) delete item.largeDrop;
    item.last = amount;
    item.approximate ||= approximate;
    item.gained += Math.max(0, delta);
    item.changes.unshift({ at, delta });
  }
  if (chest) {
    item.lastChestAt = playback.chestAt;
    item.chests = (item.chests ?? 0) + 1;
    item.estimatedChests ||= playback.chestEstimated;
    item.changes.push({ at: playback.chestAt, chest: true, estimated: playback.chestEstimated });
    item.changes.sort((a, b) => b.at - a.at);
  }
  item.changes.length = Math.min(item.changes.length, 5);
  pointHistory.set(id, item);
  savePointHistory();
  const dialog = $("#points-dialog");
  if (dialog.open && dialog.dataset.id === id) renderPointHistory();
  return true;
}

function gainedText(item) {
  return item ? (item.approximate ? "≈" : "") + "+" + countFormat.format(item.gained) : "—";
}

function renderPointButton(control, id) {
  control.dataset.id = id;
  setText(control.querySelector("span:not(.icon)"), t("Histórico de pontos"));
  setText(control.querySelector("strong"), gainedText(pointHistory.get(id)));
}

function renderPointHistory() {
  const dialog = $("#points-dialog");
  const id = dialog.dataset.id;
  const account = accountsById.get(id);
  const item = pointHistory.get(id);
  const date = time => new Date(time).toLocaleString(language, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  setText($("#points-channel"), [account.name, livePlatform(account), groupsById.get(account.groupId)?.name].join(" · "));
  setText($("#points-start"), item ? countFormat.format(item.start) : "—");
  setText($("#points-last"), item ? countFormat.format(item.last) : "—");
  setText($("#points-gained"), gainedText(item));
  $("#points-chests").hidden = livePlatform(account) !== "Twitch";
  setText($("#points-chests strong"), (item?.estimatedChests ? "≈" : "") + countFormat.format(item?.chests ?? 0));
  setText($("#points-since"), item ? t("Desde {0}", date(item.since)) : t("Aguardando o primeiro saldo do canal."));
  $("#points-changes").replaceChildren(...(item?.changes ?? []).map(({ at, delta, chest, estimated }) => {
    const row = element("li");
    row.append(element("span", "", date(at)));
    if (chest) row.append(element("strong", "chest", (estimated ? "≈ " : "") + t("Baú coletado")));
    else row.append(element("strong", delta > 0 ? "gain" : "loss", (delta > 0 ? "+" : "") + countFormat.format(delta)));
    return row;
  }));
  setText($("#points-note"), t("Os ganhos somam os aumentos observados no saldo.") +
    (item?.previousGained != null ? " " + t("O total anterior foi estimado a partir dos saldos e gastos registrados.") : "") +
    (item?.approximate ? " " + t("Valores aproximados porque o canal abrevia o saldo.") : ""));
  dialog.querySelector('[data-action="resetPoints"]').hidden = !item;
}

function renderLivePoints(node, points, id) {
  const item = pointHistory.get(id);
  if (item && pendingBalances.has(item)) {
    setText(node, (item.lastApproximate ? "≈" : "") + countFormat.format(item.last));
    node.removeAttribute("title");
    return;
  }
  const missing = points == null || points === "";
  const sample = missing ? null : parsePoints(points);
  setText(node, missing ? "0" : sample && !sample.approximate ? countFormat.format(sample.amount) : points);
  if (missing) node.title = t("Saldo ainda não informado pelo canal.");
  else node.removeAttribute("title");
}

function renderLiveBoard(profile, accounts) {
  setText($("#live-board-title"), profile?.name ?? t("Lives"));
  $("#live-claim").checked = profile?.twitchAutoClaim === true;
  $(".claim-option").hidden = !accounts.some(a => livePlatform(a) === "Twitch");
  reconcile($("#live-rows"), accounts, (account) => {
    const row = element("article", "live-row");
    const cover = button("focusGame", "", "quiet", null, account.id);
    cover.classList.add("live-cover");
    const preview = element("img", "live-preview");
    preview.alt = "";
    preview.hidden = true;
    const brand = element("span", "live-brand");
    brand.append(element("span", "live-badge"), element("strong"));
    cover.replaceChildren(element("span", "live-initials"), preview, element("span", "live-state"),
      element("span", "live-quality"), brand);
    const actions = element("div", "live-actions");
    actions.append(button("gameMute", "", "icon", "audio", account.id), element("span", "live-bonus"),
      button("watchLive", "", "secondary", null, account.id), button("liveOptions", "", "icon", "more", account.id));
    const metrics = element("div", "live-metrics");
    for (const key of ["points", "ram", "cpu"]) {
      const metric = element("div", "live-" + key);
      metric.append(element("span"), element("strong"));
      metrics.append(metric);
    }
    const history = button("pointHistory", "", "quiet", null, account.id);
    history.classList.add("points-history");
    history.setAttribute("aria-haspopup", "dialog");
    history.replaceChildren(icon("clock"), element("span"), element("strong"));
    row.append(cover, actions, metrics, history);
    return row;
  }, (row, account) => {
    const platform = livePlatform(account);
    row.dataset.platform = platform;
    const cover = row.querySelector(".live-cover");
    if (row.dataset.url !== account.url) {
      row.dataset.url = account.url;
      delete row.dataset.previewAt;
      const preview = row.querySelector(".live-preview");
      preview.hidden = true;
      preview.removeAttribute("src");
    }
    cover.title = platform + " · " + account.name;
    setText(cover.querySelector(".live-initials"), initials(account.name));
    setText(cover.querySelector(".live-badge"), platform[0]);
    setText(cover.querySelector("strong"), account.name);
    const options = row.querySelector("[data-action=liveOptions]");
    options.setAttribute("aria-controls", "live-options");
    options.title = t("Opções do canal {0}", account.name);
    options.setAttribute("aria-label", options.title);
    const open = row.querySelector("[data-action=watchLive]");
    setText(open, t("Abrir"));
    open.setAttribute("aria-label", t("Abrir {0}", account.name));
    const audio = row.querySelector("[data-action=gameMute]");
    audio.title = tabAudioLabel(account);
    audio.setAttribute("aria-label", audio.title);
    audio.setAttribute("aria-pressed", account.muted);
    audio.firstElementChild.className = "icon i-" + (account.muted ? "muted" : "audio");
    setText(row.querySelector(".live-points span"), t("Pontos"));
    row.querySelector(".live-points").title = t("O saldo aparece quando o chat informa os pontos. A plataforma decide quais visualizações contam.");
    row.querySelector(".live-metrics").title = t("RAM privada e CPU da renderização. ≈ indica processos compartilhados ou uma leitura parcial. O total inclui o navegador e o GhostDeck.");
    setText(row.querySelector(".live-ram span"), "RAM");
    setText(row.querySelector(".live-cpu span"), "CPU");
  });
}

async function refreshLivePreview(row, id, playing) {
  const image = row.querySelector(".live-preview");
  if (!playing) {
    if (!image.hidden) { image.hidden = true; image.removeAttribute("src"); }
    delete row.dataset.previewAt;
    return;
  }
  const now = Date.now();
  if (document.hidden || document.querySelector("dialog[open]") || now - Number(row.dataset.previewAt || 0) < 60000) return;
  const rect = row.getBoundingClientRect();
  const board = $("#live-board").getBoundingClientRect();
  if (rect.bottom <= board.top || rect.top >= board.bottom) return;
  row.dataset.previewAt = String(now);
  const data = await invoke("livePreview", { id }).catch(() => null);
  if (!row.isConnected || row.dataset.previewAt !== String(now)) return;
  image.hidden = !data;
  if (data) image.src = data;
  else image.removeAttribute("src");
}

function livePlaybackLabel(playback) {
  if (playback?.playing) return t("Em reprodução");
  switch (playback?.state) {
    case "redirected": return t("Voltando ao canal");
    case "paused": return t("Vídeo pausado");
    case "shell":
    case "buffering": return t("Carregando vídeo…");
    case "error": return t("Erro no vídeo");
    case "offline":
    case "ended": return t("Aguardando live");
    case "missing": return t("Aguardando vídeo");
    default: return t("Conferindo…");
  }
}

function updateLiveRows() {
  for (const row of $("#live-rows").children) {
    const id = row.dataset.account;
    const status = gameStatus.get(id);
    const playback = status?.state === "ready" ? status.playback : null;
    const playing = playback?.playing;
    const state = failedGames.has(id) ? t("Falha ao abrir") : !status ? t("Conferindo…")
      : status.state !== "ready" || status.detached ? connectionText(status)
      : livePlaybackLabel(playback);
    row.classList.toggle("selected", id === selectedGame);
    row.classList.toggle("playing", Boolean(playing));
    setText(row.querySelector(".live-state"), state);
    setText(row.querySelector(".live-quality"), playback?.height ? playback.height + "p" : "");
    setText(row.querySelector(".live-bonus"), playback?.bonus ? t("Baú disponível") : "");
    void refreshLivePreview(row, id, playing);
    renderLivePoints(row.querySelector(".live-points strong"), playback?.points, id);
    renderPointButton(row.querySelector(".points-history"), id);
    setText(row.querySelector(".live-ram strong"), usageText(status?.usage, true));
    setText(row.querySelector(".live-cpu strong"), usageText(status?.usage, false));
  }
}

$("#live-claim").addEventListener("change", async (event) => {
  const control = event.currentTarget;
  const profile = selectedGroup;
  const errorLabel = $("#live-board-error");
  errorLabel.hidden = true;
  control.disabled = true;
  try {
    applySnapshot(await invoke("setAutoClaim", { profile, enabled: control.checked }));
  } catch (error) {
    control.checked = groupsById.get(selectedGroup)?.twitchAutoClaim === true;
    setText(errorLabel, t(error.message));
    errorLabel.hidden = false;
  } finally { control.disabled = false; }
});

function showLiveDialog(control) {
  $("#live-form").reset();
  $("#live-channel").placeholder = "twitch.tv/...";
  $("#live-error").hidden = true;
  const profiles = snapshot.groups.filter(liveGroup);
  const selected = control.dataset.groupId || selectedGroup;
  const picker = $("#live-profile");
  setOptions(picker, [...profiles.map(profile => ({ value: profile.id, label: profile.name })),
    { value: "", label: t("Novo perfil") }]);
  picker.value = profiles.some(profile => profile.id === selected) ? selected : profiles[0]?.id ?? "";
  if (!profiles.length)
    $("#live-profile-name").value = "Lives";
  updateLiveProfile();
  return showDialog($("#live-dialog"));
}

function updateLiveProfile() {
  const profile = $("#live-profile").value;
  $("#live-profile-name").disabled = Boolean(profile);
  $("#live-profile-field").hidden = Boolean(profile);
  $("#live-error").hidden = true;
  $("#live-list").replaceChildren(...activeAccounts().filter(account => account.live && account.groupId === profile).map(account => {
    const row = button("selectLive", "", "quiet", null, account.id);
    row.classList.add("tone-" + account.color);
    row.replaceChildren(element("strong", "", livePlatform(account)), element("span", "", account.name),
      icon(account.muted ? "muted" : "audio"));
    return row;
  }));
  updateLiveRecommendation();
}

function updateLiveRecommendation() {
  const profile = $("#live-profile").value;
  const input = $("#live-channel").value.trim().toLowerCase();
  const link = input.match(/^(?:https?:\/\/)?(?:(?:www|m)\.)?(twitch\.tv|kick\.com)\/([^/?#]*)/);
  const platforms = $("#live-form").elements.platform;
  if (link) platforms.value = link[1] === "kick.com" ? "kick" : "twitch";
  const platform = platforms.value === "kick" ? "Kick" : "Twitch";
  $("#live-channel").placeholder = platform === "Kick" ? "kick.com/..." : "twitch.tv/...";
  const channel = link ? link[2] : input.replace(/^@/, "");
  const accounts = activeAccounts().filter(account =>
    account.live && account.groupId === profile && livePlatform(account) === platform);
  const duplicate = accounts.some(account => new URL(account.url).pathname === "/" + channel);
  const notice = $("#live-recommendation");
  notice.hidden = accounts.length < 2 || duplicate;
  setText(notice, notice.hidden ? "" : t("Este perfil já tem {0} lives na {1}. Recomendamos até 2 por plataforma, mas você pode continuar.", accounts.length, platform));
}

$("#live-profile").addEventListener("change", updateLiveProfile);
$("#live-form").addEventListener("change", (event) => {
  if (event.target.name === "platform") updateLiveRecommendation();
});
$("#live-channel").addEventListener("input", updateLiveRecommendation);
$("#live-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#open-live");
  if (submit.disabled) return;
  submit.disabled = true;
  const errorLabel = $("#live-error");
  errorLabel.hidden = true;
  try {
    const data = await invoke("addLive", { ...Object.fromEntries(new FormData(event.currentTarget)), muted: $("#live-muted").checked });
    layout.liveMode = "eco";
    selectedGame = data.createdId;
    selectedGroup = data.accounts.find(account => account.id === selectedGame)?.groupId;
    saveLayout();
    applySnapshot(data);
    $("#live-dialog").close();
    await playAccount(data.createdId);
  } catch (error) {
    if (!$("#live-dialog").open) return toast(t(error.message));
    setText(errorLabel, t(error.message));
    errorLabel.hidden = false;
  } finally { submit.disabled = false; }
});

$("#group-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#save-group");
  if (submit.disabled) return;
  submit.disabled = true;
  const errorLabel = $("#group-error");
  errorLabel.hidden = true;
  try {
    const data = await invoke("saveGroup", {
      ...Object.fromEntries(new FormData(event.currentTarget)), id: editingGroupId, live: layout.section === "lives"
    });
    if (data.createdId) {
      layout.liveMode = "eco";
      selectedGroup = data.createdId;
      selectedGame = "";
    }
    applySnapshot(data);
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

$("#reuse-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const targets = new FormData(form).getAll("target");
  if (!targets.length || $("#reuse-submit").disabled) return;
  const message = form.querySelector(".inline-error");
  message.hidden = true;
  const extensionId = form.dataset.extensionId;
  $("#reuse-submit").disabled = true;
  form.querySelector("fieldset").disabled = true;
  try {
    const result = await invoke("reuseExtension", { extensionId, targets });
    await Promise.all([refreshExtensions(), refreshShortcuts(true)]);
    if (result.failures.length) {
      const extension = extensionOverview.find(item => item.id === extensionId);
      if (extension) renderTargetChoices($("#reuse-target"), availableTargets(extension));
      throw new Error(result.failures.map(f => f.account + " — " + t(f.reason)).join("\n"));
    }
    $("#reuse-dialog").close();
    setText($("#install-result"), t("Extensão ativada nas contas selecionadas."));
    $("#install-result").classList.remove("is-error");
    $("#install-result").hidden = false;
  } catch (error) {
    setText(message, t(error.message));
    message.hidden = false;
  } finally {
    form.querySelector("fieldset").disabled = false;
    syncInstallTargets($("#reuse-target"));
  }
});

$("#install-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const submit = $("#install-submit");
  if (submit.disabled) return;
  const targets = form.getAll("target");
  if (!targets.length) return;
  submit.disabled = true;
  $(".install-target").disabled = true;
  try {
    const result = await runInstall(form.get("url"), targets);
    if (result && (result.installed || result.existing) && !result.failures.length) $("#store-link").value = "";
  } finally {
    $(".install-target").disabled = false;
    syncInstallTargets();
  }
});

const resizeObserver = new ResizeObserver(() => {
  if (placementFrame) cancelAnimationFrame(placementFrame);
  placementFrame = 0;
  applyPlacement();
});
resizeObserver.observe($("#game-stage"));
// Games run in separate WebViews, so their pointer events never reach the dashboard.
window.addEventListener("blur", closeGroupMenu);
document.addEventListener("pointerdown", (event) => {
  if (groupMenuAnchor && !groupMenuAnchor.contains(event.target) && !$("#group-menu").contains(event.target))
    closeGroupMenu();
}, true);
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
// Drag from the group title, shortcut or cover. Leave action buttons clickable.
function setupLibraryDrag(container, handleSelector, itemSelector, cards = false) {
  let drag;
  let frame;
  let suppressClick = false;
  const list = cards ? $("#live-rows") : container;
  const items = () => [...list.children].filter(node => node.dataset.account);
  function paint() {
    frame = 0;
    if (!drag?.active) return;
    const { item, x, y } = drag;
    const area = container.getBoundingClientRect();
    const scroll = container.scrollTop;
    if (y < area.top + 20) container.scrollTop -= 9;
    if (y > area.bottom - 20) container.scrollTop += 9;
    if (container.scrollTop !== scroll) frame = requestAnimationFrame(paint);
    const entries = items();
    let nearest = null, distance = Infinity;
    if (x >= area.left - 14 && x <= area.right + 14 && y >= area.top - 14 && y <= area.bottom + 14) {
      for (const entry of entries) {
        const box = entry.getBoundingClientRect();
        const d = Math.hypot(Math.max(box.left - x, x - box.right, 0), Math.max(box.top - y, y - box.bottom, 0));
        if (d < distance) { nearest = entry; distance = d; }
      }
    }
    if (nearest === drag.target) return;
    drag.target?.classList.remove("drop-before", "drop-after");
    drag.target = nearest;
    if (nearest && nearest !== item)
      nearest.classList.add(entries.indexOf(nearest) < entries.indexOf(item) ? "drop-before" : "drop-after");
  }
  function finish(commit) {
    if (!drag) return;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const { pointer, active, item, target } = drag;
    drag = null;
    if (!active) return;
    container.classList.remove("reordering");
    item.classList.remove("drag-source");
    target?.classList.remove("drop-before", "drop-after");
    if (container.hasPointerCapture(pointer)) container.releasePointerCapture(pointer);
    if (!commit || !target || target === item || !list.contains(target) || !list.contains(item)) return;
    if (cards) {
      const after = item.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING;
      list.insertBefore(item, after ? target.nextElementSibling : target);
      rememberTabOrder(list);
    } else {
      movingGroup = true;
      invoke("moveGroup", { id: item.dataset.account, targetId: target.dataset.account })
        .then(applySnapshot).catch(error => toast(t(error.message))).finally(() => { movingGroup = false; });
    }
  }
  container.addEventListener("pointerdown", event => {
    suppressClick = false;
    const item = event.target.closest(handleSelector)?.closest(itemSelector);
    if (movingGroup || !event.isPrimary || event.button !== 0 || !item?.dataset.account || items().length < 2) return;
    drag = { item, pointer: event.pointerId, x: event.clientX, y: event.clientY };
  });
  document.addEventListener("pointermove", event => {
    if (drag?.pointer !== event.pointerId) return;
    if (!(event.buttons & 1)) return finish(false);
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
      closeGroupMenu();
      container.setPointerCapture(event.pointerId);
      suppressClick = drag.active = true;
      container.classList.add("reordering");
      drag.item.classList.add("drag-source");
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!frame) frame = requestAnimationFrame(paint);
  });
  document.addEventListener("pointerup", event => {
    if (drag?.pointer !== event.pointerId) return;
    if (drag.active) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      if (frame) cancelAnimationFrame(frame);
      paint();
    }
    finish(true);
  });
  container.addEventListener("click", event => {
    if (suppressClick && event.detail) { event.preventDefault(); event.stopPropagation(); }
    suppressClick = false;
  }, true);
  container.addEventListener("dragstart", event => event.preventDefault());
  document.addEventListener("pointercancel", event => { if (drag?.pointer === event.pointerId) finish(false); });
  // WebView2 can release capture between two moves while the mouse is still held.
  container.addEventListener("lostpointercapture", event => {
    if (drag?.pointer === event.pointerId && !(event.buttons & 1)) finish(false);
  });
  document.addEventListener("keydown", event => { if (event.key === "Escape") finish(false); });
  window.addEventListener("blur", () => finish(false));
}

setupLibraryDrag($("#group-shortcuts"), ".group-shortcut", ".group-shortcut");
setupLibraryDrag($("#account-list"), ".group-title", ".account-group");
setupLibraryDrag($("#live-board"), ".live-cover", ".live-row", true);

async function initialize() {
  try {
    const [data] = await Promise.all([invoke("state"), loadTranslations()]);
    applyLanguage(data.language);
    applyTheme(data.theme);
    for (const banner of document.querySelectorAll(".naruto-banner")) banner.hidden = !!layout.narutoDismissed;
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
