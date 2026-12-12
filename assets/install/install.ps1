param(
    [switch]$Yes,
    [switch]$UpdatePath,
    [switch]$ManagedNode,
    [string]$Prefix,
    [string]$ReleaseBase = 'https://github.com/Niklaus9527/DeltaSquad/releases/download/v@DSQ_VERSION@',
    [Parameter(ValueFromRemainingArguments=$true)][string[]]$SetupArguments
)
$ErrorActionPreference = 'Stop'

function Get-DeltaSquadSha256([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        return [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
        $sha.Dispose()
    }
}

$version = '@DSQ_VERSION@'
$packageSha = '@DSQ_SHA256@'
$nodeVersion = '@NODE_VERSION@'
if ($packageSha.Contains('@')) { throw 'Use the generated installer from a candidate artifact or Release.' }
if (([uri]$ReleaseBase).Scheme -ne 'https') { throw 'The release source must use HTTPS.' }
if (-not $Yes -and (Read-Host "Install DeltaSquad $version and prepare selected tools in your user directory? [y/N]") -notmatch '^(y|yes)$') { return }
$root = Join-Path $env:LOCALAPPDATA 'DeltaSquad'
if (-not $Prefix) { $Prefix = Join-Path $root 'npm' }
$temp = Join-Path $root ('.bootstrap-' + [guid]::NewGuid())
New-Item -ItemType Directory -Force $temp | Out-Null
$nodeDirectory = $null
try {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    $usable = $false
    if ($node -and $npm -and -not $ManagedNode) {
        $probeOutput = & $node.Source --version
        $probeExitCode = $LASTEXITCODE
        $probeVersion = ([string]::Join("`n", @($probeOutput))).Trim()
        if ($probeExitCode -eq 0 -and $probeVersion -match '^v([0-9]+)\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
            $usable = [int]$Matches[1] -ge 20
        }
    }
    if (-not $usable) {
        $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        switch ($architecture) {
            'AMD64' { $target = 'x64'; $nodeSha = '@NODE_WIN32_X64_SHA@' }
            'ARM64' { $target = 'arm64'; $nodeSha = '@NODE_WIN32_ARM64_SHA@' }
            default { throw "Unsupported CPU architecture $architecture" }
        }
        $archive = "node-$nodeVersion-win-$target.zip"
        $nodeDirectory = Join-Path $root "node\$nodeVersion-win-$target"
        if (-not (Test-Path (Join-Path $nodeDirectory 'node.exe'))) {
            $download = Join-Path $temp 'node.zip'
            Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$nodeVersion/$archive" -OutFile $download
            if ((Get-DeltaSquadSha256 $download) -ne $nodeSha) { throw 'Node.js checksum mismatch.' }
            $expanded = Join-Path $temp 'node'
            Expand-Archive -LiteralPath $download -DestinationPath $expanded
            New-Item -ItemType Directory -Force (Split-Path $nodeDirectory) | Out-Null
            if (Test-Path $nodeDirectory) { throw 'Incomplete managed Node directory exists. Inspect it before retrying.' }
            Move-Item -LiteralPath (Join-Path $expanded "node-$nodeVersion-win-$target") -Destination $nodeDirectory
        }
        $env:PATH = "$nodeDirectory;$env:PATH"
        $node = Get-Command node.exe
    }
    $nodePath = $node.Source
    $npmPath = Join-Path (Split-Path $nodePath) 'node_modules\npm\bin\npm-cli.js'
    if (-not (Test-Path $npmPath)) { throw 'npm-cli.js is missing. Rerun with -ManagedNode.' }
    $package = Join-Path $temp 'deltasquad.tgz'
    Invoke-WebRequest -UseBasicParsing -Uri "$ReleaseBase/deltasquad-$version.tgz" -OutFile $package
    if ((Get-DeltaSquadSha256 $package) -ne $packageSha) { throw 'DeltaSquad checksum mismatch.' }
    & $nodePath $npmPath install --global --prefix $Prefix --no-audit --no-fund $package
    if ($LASTEXITCODE) { throw 'DeltaSquad installation failed.' }
    $cli = Join-Path $Prefix 'node_modules\deltasquad\dist\cli.js'
    foreach ($alias in @('dsq', 'deltasquad')) {
        $entry = Join-Path $Prefix ($alias + '.cmd')
        if (-not (Test-Path -LiteralPath $entry)) { throw "Installed command alias $alias is missing." }
        $wrapper = Get-Content -LiteralPath $entry -Raw
        $targets = @([regex]::Matches($wrapper, '"((?:%dp0%|%~dp0)[^"\r\n]*\.js)"\s+%\*\s*$', 'Multiline,IgnoreCase') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
        if ($targets.Count -ne 1) { throw "Unsupported command wrapper for $alias." }
        $relative = $targets[0] -replace '^(?:%dp0%|%~dp0)[\\/]*', ''
        if ($relative -match '[%\x00\r\n]') { throw 'Unsafe command wrapper target.' }
        $targetPath = [IO.Path]::GetFullPath((Join-Path $Prefix $relative))
        if ($targetPath -ne [IO.Path]::GetFullPath($cli)) { throw "Unexpected installed target for $alias." }
        if ((& $nodePath $targetPath --version) -ne $version -or $LASTEXITCODE) { throw "Installed $alias version mismatch." }
    }
    if (-not $UpdatePath -and -not $Yes) { $UpdatePath = (Read-Host 'Add DeltaSquad tool directories to your user PATH for future terminals? [y/N]') -match '^(y|yes)$' }
    if ($UpdatePath) {
        $paths = @($Prefix)
        if ($nodeDirectory) { $paths += $nodeDirectory }
        $current = [Environment]::GetEnvironmentVariable('PATH', 'User')
        $paths += $current -split ';' | Where-Object { $_ }
        [Environment]::SetEnvironmentVariable('PATH', (($paths | Select-Object -Unique) -join ';'), 'User')
    }
    $env:PATH = "$Prefix;$env:PATH"
    Write-Host "Installed DeltaSquad $version into $Prefix. Open a new terminal after setup."
    if ($Yes) { & $nodePath $cli setup --preset agy-codex --ui tui --install-deps --yes @SetupArguments }
    else { & $nodePath $cli setup @SetupArguments }
    if ($LASTEXITCODE) { throw 'Setup needs attention. Rerun dsq setup to continue.' }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
