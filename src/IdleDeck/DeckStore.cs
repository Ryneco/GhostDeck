using System.Text.Json;

namespace IdleDeck;

internal sealed record Account(Guid Id, string Name, string Url, string Color,
    DateTimeOffset? LastOpened = null, bool Archived = false, int Zoom = 100, bool Muted = false, Guid? GroupId = null, bool Live = false);

// Ignore the retired autoClaim setting so existing profiles also require a fresh opt-in.
internal sealed record AccountGroup(Guid Id, string Name, Guid? LiveProfileId = null, bool TwitchAutoClaim = false);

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
        State = PreserveLiveProfiles(Read());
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

    private static DeckState PreserveLiveProfiles(DeckState state)
    {
        // Each legacy channel already owns cookies. Never merge two old identities.
        var groups = (state.Groups ?? []).ToList();
        var legacy = state.Accounts.Where(a => a.Live && !groups.Any(g => g.Id == a.GroupId && g.LiveProfileId != null)).ToArray();
        if (legacy.Length == 0) return state;
        var accounts = state.Accounts.ToArray();
        foreach (var account in legacy)
        {
            var index = groups.FindIndex(g => g.Id == account.GroupId && g.LiveProfileId == null);
            if (index >= 0 && !accounts.Any(a => a.GroupId == account.GroupId && !a.Live))
            {
                groups[index] = groups[index] with { LiveProfileId = account.Id };
                continue;
            }
            var prefix = "Live · " + account.Name[..Math.Min(32, account.Name.Length)];
            var name = prefix;
            for (var n = 2; groups.Any(g => g.Name.Equals(name, StringComparison.OrdinalIgnoreCase)); n++) name = $"{prefix} {n}";
            var group = new AccountGroup(Guid.NewGuid(), name, account.Id);
            groups.Add(group);
            accounts[Array.IndexOf(accounts, account)] = account with { GroupId = group.Id };
        }
        return state with { Accounts = accounts, Groups = [.. groups] };
    }

    public AccountGroup? LiveGroup(Guid accountId)
    {
        var account = State.Accounts.FirstOrDefault(a => a.Id == accountId);
        return account is { Live: true } ? State.Groups?.FirstOrDefault(g => g.Id == account.GroupId && g.LiveProfileId != null) : null;
    }

    public Guid ProfileId(Guid id) => LiveGroup(id)?.LiveProfileId ?? id;

    public Guid GetOrAddFeaturedGame(string name, string url)
    {
        var groups = State.Groups ?? [];
        var existing = State.Accounts.FirstOrDefault(a => !a.Archived && !a.Live && a.Url == url
            && groups.Any(g => g.Id == a.GroupId && g.LiveProfileId is null));
        if (existing is not null) return existing.Id;

        var group = groups.FirstOrDefault(g => g.LiveProfileId is null && g.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        if (group is null)
        {
            group = new AccountGroup(Guid.NewGuid(), name);
            groups = [.. groups, group];
        }
        var account = new Account(Guid.NewGuid(), name, url, "ember", GroupId: group.Id);
        Write(State with { Groups = groups, Accounts = [.. State.Accounts, account] });
        return account.Id;
    }

    public Guid AddLive(LiveChannel channel, bool muted, AccountGroup group)
    {
        var existing = State.Accounts.FirstOrDefault(item => item.Live && !item.Archived && item.GroupId == group.Id && item.Url == channel.Url);
        if (existing is not null) return existing.Id;
        var groups = State.Groups ?? [];
        if (!groups.Any(g => g.Id == group.Id)) groups = [.. groups, group];
        var account = new Account(Guid.NewGuid(), channel.Name, channel.Url, channel.Twitch ? "violet" : "fern",
            Muted: muted, GroupId: group.Id, Live: true);
        Write(State with { Accounts = [.. State.Accounts, account], Groups = groups });
        return account.Id;
    }

    public void SaveGroup(AccountGroup group)
    {
        var groups = (State.Groups ?? []).ToList();
        var index = groups.FindIndex(item => item.Id == group.Id);
        if (index < 0) groups.Add(group);
        else groups[index] = group;
        Write(State with { Groups = groups.ToArray() });
    }

    public void MoveGroup(Guid id, int offset, Guid? target = null)
    {
        var groups = State.Groups ?? [];
        var index = Array.FindIndex(groups, group => group.Id == id);
        if (index < 0) throw new ArgumentException("Este item não existe mais.");
        // Keep the other section's slots intact when a drag crosses several groups.
        var slots = Enumerable.Range(0, groups.Length)
            .Where(i => groups[i].LiveProfileId.HasValue == groups[index].LiveProfileId.HasValue).ToArray();
        var from = Array.IndexOf(slots, index);
        var to = target.HasValue ? Array.FindIndex(slots, i => groups[i].Id == target) : from + offset;
        if (to < 0 || to >= slots.Length || from == to) return;
        var ordered = groups.ToArray();
        var step = Math.Sign(to - from);
        for (var i = from; i != to; i += step) ordered[slots[i]] = groups[slots[i + step]];
        ordered[slots[to]] = groups[index];
        Write(State with { Groups = ordered });
    }

    public void DeleteGroup(Guid id)
    {
        var profile = State.Groups?.FirstOrDefault(g => g.Id == id)?.LiveProfileId;
        Write(State with
        {
            Groups = [.. (State.Groups ?? []).Where(group => group.Id != id)],
            Extensions = [.. (State.Extensions ?? []).Where(item => item.AccountId != profile)]
        }, keepPrevious: false);
    }

    public ExtensionPackage? Package(Guid accountId, string extensionId)
    {
        var profile = ProfileId(accountId);
        return State.Extensions?.FirstOrDefault(item => item.AccountId == profile && item.Package.Id == extensionId)?.Package;
    }

    public InstalledExtension[] Packages(Guid accountId)
    {
        var profile = ProfileId(accountId);
        return [.. (State.Extensions ?? []).Where(item => item.AccountId == profile)];
    }

    public void SavePackage(Guid accountId, ExtensionPackage package, bool enabled)
    {
        accountId = ProfileId(accountId);
        var others = (State.Extensions ?? []).Where(item => item.AccountId != accountId || item.Package.Id != package.Id);
        Write(State with { Extensions = [.. others, new(accountId, package, DataPath, enabled)] });
    }

    public void RemovePackage(Guid accountId, string extensionId)
    {
        var profile = ProfileId(accountId);
        Write(State with { Extensions = [.. (State.Extensions ?? []).Where(item => item.AccountId != profile || item.Package.Id != extensionId)] });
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
        Extensions = [.. (State.Extensions ?? []).Where(item => item.AccountId != id || LiveGroup(id) != null)],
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
