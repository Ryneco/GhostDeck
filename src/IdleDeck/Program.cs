using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace IdleDeck;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        string? packageFamily = null;
        try
        {
            packageFamily = CurrentPackageFamilyName();
            Run(packageFamily);
        }
        catch (UnauthorizedAccessException)
        {
            var message = packageFamily is null
                ? "O GhostDeck precisa gravar na pasta Dados ao lado do executável. Abra o .exe de uma pasta em que você tenha permissão de escrita."
                : "O GhostDeck precisa gravar nos dados locais do pacote do Windows.";
            MessageBox.Show(AppLanguage.Text(message), "GhostDeck", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        catch (Exception error)
        {
            MessageBox.Show(AppLanguage.Text(error.Message), "GhostDeck", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static void Run(string? packageFamily)
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var overridePath = packageFamily is null ? Environment.GetEnvironmentVariable("IDLEDECK_DATA_DIR") : null;
        var dataPath = packageFamily is null
            ? Path.GetFullPath(overridePath ?? Path.Combine(AppContext.BaseDirectory, "Dados"))
            : Path.Combine(localAppData, "Packages", packageFamily, "LocalState", "GhostDeck");

        using var mutex = new Mutex(true, DataMutex(dataPath), out var firstInstance);
        if (!firstInstance)
        {
            MessageBox.Show(AppLanguage.Text("O GhostDeck já está aberto nesta pasta de dados."), "GhostDeck", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }

        try
        {
            if (packageFamily is null && overridePath is null)
            {
                var legacy = Environment.GetEnvironmentVariable("IDLEDECK_LEGACY_DATA_DIR") ?? Path.Combine(localAppData, "IdleDeck");
                PortableData.ImportLegacy(Path.GetFullPath(legacy), dataPath);
            }
            else if (packageFamily is not null)
            {
                var legacy = Path.Combine(Path.GetDirectoryName(dataPath)!, "Dados");
                PortableData.MoveStoreData(legacy, dataPath);
            }
            var store = new DeckStore(dataPath);
            AppLanguage.Use(store.State.Language);
            WindowTheme.Use(store.State.Theme);
            Application.Run(new DeckWindow(store, new WindowsStartup(packageFamily is not null)));
        }
        finally
        {
            mutex.ReleaseMutex();
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetCurrentPackageFamilyName(ref uint length, StringBuilder? packageFamilyName);

    private static string? CurrentPackageFamilyName()
    {
        const int noPackage = 15700;
        const int insufficientBuffer = 122;
        uint length = 0;
        var result = GetCurrentPackageFamilyName(ref length, null);
        if (result == noPackage) return null;
        if (result != insufficientBuffer) throw new System.ComponentModel.Win32Exception(result);

        var family = new StringBuilder((int)length);
        result = GetCurrentPackageFamilyName(ref length, family);
        if (result != 0) throw new System.ComponentModel.Win32Exception(result);
        return family.ToString();
    }

    // Keep the existing lock name so both versions coordinate access to the same data folder.
    internal static string DataMutex(string path) => "IdleDeck-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path.ToUpperInvariant())));
}

internal static class WindowTheme
{
    public static string Current { get; private set; } = "dark";
    public static bool IsLight => Current == "light";
    public static Color Background => IsLight ? Color.FromArgb(238, 240, 245) : Color.FromArgb(17, 18, 20);
    public static Color Foreground => IsLight ? Color.FromArgb(37, 41, 54) : Color.White;

    public static bool Supports(string? theme) => theme is "light" or "dark";

    public static void Use(string? theme) => Current = theme == "light" ? "light" : "dark";

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint window, int attribute, ref int value, int size);

    public static void Apply(nint window)
    {
        int enabled = IsLight ? 0 : 1;
        DwmSetWindowAttribute(window, 20, ref enabled, sizeof(int));
        int caption = IsLight ? 0xfdfbfa : 0x141312;
        DwmSetWindowAttribute(window, 35, ref caption, sizeof(int));
    }
}
