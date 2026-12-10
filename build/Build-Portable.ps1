[CmdletBinding()]
param(
    [string]$DotNetPath = 'dotnet',
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\dist')
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Build.Common.ps1')

$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\src\IdleDeck\IdleDeck.csproj')).Path
$stage = New-BuildStage
try {
    Invoke-BuildTool $DotNetPath @(
        'publish', $project, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
        '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
        '-p:DebugType=None', '-p:EnableCompressionInSingleFile=true', '-o', $stage
    )
    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $destination = Join-Path $OutputDirectory 'GhostDeck.exe'
    Copy-Item -LiteralPath (Join-Path $stage 'GhostDeck.exe') -Destination $destination -Force
    Get-Item -LiteralPath $destination
}
finally {
    Remove-BuildStage $stage
}
