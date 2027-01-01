plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val releaseKeystorePath = System.getenv("OBSERVER_KEYSTORE_PATH")
val releaseKeystorePassword = System.getenv("OBSERVER_KEYSTORE_PASSWORD")
val releaseKeyAlias = System.getenv("OBSERVER_KEY_ALIAS")
val releaseKeyPassword = System.getenv("OBSERVER_KEY_PASSWORD")
val signingValues = listOf(releaseKeystorePath, releaseKeystorePassword, releaseKeyAlias, releaseKeyPassword)
if (signingValues.any { it != null }) {
    require(signingValues.all { !it.isNullOrBlank() }) {
        "Set all four OBSERVER_* signing variables or none of them."
    }
}

val repoRoot = rootProject.projectDir.resolve("../..")
val wrappedAssets = layout.buildDirectory.dir("generated/wrapped-assets")
val generateWrappedAssets = tasks.register<Exec>("generateWrappedAssets") {
    workingDir(repoRoot)
    inputs.files(
        fileTree(repoRoot.resolve("wrapped/src/mobile")),
                repoRoot.resolve("wrapped/src/types.ts"),
        repoRoot.resolve("wrapped/public/mobile.html"),
        repoRoot.resolve("scripts/build-wrapped-android.mjs"),
        repoRoot.resolve("package-lock.json"),
        project.file("src/main/res/font/insights_figtree.ttf"),
    )
    outputs.dir(wrappedAssets)
    commandLine("node", repoRoot.resolve("scripts/build-wrapped-android.mjs").absolutePath, wrappedAssets.get().asFile.absolutePath)
}
tasks.matching { it.name == "preBuild" }.configureEach { dependsOn(generateWrappedAssets) }

android {
    sourceSets.getByName("main").assets.srcDir(wrappedAssets)
    namespace = "com.afshar.spotifysessionobserver"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.afshar.spotifyobserver"
        minSdk = 26
        targetSdk = 35
        val projectRef = providers.gradleProperty("observerProjectRef").orNull.orEmpty()
        val publicKey = providers.gradleProperty("observerPublishableKey").orNull.orEmpty()
        require(projectRef.isEmpty() || projectRef.matches(Regex("[a-z0-9]+")))
        require(publicKey.isEmpty() || publicKey.matches(Regex("sb_publishable_[A-Za-z0-9_-]+")))
        buildConfigField("String", "PROJECT_REF", "\"" + projectRef + "\"")
        buildConfigField("String", "PUBLISHABLE_KEY", "\"" + publicKey + "\"")
        val spotifyClientId = providers.gradleProperty("observerSpotifyClientId").orNull.orEmpty()
        require(spotifyClientId.isEmpty() || spotifyClientId.matches(Regex("[a-f0-9]{32}")))
        buildConfigField("String", "SPOTIFY_CLIENT_ID", "\"" + spotifyClientId + "\"")
        versionCode = 35
        versionName = "0.7.8"
    }

    buildFeatures { buildConfig = true }
    testOptions { unitTests.isIncludeAndroidResources = true }

    signingConfigs {
        if (releaseKeystorePath != null) {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (releaseKeystorePath != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation(files("libs/spotify-app-remote-release-0.8.0.aar"))
    implementation("com.google.code.gson:gson:2.11.0")
    // Pinned to a core-ktx release compatible with compileSdk 35.
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.work:work-runtime:2.10.0")
    testImplementation("org.robolectric:robolectric:4.14.1")
    testImplementation("junit:junit:4.13.2")
}
