using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;

namespace IdleDeck;

internal sealed class GameFrameLimiter(CoreWebView2 view, Func<int> selectedLimit)
{
    private const int DefaultLimit = 60;
    private static readonly Lazy<string> Script = new(() =>
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("ui/game-frame-rate.js")!;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd().TrimEnd();
    });
    private readonly HashSet<CoreWebView2Frame> frames = [];
    private bool foreground;

    public static bool Supports(int fps) => fps is 15 or 30 or 45 or 60 or 90 or 120;

    public static int Normalize(int? fps) => fps is int value && Supports(value) ? value : DefaultLimit;

    public async Task InstallAsync()
    {
        var initialLimit = selectedLimit().ToString(CultureInfo.InvariantCulture);
        await view.AddScriptToExecuteOnDocumentCreatedAsync($"{Script.Value}({initialLimit});");
        view.FrameCreated += TrackFrame;
        view.NavigationCompleted += (_, _) => Apply(view.ExecuteScriptAsync);
    }

    public void SetForeground(bool visible)
    {
        if (foreground == visible) return;
        foreground = visible;
        Refresh();
    }

    public void Refresh()
    {
        Apply(view.ExecuteScriptAsync);
        foreach (var frame in frames.ToArray())
            Apply(frame.ExecuteScriptAsync);
    }

    private void TrackFrame(object? sender, CoreWebView2FrameCreatedEventArgs e)
    {
        var frame = e.Frame;
        if (!frames.Add(frame)) return;
        frame.FrameCreated += TrackFrame;
        frame.Destroyed += (_, _) => frames.Remove(frame);
        frame.NavigationCompleted += (_, _) => Apply(frame.ExecuteScriptAsync);
    }

    private void Apply(Func<string, Task<string>> execute) => _ = ApplyAsync(execute);

    private async Task ApplyAsync(Func<string, Task<string>> execute)
    {
        try
        {
            if (view.IsSuspended) return;
            var limit = selectedLimit().ToString(CultureInfo.InvariantCulture);
            var visible = foreground ? "true" : "false";
            await execute($"window[Symbol.for('GhostDeck.gameFrameLimit')]?.({limit}, {visible})");
        }
        catch (Exception error) when (error is COMException or InvalidOperationException)
        {
            // A view or frame can be destroyed while a game closes or navigates.
            Trace.WriteLine(error);
        }
    }
}
