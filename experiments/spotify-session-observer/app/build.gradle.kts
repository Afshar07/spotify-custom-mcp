plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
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
        versionCode = 8
        versionName = "0.3.1"
    }

    buildFeatures { buildConfig = true }
    testOptions { unitTests.isIncludeAndroidResources = true }

    buildTypes {
        release {
            isMinifyEnabled = false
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
    // Pinned to a core-ktx release compatible with compileSdk 35.
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.work:work-runtime:2.10.0")
    testImplementation("org.robolectric:robolectric:4.14.1")
    testImplementation("junit:junit:4.13.2")
}
