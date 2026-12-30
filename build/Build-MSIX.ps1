[CmdletBinding()]
param(
    [string]$Version,
    [string]$DotNetPath = 'dotnet',
    [string]$MakeAppxPath,
    [string]$MakePriPath,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\dist\msix'),
    [switch]$Development
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Build.Common.ps1')

function Find-MakeAppx {
    if ($MakeAppxPath) {
        return (Resolve-Path -LiteralPath $MakeAppxPath).Path
    }
    $command = Get-Command makeappx.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $sdkRoot = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\bin'
    if (Test-Path -LiteralPath $sdkRoot) {
        $versions = Get-ChildItem -LiteralPath $sdkRoot -Directory |
            Where-Object { $_.Name -as [version] } |
            Sort-Object { [version]$_.Name } -Descending
        $hostArchitecture = $env:PROCESSOR_ARCHITECTURE.ToLowerInvariant()
        if ($hostArchitecture -eq 'amd64') { $hostArchitecture = 'x64' }
        foreach ($directory in $versions) {
            foreach ($architecture in @($hostArchitecture, 'x86')) {
                $candidate = Join-Path $directory.FullName "$architecture\makeappx.exe"
                if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
            }
        }
    }
    throw 'MakeAppx nao encontrado. Instale o Windows SDK ou informe -MakeAppxPath.'
}

function Write-IconPng {
    param([Drawing.Image]$Image, [int]$Size, [string]$Path)

    $bitmap = [Drawing.Bitmap]::new($Size, $Size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
            $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $graphics.DrawImage($Image, 0, 0, $Size, $Size)
        }
        finally { $graphics.Dispose() }
        $bitmap.Save($Path, [Drawing.Imaging.ImageFormat]::Png)
    }
    finally { $bitmap.Dispose() }
}

function Write-PackageIcons {
    param([string]$BrandSource, [string]$SymbolSource, [string]$Destination)

    Add-Type -AssemblyName System.Drawing
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $brand = [Drawing.Image]::FromFile($BrandSource)
    try {
        $symbol = [Drawing.Image]::FromFile($SymbolSource)
        try {
            $icons = @(
                @{ Name = 'StoreLogo'; Size = 50; Image = $brand },
                @{ Name = 'Square150x150Logo'; Size = 150; Image = $brand },
                @{ Name = 'Square44x44Logo'; Size = 44; Image = $symbol }
            )
            foreach ($icon in $icons) {
                Write-IconPng $icon.Image $icon.Size (Join-Path $Destination "$($icon.Name).png")
                foreach ($scale in 125, 150, 200, 400) {
                    $size = [int][Math]::Ceiling($icon.Size * $scale / 100)
                    Write-IconPng $icon.Image $size (Join-Path $Destination "$($icon.Name).scale-$scale.png")
                }
            }

            foreach ($size in 16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256) {
                $base = Join-Path $Destination "Square44x44Logo.targetsize-$size"
                Write-IconPng $symbol $size "$base.png"
                Copy-Item -LiteralPath "$base.png" -Destination "${base}_altform-unplated.png"
                Copy-Item -LiteralPath "$base.png" -Destination "${base}_altform-lightunplated.png"
            }
        }
        finally { $symbol.Dispose() }
    }
    finally { $brand.Dispose() }
}

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$manifest = [xml](Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'packaging\AppxManifest.xml'))
$identity = $manifest.Package.Identity
if (-not $Version) { $Version = $identity.Version }
if ($Version -match '^\d+\.\d+$') { $Version += '.0.0' }
$releaseVersion = $null
if ($Version -notmatch '^\d+\.\d+\.\d+\.0$' -or -not [version]::TryParse($Version, [ref]$releaseVersion) -or
    $releaseVersion.Major -lt 1 -or $releaseVersion.Major -gt 65535 -or
    $releaseVersion.Minor -gt 65535 -or $releaseVersion.Build -gt 65535) {
    throw 'Informe uma versao como 1.10 ou 1.10.0.0.'
}
$displayVersion = if ($releaseVersion.Build -eq 0) { $releaseVersion.ToString(2) } else { $releaseVersion.ToString(3) }
$identity.Version = $releaseVersion.ToString()

$filePrefix = 'GhostDeck'
if ($Development) {
    $identity.Name = 'Ryneco.GhostDeck.Dev'
    $identity.Publisher = 'CN=GhostDeck Development'
    $filePrefix = 'GhostDeck-dev'
}

$makeAppx = Find-MakeAppx
$makePri = if ($MakePriPath) { (Resolve-Path -LiteralPath $MakePriPath).Path }
    else { Join-Path (Split-Path -Parent $makeAppx) 'makepri.exe' }
if (-not (Test-Path -LiteralPath $makePri -PathType Leaf)) {
    throw 'MakePri nao encontrado. Instale as ferramentas do Windows SDK ou informe -MakePriPath.'
}
$stage = New-BuildStage
try {
    $payload = Join-Path $stage 'payload'
    $project = Join-Path $root 'src\IdleDeck\IdleDeck.csproj'
    Invoke-BuildTool $DotNetPath @(
        'publish', $project, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
        '-p:PublishSingleFile=false', '-p:IncludeNativeLibrariesForSelfExtract=false', '-p:DebugType=None',
        "-p:VersionPrefix=$displayVersion", "-p:FileVersion=$releaseVersion", '-o', $payload
    )

    $manifestPath = Join-Path $payload 'AppxManifest.xml'
    $manifest.Save($manifestPath)
    $resourceRoot = Join-Path $stage 'resources'
    $assetFolder = Join-Path $resourceRoot 'Assets'
    Write-PackageIcons (Join-Path $root 'src\IdleDeck\ui\ghostdeck.png') (Join-Path $root 'packaging\GhostDeckSymbol.png') $assetFolder
    $priConfig = Join-Path $root 'packaging\PriConfig.xml'
    Invoke-BuildTool $makePri @('new', '/pr', $resourceRoot, '/cf', $priConfig, '/mn', $manifestPath,
        '/of', (Join-Path $payload 'resources.pri'))
    Copy-Item -LiteralPath $assetFolder -Destination $payload -Recurse
    $fileName = "$filePrefix-$displayVersion-x64.msix"
    $package = Join-Path $stage $fileName
    Invoke-BuildTool $makeAppx @('pack', '/h', 'SHA256', '/d', $payload, '/p', $package)

    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $destination = Join-Path $OutputDirectory $fileName
    Copy-Item -LiteralPath $package -Destination $destination -Force
    Get-Item -LiteralPath $destination
}
finally {
    Remove-BuildStage $stage
}
