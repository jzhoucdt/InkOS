[CmdletBinding()]
param(
    [switch]$UploadR2,
    [string]$R2Bucket = $env:R2_RELEASE_BUCKET,
    [string]$R2Prefix = 'releases'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$android = Join-Path $project 'src-tauri/gen/android'
$manifestPath = Join-Path $android 'app/src/main/AndroidManifest.xml'
$ndk = if ($env:NDK_HOME) { $env:NDK_HOME } else { $env:ANDROID_NDK_HOME }
$problems = [System.Collections.Generic.List[string]]::new()
if (!$env:ANDROID_HOME -or !(Test-Path -LiteralPath $env:ANDROID_HOME -PathType Container)) {
    $problems.Add('Set ANDROID_HOME to the Android SDK folder (including platform-tools and build-tools).')
}
if (!$ndk -or !(Test-Path -LiteralPath (Join-Path $ndk 'toolchains/llvm') -PathType Container)) {
    $problems.Add('Install Android NDK r26+ in SDK Manager and set NDK_HOME or ANDROID_NDK_HOME to its versioned folder.')
} else {
    $revision = Get-Content -LiteralPath (Join-Path $ndk 'source.properties') -Raw
    if ($revision -notmatch 'Pkg\.Revision\s*=\s*(\d+)' -or [int]$Matches[1] -lt 26) {
        $problems.Add('Select Android NDK r26 or newer.')
    }
}
if (!(Get-Command javac -ErrorAction SilentlyContinue) -or (javac -version) -notmatch '^javac (1[7-9]|[2-9]\d)\.') {
    $problems.Add('Install JDK 17, set JAVA_HOME and put its bin folder on PATH.')
}
$targets = @('aarch64-linux-android', 'armv7-linux-androideabi', 'x86_64-linux-android')
if (!(Get-Command rustup -ErrorAction SilentlyContinue)) {
    $problems.Add('Install stable Rust via rustup.')
} else {
    $installed = @(rustup target list --installed)
    $missing = @($targets | Where-Object { $_ -notin $installed })
    if ($missing.Count) { $problems.Add("Run rustup target add $($missing -join ' ')") }
}
if (!(Get-Command npm -ErrorAction SilentlyContinue) -or !(Test-Path -LiteralPath (Join-Path $project 'node_modules/@tauri-apps/cli'))) {
    $problems.Add('Install Node.js 22.13+ and run npm ci in the project root.')
}
if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    $problems.Add('After installing the prerequisites, run npm run tauri -- android init once.')
}
if ($UploadR2 -and (!$R2Bucket -or !(Get-Command wrangler -ErrorAction SilentlyContinue))) {
    $problems.Add('For -UploadR2, supply -R2Bucket and configure the Wrangler CLI.')
}
if ($problems.Count) {
    throw ("Android prerequisites missing:`n - " + ($problems -join "`n - "))
}

# The native shell has no deep-link plugin. Register the configured launch URI
# directly on the generated activity, preserving custom Gradle and signing setup.
function Set-LaunchIntent([string]$Path, $link) {
    [xml]$manifest = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    $activity = $manifest.SelectSingleNode('/manifest/application/activity[intent-filter/action[@*[local-name()="name"]="android.intent.action.MAIN"]]')
    if (!$activity) { throw 'Main activity missing in generated AndroidManifest.xml.' }
    $namespace = 'http://schemas.android.com/apk/res/android'
    $scheme = $link.scheme[0]
    foreach ($data in $activity.SelectNodes('intent-filter/data')) {
        if ($data.GetAttribute('scheme', $namespace) -eq $scheme -and $data.GetAttribute('host', $namespace) -eq $link.host) { return }
    }
    $filter = $manifest.CreateElement('intent-filter')
    $filter.InnerXml = @"
<action xmlns:android="$namespace" android:name="android.intent.action.VIEW" />
<category xmlns:android="$namespace" android:name="android.intent.category.DEFAULT" />
<category xmlns:android="$namespace" android:name="android.intent.category.BROWSABLE" />
<data xmlns:android="$namespace" android:scheme="$scheme" android:host="$($link.host)" />
"@
    [void]$activity.AppendChild($filter)
    $manifest.Save($Path)
}

$previousNdk = $env:NDK_HOME
Push-Location -LiteralPath $project
try {
    $env:NDK_HOME = $ndk
    $overlay = Get-Content -LiteralPath 'src-tauri/tauri.android.conf.json' -Raw | ConvertFrom-Json
    Set-LaunchIntent $manifestPath $overlay.plugins.'deep-link'.mobile[0]
    # Tauri automatically merges tauri.android.conf.json. Build just the installed ABIs.
    npm run tauri -- android build --apk --target aarch64 armv7 x86_64
    if ($LASTEXITCODE) { throw "Tauri Android build failed (exit $LASTEXITCODE)." }

    $output = Join-Path $android 'app/build/outputs/apk/universal/release'
    $apks = @(Get-ChildItem -LiteralPath $output -Filter '*.apk' -File -ErrorAction SilentlyContinue)
    if ($apks.Count -ne 1 -or $apks[0].Length -eq 0) {
        throw "Expected one universal release APK in $output. Clean stale Gradle outputs and rebuild."
    }
    $apk = $apks[0]
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($apk.FullName)
    try {
        if (!$archive.GetEntry('AndroidManifest.xml') -or !$archive.GetEntry('classes.dex')) {
            throw 'Invalid APK, missing manifest or executable.'
        }
    } finally { $archive.Dispose() }
    Write-Host "APK $($apk.FullName) ($($apk.Length) bytes)"
    if ($UploadR2) {
        $signer = Get-ChildItem -LiteralPath (Join-Path $env:ANDROID_HOME 'build-tools') -Recurse -Filter 'apksigner.bat' |
            Sort-Object FullName -Descending | Select-Object -First 1
        if (!$signer) { throw 'Install Android build-tools to verify the APK signature before publishing.' }
        & $signer.FullName verify $apk.FullName
        if ($LASTEXITCODE) { throw 'Sign the release APK before publishing to R2.' }
        $version = (Get-Content -LiteralPath 'src-tauri/tauri.conf.json' -Raw | ConvertFrom-Json).version
        $object = "$R2Bucket/$($R2Prefix.Trim('/'))/v$version/InkOS-$version-android.apk"
        wrangler r2 object put $object --file $apk.FullName --content-type application/vnd.android.package-archive --remote
        if ($LASTEXITCODE) { throw "R2 upload failed (exit $LASTEXITCODE)." }
        Write-Host "Published $object"
    }
} finally {
    $env:NDK_HOME = $previousNdk
    Pop-Location
}
