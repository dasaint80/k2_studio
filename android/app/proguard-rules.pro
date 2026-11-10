# OkHttp and Media3 ship their own consumer rules. Keep our workers (instantiated by name).
-keep class com.k2studio.app.** extends androidx.work.ListenableWorker { *; }
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
