using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace IdleDeck;

internal sealed record ResourceUsage(long? Bytes, double? Cpu, bool Shared = false, bool Partial = false);
internal sealed record GameStatus(Guid Id, string State, bool Detached, int? RetrySeconds,
    int Zoom, bool Muted, AccountActivity Activity, ResourceUsage? Usage, LivePlayback? Playback);

internal sealed partial class GameWorkspace
{
    private static readonly TimeSpan ProbeInterval = TimeSpan.FromSeconds(25);
    private static readonly TimeSpan BackgroundMemoryDelay = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan RendererSampleInterval = TimeSpan.FromSeconds(6);
    private static readonly TimeSpan FirstLiveRetry = TimeSpan.FromSeconds(45);
    private DateTimeOffset nextLiveReload;
    private readonly CancellationTokenSource lifetime = new();
    private readonly HttpClient healthClient = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = TimeSpan.FromSeconds(5)
    };
    private readonly ProcessSampler sampler = new();
    private readonly Dictionary<string, Task<bool>> pendingHealthChecks = new(StringComparer.Ordinal);
    private HashSet<int> rendererProcesses = [];
    private Dictionary<uint, HashSet<int>> rendererFrames = [];
    private int rendererRevision;
    private int sampledRendererRevision = -1;
    private long lastRendererSample;
    private DateTimeOffset nextSave = DateTimeOffset.UtcNow.AddSeconds(30);

    private sealed class Session(Guid id, WebView2 view, AccountActivity activity, GameFrameLimiter? frameLimiter)
    {
        public Guid Id { get; } = id;
        public WebView2 View { get; } = view;
        public GameFrameLimiter? FrameLimiter { get; } = frameLimiter;
        public bool Live => FrameLimiter is null;
        public LivePlayback? Playback { get; set; }
        public bool ReadingPlayback { get; set; }
        public DateTimeOffset? LiveWarmupStart { get; set; }
        public bool RetriedLiveStart { get; set; }
        public DateTimeOffset? LiveRetryAt { get; set; }
        public DateTimeOffset NextChannelReturn { get; set; }
        public TimeSpan LiveRetryDelay { get; set; } = FirstLiveRetry;
        public string? StartupUrl { get; set; }
        public Uri? LastAddress { get; set; }
        public string? Favicon { get; set; }
        public int FaviconRevision { get; set; }
        public bool LoadingFavicon { get; set; }
        public ulong NavigationId { get; set; }
        public bool Ready { get; set; }
        public bool Error { get; set; }
        public bool Outage { get; set; }
        public bool Paused { get; set; }
        public bool Pausing { get; set; }
        public bool Closing { get; set; }
        public bool ExtensionReloadPending { get; set; }
        public bool KeepPageDuringOutage { get; set; }
        public bool ProbePending { get; set; }
        public int ProbeFailures { get; set; }
        public int Retries { get; set; }
        public DateTimeOffset? RetryAt { get; set; }
        public DateTimeOffset NextProbe { get; set; }
        public DateTimeOffset LastAccounted { get; set; } = DateTimeOffset.Now;
        public AccountActivity Activity { get; set; } = activity;
        public ResourceUsage? Usage { get; set; }
        public Form? Window { get; set; }
        public GameOverlay? PopupCutout { get; set; }
        public DateTimeOffset LastShown { get; set; } = DateTimeOffset.Now;
        public bool LowMemory { get; set; }
    }

    private IEnumerable<Session> OpenSessions() => sessions.Values.Where(task => task.IsCompletedSuccessfully)
        .Select(task => task.Result).Where(session => session.StartupUrl != null && !session.Closing && !session.View.IsDisposed);

    private void AttachHealth(Session session)
    {
        var core = session.View.CoreWebView2;
        core.FaviconChanged += async (_, _) => await UpdateFavicon(session, core);
        core.NavigationStarting += (_, args) =>
        {
            if (args.Cancel || session.Closing || session.StartupUrl is null || !Uri.TryCreate(args.Uri, UriKind.Absolute, out var address)
                || address.Scheme is not ("http" or "https")) return;
            AdvanceActivity(session, DateTimeOffset.Now);
            if (session.NavigationId != args.NavigationId || session.LastAddress != address) session.ExtensionReloadPending = false;
            session.NavigationId = args.NavigationId;
            session.Playback = null;
            if (session.Live)
            {
                session.LiveRetryAt = null;
                session.LiveWarmupStart = LiveChannel.MatchesChannel(address, session.StartupUrl)
                    ? DateTimeOffset.UtcNow : null;
                PlaceSession(session.Id, session);
            }
            if (session.LastAddress?.GetLeftPart(UriPartial.Authority) != address.GetLeftPart(UriPartial.Authority))
            {
                session.FaviconRevision++;
                SetFavicon(session, null);
            }
            session.LastAddress = address;
            session.Ready = false;
            session.Error = false;
            session.RetryAt = null;
            session.ProbeFailures = 0;
            session.KeepPageDuringOutage = false;
            StatusChanged?.Invoke();
        };
        core.NavigationCompleted += (_, args) =>
        {
            if (session.Closing || session.LastAddress is null || session.NavigationId != args.NavigationId) return;
            rendererRevision++;
            var now = DateTimeOffset.Now;
            AdvanceActivity(session, now);
            if (IsTemporaryStatus(args.HttpStatusCode) || (args.HttpStatusCode == 0 && !args.IsSuccess && IsNetworkError(args.WebErrorStatus)))
            {
                ScheduleRetry(session, now);
            }
            else
            {
                session.Ready = args.IsSuccess;
                session.Error = !args.IsSuccess;
                if (session.Ready && session.Outage)
                    session.Activity = session.Activity with { Recoveries = session.Activity.Recoveries + 1 };
                session.Outage = false;
                session.Retries = 0;
                session.NextProbe = now + ProbeInterval;
            }
            ReloadForExtensionChange(session);
            if (session.Ready && session.Favicon is null) _ = UpdateFavicon(session, core);
            StatusChanged?.Invoke();
        };
    }

    private async Task UpdateFavicon(Session session, CoreWebView2 core)
    {
        session.FaviconRevision++;
        if (session.LoadingFavicon || session.Closing || session.View.IsDisposed) return;
        session.LoadingFavicon = true;
        try
        {
            while (!session.Closing && !session.View.IsDisposed)
            {
                var revision = session.FaviconRevision;
                var favicon = await ReadFavicon(session, core);
                if (revision != session.FaviconRevision) continue;
                if (!session.Closing && !session.View.IsDisposed) SetFavicon(session, favicon);
                break;
            }
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or IOException or NotImplementedException or NotSupportedException or OperationCanceledException)
        {
            Trace.WriteLine(error);
        }
        finally { session.LoadingFavicon = false; }
    }

    private static async Task<string?> ReadFavicon(Session session, CoreWebView2 core)
    {
        if (string.IsNullOrEmpty(core.FaviconUri) || session.LastAddress is not { } address
            || !Uri.TryCreate(core.Source, UriKind.Absolute, out var source)
            || source.GetLeftPart(UriPartial.Authority) != address.GetLeftPart(UriPartial.Authority))
            return null;

        const int limit = 64 * 1024;
        using var png = new MemoryStream();
        using (var image = await core.GetFaviconAsync(CoreWebView2FaviconImageFormat.Png))
        {
            if (image is null || !image.CanRead) return null;
            var chunk = new byte[4096];
            // The WebView2 COM stream requires reads at buffer offset zero on the WebView thread.
            for (int length; (length = image.Read(chunk, 0, chunk.Length)) > 0;)
            {
                if (png.Length + length > limit) return null;
                png.Write(chunk, 0, length);
            }
        }
        if (png.Length < 24) return null;
        var bytes = png.GetBuffer();
        var width = BinaryPrimitives.ReadInt32BigEndian(bytes.AsSpan(16, 4));
        var height = BinaryPrimitives.ReadInt32BigEndian(bytes.AsSpan(20, 4));
        var native = "data:image/png;base64," + Convert.ToBase64String(bytes, 0, (int)png.Length);
        if (Math.Max(width, height) >= 48) return native;
        return await ReadLargerFavicon(core, source, Math.Max(width, height)) ?? native;
    }

    private static async Task<string?> ReadLargerFavicon(CoreWebView2 core, Uri source, int nativeSize)
    {
        // Keep the request in the game's WebView. Only fetch a larger icon advertised by the same site.
        var script = LargerFaviconScript.Replace("EXPECTED_ORIGIN", JsonSerializer.Serialize(source.GetLeftPart(UriPartial.Authority)))
            .Replace("NATIVE_SIZE", nativeSize.ToString(System.Globalization.CultureInfo.InvariantCulture));
        try
        {
            var command = JsonSerializer.Serialize(new { expression = script, awaitPromise = true, returnByValue = true });
            var result = await core.CallDevToolsProtocolMethodAsync("Runtime.evaluate", command)
                .WaitAsync(TimeSpan.FromSeconds(3));
            using var json = JsonDocument.Parse(result);
            if (json.RootElement.TryGetProperty("result", out var output) && output.TryGetProperty("value", out var value)
                && value.ValueKind == JsonValueKind.String && value.GetString() is { Length: <= 32000 } icon
                && icon.StartsWith("data:image/png;base64,iVBORw0KGgo", StringComparison.Ordinal))
                return icon;
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or TimeoutException or JsonException)
        {
            Trace.WriteLine(error);
        }
        return null;
    }

    private const string LargerFaviconScript = """
        (async () => {
          if (location.origin !== EXPECTED_ORIGIN) return null;
          let candidate;
          let best = Math.max(31, NATIVE_SIZE);
          for (const link of document.querySelectorAll('link[rel~="icon"][href], link[rel~="apple-touch-icon"][href]')) {
            const url = new URL(link.href, location.href);
            if (url.origin !== location.origin || !/^https?:$/.test(url.protocol) ||
                (link.media && !matchMedia(link.media).matches)) continue;
            let size = link.type === "image/svg+xml" || url.pathname.endsWith(".svg") ? 1024 : 0;
            for (const dimensions of link.sizes) {
              if (/^\d+x\d+$/i.test(dimensions)) {
                const [width, height] = dimensions.toLowerCase().split("x").map(Number);
                size = Math.max(size, Math.min(width, height));
              }
            }
            if (size > best) {
              candidate = url;
              best = size;
            }
          }
          if (!candidate) return null;
          const response = await fetch(candidate, { redirect: "error", signal: AbortSignal.timeout(2200) });
          const type = response.headers.get("Content-Type");
          if (!response.ok || !response.body || !type?.startsWith("image/")) return null;
          const stream = response.body.getReader();
          const parts = [];
          let length = 0;
          for (;;) {
            const { value, done } = await stream.read();
            if (done) break;
            length += value.byteLength;
            if (length > 256 * 1024) {
              await stream.cancel();
              return null;
            }
            parts.push(value);
          }
          const blob = new Blob(parts, { type });
          const image = await createImageBitmap(blob).catch(async () => {
            const url = URL.createObjectURL(blob);
            try {
              const fallback = new Image();
              fallback.src = url;
              await fallback.decode();
              return fallback;
            } finally {
              URL.revokeObjectURL(url);
            }
          });
          try {
            const width = image.naturalWidth ?? image.width;
            const height = image.naturalHeight ?? image.height;
            const size = Math.max(width, height);
            if (size <= NATIVE_SIZE) return null;
            const ratio = Math.min(1, 64 / size);
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(width * ratio));
            canvas.height = Math.max(1, Math.round(height * ratio));
            const context = canvas.getContext("2d");
            context.imageSmoothingQuality = "high";
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL("image/png");
          } finally {
            image.close?.();
          }
        })().catch(() => null)
        """;

    private void SetFavicon(Session session, string? favicon)
    {
        if (session.Favicon == favicon) return;
        session.Favicon = favicon;
        FaviconChanged?.Invoke(session.Id, favicon);
    }

    private static bool IsNetworkError(CoreWebView2WebErrorStatus error) => error is CoreWebView2WebErrorStatus.Timeout
        or CoreWebView2WebErrorStatus.ErrorHttpInvalidServerResponse or CoreWebView2WebErrorStatus.ConnectionAborted
        or CoreWebView2WebErrorStatus.ConnectionReset or CoreWebView2WebErrorStatus.Disconnected
        or CoreWebView2WebErrorStatus.CannotConnect or CoreWebView2WebErrorStatus.HostNameNotResolved;

    private static bool IsTemporaryStatus(int status) => status is 408 or 500 or 502 or 503 or 504 or >= 520 and <= 527;

    private void ScheduleRetry(Session session, DateTimeOffset now)
    {
        AdvanceActivity(session, now);
        session.Ready = false;
        if (!session.Outage)
        {
            session.Outage = true;
            session.Activity = session.Activity with { Interruptions = session.Activity.Interruptions + 1 };
        }
        var delay = Math.Min(60, 5 * (1 << Math.Min(4, session.Retries)));
        session.Retries++;
        session.RetryAt = now.AddSeconds(delay);
    }

    private async Task CheckConnection(Session session, bool retry, CancellationToken cancellation)
    {
        if (session.LastAddress is not { } address) return;
        var navigationId = session.NavigationId;
        session.ProbePending = true;
        try
        {
            var failed = await SharedHealthCheck(address.GetLeftPart(UriPartial.Path), cancellation);

            if (disposed || session.Closing || session.Paused || session.Pausing || session.View.IsDisposed || session.NavigationId != navigationId) return;
            var now = DateTimeOffset.Now;
            if (retry)
            {
                if (failed) ScheduleRetry(session, now);
                else NavigateForRetry(session);
            }
            else if (failed && ++session.ProbeFailures >= 2)
            {
                session.KeepPageDuringOutage = true;
                ScheduleRetry(session, now);
            }
            else
            {
                if (!failed) session.ProbeFailures = 0;
                session.NextProbe = now + (failed ? TimeSpan.FromSeconds(8) : ProbeInterval);
            }
        }
        catch (OperationCanceledException) when (disposed) { }
        catch (ObjectDisposedException) when (disposed || session.Closing) { }
        catch (COMException error) { Trace.WriteLine(error); }
        finally { session.ProbePending = false; }
    }

    private async Task<bool> SharedHealthCheck(string address, CancellationToken cancellation)
    {
        if (!pendingHealthChecks.TryGetValue(address, out var pending))
        {
            pending = ProbeAddress(address, cancellation);
            pendingHealthChecks.Add(address, pending);
        }
        try { return await pending; }
        finally
        {
            if (pendingHealthChecks.TryGetValue(address, out var current) && current == pending)
                pendingHealthChecks.Remove(address);
        }
    }

    private async Task<bool> ProbeAddress(string address, CancellationToken cancellation)
    {
        using var request = new HttpRequestMessage(HttpMethod.Head, address);
        try
        {
            using var response = await healthClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation).ConfigureAwait(false);
            return IsTemporaryStatus((int)response.StatusCode);
        }
        catch (HttpRequestException error) { return error.HttpRequestError != HttpRequestError.SecureConnectionError; }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested) { return true; }
    }

    private static void SetMemoryTarget(Session session, bool low)
    {
        if (session.LowMemory == low) return;
        try
        {
            session.View.CoreWebView2.MemoryUsageTargetLevel = low
                ? CoreWebView2MemoryUsageTargetLevel.Low
                : CoreWebView2MemoryUsageTargetLevel.Normal;
            session.LowMemory = low;
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or NotImplementedException)
        {
            Trace.WriteLine(error);
        }
    }

    private static void KeepSessionReady(Session session)
    {
        session.LastShown = DateTimeOffset.Now;
        SetMemoryTarget(session, false);
    }

    private static void NavigateForRetry(Session session)
    {
        if (session.LastAddress is not { } address) return;
        session.RetryAt = null;
        session.View.CoreWebView2.Navigate(address.AbsoluteUri);
    }

    private bool RetryLive(Session session, LivePlayback? playback, LivePlayback? previous)
    {
        // An HTTP 200 channel page can stay offline long after the broadcast resumes.
        // Keep this separate from network failures and never retry a paused player.
        // A missed sample must neither trigger a reload nor restart the countdown.
        if (playback is null) return false;
        if (playback.State == "redirected")
        {
            var time = DateTimeOffset.UtcNow;
            if (previous?.State != "redirected" || playback.RetryBlocked || time < session.NextChannelReturn ||
                time < nextLiveReload || session.StartupUrl is not { } channel) return false;
            session.NextChannelReturn = time.AddMinutes(1);
            nextLiveReload = time.AddSeconds(3);
            session.LiveRetryDelay = FirstLiveRetry;
            session.View.CoreWebView2.Navigate(channel);
            return true;
        }
        if (playback.State is not ("offline" or "ended" or "missing" or "error" or "buffering" or "shell"))
        {
            session.LiveRetryAt = null;
            if (playback.Playing && previous?.Playing == true)
                session.LiveRetryDelay = FirstLiveRetry;
            return false;
        }
        var now = DateTimeOffset.UtcNow;
        session.LiveRetryAt ??= now + session.LiveRetryDelay;
        if (playback.RetryBlocked || previous is null || now < nextLiveReload) return false;
        var stalledStart = playback.State == "shell" && previous.State == "shell" && !session.RetriedLiveStart &&
            session.LiveWarmupStart is { } start && now - start >= TimeSpan.FromSeconds(20) &&
            session.Window is null && !placements.ContainsKey(session.Id);
        if (!stalledStart && now < session.LiveRetryAt) return false;
        var core = session.View.CoreWebView2;
        if (!Uri.TryCreate(core.Source, UriKind.Absolute, out var url) || !LiveChannel.MatchesChannel(url, session.StartupUrl))
            return false;

        // Stagger channels and back off to one page reload every three minutes.
        nextLiveReload = now.AddSeconds(5);
        session.LiveRetryAt = null;
        session.RetriedLiveStart = true;
        if (!stalledStart && session.LiveRetryDelay < TimeSpan.FromMinutes(3))
            session.LiveRetryDelay *= 2;
        core.Reload();
        return true;
    }

    private async Task ReadPlayback(Session session)
    {
        session.ReadingPlayback = true;
        var navigation = session.NavigationId;
        try
        {
            var background = session.Window is null && !placements.ContainsKey(session.Id);
            var playback = await LiveChannel.ReadAsync(session.View.CoreWebView2, session.StartupUrl,
                store.LiveGroup(session.Id)?.TwitchAutoClaim == true, background);
            if (session.Closing || session.View.IsDisposed || session.NavigationId != navigation || session.Pausing || session.Paused) return;
            var previous = session.Playback;
            session.Playback = playback;
            if (RetryLive(session, playback, previous)) return;
            // Wait for a second playback sample so a quality change can finish before hiding the view.
            if (session.LiveWarmupStart.HasValue && (playback?.Playing == true && previous?.Playing == true ||
                playback?.State == "offline" && previous?.State == "offline"))
            {
                session.LiveWarmupStart = null;
                PlaceSession(session.Id, session);
            }
            if (previous != playback) StatusChanged?.Invoke();
        }
        catch (Exception error) when (error is COMException or InvalidOperationException) { Trace.WriteLine(error); }
        finally { session.ReadingPlayback = false; }
    }

    public void Tick()
    {
        var now = DateTimeOffset.Now;
        var open = OpenSessions().ToArray();
        foreach (var session in open)
        {
            AdvanceActivity(session, now);
            if (session.Paused || session.Pausing) continue;
            if (session.LiveWarmupStart is { } start && now - start >= TimeSpan.FromSeconds(30))
            {
                session.LiveWarmupStart = null;
                PlaceSession(session.Id, session);
            }
            if (session.Live && session.Ready && !session.ReadingPlayback) _ = ReadPlayback(session);
            if (session.LiveWarmupStart.HasValue || placements.ContainsKey(session.Id) || session.Window is not null) session.LastShown = now;
            else if (session.Ready && now - session.LastShown >= BackgroundMemoryDelay) SetMemoryTarget(session, true);
            if (session.ProbePending) continue;
            if (session.RetryAt is { } retry && retry <= now)
            {
                if (session.KeepPageDuringOutage) _ = CheckConnection(session, true, lifetime.Token);
                else NavigateForRetry(session);
            }
            else if (!session.Live && session.Ready && session.NextProbe <= now) _ = CheckConnection(session, false, lifetime.Token);
        }
        if (now >= nextSave)
        {
            nextSave = now.AddSeconds(30);
            SaveActivity();
        }
    }

    public async Task<ResourceUsage?> SampleResources(CoreWebView2Environment? dashboard)
    {
        var open = OpenSessions().ToArray();
        var processes = new HashSet<int> { Environment.ProcessId };
        if (dashboard is not null) processes.UnionWith(dashboard.GetProcessInfos().Select(info => info.ProcessId));
        if (environment is { IsCompletedSuccessfully: true } runtime)
        {
            var browser = runtime.Result;
            var browserProcesses = browser.GetProcessInfos().Select(info => info.ProcessId).ToHashSet();
            processes.UnionWith(browserProcesses);
            if (open.Length > 0 && (sampledRendererRevision != rendererRevision || !rendererProcesses.SetEquals(browserProcesses)
                || Stopwatch.GetElapsedTime(lastRendererSample) >= RendererSampleInterval))
            {
                var revision = rendererRevision;
                try
                {
                    var info = await browser.GetProcessExtendedInfosAsync().WaitAsync(TimeSpan.FromSeconds(3));
                    if (disposed) return null;
                    var frames = new Dictionary<uint, HashSet<int>>();
                    foreach (var process in info)
                        foreach (var frame in process.AssociatedFrameInfos)
                        {
                            var top = frame;
                            while (top.ParentFrameInfo is { } parent) top = parent;
                            if (!frames.TryGetValue(top.FrameId, out var ids)) frames.Add(top.FrameId, ids = []);
                            ids.Add(process.ProcessInfo.ProcessId);
                            processes.Add(process.ProcessInfo.ProcessId);
                        }
                    rendererFrames = frames;
                    rendererProcesses = browserProcesses;
                    sampledRendererRevision = revision;
                    lastRendererSample = Stopwatch.GetTimestamp();
                }
                catch (Exception error) when (error is TimeoutException or COMException)
                {
                    rendererFrames.Clear();
                    Trace.WriteLine(error);
                }
            }
        }
        // Multiple top-level frames can share a renderer. Group any popups with their
        // owning tab before dividing a process, even if it contains several iframes.
        var owners = new Dictionary<uint, Guid>();
        foreach (var session in open)
            if (!session.Closing && !session.View.IsDisposed && session.View.CoreWebView2 is { } core)
                owners[core.FrameId] = session.Id;
        foreach (var (dialog, account) in dialogs)
            if (!dialog.IsDisposed && dialog.Controls.OfType<WebView2>().FirstOrDefault()?.CoreWebView2 is { } child)
                owners[child.FrameId] = account;
        var perTab = new Dictionary<Guid, HashSet<int>>();
        var shares = new Dictionary<int, int>();
        foreach (var (frame, ids) in rendererFrames)
        {
            if (!owners.TryGetValue(frame, out var account)) continue;
            if (!perTab.TryGetValue(account, out var tabIds)) perTab.Add(account, tabIds = []);
            foreach (var id in ids)
                if (processes.Contains(id) && tabIds.Add(id)) shares[id] = shares.GetValueOrDefault(id) + 1;
        }
        var sample = await Task.Run(() => sampler.Sample(processes));
        if (disposed) return null;
        foreach (var session in open)
        {
            session.Usage = perTab.TryGetValue(session.Id, out var ids) ? ProcessSampler.Sum(sample, ids, shares) : null;
        }
        return ProcessSampler.Sum(sample, processes);
    }

    private static void AdvanceActivity(Session session, DateTimeOffset now)
    {
        var today = DateOnly.FromDateTime(now.LocalDateTime);
        var since = session.LastAccounted;
        if (session.Activity.Day != today)
        {
            session.Activity = new(session.Id, today);
            var midnight = new DateTimeOffset(now.LocalDateTime.Date);
            if (since < midnight) since = midnight;
        }
        if (session.Ready && !session.Paused && !session.Pausing && now > since)
            session.Activity = session.Activity with { Seconds = session.Activity.Seconds + (now - since).TotalSeconds };
        session.LastAccounted = now;
    }

    public void SaveActivity()
    {
        var open = OpenSessions().ToArray();
        var now = DateTimeOffset.Now;
        foreach (var session in open) AdvanceActivity(session, now);
        if (open.Length > 0) store.SaveActivity(open.Select(session => session.Activity));
    }

    public GameStatus[] Status()
    {
        var now = DateTimeOffset.Now;
        return [.. OpenSessions().Select(session => new GameStatus(session.Id,
            session.Paused || session.Pausing ? "paused" : session.Outage ? "recovering" : session.Ready ? "ready" : session.Error ? "error" : "loading",
            session.Window != null,
            session.RetryAt is { } retry ? Math.Max(0, (int)Math.Ceiling((retry - now).TotalSeconds)) : null,
            (int)Math.Round(session.View.ZoomFactor * 100), session.View.CoreWebView2.IsMuted,
            session.Activity, session.Usage, session.Playback))];
    }
}

internal sealed class ProcessSampler
{
    private const uint QueryLimitedInformation = 0x1000;
    private const ushort AllProcessorGroups = 0xffff;
    private static readonly uint MemoryCounterSize = (uint)Marshal.SizeOf<ProcessMemoryCountersEx2>();
    private readonly double processorCount = Math.Max(1u, GetActiveProcessorCount(AllProcessorGroups));
    private Dictionary<int, Reading> previous = [];
    private long previousStart;
    private long previousFileTime;

    private readonly record struct Reading(long CreationTime, long CpuTicks, long Timestamp);

    public Dictionary<int, ResourceUsage> Sample(IEnumerable<int> ids)
    {
        var measurements = new Dictionary<int, ResourceUsage>();
        var current = new Dictionary<int, Reading>();
        var start = Stopwatch.GetTimestamp();
        var fileTime = DateTime.UtcNow.ToFileTimeUtc();
        foreach (var id in ids)
        {
            using var process = OpenProcess(QueryLimitedInformation, false, id);
            if (process.IsInvalid) continue;

            double? cpu = null;
            if (GetProcessTimes(process, out long creation, out _, out long kernel, out long user))
            {
                var timestamp = Stopwatch.GetTimestamp();
                var reading = new Reading(creation, kernel + user, timestamp);
                current[id] = reading;
                if (previous.TryGetValue(id, out var prior) && prior.CreationTime == creation && timestamp > prior.Timestamp)
                {
                    var elapsed = Stopwatch.GetElapsedTime(prior.Timestamp, timestamp).TotalSeconds;
                    cpu = Math.Clamp((reading.CpuTicks - prior.CpuTicks) * 100d /
                        (elapsed * TimeSpan.TicksPerSecond * processorCount), 0, 100);
                }
                else if (previousStart != 0 && creation >= previousFileTime && creation <= fileTime)
                {
                    // A process born during this interval had zero CPU time at its start.
                    var elapsed = Stopwatch.GetElapsedTime(previousStart, timestamp).TotalSeconds;
                    cpu = Math.Clamp(reading.CpuTicks * 100d / (elapsed * TimeSpan.TicksPerSecond * processorCount), 0, 100);
                }
            }

            long? privateBytes = K32GetProcessMemoryInfo(process, out var memory, MemoryCounterSize)
                && memory.Size == MemoryCounterSize ? (long)memory.PrivateWorkingSetSize : null;
            measurements[id] = new(privateBytes, cpu);
        }
        previous = current;
        previousStart = start;
        previousFileTime = fileTime;
        return measurements;
    }

    public static ResourceUsage? Sum(Dictionary<int, ResourceUsage> sample, IEnumerable<int> ids, Dictionary<int, int>? shares = null)
    {
        double? bytes = null;
        double? cpu = null;
        var shared = false;
        var partial = false;
        foreach (var id in ids)
        {
            if (!sample.TryGetValue(id, out var reading)) { partial = true; continue; }
            partial |= reading.Cpu is null || reading.Bytes is null;
            var count = shares?.GetValueOrDefault(id, 1) ?? 1;
            shared |= count > 1;
            if (reading.Bytes is { } memory) bytes = (bytes ?? 0) + (double)memory / count;
            if (reading.Cpu is { } percent) cpu = (cpu ?? 0) + percent / count;
        }
        return bytes is null && cpu is null ? null : new(bytes is null ? null : (long)Math.Round(bytes.Value),
            cpu is null ? null : Math.Min(100, cpu.Value), shared, partial);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessMemoryCountersEx2
    {
        public uint Size;
        public uint PageFaultCount;
        public nuint PeakWorkingSetSize;
        public nuint WorkingSetSize;
        public nuint QuotaPeakPagedPoolUsage;
        public nuint QuotaPagedPoolUsage;
        public nuint QuotaPeakNonPagedPoolUsage;
        public nuint QuotaNonPagedPoolUsage;
        public nuint PagefileUsage;
        public nuint PeakPagefileUsage;
        public nuint PrivateUsage;
        public nuint PrivateWorkingSetSize;
        public ulong SharedCommitUsage;
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern uint GetActiveProcessorCount(ushort groupNumber);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern SafeProcessHandle OpenProcess(uint desiredAccess, [MarshalAs(UnmanagedType.Bool)] bool inheritHandle, int processId);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long creation, out long exit, out long kernel, out long user);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool K32GetProcessMemoryInfo(SafeProcessHandle process, out ProcessMemoryCountersEx2 counters, uint size);
}
