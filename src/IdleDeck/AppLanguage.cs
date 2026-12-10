using System.Reflection;
using System.Text.Json;

namespace IdleDeck;

internal static class AppLanguage
{
    private const string Default = "pt-BR";
    private static readonly Lazy<Dictionary<string, Dictionary<string, string>>> Catalog = new(() =>
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("ui/translations.json")!;
        return JsonSerializer.Deserialize<Dictionary<string, Dictionary<string, string>>>(stream)!;
    });

    public static string Current { get; private set; } = Default;

    public static bool Supports(string? language) => language is Default or "en-US" or "es-ES";

    public static void Use(string? language) => Current = Supports(language) ? language! : Default;

    public static string Text(string source, params object[] values)
    {
        var text = Current != Default && Catalog.Value.TryGetValue(source, out var translations)
            && translations.TryGetValue(Current, out var translated) ? translated : source;
        return values.Length == 0 ? text : string.Format(text, values);
    }
}
