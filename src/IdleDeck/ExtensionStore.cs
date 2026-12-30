using System.Buffers.Binary;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace IdleDeck;

internal sealed record StoreLink(string Id, bool IsEdge)
{
    public static StoreLink Parse(string input)
    {
        if (!Uri.TryCreate(input.Trim(), UriKind.Absolute, out var uri) || uri.Scheme != "https"
            || !uri.IsDefaultPort || uri.UserInfo.Length != 0)
            throw InvalidLink();

        var parts = uri.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        var validPath = uri.Host switch
        {
            "chromewebstore.google.com" => parts.Length is 2 or 3 && parts[0] == "detail",
            "chrome.google.com" => parts.Length is 3 or 4 && parts[0] == "webstore" && parts[1] == "detail",
            "microsoftedge.microsoft.com" => (parts.Length is 3 or 4 && parts[0] == "addons" && parts[1] == "detail")
                || (parts.Length is 4 or 5 && parts[1] == "addons" && parts[2] == "detail"),
            _ => false
        };
        if (!validPath || !IsExtensionId(parts[^1])) throw InvalidLink();
        return new(parts[^1], uri.Host == "microsoftedge.microsoft.com");
    }

    public static bool IsExtensionId(string id) => id.Length == 32 && id.All(character => character is >= 'a' and <= 'p');

    private static ArgumentException InvalidLink() => new("Cole o link da página de uma extensão da Chrome Web Store ou do Edge Add-ons.");
}

internal sealed record ExtensionPackage(string Id, string Directory, string Version, string? Popup, string? Options);
internal sealed record ExtensionPages(string? Popup, string? Options, string? Panel);

internal sealed class ExtensionStore(string dataPath) : IDisposable
{
    private const long DownloadLimit = 128L * 1024 * 1024;
    private const long ExtractLimit = 512L * 1024 * 1024;
    private readonly HttpClient client = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
    private readonly string packageRoot = Path.Combine(dataPath, "Extensoes");
    private readonly Dictionary<string, string?> icons = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ExtensionPages> pages = new(StringComparer.Ordinal);

    public async Task<ExtensionPackage> FetchAsync(StoreLink link, string engineVersion, CancellationToken cancellation)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(50));
        var token = timeout.Token;
        Directory.CreateDirectory(packageRoot);
        var download = Path.Combine(packageRoot, Guid.NewGuid().ToString("N") + ".crx");
        try
        {
            await DownloadAsync(link, engineVersion, download, token).ConfigureAwait(false);
            return await Task.Run(() => Unpack(download, link, token), token).ConfigureAwait(false);
        }
        catch (HttpRequestException error) { throw new InvalidOperationException("Não foi possível conectar à loja de extensões.", error); }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
        {
            throw new InvalidOperationException("A loja demorou para responder. Tente novamente.");
        }
        finally { File.Delete(download); }
    }

    public string PathFor(ExtensionPackage package) => Path.Combine(packageRoot, package.Directory);

    public bool CanReuse(ExtensionPackage package) => IsManagedPackage(package)
        && File.Exists(Path.Combine(PathFor(package), "manifest.json"));

    private static bool IsManagedPackage(ExtensionPackage package) => StoreLink.IsExtensionId(package.Id)
        && package.Directory.Length == 49 && package.Directory.StartsWith(package.Id + "-", StringComparison.Ordinal)
        && package.Directory[33..].All(char.IsAsciiHexDigit);

    public ExtensionPages PagesFor(ExtensionPackage package)
    {
        if (pages.TryGetValue(package.Directory, out var known)) return known;
        if (!IsManagedPackage(package)) return new(null, null, null);

        var folder = PathFor(package);
        try
        {
            if (ReadManifest(folder) is { } manifest)
            {
                var action = (manifest["action"] ?? manifest["browser_action"] ?? manifest["page_action"]) as JsonObject;
                var popup = Page(folder, package.Id, action?["default_popup"]);
                var options = Page(folder, package.Id, (manifest["options_ui"] as JsonObject)?["page"] ?? manifest["options_page"]);
                var panel = Page(folder, package.Id, (manifest["side_panel"] as JsonObject)?["default_path"]);
                if (popup is null && options is null && panel is null && action is not null && manifest["background"] is JsonObject)
                {
                    // Some toolbar actions open their own page from a background script. Use an unambiguous packaged UI.
                    var candidates = Directory.EnumerateFiles(folder, "*.html", SearchOption.TopDirectoryOnly).Take(2).ToArray();
                    if (candidates.Length == 1) panel = Page(folder, package.Id, JsonValue.Create(Path.GetFileName(candidates[0])));
                }
                return pages[package.Directory] = new(popup, options, panel);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or ArgumentException) { }
        return new(package.Popup, package.Options, null);
    }

    public bool HasContentScriptFor(ExtensionPackage package, Uri address)
    {
        if (!IsManagedPackage(package) || address.Scheme is not ("http" or "https")) return false;
        try
        {
            return ReadManifest(PathFor(package))?["content_scripts"] is JsonArray scripts
                && scripts.OfType<JsonObject>().Any(script => ContentScriptMatches(script, address));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }

    private static bool ContentScriptMatches(JsonObject script, Uri address)
    {
        var includes = Strings(script["include_globs"]).ToArray();
        return Strings(script["matches"]).Any(pattern => AddressMatches(pattern, address))
            && !Strings(script["exclude_matches"]).Any(pattern => AddressMatches(pattern, address))
            && (includes.Length == 0 || includes.Any(glob => GlobMatches(glob, address.AbsoluteUri, questionWildcard: true)))
            && !Strings(script["exclude_globs"]).Any(glob => GlobMatches(glob, address.AbsoluteUri, questionWildcard: true));
    }

    private static IEnumerable<string> Strings(JsonNode? node) => node is JsonArray entries
        ? entries.OfType<JsonValue>().Select(value => value.TryGetValue<string>(out var text) ? text : null).OfType<string>() : [];

    private static bool AddressMatches(string pattern, Uri address)
    {
        if (pattern == "<all_urls>") return true;
        var separator = pattern.IndexOf("://", StringComparison.Ordinal);
        if (separator < 1) return false;
        var scheme = pattern[..separator];
        if (scheme != "*" && !scheme.Equals(address.Scheme, StringComparison.OrdinalIgnoreCase)) return false;

        var hostStart = separator + 3;
        var pathStart = pattern.IndexOf('/', hostStart);
        if (pathStart < 0) return false;
        var host = pattern[hostStart..pathStart];
        var portStart = host.LastIndexOf(':');
        if (portStart > host.LastIndexOf(']'))
        {
            var port = host[(portStart + 1)..];
            if (port != "*" && (!int.TryParse(port, out var portNumber) || portNumber != address.Port)) return false;
            host = host[..portStart];
        }

        var matchesHost = host == "*" || host.Equals(address.Host, StringComparison.OrdinalIgnoreCase)
            || host.StartsWith("*.", StringComparison.Ordinal)
               && (address.Host.Equals(host[2..], StringComparison.OrdinalIgnoreCase)
                   || address.Host.EndsWith(host[1..], StringComparison.OrdinalIgnoreCase));
        return matchesHost && GlobMatches(pattern[pathStart..], address.PathAndQuery);
    }

    private static bool GlobMatches(string pattern, string value, bool questionWildcard = false)
    {
        var glob = Regex.Escape(pattern).Replace(@"\*", ".*", StringComparison.Ordinal);
        if (questionWildcard) glob = glob.Replace(@"\?", ".", StringComparison.Ordinal);
        return Regex.IsMatch(value, @"\A" + glob + @"\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    }

    public string? IconFor(ExtensionPackage package)
    {
        if (icons.TryGetValue(package.Directory, out var icon)) return icon;
        if (!IsManagedPackage(package)) return null;
        icon = ReadIcon(PathFor(package));
        icons[package.Directory] = icon;
        return icon;
    }

    private static string? ReadIcon(string folder)
    {
        try
        {
            if (ReadManifest(folder) is not { } data) return null;
            var candidates = new[] { "action", "browser_action", "page_action" }
                .SelectMany(action => IconCandidates((data[action] as JsonObject)?["default_icon"]))
                .Concat(IconCandidates(data["icons"]));
            foreach (var relative in candidates.Distinct())
            {
                if (Path.IsPathRooted(relative) || relative.Split('/', '\\').Any(part => part is "." or "..")) continue;
                var file = new FileInfo(Path.GetFullPath(Path.Combine(folder, relative)));
                if (!file.FullName.StartsWith(folder + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                    || !file.Exists || file.Length is < 24 or > 130000) continue;
                var bytes = File.ReadAllBytes(file.FullName);
                if (bytes.Length < 24) continue;
                var format = IconFormat(bytes);
                if (format != null) return $"data:image/{format};base64,{Convert.ToBase64String(bytes)}";
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or ArgumentException) { }
        return null;
    }

    private static JsonObject? ReadManifest(string folder)
    {
        var manifest = new FileInfo(Path.Combine(folder, "manifest.json"));
        return manifest.Exists && manifest.Length <= 4 * 1024 * 1024
            ? JsonNode.Parse(File.ReadAllText(manifest.FullName)) as JsonObject : null;
    }

    private static IEnumerable<string> IconCandidates(JsonNode? icon)
    {
        if (icon is JsonValue value && value.TryGetValue<string>(out var path)) return [path];
        if (icon is not JsonObject sizes) return [];
        return sizes.Where(entry => entry.Value is JsonValue candidate && candidate.TryGetValue<string>(out _))
            .OrderBy(entry => int.TryParse(entry.Key, out var size) ? Math.Abs((long)size - 32) : long.MaxValue)
            .Select(entry => entry.Value!.GetValue<string>());
    }

    private static string? IconFormat(ReadOnlySpan<byte> bytes)
    {
        ReadOnlySpan<byte> signature = [137, 80, 78, 71, 13, 10, 26, 10];
        if (bytes.StartsWith(signature) && BinaryPrimitives.ReadUInt32BigEndian(bytes[16..20]) is > 0 and <= 512
            && BinaryPrimitives.ReadUInt32BigEndian(bytes[20..24]) is > 0 and <= 512) return "png";
        if (bytes.StartsWith("RIFF"u8) && bytes[8..12].SequenceEqual("WEBP"u8)) return "webp";
        return null;
    }

    private async Task DownloadAsync(StoreLink link, string engineVersion, string download, CancellationToken token)
    {
        var host = link.IsEdge ? "https://edge.microsoft.com/extensionwebstorebase/v1/crx" : "https://clients2.google.com/service/update2/crx";
        var version = engineVersion.Split(' ')[0];
        if (!Version.TryParse(version, out _)) throw new InvalidDataException("A versão do navegador integrado é inválida.");
        var query = Uri.EscapeDataString($"id={link.Id}&installsource=ondemand&uc");
        var address = new Uri($"{host}?response=redirect&prodversion={version}&acceptformat=crx3&x={query}");
        for (var redirect = 0; redirect < 6; redirect++)
        {
            if (!AllowedDownload(address, link.IsEdge)) throw new InvalidDataException("A loja retornou um endereço de download inválido.");
            using var response = await client.GetAsync(address, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
            if ((int)response.StatusCode is 301 or 302 or 303 or 307 or 308 && response.Headers.Location is { } location)
            {
                address = new Uri(address, location);
                continue;
            }
            if (response.StatusCode != HttpStatusCode.OK)
                throw new InvalidDataException("A loja não disponibilizou essa extensão. Confira o link e a disponibilidade do item.");
            if (response.Content.Headers.ContentLength > DownloadLimit)
                throw new InvalidDataException("O pacote da extensão excede 128 MB.");
            await using var source = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
            await using var destination = new FileStream(download, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
            var buffer = new byte[81920];
            long total = 0;
            int read;
            while ((read = await source.ReadAsync(buffer, token).ConfigureAwait(false)) > 0)
            {
                total += read;
                if (total > DownloadLimit) throw new InvalidDataException("O pacote da extensão excede 128 MB.");
                await destination.WriteAsync(buffer.AsMemory(0, read), token).ConfigureAwait(false);
            }
            return;
        }
        throw new InvalidDataException("A loja redirecionou o download vezes demais.");
    }

    private static bool AllowedDownload(Uri uri, bool edge)
    {
        if (!uri.IsDefaultPort || uri.UserInfo.Length != 0) return false;
        if (edge)
        {
            // Edge Add-ons can redirect to its HTTP package CDN. CRX3 verification is mandatory before extraction.
            return (uri.Scheme == "https" && uri.Host == "edge.microsoft.com")
                || (uri.Scheme is "http" or "https" && uri.Host.StartsWith("msedgeextensions.", StringComparison.Ordinal)
                    && uri.Host.EndsWith(".dl.delivery.mp.microsoft.com", StringComparison.Ordinal));
        }
        return uri.Scheme == "https" && (uri.Host is "clients2.google.com" or "update.googleapis.com"
            || uri.Host.EndsWith(".googleusercontent.com", StringComparison.Ordinal) || uri.Host.EndsWith(".gvt1.com", StringComparison.Ordinal));
    }

    private ExtensionPackage Unpack(string download, StoreLink link, CancellationToken token)
    {
        var key = CrxSignature.VerifyCrx3(download, link.Id, token);
        var bytes = File.ReadAllBytes(download);
        var offset = 12 + checked((int)BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(8, 4)));
        using var payload = new MemoryStream(bytes, offset, bytes.Length - offset, false);
        using var archive = new ZipArchive(payload, ZipArchiveMode.Read);
        var directory = link.Id + "-" + Convert.ToHexString(SHA256.HashData(bytes))[..16].ToLowerInvariant();
        var destination = Path.Combine(packageRoot, directory);
        var stage = Path.Combine(packageRoot, ".import-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        try
        {
            Extract(archive, stage, token);
            var manifestFile = Path.Combine(stage, "manifest.json");
            if (!File.Exists(manifestFile) || new FileInfo(manifestFile).Length > 4 * 1024 * 1024)
                throw new InvalidDataException("O manifesto da extensão é inválido.");
            var manifest = JsonNode.Parse(File.ReadAllText(manifestFile)) as JsonObject
                ?? throw new InvalidDataException("O manifesto da extensão é inválido.");
            if (manifest["manifest_version"]?.GetValue<int>() is not (2 or 3)
                || manifest["version"]?.GetValue<string>() is not { Length: > 0 } version)
                throw new InvalidDataException("O manifesto da extensão é inválido.");
            manifest["key"] = key;
            File.WriteAllText(manifestFile, manifest.ToJsonString());
            var popup = new[] { "action", "browser_action", "page_action" }
                .Select(action => Page(stage, link.Id, manifest[action]?["default_popup"]))
                .FirstOrDefault(value => value is not null);
            var options = Page(stage, link.Id, manifest["options_ui"]?["page"] ?? manifest["options_page"]);
            token.ThrowIfCancellationRequested();
            if (!Directory.Exists(destination)) Directory.Move(stage, destination);
            return new(link.Id, directory, version, popup, options);
        }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, recursive: true); }
    }

    private static string? Page(string stage, string id, JsonNode? node)
    {
        if (node is not JsonValue value || !value.TryGetValue<string>(out var page) || string.IsNullOrWhiteSpace(page)) return null;
        var origin = new Uri($"chrome-extension://{id}/");
        if (!Uri.TryCreate(origin, page, out var url) || url.Scheme != origin.Scheme || url.Host != id
            || url.UserInfo.Length != 0 || !url.IsDefaultPort) return null;
        var relative = Uri.UnescapeDataString(url.AbsolutePath).TrimStart('/');
        if (Path.IsPathRooted(relative) || relative.Contains('\\') || relative.Split('/').Any(part => part is "." or "..")) return null;
        return File.Exists(Path.Combine(stage, relative)) ? url.AbsoluteUri : null;
    }

    private static void Extract(ZipArchive archive, string destination, CancellationToken token)
    {
        if (archive.Entries.Count > 20000) throw new InvalidDataException("O pacote contém arquivos demais.");
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var prefix = destination + Path.DirectorySeparatorChar;
        var buffer = new byte[81920];
        long total = 0;
        foreach (var entry in archive.Entries)
        {
            token.ThrowIfCancellationRequested();
            var name = entry.FullName.Replace('\\', '/');
            if (name.StartsWith("_metadata/", StringComparison.OrdinalIgnoreCase)) continue;
            var segments = name.TrimEnd('/').Split('/');
            if (segments.Any(segment => segment.Length == 0 || segment is "." or ".." || segment.EndsWith('.') || segment.EndsWith(' ')
                    || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                || ((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
                throw new InvalidDataException("O pacote contém um caminho inválido.");
            var target = Path.GetFullPath(Path.Combine(destination, name));
            if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || !paths.Add(target))
                throw new InvalidDataException("O pacote contém um caminho inválido ou repetido.");
            if (name.EndsWith('/')) { Directory.CreateDirectory(target); continue; }
            total += entry.Length;
            if (total > ExtractLimit) throw new InvalidDataException("A extensão extraída excede 512 MB.");
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using var source = entry.Open();
            using var file = new FileStream(target, FileMode.CreateNew);
            long remaining = entry.Length;
            int read;
            while ((read = source.Read(buffer)) > 0)
            {
                token.ThrowIfCancellationRequested();
                remaining -= read;
                if (remaining < 0) throw new InvalidDataException("O pacote contém um arquivo truncado ou inválido.");
                file.Write(buffer, 0, read);
            }
            if (remaining != 0) throw new InvalidDataException("O pacote contém um arquivo truncado ou inválido.");
        }
    }

    public void Dispose() => client.Dispose();
}
