package com.jarvis.jarvis

import android.app.NotificationManager
import android.app.role.RoleManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.UUID

class MainActivity : FlutterActivity() {
    companion object {
        var pendingAssistantTrigger = false
    }

    private val channelName = "jarvis/accessibility"
    private val assistantChannelName = "jarvis/assistant"
    private val alertsChannelName = "jarvis/alerts"
    private val shareChannelName = "jarvis/share"
    private val maxSharedBytes = 21L * 1024 * 1024
    private var pendingShare: Map<String, Any?>? = null

    override fun onCreate(savedInstanceState: android.os.Bundle?) {
        super.onCreate(savedInstanceState)
        captureShare(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureShare(intent)
    }

    private fun captureShare(intent: Intent?) {
        if (intent == null) return
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
        val uris = ArrayList<Uri>()
        if (action == Intent.ACTION_SEND) {
            val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            }
            if (single != null) uris.add(single)
        } else {
            val many = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
            }
            if (many != null) uris.addAll(many)
        }
        val files = ArrayList<Map<String, Any?>>()
        for (uri in uris.take(8)) {
            copyShared(uri)?.let { files.add(it) }
        }
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        if (files.isEmpty() && text.isNullOrBlank()) return
        pendingShare = mapOf("text" to text, "files" to files)
        intent.action = Intent.ACTION_MAIN
        intent.removeExtra(Intent.EXTRA_STREAM)
        intent.removeExtra(Intent.EXTRA_TEXT)
    }

    private fun copyShared(uri: Uri): Map<String, Any?>? {
        return try {
            var name = "attachment"
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (index >= 0) cursor.getString(index)?.let { name = it }
                }
            }
            val dir = File(cacheDir, "shared").apply { mkdirs() }
            val target = File(dir, "${UUID.randomUUID()}_${name.replace(Regex("[^A-Za-z0-9._-]"), "_")}")
            var copied = 0L
            contentResolver.openInputStream(uri)?.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        copied += read
                        if (copied > maxSharedBytes) break
                        output.write(buffer, 0, read)
                    }
                }
            } ?: return null
            if (copied > maxSharedBytes) {
                target.delete()
                return null
            }
            mapOf("path" to target.absolutePath, "name" to name, "mime" to contentResolver.getType(uri))
        } catch (e: Exception) {
            null
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        configureAssistantChannel(flutterEngine)
        configureAlertsChannel(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, shareChannelName).setMethodCallHandler { call, result ->
            when (call.method) {
                "consumeShare" -> {
                    val share = pendingShare
                    pendingShare = null
                    result.success(share)
                }
                else -> result.notImplemented()
            }
        }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, channelName).setMethodCallHandler { call, result ->
            val service = JarvisAccessibilityService.instance
            when (call.method) {
                "isEnabled" -> result.success(service != null)
                "openSettings" -> {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    result.success(null)
                }
                "readScreen" -> {
                    if (service == null) {
                        result.error("UNAVAILABLE", "Accessibility service is not enabled", null)
                    } else {
                        result.success(service.readScreen())
                    }
                }
                "tapNode" -> {
                    if (service == null) {
                        result.error("UNAVAILABLE", "Accessibility service is not enabled", null)
                    } else {
                        result.success(service.tapNode(call.argument("viewId"), call.argument("text")))
                    }
                }
                "foregroundPackage" -> result.success(service?.foregroundPackage())
                "tapAt" -> {
                    if (service == null) {
                        result.error("UNAVAILABLE", "Accessibility service is not enabled", null)
                    } else {
                        val x = call.argument<Int>("x") ?: 0
                        val y = call.argument<Int>("y") ?: 0
                        result.success(service.tapAt(x, y))
                    }
                }
                "typeText" -> {
                    if (service == null) {
                        result.error("UNAVAILABLE", "Accessibility service is not enabled", null)
                    } else {
                        val value = call.argument<String>("value") ?: ""
                        result.success(service.typeText(call.argument("viewId"), call.argument("text"), value))
                    }
                }
                "swipe" -> {
                    if (service == null) {
                        result.error("UNAVAILABLE", "Accessibility service is not enabled", null)
                    } else {
                        val x1 = call.argument<Int>("x1") ?: 0
                        val y1 = call.argument<Int>("y1") ?: 0
                        val x2 = call.argument<Int>("x2") ?: 0
                        val y2 = call.argument<Int>("y2") ?: 0
                        val durationMs = (call.argument<Int>("durationMs") ?: 300).toLong()
                        result.success(service.swipe(x1, y1, x2, y2, durationMs))
                    }
                }
                "pressBack" -> result.success(service?.pressBack() ?: false)
                "pressHome" -> result.success(service?.pressHome() ?: false)
                "pressRecents" -> result.success(service?.pressRecents() ?: false)
                else -> result.notImplemented()
            }
        }
    }

    private fun openSettings(action: String, withPackage: Boolean): Boolean {
        return try {
            val intent = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (withPackage) intent.data = Uri.parse("package:$packageName")
            startActivity(intent)
            true
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            } catch (e2: Exception) {
                false
            }
        }
    }

    private fun configureAlertsChannel(flutterEngine: FlutterEngine) {
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, alertsChannelName).setMethodCallHandler { call, result ->
            when (call.method) {
                "canUseFullScreenIntent" -> {
                    if (Build.VERSION.SDK_INT >= 34) {
                        result.success(getSystemService(NotificationManager::class.java).canUseFullScreenIntent())
                    } else {
                        result.success(true)
                    }
                }
                "openFullScreenSettings" -> {
                    if (Build.VERSION.SDK_INT >= 34) {
                        result.success(openSettings(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, true))
                    } else {
                        result.success(true)
                    }
                }
                "isIgnoringBatteryOptimizations" -> {
                    result.success(getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
                }
                "openBatterySettings" -> {
                    result.success(openSettings(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, true))
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun configureAssistantChannel(flutterEngine: FlutterEngine) {
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, assistantChannelName).setMethodCallHandler { call, result ->
            when (call.method) {
                "isSupported" -> result.success(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                "isDefaultAssistant" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val roleManager = getSystemService(RoleManager::class.java)
                        result.success(roleManager?.isRoleHeld(RoleManager.ROLE_ASSISTANT) ?: false)
                    } else {
                        result.success(false)
                    }
                }
                "requestDefaultAssistant" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val roleManager = getSystemService(RoleManager::class.java)
                        if (roleManager != null && roleManager.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
                            startActivity(roleManager.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT))
                        }
                    }
                    result.success(null)
                }
                "consumeAssistantTrigger" -> {
                    val triggered = pendingAssistantTrigger
                    pendingAssistantTrigger = false
                    result.success(triggered)
                }
                else -> result.notImplemented()
            }
        }
    }
}
