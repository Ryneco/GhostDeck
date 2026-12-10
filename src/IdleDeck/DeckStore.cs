using System.Text.Json;

namespace IdleDeck;

internal sealed record Account(Guid Id, string Name, string Url, string Color,
    DateTimeOffset? LastOpened = null, bool Archived = false, int Zoom = 100, bool Muted = false, Guid? GroupId = null);

internal sealed record AccountGroup(Guid Id, string Name);

internal sealed record InstalledExtension(Guid AccountId, ExtensionPackage Package, string? BoundRoot = null, bool? Enabled = null);

internal sealed record AccountActivity(Guid AccountId, DateOnly Day, double Seconds = 0, int Interruptions = 0, int Recoveries = 0);

internal sealed record DeckState(Account[] Accounts, InstalledExtension[]? Extensions = null, AccountActivity[]? Activity = null, AccountGroup[]? Groups = null, string? Language = null, string? Theme = null, int? GameFpsLimit = null, string? CloseAction = null)
{
    public static DeckState Empty { get; } = new([], []);
}

internal sealed class DeckStore
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private readonly string stateFile;
    private readonly string backupFile;
    private bool recovered;

    public DeckStore(string dataPath)
    {
        DataPath = dataPath;
        Directory.CreateDirectory(DataPath);
        stateFile = Path.Combine(DataPath, "contas.json");
        backupFile = stateFile + ".bak";
        State = Read();
    }

    public string DataPath { get; }
    public DeckState State { get; private set; }
    public int GameFpsLimit => GameFrameLimiter.Normalize(State.GameFpsLimit);
    public string CloseAction => State.CloseAction is "tray" or "exit" ? State.CloseAction : "confirm";

    public Account ActiveAccount(Guid id) => State.Accounts.FirstOrDefault(account => account.Id == id && !account.Archived)
        ?? throw new InvalidOperationException("Essa conta não está ativa no painel.");

    public void SaveLanguage(string language) => Write(State with { Language = language });

    public void SaveTheme(string theme) => Write(State with { Theme = theme });

    public void SaveGameFpsLimit(int fps) => Write(State with { GameFpsLimit = fps });

    public void SaveCloseAction(string action) => Write(State with { CloseAction = action });

    public void SaveAccount(Account account)
    {
        var accounts = State.Accounts.ToList();
        var position = accounts.FindIndex(item => item.Id == account.Id);
        if (position < 0) accounts.Add(account);
        else accounts[position] = account;
        Write(State with { Accounts = accounts.ToArray() });
    }

    public void SaveGroup(AccountGroup group)
    {
        var groups = (State.Groups ?? []).ToList();
        var index = groups.FindIndex(item => item.Id == group.Id);
        if (index < 0) groups.Add(group);
        else groups[index] = group;
        Write(State with { Groups = groups.ToArray() });
    }

    public void MoveGroup(Guid id, int offset)
    {
        var groups = State.Groups ?? [];
        var index = Array.FindIndex(groups, group => group.Id == id);
        if (index < 0) throw new ArgumentException("Grupo não encontrado.");
        var destination = index + offset;
        if (destination < 0 || destination >= groups.Length) return;

        var ordered = groups.ToArray();
        (ordered[index], ordered[destination]) = (ordered[destination], ordered[index]);
        Write(State with { Groups = ordered });
    }

    public void DeleteGroup(Guid id) => Write(State with
    {
        Groups = [.. (State.Groups ?? []).Where(group => group.Id != id)]
    }, keepPrevious: false);

    public ExtensionPackage? Package(Guid accountId, string extensionId) => State.Extensions?
        .FirstOrDefault(item => item.AccountId == accountId && item.Package.Id == extensionId)?.Package;

    public InstalledExtension[] Packages(Guid accountId) => [.. (State.Extensions ?? []).Where(item => item.AccountId == accountId)];

    public void SavePackage(Guid accountId, ExtensionPackage package, bool enabled)
    {
        var others = (State.Extensions ?? []).Where(item => item.AccountId != accountId || item.Package.Id != package.Id);
        Write(State with { Extensions = [.. others, new(accountId, package, DataPath, enabled)] });
    }

    public void RemovePackage(Guid accountId, string extensionId)
    {
        Write(State with { Extensions = [.. (State.Extensions ?? []).Where(item => item.AccountId != accountId || item.Package.Id != extensionId)] });
    }

    public AccountActivity ActivityFor(Guid id)
    {
        var today = DateOnly.FromDateTime(DateTime.Now);
        return State.Activity?.FirstOrDefault(item => item.AccountId == id && item.Day == today) ?? new(id, today);
    }

    public void SaveActivity(IEnumerable<AccountActivity> updated)
    {
        var activity = (State.Activity ?? []).ToDictionary(item => item.AccountId);
        foreach (var item in updated) activity[item.AccountId] = item;
        var next = activity.Values.ToArray();
        if (!next.SequenceEqual(State.Activity ?? [])) Write(State with { Activity = next });
    }

    public void DeleteAccount(Guid id) => Write(State with
    {
        Accounts = [.. State.Accounts.Where(account => account.Id != id)],
        Extensions = [.. (State.Extensions ?? []).Where(item => item.AccountId != id)],
        Activity = [.. (State.Activity ?? []).Where(item => item.AccountId != id)]
    }, keepPrevious: false);

    private DeckState Read()
    {
        if (!File.Exists(stateFile) && !File.Exists(backupFile)) return DeckState.Empty;
        if (TryRead(stateFile) is { } current) return current;
        if (TryRead(backupFile) is { } backup)
        {
            recovered = true;
            return backup;
        }
        throw new IOException(AppLanguage.Text("Os dados do GhostDeck não puderam ser lidos. Os arquivos foram preservados em:") + "\n" + DataPath);
    }

    private static DeckState? TryRead(string file)
    {
        try
        {
            using var stream = File.OpenRead(file);
            var state = JsonSerializer.Deserialize<DeckState>(stream, Json);
            return state is { Accounts: not null } ? state : null;
        }
        catch (IOException) { return null; }
        catch (JsonException) { return null; }
    }

    private void Write(DeckState state, bool keepPrevious = true)
    {
        var temporary = stateFile + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, state, Json);
                stream.Flush(true);
            }
            if (File.Exists(stateFile) && !recovered) File.Replace(temporary, stateFile, keepPrevious ? backupFile : null);
            else File.Move(temporary, stateFile, true);
            recovered = false;
            State = state;
            if (!keepPrevious) File.Delete(backupFile);
        }
        catch (IOException error)
        {
            throw new InvalidOperationException("Não foi possível salvar os dados do GhostDeck. Verifique a pasta de dados.", error);
        }
        catch (UnauthorizedAccessException error)
        {
            throw new InvalidOperationException("O GhostDeck não tem permissão para gravar na pasta de dados.", error);
        }
    }
}
