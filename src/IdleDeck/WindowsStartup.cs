using Microsoft.Win32;
using Windows.ApplicationModel;

namespace IdleDeck;

internal sealed record WindowsStartupStatus(bool Enabled, bool CanChange = true, string? Message = null);

internal sealed class WindowsStartup(bool packaged)
{
    private const string TaskId = "GhostDeckStartup";
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string PortableValue = "GhostDeck Portable";

    public async Task<WindowsStartupStatus> Configure(bool? enable = null)
    {
        if (!packaged)
        {
            using var key = enable == true ? Registry.CurrentUser.CreateSubKey(RunKey)
                : Registry.CurrentUser.OpenSubKey(RunKey, writable: enable.HasValue);
            return new(ConfigurePortable(key, Environment.ProcessPath!, enable));
        }

        var task = await StartupTask.GetAsync(TaskId);
        var state = task.State;
        if (enable == true && state == StartupTaskState.Disabled)
            state = await task.RequestEnableAsync();
        else if (enable == false && state == StartupTaskState.Enabled)
        {
            task.Disable();
            state = task.State;
        }

        return state switch
        {
            StartupTaskState.Enabled => new(true),
            StartupTaskState.Disabled => new(false),
            StartupTaskState.DisabledByUser => new(false, false, "Reative o GhostDeck nos aplicativos de inicialização do Windows."),
            StartupTaskState.EnabledByPolicy => new(true, false, "A inicialização automática do GhostDeck é gerenciada pelo Windows."),
            _ => new(false, false, "A inicialização automática do GhostDeck é gerenciada pelo Windows.")
        };
    }

    private static bool ConfigurePortable(RegistryKey? key, string executable, bool? enable)
    {
        var command = $"\"{executable}\"";
        var isRegistered = string.Equals(key?.GetValue(PortableValue) as string, command, StringComparison.OrdinalIgnoreCase);
        if (enable == true && !isRegistered)
        {
            if (command.Length > 260)
                throw new InvalidOperationException("Mova o executável do GhostDeck para uma pasta com um caminho mais curto para ativar a inicialização automática.");
            (key ?? throw new UnauthorizedAccessException()).SetValue(PortableValue, command, RegistryValueKind.String);
            return true;
        }
        if (enable == false && isRegistered)
        {
            key!.DeleteValue(PortableValue, throwOnMissingValue: false);
            return false;
        }
        return isRegistered;
    }
}
