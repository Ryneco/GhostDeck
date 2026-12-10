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
    private static readonly Dictionary<string, string> Assets = new(StringComparer.Ordinal)
    {
        ["/index.html"] = "text/html; charset=utf-8",
        ["/styles.css"] = "text/css; charset=utf-8",
        ["/app.js"] = "application/javascript; charset=utf-8",
        ["/translations.json"] = "application/json; charset=utf-8",
        ["/ghostdeck.png"] = "image/png",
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
    private bool dashboardReady;
    private bool exitConfirmed;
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
        BackColor = Color.FromArgb(17, 18, 20);
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!);
        view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor, TabStop = false };
        splash = new StartupSplash { BackColor = BackColor };
        Controls.Add(view);
        Controls.Add(splash);
        splash.BringToFront();
        Shown += InitializeView;
        Activated += (_, _) => view.CoreWebView2?.PostWebMessageAsJson("{\"event\":\"activated\"}");
        workspace.StatusChanged += PublishStatus;
        statusTimer.Tick += SampleStatus;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason != CloseReason.WindowsShutDown && dashboardReady && startup.Task.IsCompletedSuccessfully && !exitConfirmed
            && store.State.Accounts.Any(account => !account.Archived))
        {
            e.Cancel = true;
            Reply(new { @event = "confirmExit" });
        }
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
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
            if (sampling || WindowState == FormWindowState.Minimized)
            {
                PublishStatus();
                return;
            }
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
        if (!dashboardReady || IsDisposed) return;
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
            case "showDashboard":
                if (startup.TrySetResult())
                {
                    splash.Dispose();
                    view.TabStop = true;
                }
                break;
            case "saveGroup": return SaveGroup(payload);
            case "deleteGroup": return await DeleteGroup(Id(payload));
            case "saveAccount": return SaveAccount(payload);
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
                if (payload.Deserialize<GameLayout>(DeckStore.Json) is { } layout) workspace.Place(layout);
                break;
            case "reloadGame": await workspace.Reload(store.ActiveAccount(Id(payload)).Id); break;
            case "homeGame": await workspace.Home(store.ActiveAccount(Id(payload))); break;
            case "muteGame": return UpdatePreferences(payload, true);
            case "zoomGame": return UpdatePreferences(payload, false);
            case "pauseGame": await workspace.ChangePause(store.ActiveAccount(Id(payload)).Id); break;
            case "detachGame": await workspace.ToggleDetached(store.ActiveAccount(Id(payload))); break;
            case "requestExit": BeginInvoke(Close); break;
            case "confirmExit":
                exitConfirmed = true;
                BeginInvoke(Close);
                break;
            case "extensionOptions": await OpenExtension(payload, false); break;
            case "extensionPopup": await OpenExtension(payload, true); break;
            case "extensions": return await Extensions(store.ActiveAccount(Id(payload)));
            case "extensionOverview": return await ExtensionOverview();
            case "extensionSetState": return await SetExtensionState(payload);
            case "install": return await Install(payload);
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
            default: throw new ArgumentException("Ação desconhecida.");
        }
        return null;
    }

    private object Snapshot(Guid? createdId = null) => new { store.State.Accounts, groups = store.State.Groups ?? [], language = AppLanguage.Current, createdId };

    private object SaveGroup(JsonElement payload)
    {
        CheckGroupDeletion();
        var name = ReadString(payload, "name").Trim();
        if (name.Length is 0 or > 48 || name.Any(char.IsControl))
            throw new ArgumentException("Digite um nome de até 48 caracteres para o grupo.");
        var groups = store.State.Groups ?? [];
        var groupId = ReadString(payload, "id").Length == 0 ? Guid.NewGuid() : Id(payload);
        if (ReadString(payload, "id").Length > 0 && !groups.Any(group => group.Id == groupId))
            throw new ArgumentException("Grupo não encontrado.");
        if (name.Equals("Sem grupo", StringComparison.OrdinalIgnoreCase)
            || groups.Any(group => group.Id != groupId && group.Name.Equals(name, StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException("Escolha um nome diferente para o grupo.");
        store.SaveGroup(new(groupId, name));
        return Snapshot();
    }

    private async Task<object> DeleteGroup(Guid id)
    {
        CheckExtensionBusy();
        if (!(store.State.Groups ?? []).Any(group => group.Id == id))
            throw new ArgumentException("Grupo não encontrado.");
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
            if (failures.Count == 0) store.DeleteGroup(id);
            PublishStatus();
            return new { store.State.Accounts, groups = store.State.Groups ?? [], failures };
        }
        finally { deletingGroup = false; }
    }

    private void CheckGroupDeletion()
    {
        if (deletingGroup) throw new InvalidOperationException("Aguarde a exclusão do grupo em andamento.");
    }

    private Guid? AccountGroupId(JsonElement payload, Guid? current)
    {
        if (!payload.TryGetProperty("groupId", out _)) return current;
        var id = ReadString(payload, "groupId");
        if (id.Length == 0) return null;
        if (Guid.TryParse(id, out var groupId) && (store.State.Groups ?? []).Any(group => group.Id == groupId)) return groupId;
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
            store.SaveAccount(original with { Name = name, Url = url, Color = color, GroupId = AccountGroupId(payload, original.GroupId) });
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
        await workspace.DeleteProfile(id);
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

    private async Task<object> ExtensionOverview()
    {
        var entries = new List<(Guid AccountId, ExtensionDetails Item)>();
        var failures = new List<ExtensionFailure>();
        foreach (var account in store.State.Accounts.Where(account => !account.Archived).ToArray())
        {
            try
            {
                foreach (var item in await ReadExtensions(account)) entries.Add((account.Id, item));
            }
            catch (Exception error) when (error is COMException or InvalidOperationException or IOException or UnauthorizedAccessException)
            {
                failures.Add(new(account.Name, ExtensionProblem(error)));
            }
        }

        var installed = entries.GroupBy(entry => entry.Item.Id).Select(group =>
        {
            var package = group.Select(entry => entry.Item.Package).OfType<ExtensionPackage>().FirstOrDefault();
            return new
            {
                id = group.Key,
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
        var accounts = all ? store.State.Accounts.Where(account => !account.Archived).ToArray() : [store.ActiveAccount(Id(payload))];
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
                    failures.Add(new(account.Name, ExtensionProblem(error)));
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

    private async Task<object> Install(JsonElement payload)
    {
        var link = StoreLink.Parse(ReadString(payload, "url"));
        var target = ReadString(payload, "target");
        var accounts = target == "all"
            ? store.State.Accounts.Where(account => !account.Archived).ToArray()
            : [store.ActiveAccount(ParseId(target))];
        if (accounts.Length == 0) throw new InvalidOperationException("Adicione uma conta antes de instalar uma extensão.");

        CheckExtensionBusy();
        extensionBusy = true;
        try
        {
            var package = await extensionStore.FetchAsync(link, CoreWebView2Environment.GetAvailableBrowserVersionString(), closing.Token);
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
                    if (prior?.Directory == package.Directory && (await profile.GetBrowserExtensionsAsync()).Any(item => item.Id == package.Id))
                    {
                        existing++;
                        continue;
                    }
                    var extension = await profile.AddBrowserExtensionAsync(extensionStore.PathFor(package));
                    if (extension.Id != package.Id)
                    {
                        await extension.RemoveAsync();
                        throw new InvalidOperationException("O identificador da extensão instalada é diferente do pacote.");
                    }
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
                    failures.Add(new(account.Name, error is InvalidOperationException ? error.Message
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
