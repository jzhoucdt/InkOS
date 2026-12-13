# InkOS Android APK

Run these commands in PowerShell at the repository root.

## Prerequisites

- Install Node.js 22.13+ and run `npm ci`.
- Install JDK 17, set `JAVA_HOME` and check `javac -version`.
- In Android Studio's SDK Manager install the SDK platform required by the generated Gradle project, Build-Tools, Platform-Tools and a side-by-side NDK r26 or later. Set `ANDROID_HOME` to the SDK directory and `NDK_HOME` or `ANDROID_NDK_HOME` to the NDK's versioned directory.
- Install stable Rust with rustup. Enable Windows Developer Mode if Tauri needs permission to create symlinks.

```powershell
$env:ANDROID_HOME = 'C:\Android\Sdk'
$env:NDK_HOME = Join-Path $env:ANDROID_HOME 'ndk\26.3.11579264' # Match your installation
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
npm run tauri -- android init
```

Run initialization once per checkout. Tauri merges `src-tauri/tauri.android.conf.json` automatically. It sets API 24 as the minimum, limits the main webview to core permissions and declares PDF and image intents. The build script adds the `inkos://open` launch filter to the generated Android activity. The mobile reader uses the system photo picker and camera through file inputs. Native app launch and in-app photo import are separate actions.

## Sign and build

Create a release keystore outside the checkout and keep a backup. Configure the generated app's Gradle release signing configuration with the key alias, store path and passwords from local properties or CI secrets. Reapply this setup if you regenerate `src-tauri/gen/android`. [Tauri Android signing guide](https://v2.tauri.app/distribute/sign/android/)

```powershell
keytool -genkeypair -keystore "$env:USERPROFILE\inkos-release.jks" -alias inkos -keyalg RSA -keysize 4096 -validity 10000
.\scripts\build-android-apk.ps1
```

The script runs `npm run tauri -- android build --apk --target aarch64 armv7 x86_64` and validates the universal release APK in `src-tauri/gen/android/app/build/outputs/apk/universal/release/`. Install a signed build with `adb install -r <apk-path>`.

## Optional R2 publish

Configure Wrangler for the release bucket in your local environment or CI. The upload flag runs Android Build-Tools' `apksigner verify` before uploading to `releases/v<version>/InkOS-<version>-android.apk`.

```powershell
.\scripts\build-android-apk.ps1 -UploadR2 -R2Bucket $env:R2_RELEASE_BUCKET -R2Prefix releases
```
