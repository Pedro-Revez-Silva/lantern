-dontobfuscate
-keepattributes SourceFile,LineNumberTable,Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations,AnnotationDefault

-keep class !local.lantern.client.ui.gallery.**,local.lantern.client.** { *; }

-keep class androidx.media3.exoplayer.hls.HlsMediaSource$Factory {
    <init>(androidx.media3.datasource.DataSource$Factory);
}
-keep class * implements androidx.media3.exoplayer.Renderer { <init>(...); }
-keep class * implements androidx.media3.extractor.Extractor { <init>(...); }
-keep class * implements androidx.media3.decoder.Decoder { <init>(...); }
-keepclassmembers class androidx.media3.** {
    @androidx.media3.common.util.UnstableApi <fields>;
    native <methods>;
}
-dontwarn androidx.media3.**

-keepnames class okhttp3.internal.publicsuffix.PublicSuffixDatabase
-keepclassmembers class okhttp3.internal.platform.** { <init>(...); }
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn okio.**

-keepclassmembers class * implements androidx.compose.runtime.RememberObserver { <init>(...); }
-keepclassmembers class androidx.compose.ui.platform.AndroidCompositionLocals_androidKt { *; }
-keep class androidx.compose.ui.platform.ComposeView { <init>(...); }
-keep class androidx.profileinstaller.ProfileInstallReceiver { <init>(...); }
-dontwarn androidx.compose.**
