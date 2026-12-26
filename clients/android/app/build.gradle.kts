import java.net.IDN
import java.net.URI
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val signingFile = providers.environmentVariable("LANTERN_ANDROID_SIGNING_FILE").orNull?.let(::file)
val releaseSigning = signingFile?.inputStream()?.use { input -> Properties().apply { load(input) } }
val appVersionCode = providers.gradleProperty("lanternVersionCode").orElse("1").get().toInt()
val appVersionName = providers.gradleProperty("lanternVersionName").orElse("0.1.0-native").get()
val homeServer = providers.gradleProperty("lanternHomeServer").orElse("").get().trim().takeIf(String::isNotEmpty)?.also { value ->
    val uri = runCatching { URI(value) }.getOrNull()
    val host = uri?.host?.let { runCatching { IDN.toASCII(it.removePrefix("[").removeSuffix("]"), IDN.USE_STD3_ASCII_RULES) }.getOrNull() }
    require(uri != null && uri.scheme.equals("https", ignoreCase = true) && !host.isNullOrEmpty() && !host.endsWith('.') &&
        uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
        uri.rawPath in listOf("", "/") && (uri.port == -1 || uri.port in 1..65535)) {
        "lanternHomeServer must be an HTTPS origin without credentials, a path, query or fragment."
    }
}.orEmpty()

require(appVersionCode in 1..2100000000) { "lanternVersionCode must be between 1 and 2100000000." }
if (releaseSigning != null) {
    require(appVersionCode > 1 && Regex("""[0-9]{4}\.(?:[1-9]|1[0-2])\.[1-9][0-9]*(?:\.[1-9][0-9]*)?""").matches(appVersionName)) {
        "A signed Lantern release requires a version code above 1 and a calendar version name."
    }
}

android {
    namespace = "local.lantern.client"
    compileSdk = 37

    defaultConfig {
        applicationId = "local.lantern.client"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "HOME_SERVER", "\"$homeServer\"")
    }

    buildFeatures.buildConfig = true
    buildFeatures.compose = true

    if (releaseSigning != null) {
        signingConfigs.create("lanternRelease") {
            fun property(key: String) = requireNotNull(releaseSigning.getProperty(key)?.takeIf(String::isNotEmpty)) {
                "Lantern signing properties are missing $key."
            }
            storeFile = file(property("storeFile"))
            storePassword = property("storePassword")
            keyAlias = property("keyAlias")
            keyPassword = releaseSigning.getProperty("keyPassword") ?: property("storePassword")
            storeType = "PKCS12"
        }
    }

    buildTypes {
        debug {
            buildConfigField("boolean", "DESIGN_GALLERY", "true")
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("lanternRelease")
            buildConfigField("boolean", "DESIGN_GALLERY", "false")
        }
        create("releaseLike") {
            initWith(getByName("release"))
            isDebuggable = false
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
            buildConfigField("boolean", "DESIGN_GALLERY", "true")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        unitTests.isReturnDefaultValues = false
        // Optional disk-backed temp directory for test JVMs (-PlanternTmpDir=...).
        unitTests.all { test ->
            providers.gradleProperty("lanternTmpDir").orNull?.let { test.systemProperty("java.io.tmpdir", it) }
        }
    }
    lint {
        abortOnError = true
        warningsAsErrors = false
        checkDependencies = false
        // Version-currency checks need network metadata; versions are pinned deliberately.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module", "META-INF/versions/9/OSGI-INF/MANIFEST.MF")
    }
}

androidComponents {
    beforeVariants(selector().withBuildType("release")) { variant ->
        variant.enable = releaseSigning != null
    }
}

dependencies {
    val media3 = "1.11.1"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-ui:$media3")
    implementation("androidx.media3:media3-datasource-okhttp:$media3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation(platform("androidx.compose:compose-bom:2026.09.00"))
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("io.coil-kt.coil3:coil-compose:3.6.3")
    implementation("androidx.profileinstaller:profileinstaller:1.4.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20261213")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
