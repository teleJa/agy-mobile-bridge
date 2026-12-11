plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val configuredVersionCode = providers.gradleProperty("agymobile.versionCode")
    .orNull
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?.let { raw ->
        raw.toIntOrNull()?.takeIf { it > 0 }
            ?: error("Invalid -Pagymobile.versionCode='$raw' (expected positive integer)")
    }
    ?: 10

val configuredVersionName = providers.gradleProperty("agymobile.versionName")
    .orNull
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?: "0.7.0"

val keystoreFileEnv = System.getenv("AGY_KEYSTORE_FILE")?.trim().orEmpty()
val keystorePasswordEnv = System.getenv("AGY_KEYSTORE_PASSWORD")?.trim().orEmpty()
val keyAliasEnv = System.getenv("AGY_KEY_ALIAS")?.trim().orEmpty()
val keyPasswordEnv = System.getenv("AGY_KEY_PASSWORD")?.trim().orEmpty()
val hasPersistentSigning = keystoreFileEnv.isNotEmpty() &&
    keystorePasswordEnv.isNotEmpty() &&
    keyAliasEnv.isNotEmpty() &&
    keyPasswordEnv.isNotEmpty()

android {
    namespace = "work.tbruce.agymobile"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "work.tbruce.agymobile"
        minSdk = 26
        targetSdk = 35
        versionCode = configuredVersionCode
        versionName = configuredVersionName

        ndk {
            abiFilters += "arm64-v8a"
        }

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (hasPersistentSigning) {
            create("persistent") {
                storeFile = file(keystoreFileEnv)
                storePassword = keystorePasswordEnv
                keyAlias = keyAliasEnv
                keyPassword = keyPasswordEnv
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (hasPersistentSigning) {
                signingConfig = signingConfigs.getByName("persistent")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isDebuggable = true
            if (hasPersistentSigning) {
                signingConfig = signingConfigs.getByName("persistent")
            }
        }
    }

    buildFeatures {
        buildConfig = true
        viewBinding = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
}
