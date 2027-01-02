plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/* The extension is not copied into Android/. The Watch tab hosts
 * extension/player.html itself, so this task syncs the sibling folder into
 * generated assets on every build — a change to the player reaches the next
 * APK with no change here, exactly as `extraResources` does for the desktop
 * app. */
val extensionSource = rootProject.file("../extension")
val generatedAssets = layout.buildDirectory.dir("generated/extension-assets")

val syncExtension by tasks.registering(Sync::class) {
    from(extensionSource) {
        exclude("README.md")
    }
    into(generatedAssets.map { it.dir("extension") })
}

/* The OCR Reader's region selector is one file for both hosts, and it lives
 * with the desktop app's shared code because that is where its twin injects it
 * from. Copied in rather than duplicated here: a gesture taken on one platform
 * and not the other is the kind of drift nothing would catch. It is NOT part of
 * the browser extension and is not in the published zip. */
val ocrSelectSource = rootProject.file("../desktop/src/shared/ocr-select.js")

val syncOcrSelect by tasks.registering(Sync::class) {
    from(ocrSelectSource)
    into(generatedAssets.map { it.dir("kazura-ocr") })
}

/* The site's own UI, which the Read tab serves from the APK (`SiteAssets.kt`).
 * Built at the repository root by `npm run build:app`. A missing build fails
 * here: Gradle would otherwise sync an empty folder and produce an app that
 * opens on a 404. */
val siteSource = rootProject.file("../dist/app")

val syncSite by tasks.registering(Sync::class) {
    val index = siteSource.resolve("index.html")
    doFirst {
        check(index.exists()) { "No site bundle at dist/app. Run `npm ci && npm run build:app` at the repository root first." }
    }
    from(siteSource)
    into(generatedAssets.map { it.dir("site") })
}

/* The license texts travel inside the APK, from the repository root. */
val syncLicenses by tasks.registering(Sync::class) {
    from(rootProject.file("../LICENSE"), rootProject.file("../licenses.txt"))
    into(generatedAssets.map { it.dir("legal") })
}

/* Release signing comes from the environment (CI decodes it from repository
 * secrets; see .github/workflows/android-app.yml). Without it a release build
 * is signed with the debug key, which installs fine but cannot be upgraded in
 * place by a build signed with a different key. */
val releaseKeystore = System.getenv("KAZURA_KEYSTORE_FILE")?.takeIf { it.isNotBlank() && file(it).exists() }

android {
    namespace = "io.kazura.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.kazura.android"
        /* MediaStore.Downloads (API 29) is how a mined deck or a Pre-Learn
           export reaches the Downloads folder without a storage permission. */
        minSdk = 29
        targetSdk = 35
        /* Every CI run is a higher versionCode, so each rolling build installs
           over the last one. +1000 because the run count restarted when the
           clients moved to their own repository; android-app.yml does the same sum. */
        versionCode = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull()?.plus(1000) ?: 1
        versionName = "${providers.gradleProperty("kazuraVersion").get()}.$versionCode"
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = System.getenv("KAZURA_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KAZURA_KEY_ALIAS")
                keyPassword = System.getenv("KAZURA_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            /* Almost all of this app is the WebView's; there is little code to
               shrink and nothing worth the reflection risk. */
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (releaseKeystore != null) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    sourceSets["main"].assets.srcDir(generatedAssets)

    androidResources {
        /* Already compressed, or read as a stream that wants no inflate. */
        noCompress += listOf("wasm", "gz", "woff2", "png")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

tasks.named("preBuild") {
    dependsOn(syncExtension)
    dependsOn(syncOcrSelect)
    dependsOn(syncSite)
    dependsOn(syncLicenses)
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.android.material:material:1.12.0")

    /* On-device OCR — the "Local" OCR Option, read by `OcrEngine.kt`. The
       UNBUNDLED (play-services) variants on purpose: the script models are
       downloaded by Play services the first time one is used, so none of them
       is in the APK. The bundled `com.google.mlkit:text-recognition-*`
       artifacts carry their models and would add tens of megabytes to a rolling
       prerelease build. The classes are the same either way.

       There is no Cyrillic model, which is why `OcrEngine.optionsFor` answers
       `no-language` for Russian instead of reading it with the Latin one. */
    implementation("com.google.android.gms:play-services-mlkit-text-recognition:19.0.1")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition-chinese:16.0.1")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition-devanagari:16.0.1")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition-japanese:16.0.1")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition-korean:16.0.1")
}
