// The Android part of tauri-plugin-remy-id: the sign-in sheet (Auth Tab, a Custom Tab on older
// browsers) and the Keystore-encrypted session store. androidx.browser only: no Google SDK, so
// Tauri's template Kotlin version is enough.
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "net.ubuntusoftware.remyid.plugin"
    compileSdk = 36
    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget = JvmTarget.JVM_17 }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    // Auth Tab (AuthTabIntent, Chrome 137+) and Custom Tabs
    implementation("androidx.browser:browser:1.9.0")
    implementation(project(":tauri-android"))
}
