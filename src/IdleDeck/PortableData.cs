namespace IdleDeck;

internal static class PortableData
{
    public static void ImportLegacy(string source, string destination)
    {
        if (Directory.Exists(destination) || (!File.Exists(Path.Combine(source, "contas.json"))
            && !File.Exists(Path.Combine(source, "contas.json.bak")))) return;

        using var mutex = new Mutex(false, Program.DataMutex(source));
        try
        {
            if (!mutex.WaitOne(0)) throw new IOException("Feche a versão anterior do app antes de importar suas contas.");
        }
        catch (AbandonedMutexException) { }
        var staging = Path.Combine(Path.GetDirectoryName(destination)!, ".idledeck-import-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(staging);
            foreach (var file in new[] { "contas.json", "contas.json.bak" })
            {
                var path = Path.Combine(source, file);
                if (File.Exists(path)) File.Copy(path, Path.Combine(staging, file));
            }
            foreach (var folder in new[] { "Perfis", "Extensoes" })
            {
                var path = Path.Combine(source, folder);
                if (Directory.Exists(path)) CopyFiles(path, Path.Combine(staging, folder));
            }
            Directory.Move(staging, destination);
        }
        catch (IOException error)
        {
            throw new IOException("Não foi possível importar as contas para a pasta Dados. Feche a versão anterior e confira o espaço disponível.", error);
        }
        finally
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true);
            mutex.ReleaseMutex();
        }
    }

    public static void MoveStoreData(string source, string destination)
    {
        if (Directory.Exists(destination) || !Directory.Exists(source)) return;
        using var mutex = new Mutex(false, Program.DataMutex(source));
        try
        {
            if (!mutex.WaitOne(0)) throw new IOException("Feche a versão anterior do app antes de importar suas contas.");
        }
        catch (AbandonedMutexException) { }

        try { Directory.Move(source, destination); }
        catch (IOException error)
        {
            throw new IOException("Não foi possível mover os dados da Microsoft Store. Feche o GhostDeck e tente novamente.", error);
        }
        finally { mutex.ReleaseMutex(); }
    }

    private static void CopyFiles(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var entry in new DirectoryInfo(source).EnumerateFileSystemInfos())
        {
            if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)
                || entry.Name is "LOCK" or "DevToolsActivePort" or "SingletonLock" or "SingletonCookie" or "SingletonSocket") continue;
            var target = Path.Combine(destination, entry.Name);
            if (entry is DirectoryInfo directory) CopyFiles(directory.FullName, target);
            else File.Copy(entry.FullName, target);
        }
    }
}
