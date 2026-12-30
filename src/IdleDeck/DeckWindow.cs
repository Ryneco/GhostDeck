using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace IdleDeck;

internal sealed class DeckWindow : Form
{
    private const string Home = "https://idledeck.local/index.html";
    private const string ContentPolicy = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    private static readonly string? AppVersion = typeof(DeckWindow).Assembly
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
    private static readonly Dictionary<string, string> Assets = new(StringComparer.Ordinal)
    {
        ["/index.html"] = "text/html; charset=utf-8",
        ["/styles.css"] = "text/css; charset=utf-8",
        ["/app.js"] = "application/javascript; charset=utf-8",
        ["/translations.json"] = "application/json; charset=utf-8",
        ["/ghostdeck.png"] = "image/png",
        ["/ghostdeck-symbol.png"] = "image/png",
        ["/naruto-idle.jpg"] = "image/jpeg",
        ["/hero.jpg"] = "image/jpeg"
    };
    private static readonly string[] Colors = ["ember", "violet", "ocean", "fern", "ochre", "rose"];
    private readonly DeckStore store;
    private readonly WindowsStartup windowsStartup;
    private readonly GameWorkspace workspace;
    private readonly ExtensionStore extensionStore;
    private readonly WebView2 view;
    private readonly StartupSplash splash;
    private readonly TaskCompletionSource startup = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource closing = new();
    private readonly System.Windows.Forms.Timer statusTimer = new() { Interval = 3000 };
    private ResourceUsage? usage;
    private bool sampling;
    private bool minimized;
    private bool dashboardReady;
    private bool exitConfirmed;
    private NotifyIcon? trayIcon;
    private Form[] hiddenTrayWindows = [];
    private bool extensionBusy;
    private bool deletingGroup;

    public DeckWindow(DeckStore store, WindowsStartup windowsStartup)
    {
        this.store = store;
        this.windowsStartup = windowsStartup;
        extensionStore = new(store.DataPath);
        workspace = new(this, store, RebindPackages);
        Text = "GhostDeck";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new(1180, 780);
        MinimumSize = new(690, 560);
        BackColor = WindowTheme.Background;
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!);
        view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor, TabStop = false };
        view.KeyDown += (_, e) =>
        {
            if (e.KeyData != Keys.F12 || !dashboardReady) return;
            e.Handled = true;
            BeginInvoke(() => Reply(new { @event = "debugShortcut" }));
        };
        splash = new StartupSplash { BackColor = BackColor };
        Controls.Add(view);
        Controls.Add(splash);
        splash.BringToFront();
        Shown += InitializeView;
        Resize += (_, _) =>
        {
            var current = WindowState == FormWindowState.Minimized;
            if (minimized == current) return;
            minimized = current;
            workspace.RefreshFramePresentation();
            if (!minimized) PublishStatus();
        };
        Activated += (_, _) => view.CoreWebView2?.PostWebMessageAsJson("{\"event\":\"activated\"}");
        workspace.StatusChanged += PublishStatus;
        workspace.GameFocused += () => Reply(new { @event = "gameFocused" });
        workspace.StoreInstallRequested += (accountId, url) => Reply(new { @event = "storeInstall", accountId, url });
        workspace.FaviconChanged += (id, favicon) =>
        {
            if (dashboardReady) Reply(new { @event = "faviconChanged", id, favicon });
        };
        statusTimer.Tick += SampleStatus;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason is CloseReason.UserClosing or CloseReason.TaskManagerClosing && dashboardReady && startup.Task.IsCompletedSuccessfully && !exitConfirmed)
        {
            switch (store.CloseAction)
            {
                case "confirm":
                    e.Cancel = true;
                    BeginInvoke(() => Reply(new { @event = "confirmExit" }));
                    break;
                case "tray":
                    e.Cancel = true;
                    BeginInvoke(MoveToTray);
                    break;
            }
        }
        base.OnFormClosing(e);
    }

    private void MoveToTray()
    {
        if (IsDisposed || !Visible) return;
        trayIcon ??= CreateTrayIcon();
        trayIcon.Visible = true;
        hiddenTrayWindows = OwnedForms.Where(window => window.Visible).ToArray();
        foreach (var window in hiddenTrayWindows) window.Hide();
        Hide();
        workspace.RefreshFramePresentation();
    }

    private NotifyIcon CreateTrayIcon()
    {
        var menu = new ContextMenuStrip();
        var open = menu.Items.Add(AppLanguage.Text("Abrir o GhostDeck"), null, (_, _) => RestoreFromTray());
        var exit = menu.Items.Add(AppLanguage.Text("Sair do GhostDeck"), null, (_, _) => BeginInvoke(CloseConfirmed));
        menu.Opening += (_, _) =>
        {
            open.Text = AppLanguage.Text("Abrir o GhostDeck");
            exit.Text = AppLanguage.Text("Sair do GhostDeck");
        };
        var icon = new NotifyIcon { Icon = Icon, Text = "GhostDeck", ContextMenuStrip = menu };
        icon.MouseDoubleClick += (_, args) => { if (args.Button == MouseButtons.Left) RestoreFromTray(); };
        return icon;
    }

    private void RestoreFromTray()
    {
        if (IsDisposed || trayIcon is not { Visible: true }) return;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        foreach (var window in hiddenTrayWindows)
            if (!window.IsDisposed) window.Show();
        hiddenTrayWindows = [];
        trayIcon.Visible = false;
        workspace.RefreshFramePresentation();
        PublishStatus();
        Activate();
    }

    private void CloseConfirmed()
    {
        exitConfirmed = true;
        Close();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        if (trayIcon is { } icon)
        {
            icon.Visible = false;
            icon.ContextMenuStrip?.Dispose();
            icon.Dispose();
        }
        statusTimer.Dispose();
        closing.Cancel();
        workspace.Dispose();
        extensionStore.Dispose();
        closing.Dispose();
        base.OnFormClosed(e);
    }

    private async void SampleStatus(object? sender, EventArgs e)
    {
        try
        {
            workspace.Tick();
            if (sampling || minimized || !Visible) return;
            sampling = true;
            try
            {
                usage = await workspace.SampleResources(view.CoreWebView2?.Environment);
                PublishStatus(true);
            }
            finally { sampling = false; }
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or OperationCanceledException)
        {
            Trace.WriteLine(error);
        }
    }

    private void PublishStatus() => PublishStatus(false);

    private void PublishStatus(bool sampled)
    {
        if (!dashboardReady || IsDisposed || minimized || !Visible) return;
        var today = DateOnly.FromDateTime(DateTime.Now);
        Reply(new { @event = "gameStatus", sampled, games = workspace.Status(),
            activity = (store.State.Activity ?? []).Where(item => item.Day == today).ToArray(), usage });
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        WindowTheme.Apply(Handle);
    }

    private async void InitializeView(object? sender, EventArgs args)
    {
        splash.Start();
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(store.DataPath, "Painel"));
            await view.EnsureCoreWebView2Async(environment);
            var core = view.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDefaultScriptDialogsEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.AddWebResourceRequestedFilter("https://idledeck.local/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += ServeAsset;
            core.NavigationStarting += (_, e) => e.Cancel = e.Uri != Home;
            core.FrameNavigationStarting += (_, e) => e.Cancel = true;
            core.NewWindowRequested += (_, e) => e.Handled = true;
            core.WebMessageReceived += ReceiveMessage;
            core.NavigationCompleted += (_, e) =>
            {
                if (!e.IsSuccess && !startup.Task.IsCompleted)
                    startup.TrySetException(new InvalidOperationException(AppLanguage.Text("O painel não carregou ({0}).", e.WebErrorStatus)));
            };
            core.Navigate(Home);
            await startup.Task.WaitAsync(TimeSpan.FromSeconds(25), closing.Token);
        }
        catch (Exception error)
        {
            if (IsDisposed || Disposing || closing.IsCancellationRequested) return;
            startup.TrySetCanceled();
            try { File.WriteAllText(Path.Combine(store.DataPath, "erro-painel.txt"), error.ToString()); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            var message = error is WebView2RuntimeNotFoundException
                ? AppLanguage.Text("O GhostDeck precisa do Microsoft Edge WebView2 Runtime do Windows para abrir o painel.")
                : AppLanguage.Text("Não foi possível iniciar o painel.") + "\n\n" + error.Message;
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private void ServeAsset(object? sender, CoreWebView2WebResourceRequestedEventArgs args)
    {
        var path = new Uri(args.Request.Uri).AbsolutePath;
        if (Assets.TryGetValue(path, out var contentType)
            && Assembly.GetExecutingAssembly().GetManifestResourceStream("ui" + path) is { } stream)
        {
            var headers = $"Content-Type: {contentType}\r\nContent-Security-Policy: {ContentPolicy}\r\nX-Content-Type-Options: nosniff";
            args.Response = view.CoreWebView2.Environment.CreateWebResourceResponse(stream, 200, "OK", headers);
        }
        else args.Response = view.CoreWebView2.Environment.CreateWebResourceResponse(null, 404, "Not Found", "");
    }

    private async void ReceiveMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source != Home) return;
        int requestId = 0;
        try
        {
            using var message = JsonDocument.Parse(args.WebMessageAsJson);
            var request = message.RootElement;
            requestId = request.GetProperty("id").GetInt32();
            var data = await Dispatch(request.GetProperty("method").GetString(), request.GetProperty("payload"));
            Reply(new { id = requestId, ok = true, data });
        }
        catch (Exception error)
        {
            var detail = error is InvalidOperationException or ArgumentException or InvalidDataException ? error.Message
                : "O GhostDeck não conseguiu concluir esta ação.";
            Reply(new { id = requestId, ok = false, error = detail });
        }
    }

    private void Reply(object message)
    {
        if (!IsDisposed) view.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(message, DeckStore.Json));
    }

    private async Task<object?> Dispatch(string? method, JsonElement payload)
    {
        switch (method)
        {
            case "state":
                dashboardReady = true;
                statusTimer.Start();
                return Snapshot();
            case "setLanguage":
                var language = ReadString(payload, "language");
                if (!AppLanguage.Supports(language)) throw new ArgumentException("Escolha um idioma disponível.");
                if (language != AppLanguage.Current)
                {
                    store.SaveLanguage(language);
                    AppLanguage.Use(language);
                    workspace.RefreshLanguage();
                }
                return Snapshot();
            case "setTheme":
                var theme = ReadString(payload, "theme");
                if (!WindowTheme.Supports(theme)) throw new ArgumentException("Escolha um tema disponível.");
                if (theme != WindowTheme.Current)
                {
                    store.SaveTheme(theme);
                    WindowTheme.Use(theme);
                    BackColor = WindowTheme.Background;
                    view.DefaultBackgroundColor = BackColor;
                    WindowTheme.Apply(Handle);
                    workspace.RefreshTheme();
                }
                return new { theme = WindowTheme.Current };
            case "setGameFpsLimit":
                if (!payload.TryGetProperty("fps", out var requestedFps) || requestedFps.ValueKind != JsonValueKind.Number
                    || !requestedFps.TryGetInt32(out var fps) || !GameFrameLimiter.Supports(fps))
                    throw new ArgumentException("Escolha um limite de FPS disponível.");
                if (store.GameFpsLimit != fps)
                {
                    store.SaveGameFpsLimit(fps);
                    workspace.RefreshGameFrameRate();
                }
                return new { gameFpsLimit = store.GameFpsLimit };
            case "setCloseAction":
                var closeAction = ReadString(payload, "closeAction");
                if (closeAction is not ("confirm" or "tray" or "exit"))
                    throw new ArgumentException("Escolha uma opção disponível para fechar a janela.");
                if (store.CloseAction != closeAction) store.SaveCloseAction(closeAction);
                return new { closeAction = store.CloseAction };
            case "showDashboard":
                if (startup.TrySetResult())
                {
                    splash.Dispose();
                    view.TabStop = true;
                }
                break;
            case "saveGroup": return SaveGroup(payload);
            case "moveGroup":
                CheckGroupDeletion();
                if (payload.TryGetProperty("targetId", out var targetId) && targetId.TryGetGuid(out var destination))
                {
                    store.MoveGroup(Id(payload), 0, destination);
                    return Snapshot();
                }
                var offset = ReadString(payload, "direction") switch
                {
                    "up" => -1,
                    "down" => 1,
                    _ => throw new ArgumentException("Escolha uma direção para mover o item.")
                };
                store.MoveGroup(Id(payload), offset);
                return Snapshot();
            case "deleteGroup": return await DeleteGroup(Id(payload));
            case "saveAccount": return SaveAccount(payload);
            case "livePreview": return await workspace.LivePreview(Id(payload));
            case "addLive":
                CheckGroupDeletion();
                var channel = LiveChannel.Parse(ReadString(payload, "channel"), ReadString(payload, "platform"));
                var muted = !payload.TryGetProperty("muted", out var silent) || silent.ValueKind != JsonValueKind.False;
                return Snapshot(store.AddLive(channel, muted, LiveProfile(payload)));
            case "setAutoClaim":
                CheckGroupDeletion();
                if (ReadString(payload, "profile").Length == 0) throw new ArgumentException("Escolha um perfil de lives.");
                var profile = LiveProfile(payload);
                if (!payload.TryGetProperty("enabled", out var claim) || claim.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw new ArgumentException("Ação desconhecida.");
                store.SaveGroup(profile with { TwitchAutoClaim = claim.GetBoolean() });
                return Snapshot();
            case "archiveAccount": return await SetArchived(Id(payload), true);
            case "restoreAccount": return await SetArchived(Id(payload), false);
            case "deleteAccount": return await DeleteAccount(Id(payload));
            case "openGame":
                var account = store.ActiveAccount(Id(payload));
                await workspace.Open(account);
                if ((!payload.TryGetProperty("automatic", out var automatic) || automatic.ValueKind != JsonValueKind.True)
                    && store.State.Accounts.FirstOrDefault(item => item.Id == account.Id && !item.Archived) is { } current)
                    store.SaveAccount(current with { LastOpened = DateTimeOffset.Now });
                break;
            case "placeGames":
                if (payload.Deserialize<GameLayout>(DeckStore.Json) is { } layout)
                {
                    // DOM focus alone can leave the native keyboard focus in the game.
                    if (layout.Overlay is not null && ContainsFocus && !view.ContainsFocus) view.Focus();
                    workspace.Place(layout);
                }
                break;
            case "reloadGame": await workspace.Reload(store.ActiveAccount(Id(payload)).Id); break;
            case "openDevTools": return workspace.OpenDevTools(Id(payload));
            case "homeGame": await workspace.Home(store.ActiveAccount(Id(payload))); break;
            case "muteGame": return UpdatePreferences(payload, true);
            case "zoomGame": return UpdatePreferences(payload, false);
            case "pauseGame": await workspace.ChangePause(store.ActiveAccount(Id(payload)).Id); break;
            case "detachGame": await workspace.ToggleDetached(store.ActiveAccount(Id(payload))); break;
            case "requestExit":
                if (store.CloseAction == "tray") BeginInvoke(CloseConfirmed);
                else BeginInvoke(Close);
                break;
            case "confirmExit": BeginInvoke(CloseConfirmed); break;
            case "extensionOptions": await OpenExtension(payload, false); break;
            case "extensionPopup": await OpenExtension(payload, true); break;
            case "extensions": return await Extensions(store.ActiveAccount(Id(payload)));
            case "extensionOverview": return await ExtensionOverview();
            case "extensionSetState": return await SetExtensionState(payload);
            case "install": return await Install(payload, reuse: false);
            case "reuseExtension": return await Install(payload, reuse: true);
            case "extensionToggle": return await ChangeExtension(payload, remove: false);
            case "extensionRemove": return await ChangeExtension(payload, remove: true);
            case "windowsStartup":
                return await windowsStartup.Configure();
            case "setWindowsStartup":
                if (!payload.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw new ArgumentException("Escolha se o GhostDeck deve iniciar com o Windows.");
                return await windowsStartup.Configure(enabled.GetBoolean());
            case "openWindowsStartupSettings":
                using (Process.Start(new ProcessStartInfo("ms-settings:startupapps") { UseShellExecute = true })) { }
                break;
            case "openData":
                using (Process.Start(new ProcessStartInfo(store.DataPath) { UseShellExecute = true })) { }
                break;
            case "openNarutoIdle":
                CheckGroupDeletion();
                return Snapshot(store.GetOrAddFeaturedGame("Naruto IDLE", "https://narutoidleonline.com/?ref=rynex"));
            case "openSupport" when AppLanguage.Current == "pt-BR":
                try
                {
                    using var browser = Process.Start(new ProcessStartInfo("https://livepix.gg/rynex") { UseShellExecute = true });
                }
                catch (System.ComponentModel.Win32Exception)
                {
                    throw new InvalidOperationException("Não foi possível abrir o navegador. Copie o endereço do LivePix abaixo.");
                }
                break;
            default: throw new ArgumentException("Ação desconhecida.");
        }
        return null;
    }

    private object Snapshot(Guid? createdId = null) => new
    {
        store.State.Accounts,
        groups = store.State.Groups ?? [],
        language = AppLanguage.Current,
        theme = WindowTheme.Current,
        gameFpsLimit = store.GameFpsLimit,
        closeAction = store.CloseAction,
        appVersion = AppVersion,
        createdId
    };

    private AccountGroup LiveProfile(JsonElement payload)
    {
        var groups = store.State.Groups ?? [];
        var id = ReadString(payload, "profile");
        if (id.Length > 0)
            return groups.FirstOrDefault(g => g.LiveProfileId != null && g.Id == ParseId(id))
                ?? throw new ArgumentException("Escolha um perfil de lives.");
        var name = ValidateGroupName(ReadString(payload, "profileName"), live: true);
        return new(Guid.NewGuid(), name, Guid.NewGuid());
    }

    private string ValidateGroupName(string input, bool live, Guid? current = null)
    {
        var name = input.Trim();
        if (name.Length is 0 or > 48 || name.Any(char.IsControl))
            throw new ArgumentException(live ? "Digite um nome de até 48 caracteres para o perfil."
                : "Digite um nome de até 48 caracteres para o grupo.");
        if (name.Equals("Sem grupo", StringComparison.OrdinalIgnoreCase)
            || (store.State.Groups ?? []).Any(group => group.Id != current && group.LiveProfileId.HasValue == live
                && group.Name.Equals(name, StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException(live ? "Escolha um nome diferente para o perfil."
                : "Escolha um nome diferente para o grupo.");
        return name;
    }

    private object SaveGroup(JsonElement payload)
    {
        CheckGroupDeletion();
        var creating = ReadString(payload, "id").Length == 0;
        var groupId = creating ? Guid.NewGuid() : Id(payload);
        var prior = store.State.Groups?.FirstOrDefault(group => group.Id == groupId);
        if (!creating && prior is null) throw new ArgumentException("Este item não existe mais.");
        var live = prior is null ? payload.TryGetProperty("live", out var flag) && flag.ValueKind == JsonValueKind.True
            : prior.LiveProfileId.HasValue;
        var name = ValidateGroupName(ReadString(payload, "name"), live, prior?.Id);
        store.SaveGroup(prior is null ? new(groupId, name, live ? Guid.NewGuid() : null) : prior with { Name = name });
        return Snapshot(live && prior is null ? groupId : null);
    }

    private async Task<object> DeleteGroup(Guid id)
    {
        CheckExtensionBusy();
        var group = store.State.Groups?.FirstOrDefault(group => group.Id == id)
            ?? throw new ArgumentException("Este item não existe mais.");
        deletingGroup = true;
        try
        {
            var failures = new List<string>();
            var accounts = store.State.Accounts.Where(account => account.GroupId == id).ToArray();
            foreach (var account in accounts)
            {
                try { await DeleteAccountProfile(account.Id); }
                catch (Exception error) when (error is COMException or IOException or InvalidOperationException or UnauthorizedAccessException)
                {
                    failures.Add(account.Name);
                    Trace.WriteLine(error);
                }
            }
            if (failures.Count == 0)
            {
                if (group.LiveProfileId is { } profile) await workspace.DeleteProfile(profile);
                store.DeleteGroup(id);
            }
            PublishStatus();
            return new { store.State.Accounts, groups = store.State.Groups ?? [], failures };
        }
        finally { deletingGroup = false; }
    }

    private void CheckGroupDeletion()
    {
        if (deletingGroup) throw new InvalidOperationException("Aguarde a conclusão da exclusão.");
    }

    private Guid? AccountGroupId(JsonElement payload, Guid? current)
    {
        if (!payload.TryGetProperty("groupId", out _)) return current;
        var id = ReadString(payload, "groupId");
        if (id.Length == 0) return null;
        if (Guid.TryParse(id, out var groupId) && (store.State.Groups ?? []).Any(group => group.Id == groupId && group.LiveProfileId is null)) return groupId;
        throw new ArgumentException("Escolha um grupo válido.");
    }

    private object SaveAccount(JsonElement payload)
    {
        CheckGroupDeletion();
        var name = ReadString(payload, "name").Trim();
        if (name.Length is 0 or > 48 || name.Any(char.IsControl))
            throw new ArgumentException("Digite um nome de até 48 caracteres para a conta.");
        var url = GameWorkspace.GameUrl(ReadString(payload, "url"));
        var color = ReadString(payload, "color");
        if (!Colors.Contains(color)) throw new ArgumentException("Escolha uma cor para a conta.");
        var id = ReadString(payload, "id");
        if (id.Length > 0)
        {
            var original = store.ActiveAccount(Id(payload));
            if (original.Live)
            {
                url = LiveChannel.Parse(url).Url;
                if (store.State.Accounts.Any(a => a.Id != original.Id && a.GroupId == original.GroupId && !a.Archived && a.Url == url))
                    throw new ArgumentException("Este canal já está neste perfil.");
            }
            var groupId = original.Live ? original.GroupId : AccountGroupId(payload, original.GroupId);
            var updated = original with { Name = name, Url = url, Color = color, GroupId = groupId };
            store.SaveAccount(updated);
            if (original.Url != updated.Url) workspace.UpdateAddress(updated);
        }
        else
        {
            var created = new Account(Guid.NewGuid(), name, url, color, GroupId: AccountGroupId(payload, null));
            store.SaveAccount(created);
            return Snapshot(created.Id);
        }
        return Snapshot();
    }

    private object UpdatePreferences(JsonElement payload, bool mute)
    {
        var account = store.ActiveAccount(Id(payload));
        if (mute) account = account with { Muted = !account.Muted };
        else
        {
            if (!payload.TryGetProperty("zoom", out var value) || !value.TryGetInt32(out var zoom) || zoom is < 50 or > 200)
                throw new ArgumentException("Escolha um zoom entre 50% e 200%.");
            account = account with { Zoom = zoom };
        }
        store.SaveAccount(account);
        workspace.SetPreferences(account);
        PublishStatus();
        return Snapshot();
    }

    private async Task<object> DeleteAccount(Guid id)
    {
        CheckExtensionBusy();
        if (!store.State.Accounts.Any(account => account.Id == id)) throw new ArgumentException("Conta não encontrada.");
        await DeleteAccountProfile(id);
        PublishStatus();
        return Snapshot();
    }

    private async Task DeleteAccountProfile(Guid id)
    {
        if (store.LiveGroup(id) != null) await workspace.CloseLive(id);
        else await workspace.DeleteProfile(id);
        store.DeleteAccount(id);
    }

    private async Task<object> SetArchived(Guid id, bool archived)
    {
        CheckExtensionBusy();
        var account = store.State.Accounts.FirstOrDefault(item => item.Id == id)
            ?? throw new ArgumentException("Conta não encontrada.");
        store.SaveAccount(account with { Archived = archived });
        if (archived) await workspace.Close(id);
        return Snapshot();
    }

    private sealed record ExtensionDetails(string Id, string Name, bool IsEnabled, ExtensionPackage? Package, ExtensionPages? Pages);
    private sealed record ExtensionFailure(string Account, string Reason);

    private async Task<ExtensionDetails[]> ReadExtensions(Account account)
    {
        var profile = await workspace.Profile(account.Id);
        return (await profile.GetBrowserExtensionsAsync())
            .Where(extension => extension.Id is not ("mhjfbmdgcfjbbpaeojofohoefgiehjai" or "dgiklkfkllikcanfonkcabmbdfmgleag"))
            .Select(extension =>
            {
                var package = store.Package(account.Id, extension.Id);
                return new ExtensionDetails(extension.Id, extension.Name, extension.IsEnabled, package,
                    package is null ? null : extensionStore.PagesFor(package));
            }).ToArray();
    }

    private async Task<object> Extensions(Account account)
    {
        var installed = (await ReadExtensions(account)).OrderBy(item => item.Name, StringComparer.CurrentCultureIgnoreCase)
            .Select(item => new
            {
                item.Id, item.Name, item.IsEnabled, version = item.Package?.Version,
                hasPopup = item.Pages?.Popup != null, hasOptions = item.Pages?.Options != null, hasPanel = item.Pages?.Panel != null,
                icon = item.Package is null ? null : extensionStore.IconFor(item.Package)
            }).ToArray();
        return new { installed };
    }

    private Account[] ExtensionAccounts() => store.State.Accounts.Where(account => !account.Archived)
        .DistinctBy(account => store.ProfileId(account.Id)).ToArray();

    private string ExtensionAccountLabel(Account account)
    {
        var group = store.State.Groups?.FirstOrDefault(item => item.Id == account.GroupId);
        if (account.Live && group is not null) return AppLanguage.Text("Perfis de lives") + " · " + group.Name;
        return (group?.Name ?? AppLanguage.Text("Sem grupo")) + " · " + account.Name;
    }

    private async Task<object> ExtensionOverview()
    {
        var entries = new List<(Guid AccountId, ExtensionDetails Item)>();
        var failures = new List<ExtensionFailure>();
        foreach (var account in ExtensionAccounts())
        {
            try
            {
                foreach (var item in await ReadExtensions(account)) entries.Add((account.Id, item));
            }
            catch (Exception error) when (error is COMException or InvalidOperationException or IOException or UnauthorizedAccessException)
            {
                failures.Add(new(ExtensionAccountLabel(account), ExtensionProblem(error)));
            }
        }

        var installed = entries.GroupBy(entry => entry.Item.Id).Select(group =>
        {
            var package = group.Select(entry => entry.Item.Package).OfType<ExtensionPackage>()
                .OrderByDescending(item => extensionStore.CanReuse(item))
                .ThenByDescending(item => Version.TryParse(item.Version, out var version) ? version : null).FirstOrDefault();
            return new
            {
                id = group.Key,
                canReuse = package != null && extensionStore.CanReuse(package),
                group.First().Item.Name,
                versions = group.Select(entry => entry.Item.Package?.Version).OfType<string>().Distinct().ToArray(),
                icon = package is null ? null : extensionStore.IconFor(package),
                profiles = group.Select(entry => new
                {
                    entry.AccountId,
                    entry.Item.IsEnabled,
                    hasPopup = entry.Item.Pages?.Popup != null,
                    hasOptions = entry.Item.Pages?.Options != null,
                    hasPanel = entry.Item.Pages?.Panel != null
                }).ToArray()
            };
        }).OrderBy(item => item.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
        return new { installed, failures };
    }

    private static string ExtensionProblem(Exception error) => error is InvalidOperationException ? error.Message
        : AppLanguage.Text("O navegador integrado não conseguiu acessar a extensão ({0}).", error.HResult.ToString("X8"));

    private static string ExtensionId(JsonElement payload)
    {
        var id = ReadString(payload, "extensionId");
        return StoreLink.IsExtensionId(id) && id is not ("mhjfbmdgcfjbbpaeojofohoefgiehjai" or "dgiklkfkllikcanfonkcabmbdfmgleag")
            ? id : throw new ArgumentException("Escolha uma extensão válida.");
    }

    private async Task<CoreWebView2BrowserExtension?> BrowserExtension(Guid accountId, string extensionId)
    {
        var profile = await workspace.Profile(accountId);
        return (await profile.GetBrowserExtensionsAsync()).FirstOrDefault(item => item.Id == extensionId);
    }

    private async Task<(Account Account, CoreWebView2BrowserExtension Extension)> FindExtension(JsonElement payload)
    {
        var account = store.ActiveAccount(Id(payload));
        var extension = await BrowserExtension(account.Id, ExtensionId(payload))
            ?? throw new InvalidOperationException("Essa extensão não está instalada na conta.");
        return (account, extension);
    }

    private async Task OpenExtension(JsonElement payload, bool popup)
    {
        var (account, extension) = await FindExtension(payload);
        var package = store.Package(account.Id, extension.Id);
        var pages = package is null ? null : extensionStore.PagesFor(package);
        var url = popup ? pages?.Popup : pages?.Options ?? pages?.Panel;
        if (!extension.IsEnabled || url is null) throw new InvalidOperationException("Essa extensão não oferece uma página ativa para abrir.");
        await workspace.OpenExtension(account.Id, extension.Id, extension.Name, url, popup);
    }

    private async Task ApplyExtensionState(Guid accountId, CoreWebView2BrowserExtension extension, bool enabled)
    {
        if (extension.IsEnabled == enabled) return;
        var package = store.Package(accountId, extension.Id);
        await extension.EnableAsync(enabled);
        if (package is null) return;
        try { store.SavePackage(accountId, package, enabled); }
        catch (InvalidOperationException)
        {
            try { await extension.EnableAsync(!enabled); }
            catch (Exception error) when (error is COMException or InvalidOperationException) { Trace.WriteLine(error); }
            throw;
        }
        workspace.RefreshExtensionPage(accountId, address => extensionStore.HasContentScriptFor(package, address));
    }

    private async Task<object> ChangeExtension(JsonElement payload, bool remove)
    {
        CheckExtensionBusy();
        extensionBusy = true;
        try
        {
            var (account, extension) = await FindExtension(payload);
            if (remove)
            {
                var id = extension.Id;
                var package = store.Package(account.Id, id);
                var wasEnabled = extension.IsEnabled;
                await extension.RemoveAsync();
                store.RemovePackage(account.Id, id);
                if (package is not null && wasEnabled)
                    workspace.RefreshExtensionPage(account.Id, address => extensionStore.HasContentScriptFor(package, address));
            }
            else await ApplyExtensionState(account.Id, extension, !extension.IsEnabled);

            return await Extensions(account);
        }
        finally { extensionBusy = false; }
    }

    private async Task<object> SetExtensionState(JsonElement payload)
    {
        var extensionId = ExtensionId(payload);
        if (!payload.TryGetProperty("enabled", out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new ArgumentException("Escolha se a extensão deve ficar ativada.");
        var enabled = value.GetBoolean();
        var all = ReadString(payload, "target") == "all";
        var accounts = all ? ExtensionAccounts() : [store.ActiveAccount(Id(payload))];
        CheckExtensionBusy();
        extensionBusy = true;
        try
        {
            var failures = new List<ExtensionFailure>();
            foreach (var account in accounts)
            {
                try
                {
                    var extension = await BrowserExtension(account.Id, extensionId);
                    if (extension is not null) await ApplyExtensionState(account.Id, extension, enabled);
                    else if (!all) throw new InvalidOperationException("Essa extensão não está instalada na conta.");
                }
                catch (Exception error) when (error is COMException or InvalidOperationException or IOException or UnauthorizedAccessException)
                {
                    failures.Add(new(ExtensionAccountLabel(account), ExtensionProblem(error)));
                }
            }
            return new { failures };
        }
        finally { extensionBusy = false; }
    }

    private void CheckExtensionBusy()
    {
        CheckGroupDeletion();
        if (extensionBusy) throw new InvalidOperationException("Aguarde a operação de extensões em andamento.");
    }

    private Account[] InstallTargets(JsonElement payload)
    {
        if (!payload.TryGetProperty("targets", out var ids))
        {
            var target = ReadString(payload, "target");
            return target == "all" ? ExtensionAccounts() : [store.ActiveAccount(ParseId(target))];
        }
        if (ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() == 0)
            throw new ArgumentException("Selecione pelo menos uma conta.");
        return ids.EnumerateArray()
            .Select(id => id.ValueKind == JsonValueKind.String && id.TryGetGuid(out var value)
                ? value : throw new ArgumentException("Escolha uma conta válida."))
            .Distinct().Select(store.ActiveAccount).DistinctBy(account => store.ProfileId(account.Id)).ToArray();
    }

    private async Task<object> Install(JsonElement payload, bool reuse)
    {
        var accounts = InstallTargets(payload);
        if (accounts.Length == 0) throw new InvalidOperationException("Adicione uma conta antes de instalar uma extensão.");

        CheckExtensionBusy();
        extensionBusy = true;
        try
        {
            ExtensionPackage package;
            if (reuse)
            {
                var id = ExtensionId(payload);
                package = ExtensionAccounts().Select(a => store.Package(a.Id, id)).OfType<ExtensionPackage>()
                    .Where(extensionStore.CanReuse)
                    .OrderByDescending(item => Version.TryParse(item.Version, out var version) ? version : null)
                    .FirstOrDefault() ?? throw new InvalidOperationException("Pacote local indisponível. Reinstale pelo link da loja.");
            }
            else
            {
                var link = StoreLink.Parse(ReadString(payload, "url"));
                package = await extensionStore.FetchAsync(link, CoreWebView2Environment.GetAvailableBrowserVersionString(), closing.Token);
            }
            var failures = new List<ExtensionFailure>();
            var installed = 0;
            var existing = 0;
            foreach (var account in accounts)
            {
                try
                {
                    store.ActiveAccount(account.Id);
                    var profile = await workspace.Profile(account.Id);
                    var prior = store.Package(account.Id, package.Id);
                    if ((reuse || prior?.Directory == package.Directory) &&
                        (await profile.GetBrowserExtensionsAsync()).FirstOrDefault(item => item.Id == package.Id) is { } present)
                    {
                        if (reuse && !present.IsEnabled)
                        {
                            await ApplyExtensionState(account.Id, present, true);
                            installed++;
                        }
                        else existing++;
                        continue;
                    }
                    var extension = await profile.AddBrowserExtensionAsync(extensionStore.PathFor(package));
                    if (extension.Id != package.Id)
                    {
                        await extension.RemoveAsync();
                        throw new InvalidOperationException("O identificador da extensão instalada é diferente do pacote.");
                    }
                    if (reuse && !extension.IsEnabled) await extension.EnableAsync(true);
                    var enabled = extension.IsEnabled;
                    store.SavePackage(account.Id, package, enabled);
                    installed++;
                    if (enabled || prior is not null)
                        workspace.RefreshExtensionPage(account.Id, address =>
                            enabled && extensionStore.HasContentScriptFor(package, address)
                            || prior is not null && extensionStore.HasContentScriptFor(prior, address));
                }
                catch (Exception error) when (error is InvalidOperationException or COMException or IOException or UnauthorizedAccessException)
                {
                    failures.Add(new(ExtensionAccountLabel(account), error is InvalidOperationException ? error.Message
                        : AppLanguage.Text("O navegador integrado não conseguiu instalar a extensão ({0}).", error.HResult.ToString("X8"))));
                }
            }
            return new { installed, existing, failures };
        }
        finally { extensionBusy = false; }
    }

    private async Task RebindPackages(Guid accountId, CoreWebView2Profile profile)
    {
        var packages = store.Packages(accountId).Where(item => !string.Equals(item.BoundRoot, store.DataPath, StringComparison.OrdinalIgnoreCase)).ToArray();
        if (packages.Length == 0) return;
        var installed = await profile.GetBrowserExtensionsAsync();
        foreach (var item in packages)
        {
            var package = item.Package;
            var path = extensionStore.PathFor(package);
            if (!File.Exists(Path.Combine(path, "manifest.json"))) continue;
            try
            {
                var enabled = item.Enabled ?? installed.FirstOrDefault(extension => extension.Id == package.Id)?.IsEnabled ?? true;
                var extension = await profile.AddBrowserExtensionAsync(path);
                if (extension.Id != package.Id)
                {
                    await extension.RemoveAsync();
                    continue;
                }
                if (!enabled) await extension.EnableAsync(false);
                store.SavePackage(accountId, package, enabled);
            }
            catch (COMException error) { Trace.WriteLine(error); }
        }
    }

    private static string ReadString(JsonElement element, string key) => element.TryGetProperty(key, out var value)
        && value.ValueKind == JsonValueKind.String ? value.GetString()! : "";

    private static Guid Id(JsonElement element) => ParseId(ReadString(element, "id"));
    private static Guid ParseId(string input) => Guid.TryParse(input, out var id) ? id : throw new ArgumentException("Escolha uma conta válida.");
}
