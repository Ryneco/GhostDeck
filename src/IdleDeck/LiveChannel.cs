using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;

namespace IdleDeck;

internal sealed record LiveChannel(string Name, bool Twitch)
{
    public string Url => Twitch ? $"https://www.twitch.tv/{Name}" : $"https://kick.com/{Name}";

    public static LiveChannel Parse(string input, string? platform = null)
    {
        var value = input.Trim();
        if (value.Length is 0 or > 2048 || value.Any(char.IsControl)) throw InvalidChannel();
        if (value.Contains('/') || value.Contains('.'))
        {
            var address = value.Contains("://") ? value : "https://" + value;
            if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")
                || !uri.IsDefaultPort || uri.UserInfo.Length != 0) throw InvalidChannel();
            platform = Platform(uri) ?? throw InvalidChannel();
            value = uri.AbsolutePath.Trim('/');
        }
        else if (value.StartsWith('@')) value = value[1..];

        var name = value.ToLowerInvariant();
        if (platform is not ("twitch" or "kick")
            || !Regex.IsMatch(name, platform == "twitch" ? "^[a-z0-9_]{1,25}$" : "^[a-z0-9_-]{1,48}$")
            || name is "directory" or "videos" or "downloads" or "settings" or "login" or "signup"
                or "search" or "subscriptions" or "browse" or "categories" or "following" or "dashboard")
            throw InvalidChannel();
        return new(name, platform == "twitch");
    }

    private static string? Platform(Uri uri) => uri.Host switch
    {
        "www.twitch.tv" or "twitch.tv" or "m.twitch.tv" => "twitch",
        "kick.com" or "www.kick.com" => "kick",
        _ => null
    };

    private static ArgumentException InvalidChannel() => new("Informe um canal ou link da Twitch ou da Kick.");

    private static readonly Lazy<string> Script = new(() =>
    {
        using var stream = typeof(LiveChannel).Assembly.GetManifestResourceStream("ui/live-player.js")!;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    });

    public static bool MatchesChannel(Uri source, string? channelUrl)
    {
        if (source.Scheme != "https" || !source.IsDefaultPort || Platform(source) is null ||
            !Uri.TryCreate(channelUrl, UriKind.Absolute, out var expected)) return false;
        return Platform(source) == Platform(expected) &&
            source.AbsolutePath.Trim('/').Equals(expected.AbsolutePath.Trim('/'), StringComparison.OrdinalIgnoreCase);
    }

    public static async Task InstallAsync(CoreWebView2 core)
    {
        foreach (var origin in new[] { "https://www.twitch.tv", "https://kick.com" })
            await core.Profile.SetPermissionStateAsync(CoreWebView2PermissionKind.Autoplay, origin, CoreWebView2PermissionState.Allow);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(Script.Value);
    }

    private static Uri? CurrentChannel(CoreWebView2 core, string? channelUrl)
    {
        return Uri.TryCreate(core.Source, UriKind.Absolute, out var source) && MatchesChannel(source, channelUrl)
            ? source : null;
    }

    public static async Task<string?> PreviewAsync(CoreWebView2 core, string? channelUrl)
    {
        try
        {
            var expected = CurrentChannel(core, channelUrl);
            if (expected is null) return null;
            var path = JsonSerializer.Serialize(expected.AbsolutePath.TrimEnd('/').ToLowerInvariant());
            var json = await core.ExecuteScriptAsync($"window[Symbol.for('GhostDeck.livePreview')]?.({path})")
                .WaitAsync(TimeSpan.FromSeconds(2));
            if (json.Length > 100_000) return null;
            var image = JsonSerializer.Deserialize<string>(json);
            return image?.StartsWith("data:image/jpeg;base64,/9j/", StringComparison.Ordinal) == true ? image : null;
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or JsonException or TimeoutException)
        {
            Trace.WriteLine(error);
            return null;
        }
    }

    public static async Task<LivePlayback?> ReadAsync(CoreWebView2 core, string? channelUrl, bool autoClaim, bool background)
    {
        try
        {
            var expected = CurrentChannel(core, channelUrl);
            if (expected is null)
            {
                // A raid can change the route without a full WebView navigation.
                if (!Uri.TryCreate(channelUrl, UriKind.Absolute, out var saved) ||
                    !Uri.TryCreate(core.Source, UriKind.Absolute, out var current) ||
                    current.Scheme != "https" || !current.IsDefaultPort || Platform(current) is null ||
                    Platform(current) != Platform(saved)) return null;
                var path = current.AbsolutePath.Trim('/').ToLowerInvariant();
                if (!Regex.IsMatch(path, "^[a-z0-9_-]{1,48}$") ||
                    path is "login" or "signup" or "register" or "auth" or "oauth" or "authorize" or "settings"
                        or "directory" or "browse" or "search" or "following" or "subscriptions" or "dashboard"
                        or "account" or "verify" or "activate" or "password" or "reset" or "logout" or "wallet"
                        or "security" or "two-factor" or "videos" or "categories" or "payments") return null;
                var blocked = await core.ExecuteScriptAsync("window[Symbol.for('GhostDeck.liveBusy')]?.() ?? true")
                    .WaitAsync(TimeSpan.FromSeconds(2));
                if (core.Source != current.AbsoluteUri) return null;
                return new(0, 0, false, false, null, false, "redirected", null, blocked != "false", null, false);
            }
            var args = JsonSerializer.Serialize(new { autoClaim, background, channel = expected.AbsolutePath.TrimEnd('/').ToLowerInvariant() });
            var json = await core.ExecuteScriptAsync($"window[Symbol.for('GhostDeck.liveStatus')]?.({args})")
                .WaitAsync(TimeSpan.FromSeconds(2));
            if (json.Length > 1024) return null;
            return JsonSerializer.Deserialize<LivePlayback>(json, DeckStore.Json);
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or JsonException or TimeoutException)
        {
            Trace.WriteLine(error);
            return null;
        }
    }
}

internal sealed record LivePlayback(int Height, int Target, bool Playing, bool Audio, string? Points, bool Bonus, string? State,
    bool? SignedIn, bool RetryBlocked, double? ChestAt, bool ChestEstimated);
