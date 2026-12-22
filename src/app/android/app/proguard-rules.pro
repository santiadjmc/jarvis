-keepattributes Signature,*Annotation*,InnerClasses,EnclosingMethod

-keep class com.dexterous.flutterlocalnotifications.** { *; }
-keep class * extends com.google.gson.TypeAdapter
-keep class * implements com.google.gson.TypeAdapterFactory
-keep class * implements com.google.gson.JsonSerializer
-keep class * implements com.google.gson.JsonDeserializer
-keep,allowobfuscation,allowshrinking class com.google.gson.reflect.TypeToken
-keep,allowobfuscation,allowshrinking class * extends com.google.gson.reflect.TypeToken
-keepclassmembers,allowobfuscation class * {
  @com.google.gson.annotations.SerializedName <fields>;
}

-keep class com.it_nomads.fluttersecurestorage.** { *; }
-keep class com.google.crypto.tink.** { *; }
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
-dontwarn com.google.crypto.tink.**

-keep class co.quis.flutter_contacts.** { *; }
-keep class com.baseflow.geolocator.** { *; }
-keep class com.csdcorp.speech_to_text.** { *; }
-keep class com.eyedeadevelopment.fluttertts.** { *; }
-keep class com.github.dart_lang.jni.** { *; }
-keep class com.github.dart_lang.jni_flutter.** { *; }
-keep class com.khaledhossameldin.telephony_sms.** { *; }
-keep class com.mr.flutter.plugin.filepicker.** { *; }
-keep class com.pravera.flutter_foreground_task.** { *; }
-keep class com.ryanheise.audio_session.** { *; }
-keep class com.ryanheise.just_audio.** { *; }
-keep class com.sharmadhiraj.installed_apps.** { *; }
-keep class com.sumanrajpathak.flutterphonedialer.** { *; }
-keep class dev.fluttercommunity.plus.** { *; }
-keep class io.flutter.plugins.imagepicker.** { *; }
-keep class io.flutter.plugins.sharedpreferences.** { *; }
-keep class io.flutter.plugins.urllauncher.** { *; }

-keep class com.jarvis.jarvis.** { *; }

-dontwarn com.google.android.play.core.**
