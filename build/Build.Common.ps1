function Invoke-BuildTool {
    param([string]$FilePath, [string[]]$Arguments)

    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Falha ao executar $FilePath (codigo $LASTEXITCODE)."
    }
}

function New-BuildStage {
    $name = 'ghostdeck-build-' + [Guid]::NewGuid().ToString('N')
    return (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) $name)).FullName
}

function Remove-BuildStage {
    param([string]$Directory)

    $temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
    $stage = Get-Item -LiteralPath $Directory
    if ($stage.Parent.FullName.TrimEnd('\') -ne $temp -or $stage.Name -notmatch '^ghostdeck-build-[a-f0-9]{32}$' -or
        ($stage.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Pasta temporaria fora do local de build: $Directory"
    }
    Remove-Item -LiteralPath $stage.FullName -Recurse -Force
}
