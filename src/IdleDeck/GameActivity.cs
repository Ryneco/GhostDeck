using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace IdleDeck;

internal sealed record ResourceUsage(long? Bytes, double? Cpu);
internal sealed record GameStatus(Guid Id, string State, bool Detached, int? RetrySeconds,
    int Zoom, bool Muted, AccountActivity Activity, ResourceUsage? Usage);

internal sealed partial class GameWorkspace
{
    private static readonly TimeSpan ProbeInterval = TimeSpan.FromSeconds(25);
    private static readonly TimeSpan BackgroundMemoryDelay = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan RendererSampleInterval = TimeSpan.FromSeconds(12);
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

    private sealed class Session(Guid id, WebView2 view, AccountActivity activity, GameFrameLimiter frameLimiter)
    {
        public Guid Id { get; } = id;
        public WebView2 View { get; } = view;
        public GameFrameLimiter FrameLimiter { get; } = frameLimiter;
        public string? StartupUrl { get; set; }
        public Uri? LastAddress { get; set; }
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
        public Rectangle PopupCutout { get; set; }
        public DateTimeOffset LastShown { get; set; } = DateTimeOffset.Now;
        public bool LowMemory { get; set; }
    }

    private IEnumerable<Session> OpenSessions() => sessions.Values.Where(task => task.IsCompletedSuccessfully)
        .Select(task => task.Result).Where(session => session.StartupUrl != null && !session.Closing && !session.View.IsDisposed);

    private void AttachHealth(Session session)
    {
        var core = session.View.CoreWebView2;
        core.NavigationStarting += (_, args) =>
        {
            if (args.Cancel || session.Closing || session.StartupUrl is null || !Uri.TryCreate(args.Uri, UriKind.Absolute, out var address)
                || address.Scheme is not ("http" or "https")) return;
            AdvanceActivity(session, DateTimeOffset.Now);
            if (session.NavigationId != args.NavigationId || session.LastAddress != address) session.ExtensionReloadPending = false;
            session.NavigationId = args.NavigationId;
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
            StatusChanged?.Invoke();
        };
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

    public void Tick()
    {
        var now = DateTimeOffset.Now;
        var open = OpenSessions().ToArray();
        foreach (var session in open)
        {
            AdvanceActivity(session, now);
            if (session.Paused || session.Pausing) continue;
            if (placements.ContainsKey(session.Id) || session.Window is not null) session.LastShown = now;
            else if (session.Ready && now - session.LastShown >= BackgroundMemoryDelay) SetMemoryTarget(session, true);
            if (session.ProbePending) continue;
            if (session.RetryAt is { } retry && retry <= now)
            {
                if (session.KeepPageDuringOutage) _ = CheckConnection(session, true, lifetime.Token);
                else NavigateForRetry(session);
            }
            else if (session.Ready && session.NextProbe <= now) _ = CheckConnection(session, false, lifetime.Token);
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
        var sample = await Task.Run(() => sampler.Sample(processes));
        if (disposed) return null;
        foreach (var session in open)
        {
            if (session.Closing || session.View.IsDisposed || session.View.CoreWebView2 is not { } core) continue;
            session.Usage = rendererFrames.TryGetValue(core.FrameId, out var ids) ? ProcessSampler.Sum(sample, ids) : null;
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
            session.Activity, session.Usage))];
    }
}

internal sealed class ProcessSampler
{
    private const uint QueryLimitedInformation = 0x1000;
    private const ushort AllProcessorGroups = 0xffff;
    private static readonly uint MemoryCounterSize = (uint)Marshal.SizeOf<ProcessMemoryCountersEx2>();
    private readonly double processorCount = Math.Max(1u, GetActiveProcessorCount(AllProcessorGroups));
    private Dictionary<int, Reading> previous = [];

    private readonly record struct Reading(long CreationTime, long CpuTicks, long Timestamp);

    public Dictionary<int, ResourceUsage> Sample(IEnumerable<int> ids)
    {
        var measurements = new Dictionary<int, ResourceUsage>();
        var current = new Dictionary<int, Reading>();
        var timestamp = Stopwatch.GetTimestamp();
        foreach (var id in ids)
        {
            using var process = OpenProcess(QueryLimitedInformation, false, id);
            if (process.IsInvalid) continue;

            double? cpu = null;
            if (GetProcessTimes(process, out long creation, out _, out long kernel, out long user))
            {
                var reading = new Reading(creation, kernel + user, timestamp);
                current[id] = reading;
                if (previous.TryGetValue(id, out var prior) && prior.CreationTime == creation && timestamp > prior.Timestamp)
                {
                    var elapsed = Stopwatch.GetElapsedTime(prior.Timestamp, timestamp).TotalSeconds;
                    cpu = Math.Clamp((reading.CpuTicks - prior.CpuTicks) * 100d /
                        (elapsed * TimeSpan.TicksPerSecond * processorCount), 0, 100);
                }
            }

            long? privateBytes = K32GetProcessMemoryInfo(process, out var memory, MemoryCounterSize)
                && memory.Size == MemoryCounterSize ? (long)memory.PrivateWorkingSetSize : null;
            measurements[id] = new(privateBytes, cpu);
        }
        previous = current;
        return measurements;
    }

    public static ResourceUsage? Sum(Dictionary<int, ResourceUsage> sample, IEnumerable<int> ids)
    {
        long? bytes = 0;
        double? cpu = null;
        var sampled = false;
        foreach (var id in ids)
        {
            if (!sample.TryGetValue(id, out var reading)) continue;
            sampled = true;
            bytes += reading.Bytes;
            if (reading.Cpu is { } percent) cpu = (cpu ?? 0) + percent;
        }
        return sampled ? new(bytes, cpu) : null;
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
