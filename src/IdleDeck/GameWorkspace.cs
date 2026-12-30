using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace IdleDeck;

internal sealed record GamePlacement(Guid Id, int X, int Y, int Width, int Height);
internal sealed record GameOverlay(int X, int Y, int Width, int Height, int Radius)
{
    public Rectangle Bounds => new(X, Y, Width, Height);
}
internal sealed record GameLayout(GamePlacement[] Games, Guid[] Behind, GameOverlay? Overlay = null);

internal sealed partial class GameWorkspace(Form owner, DeckStore store, Func<Guid, CoreWebView2Profile, Task> prepareProfile) : IDisposable
{
    private readonly SemaphoreSlim controllerGate = new(1);
    private readonly Dictionary<Guid, Task<Session>> sessions = [];
    private readonly Dictionary<Guid, Rectangle> placements = [];
    private readonly HashSet<Guid> backgroundGames = [];
    private readonly HashSet<Guid> deletingProfiles = [];
    private readonly Dictionary<Form, Guid> dialogs = [];
    private readonly Dictionary<(Guid Account, string Address), Form> extensionWindows = [];
    private Task<CoreWebView2Environment>? environment;
    private Rectangle? backgroundBounds;
    private GameOverlay? popup;
    private bool disposed;

    public event Action? StatusChanged;
    public event Action? GameFocused;
    public event Action<Guid, string>? StoreInstallRequested;
    public event Action<Guid, string?>? FaviconChanged;

    public static string GameUrl(string raw)
    {
        var input = raw.Trim();
        if (input.Length is 0 or > 2048 || input.Any(char.IsControl)) throw InvalidGameUrl();
        if (!input.Contains("://", StringComparison.Ordinal)) input = "https://" + input;
        if (!Uri.TryCreate(input, UriKind.Absolute, out var uri) || uri.Scheme is not ("https" or "http")
            || uri.Host.Length == 0 || uri.UserInfo.Length != 0)
            throw InvalidGameUrl();
        return uri.AbsoluteUri;
    }

    private static ArgumentException InvalidGameUrl() => new("Digite um endereço de jogo válido, começando com https:// ou http://.");

    public async Task Open(Account account)
    {
        var session = await GetSession(account.Id);
        if (session.Closing || !sessions.ContainsKey(account.Id)) return;
        // The address may have been edited while the WebView was being initialized.
        account = store.ActiveAccount(account.Id);
        ApplySettings(session, account);
        ApplyStartupAddress(session, account.Url);
        StatusChanged?.Invoke();
    }

    public void UpdateAddress(Account account)
    {
        if (sessions.TryGetValue(account.Id, out var pending) && pending.IsCompletedSuccessfully
            && pending.Result is { Closing: false, StartupUrl: not null } session)
            ApplyStartupAddress(session, account.Url);
    }

    private static bool ApplyStartupAddress(Session session, string url)
    {
        if (session.Paused || session.Pausing || session.StartupUrl == url) return false;
        NavigateToStart(session, url);
        return true;
    }

    private static void NavigateToStart(Session session, string url)
    {
        session.RetriedLiveStart = false;
        session.LiveRetryDelay = FirstLiveRetry;
        if (session.StartupUrl != url)
        {
            session.RetryAt = null;
            session.Retries = 0;
            session.Outage = false;
            session.StartupUrl = url;
        }
        session.View.CoreWebView2.Navigate(GameUrl(url));
    }

    public bool OpenDevTools(Guid accountId, WebView2? source = null)
    {
        if (disposed || !sessions.TryGetValue(accountId, out var pending) || !pending.IsCompletedSuccessfully) return false;
        var session = pending.Result;
        var view = session.View;
        if (session.Closing || session.Paused || session.Pausing || session.StartupUrl is null ||
            view.IsDisposed || !view.Visible || (source != null && source != view)) return false;
        // Background sessions can be rendered behind the dashboard. Only inspect a visible page.
        if (session.Window is { } window)
        {
            if (source == null || window.WindowState == FormWindowState.Minimized) return false;
        }
        else if (owner.WindowState == FormWindowState.Minimized || !placements.ContainsKey(accountId) || popup != null) return false;
        try
        {
            view.CoreWebView2.OpenDevToolsWindow();
            return true;
        }
        catch (Exception error) when (error is COMException or InvalidOperationException)
        {
            Trace.WriteLine(error);
            return false;
        }
    }

    public async Task Reload(Guid accountId)
    {
        var session = await GetSession(accountId);
        Resume(session);
        session.RetriedLiveStart = false;
        session.LiveRetryDelay = FirstLiveRetry;
        if (ApplyStartupAddress(session, store.ActiveAccount(accountId).Url)) return;
        if (session.RetryAt.HasValue && session.LastAddress is { } address) session.View.CoreWebView2.Navigate(address.AbsoluteUri);
        else session.View.CoreWebView2.Reload();
    }

    public async Task Home(Account account)
    {
        var session = await GetSession(account.Id);
        Resume(session);
        NavigateToStart(session, store.ActiveAccount(account.Id).Url);
    }

    public async Task<CoreWebView2Profile> Profile(Guid accountId) => (await GetSession(accountId)).View.CoreWebView2.Profile;

    public void RefreshExtensionPage(Guid id, Func<Uri, bool> appliesTo)
    {
        var profile = store.ProfileId(id);
        foreach (var session in OpenSessions())
        {
            if (store.ProfileId(session.Id) != profile || session.LastAddress is not { } address || session.Outage || !appliesTo(address)) continue;
            session.ExtensionReloadPending = true;
            ReloadForExtensionChange(session);
        }
    }

    private static void ReloadForExtensionChange(Session session)
    {
        if (!session.ExtensionReloadPending || session.Closing || session.Paused || session.Pausing
            || session.Outage || (!session.Ready && !session.Error)) return;
        session.ExtensionReloadPending = false;
        try { session.View.CoreWebView2.Reload(); }
        catch (Exception error) when (error is COMException or InvalidOperationException) { Trace.WriteLine(error); }
    }

    public void SetPreferences(Account account)
    {
        if (sessions.TryGetValue(account.Id, out var task) && task.IsCompletedSuccessfully) ApplySettings(task.Result, account);
    }

    private static void ApplySettings(Session session, Account account)
    {
        session.View.ZoomFactor = Math.Clamp(account.Zoom, 50, 200) / 100d;
        session.View.CoreWebView2.IsMuted = account.Muted;
    }

    public async Task ChangePause(Guid id)
    {
        var session = await GetSession(id);
        if (session.StartupUrl is null || session.Pausing) return;
        if (session.Paused)
        {
            Resume(session);
            if (!ApplyStartupAddress(session, store.ActiveAccount(id).Url)) ReloadForExtensionChange(session);
            return;
        }
        AdvanceActivity(session, DateTimeOffset.Now);
        session.Pausing = true;
        PlaceSession(id, session);
        try
        {
            SetMemoryTarget(session, false);
            session.Paused = await session.View.CoreWebView2.TrySuspendAsync();
            if (!session.Paused) throw new InvalidOperationException("O navegador ainda está ocupado. Tente pausar novamente.");
        }
        finally
        {
            session.Pausing = false;
            session.LastAccounted = DateTimeOffset.Now;
            if (!session.View.IsDisposed)
            {
                PlaceSession(id, session);
                ReloadForExtensionChange(session);
            }
            StatusChanged?.Invoke();
        }
    }

    private void Resume(Session session)
    {
        if (session.Paused)
        {
            session.View.CoreWebView2.Resume();
            session.Paused = false;
            session.FrameLimiter?.Refresh();
            session.LastAccounted = DateTimeOffset.Now;
            PlaceSession(session.Id, session);
            StatusChanged?.Invoke();
        }
    }

    public async Task ToggleDetached(Account account)
    {
        var session = await GetSession(account.Id);
        if (session.StartupUrl is null) return;
        if (session.Window is { } existing) { existing.Close(); return; }

        var window = new Form
        {
            Text = $"GhostDeck · {account.Name}", ClientSize = new(950, 670), MinimumSize = new(360, 290),
            ShowInTaskbar = false, StartPosition = FormStartPosition.CenterParent, Icon = owner.Icon, BackColor = owner.BackColor
        };
        var hint = new Label { Text = AppLanguage.Text("Conta pausada"), Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, ForeColor = WindowTheme.Foreground };
        window.Controls.Add(hint);
        session.View.Hide();
        session.View.Parent = window;
        session.View.Dock = DockStyle.Fill;
        session.Window = window;
        window.Resize += (_, _) => UpdateFramePresentation(session);
        window.FormClosing += (_, args) =>
        {
            if (args.CloseReason == CloseReason.FormOwnerClosing) return;
            session.Window = null;
            if (disposed || session.Closing || session.View.IsDisposed) return;
            session.View.Hide();
            session.View.Dock = DockStyle.None;
            session.View.Parent = owner;
            PlaceSession(session.Id, session);
            StatusChanged?.Invoke();
        };
        WindowTheme.Apply(window.Handle);
        window.Show(owner);
        PlaceSession(session.Id, session);
        StatusChanged?.Invoke();
    }

    public void RefreshLanguage()
    {
        foreach (var session in sessions.Values)
            if (session.IsCompletedSuccessfully && session.Result.Window?.Controls.OfType<Label>().FirstOrDefault() is { } hint)
                hint.Text = AppLanguage.Text("Conta pausada");
    }

    public void RefreshGameFrameRate()
    {
        foreach (var session in OpenSessions())
            if (!session.Paused && !session.Pausing) session.FrameLimiter?.Refresh();
    }

    public void RefreshTheme()
    {
        foreach (var session in OpenSessions())
        {
            session.View.DefaultBackgroundColor = owner.BackColor;
            if (session.Window is not { IsDisposed: false } window) continue;
            window.BackColor = owner.BackColor;
            WindowTheme.Apply(window.Handle);
            if (window.Controls.OfType<Label>().FirstOrDefault() is { } hint)
                hint.ForeColor = WindowTheme.Foreground;
        }

        foreach (var dialog in dialogs.Keys)
        {
            if (dialog.IsDisposed) continue;
            dialog.BackColor = owner.BackColor;
            WindowTheme.Apply(dialog.Handle);
            if (dialog.Controls.OfType<WebView2>().FirstOrDefault() is { } view)
                view.DefaultBackgroundColor = owner.BackColor;
        }
    }

    public void Place(GameLayout layout)
    {
        var limit = owner.ClientRectangle;
        popup = layout.Overlay;
        placements.Clear();
        foreach (var game in layout.Games)
        {
            if (game.Width < 1 || game.Height < 1 || game.X < 0 || game.Y < 0) continue;
            if (game.X >= limit.Width || game.Y >= limit.Height) continue;
            placements[game.Id] = new(game.X, game.Y, Math.Min(game.Width, limit.Width - game.X), Math.Min(game.Height, limit.Height - game.Y));
        }
        backgroundGames.Clear();
        backgroundBounds = placements.Count == 1 ? placements.Values.Single() : null;
        backgroundGames.UnionWith(layout.Behind);
        owner.SuspendLayout();
        try
        {
            // Put the incoming view in front before changing the outgoing view.
            foreach (var id in placements.Keys)
                if (sessions.TryGetValue(id, out var session) && session.IsCompletedSuccessfully) PlaceSession(id, session.Result);
            foreach (var (id, session) in sessions)
                if (!placements.ContainsKey(id) && session.IsCompletedSuccessfully) PlaceSession(id, session.Result);
        }
        finally { owner.ResumeLayout(); }
    }

    public void RefreshFramePresentation()
    {
        foreach (var session in OpenSessions()) UpdateFramePresentation(session);
    }

    private void UpdateFramePresentation(Session session)
    {
        var visible = session.Window is { } window
            ? window.Visible && window.WindowState != FormWindowState.Minimized
            : owner.Visible && owner.WindowState != FormWindowState.Minimized && placements.ContainsKey(session.Id);
        session.FrameLimiter?.SetForeground(visible);
    }

    private void PlaceSession(Guid id, Session session)
    {
        var view = session.View;
        if (session.Closing || session.Pausing || session.Paused) { view.Hide(); return; }
        UpdateFramePresentation(session);
        if (session.Window is not null)
        {
            SetPopupCutout(session, null);
            KeepSessionReady(session);
            view.TabStop = true;
            if (!view.Visible) { view.Show(); view.BringToFront(); }
            return;
        }
        var foreground = placements.TryGetValue(id, out var bounds);
        // Some players won't load media at all in a WebView that starts hidden.
        // Start behind the dashboard without taking focus or creating another player.
        if (!foreground && session.LiveWarmupStart.HasValue)
        {
            KeepSessionReady(session);
            view.TabStop = false;
            SetPopupCutout(session, null);
            view.SendToBack();
            view.Location = Point.Empty;
            PrepareLiveLayout(view);
            if (!view.Visible) view.Show();
            return;
        }
        // Once running, a live needs no composited surface. Never suspend its media session.
        if (session.StartupUrl is null || (!foreground && (session.Live || !backgroundGames.Contains(id))))
        {
            view.TabStop = false;
            view.Hide();
            if (session.Live) PrepareLiveLayout(view);
            return;
        }
        if (!foreground) bounds = backgroundBounds ?? view.Bounds;
        if (foreground)
        {
            KeepSessionReady(session);
            if (owner.Controls.GetChildIndex(view) != 0) view.BringToFront();
        }
        else if (view.TabStop || !view.Visible)
        {
            // Keep the frame rendered behind the dashboard so it can be raised on the next switch.
            view.SendToBack();
        }
        view.TabStop = foreground;
        var resized = view.Size != bounds.Size;
        if (view.Bounds != bounds) view.Bounds = bounds;
        // Translate the whole menu so tile edges never become extra rounded corners.
        var cutout = foreground && popup is { } menu && bounds.IntersectsWith(menu.Bounds)
            ? menu with { X = menu.X - bounds.X, Y = menu.Y - bounds.Y }
            : null;
        SetPopupCutout(session, cutout, resized);
        if (!view.Visible) view.Show();
    }

    // Keep the desktop chat layout available to the balance reader even when
    // the docked panel was too narrow to show the chat next to the video.
    private static void PrepareLiveLayout(WebView2 view)
    {
        var scale = view.DeviceDpi / 96d * view.ZoomFactor;
        var size = new Size((int)Math.Ceiling(1200 * scale), (int)Math.Ceiling(680 * scale));
        if (view.Size != size) view.Size = size;
    }

    private static void SetPopupCutout(Session session, GameOverlay? cutout, bool resized = false)
    {
        if (session.PopupCutout == cutout && (cutout is null || !resized)) return;

        // Leave the game's viewport and renderer intact while the dashboard menu covers part of it.
        Region? region = null;
        if (cutout is not null)
        {
            region = new Region(session.View.ClientRectangle);
            var bounds = cutout.Bounds;
            var radius = Math.Clamp(cutout.Radius, 0, Math.Min(bounds.Width, bounds.Height) / 2);
            region.Exclude(Rectangle.Inflate(bounds, 0, -radius));

            // Native regions use whole pixels. Sample at pixel centers and mirror each
            // row so Windows clips the top and bottom arcs identically.
            for (var row = 0; row < radius; row++)
            {
                var dy = radius - row - 0.5;
                var inset = radius - (int)Math.Round(Math.Sqrt(radius * radius - dy * dy));
                var width = bounds.Width - 2 * inset;
                region.Exclude(new Rectangle(bounds.X + inset, bounds.Top + row, width, 1));
                region.Exclude(new Rectangle(bounds.X + inset, bounds.Bottom - row - 1, width, 1));
            }
        }
        session.View.Region = region;
        session.PopupCutout = cutout;
    }

    public async Task Close(Guid id)
    {
        placements.Remove(id);
        backgroundGames.Remove(id);
        if (!sessions.Remove(id, out var pending)) return;
        rendererRevision++;
        var session = await pending;
        session.Closing = true;
        AdvanceActivity(session, DateTimeOffset.Now);
        try { if (session.StartupUrl is not null) store.SaveActivity([session.Activity]); }
        finally
        {
            session.Window?.Close();
            session.View.Dispose();
            StatusChanged?.Invoke();
        }
    }

    public Task<string?> LivePreview(Guid id)
    {
        if (sessions.TryGetValue(id, out var task) && task.IsCompletedSuccessfully &&
            task.Result is { Live: true, Ready: true, Closing: false, Paused: false, Pausing: false } session)
            return LiveChannel.PreviewAsync(session.View.CoreWebView2, session.StartupUrl);
        return Task.FromResult<string?>(null);
    }

    public async Task CloseLive(Guid id)
    {
        if (!deletingProfiles.Add(id)) throw new InvalidOperationException("A conta já está sendo excluída.");
        try
        {
            foreach (var dialog in dialogs.Where(item => item.Value == id).Select(item => item.Key).ToArray())
                dialog.Dispose();
            await Close(id);
        }
        finally { deletingProfiles.Remove(id); }
    }

    public async Task DeleteProfile(Guid id)
    {
        if (!deletingProfiles.Add(id)) throw new InvalidOperationException("A conta já está sendo excluída.");
        try
        {
            // Keep the profile available on a hidden controller while the visible windows shut down.
            using var cleanup = new WebView2 { Visible = false, TabStop = false };
            owner.Controls.Add(cleanup);
            await Initialize(cleanup, id);

            foreach (var dialog in dialogs.Where(item => item.Value == id).Select(item => item.Key).ToArray())
                dialog.Dispose();
            await Close(id);
            cleanup.CoreWebView2.Profile.Delete();
        }
        finally { deletingProfiles.Remove(id); }
    }

    private void EnsureProfileAvailable(Guid id)
    {
        if (deletingProfiles.Contains(id)) throw new InvalidOperationException("A conta está sendo excluída.");
    }

    private async Task<Session> GetSession(Guid id)
    {
        EnsureProfileAvailable(id);
        if (!sessions.TryGetValue(id, out var session))
        {
            session = CreateSession(id);
            sessions.Add(id, session);
        }
        try { return await session; }
        catch
        {
            if (sessions.TryGetValue(id, out var current) && current == session) sessions.Remove(id);
            throw;
        }
    }

    private async Task<Session> CreateSession(Guid id)
    {
        var gameView = new WebView2 { Visible = false, DefaultBackgroundColor = owner.BackColor, Size = new(640, 480) };
        owner.Controls.Add(gameView);
        gameView.Enter += (_, _) =>
        {
            if (popup is not null) GameFocused?.Invoke();
        };
        try
        {
            await Initialize(gameView, id);
            await prepareProfile(id, gameView.CoreWebView2.Profile);
            GameFrameLimiter? frameLimiter = null;
            if (store.State.Accounts.Any(account => account.Id == id && account.Live))
            {
                PrepareLiveLayout(gameView);
                await LiveChannel.InstallAsync(gameView.CoreWebView2);
            }
            else
            {
                frameLimiter = new GameFrameLimiter(gameView.CoreWebView2, () => store.GameFpsLimit);
                await frameLimiter.InstallAsync();
            }
            var session = new Session(id, gameView, store.ActivityFor(id), frameLimiter);
            // Defer WebView calls until the browser releases the accelerator handler.
            gameView.KeyDown += (_, e) =>
            {
                if (e.KeyData != Keys.F12 || disposed || session.Closing) return;
                e.Handled = true;
                owner.BeginInvoke(() => OpenDevTools(id, gameView));
            };
            AttachHealth(session);
            return session;
        }
        catch
        {
            gameView.Dispose();
            throw;
        }
    }

    private async Task Initialize(WebView2 view, Guid id, string? extensionId = null)
    {
        await controllerGate.WaitAsync();
        try
        {
            ObjectDisposedException.ThrowIf(disposed || view.IsDisposed, this);
            var options = new CoreWebView2EnvironmentOptions
            {
                AreBrowserExtensionsEnabled = true,
                AdditionalBrowserArguments = "--disable-background-timer-throttling"
            };
            environment ??= CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(store.DataPath, "Perfis"), options: options);
            CoreWebView2Environment runtime;
            try { runtime = await environment; }
            catch { environment = null; throw; }
            var profile = runtime.CreateCoreWebView2ControllerOptions();
            profile.ProfileName = "Conta" + store.ProfileId(id).ToString("N");
            await view.EnsureCoreWebView2Async(runtime, profile);
            var core = view.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.NavigationStarting += (_, e) => e.Cancel = !AllowedNavigation(e.Uri, extensionId);
            core.NewWindowRequested += (_, e) => OpenRequestedWindow(id, view, e, extensionId);
            core.WindowCloseRequested += (_, _) =>
            {
                if (view.FindForm() is { } dialog && dialog != owner && owner.IsHandleCreated)
                    owner.BeginInvoke(() => { if (!dialog.IsDisposed) dialog.Close(); });
            };
            core.DownloadStarting += (_, e) => e.Cancel = true;
            await core.AddScriptToExecuteOnDocumentCreatedAsync(StoreInstallScript);
        }
        finally { controllerGate.Release(); }
    }

    private static bool AllowedNavigation(string url, string? extensionId = null)
    {
        if (url == "about:blank") return true;
        return Uri.TryCreate(url, UriKind.Absolute, out var uri) && (uri.Scheme is "http" or "https"
            || extensionId != null && uri.Scheme == "chrome-extension" && uri.Host == extensionId);
    }

    // Route a store click to the dashboard without enabling host messaging on game pages.
    private const string InstallRequest = "https://idledeck.local/install-extension";
    private const string StoreInstallScript = $$"""
        (() => {
          if (window !== window.top || location.protocol !== "https:" || location.port) return;
          const edge = location.hostname === "microsoftedge.microsoft.com";
          if (!edge && !["chromewebstore.google.com", "chrome.google.com"].includes(location.hostname)) return;
          window.addEventListener("click", event => {
            if (!event.isTrusted || event.button !== 0) return;
            const button = event.target.closest?.('button, [role="button"]');
            if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return;
            const path = location.pathname;
            const id = path.match(/\/([a-p]{32})\/?$/)?.[1];
            if (!id || !path.includes("/detail/")) return;
            const label = button.innerText.trim().replace(/\s+/g, " ");
            if (edge ? button.id !== "installButton-" + id :
                !button.matches('[jsname="wQO0od"]') &&
                !/^(?:usar no chrome|adicionar ao chrome|instalar|add to chrome|install|añadir a chrome|agregar a chrome)$/i.test(label)) return;
            if (/remov|desinstal|uninstall|quitar|eliminar/i.test(label)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            window.open("{{InstallRequest}}", "_blank");
          }, true);
        })();
        """;

    private async void OpenRequestedWindow(Guid id, WebView2 source, CoreWebView2NewWindowRequestedEventArgs args, string? extensionId)
    {
        Form? window = null;
        try
        {
            args.Handled = true;
            if (deletingProfiles.Contains(id) || !args.IsUserInitiated || !AllowedNavigation(args.Uri, extensionId)) return;
            if (args.Uri == InstallRequest)
            {
                if (args.OriginalSourceFrameInfo.FrameKind != CoreWebView2FrameKind.MainFrame) return;
                var url = source.CoreWebView2.Source;
                // Only use the top-level page address, never a link supplied by page script.
                StoreLink.Parse(url);
                owner.BeginInvoke(() =>
                {
                    if (disposed || source.IsDisposed || source.CoreWebView2.Source != url) return;
                    if (source.FindForm() is { } dialog && dialogs.ContainsKey(dialog)) dialog.Close();
                    if (owner.WindowState == FormWindowState.Minimized) owner.WindowState = FormWindowState.Normal;
                    owner.Activate();
                    StoreInstallRequested?.Invoke(id, url);
                });
                return;
            }
            using var deferral = args.GetDeferral();
            var child = await CreateDialog(id, "GhostDeck", new(840, 680), extensionId);
            window = child.Window;
            args.NewWindow = child.View.CoreWebView2;
            window.Show(owner);
        }
        catch (Exception error)
        {
            window?.Dispose();
            Trace.WriteLine(error);
        }
    }

    public async Task OpenExtension(Guid accountId, string extensionId, string name, string url, bool popup)
    {
        if (!AllowedNavigation(url, extensionId) || !url.StartsWith("chrome-extension://", StringComparison.Ordinal))
            throw new InvalidOperationException("A página da extensão está indisponível.");
        var key = (accountId, url);
        if (extensionWindows.TryGetValue(key, out var current) && !current.IsDisposed)
        {
            if (current.WindowState == FormWindowState.Minimized) current.WindowState = FormWindowState.Normal;
            current.Activate();
            return;
        }
        var child = await CreateDialog(accountId, name, popup ? new(410, 560) : new(940, 690), extensionId);
        extensionWindows[key] = child.Window;
        child.Window.Disposed += (_, _) => extensionWindows.Remove(key);
        child.View.CoreWebView2.Navigate(url);
        child.Window.Show(owner);
    }

    private async Task<(Form Window, WebView2 View)> CreateDialog(Guid accountId, string title, Size size, string? extensionId)
    {
        EnsureProfileAvailable(accountId);
        var dialog = new Form
        {
            Text = title, ClientSize = size, MinimumSize = new(325, 300),
            StartPosition = FormStartPosition.CenterParent, ShowInTaskbar = false,
            BackColor = owner.BackColor, Icon = owner.Icon
        };
        var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = dialog.BackColor };
        dialog.Controls.Add(view);
        _ = dialog.Handle;
        WindowTheme.Apply(dialog.Handle);
        dialogs.Add(dialog, accountId);
        dialog.Disposed += (_, _) => dialogs.Remove(dialog);
        try
        {
            await Initialize(view, accountId, extensionId);
            EnsureProfileAvailable(accountId);
            ObjectDisposedException.ThrowIf(dialog.IsDisposed, dialog);
            return (dialog, view);
        }
        catch
        {
            dialog.Dispose();
            throw;
        }
    }

    public void Dispose()
    {
        disposed = true;
        try { SaveActivity(); }
        catch (InvalidOperationException error) { System.Diagnostics.Trace.WriteLine(error); }
        healthClient.Dispose();
        lifetime.Cancel();
        lifetime.Dispose();
        foreach (var dialog in dialogs.Keys.ToArray()) dialog.Dispose();
        foreach (var session in OpenSessions()) session.Window?.Dispose();
    }
}
