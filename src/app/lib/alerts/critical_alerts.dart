import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

import '../services/notifications/notifications_hub.dart';
import 'ack_queue.dart';
import 'alert_models.dart';

const criticalChannelId = 'jarvis_alerts_critical';
const alertPayloadPrefix = 'alert:';
const ackActionId = 'alert_ack';
const snoozeActionId = 'alert_snooze';
const _bypassKey = 'jarvis.critical_channel_bypass';

class AlertRef {
  const AlertRef({required this.id, required this.title, this.ackToken});

  final String id;
  final String title;
  final String? ackToken;

  String encode() => '$alertPayloadPrefix${jsonEncode({'id': id, 'title': title, 'ackToken': ackToken})}';

  static AlertRef? decode(String? payload) {
    if (payload == null || !payload.startsWith(alertPayloadPrefix)) return null;
    try {
      final map = jsonDecode(payload.substring(alertPayloadPrefix.length)) as Map<String, dynamic>;
      final id = map['id'] as String?;
      if (id == null || id.isEmpty) return null;
      return AlertRef(id: id, title: map['title'] as String? ?? 'Jarvis alert', ackToken: map['ackToken'] as String?);
    } catch (_) {
      return null;
    }
  }

  static AlertRef? fromPushData(Map<String, dynamic> data) {
    if (data['type'] != 'alert') return null;
    final id = data['alertId'];
    if (id is! String || id.isEmpty) return null;
    final token = data['ackToken'];
    return AlertRef(
      id: id,
      title: (data['title'] as String?) ?? 'Jarvis alert',
      ackToken: token is String && token.isNotEmpty ? token : null,
    );
  }
}

class CriticalAlerts {
  CriticalAlerts._();

  static AndroidFlutterLocalNotificationsPlugin? get _android =>
      NotificationsHub.plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  static int notificationId(String alertId) => alertId.hashCode & 0x7fffffff;

  static Future<void> ensureChannel() async {
    await NotificationsHub.ensureInitialized();
    final android = _android;
    if (android == null) return;
    final bypass = await android.hasNotificationPolicyAccess() ?? false;
    final prefs = await SharedPreferences.getInstance();
    final created = prefs.getBool(_bypassKey);
    if (created != null && created == bypass) return;
    if (created == false && bypass) await android.deleteNotificationChannel(channelId: criticalChannelId);
    await android.createNotificationChannel(AndroidNotificationChannel(
      criticalChannelId,
      'Critical alerts',
      description: 'Urgent alerts that need an acknowledgement',
      importance: Importance.max,
      bypassDnd: bypass,
      playSound: true,
      sound: const UriAndroidNotificationSound('content://settings/system/alarm_alert'),
      audioAttributesUsage: AudioAttributesUsage.alarm,
      enableVibration: true,
      vibrationPattern: Int64List.fromList([0, 600, 300, 600, 300, 600]),
    ));
    await prefs.setBool(_bypassKey, bypass);
  }

  static Future<void> show(AlertRef alert, {String? body}) async {
    await ensureChannel();
    await NotificationsHub.plugin.show(
      id: notificationId(alert.id),
      title: alert.title,
      body: body ?? 'Needs your acknowledgement',
      payload: alert.encode(),
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          criticalChannelId,
          'Critical alerts',
          channelDescription: 'Urgent alerts that need an acknowledgement',
          importance: Importance.max,
          priority: Priority.max,
          category: AndroidNotificationCategory.alarm,
          fullScreenIntent: true,
          ongoing: true,
          autoCancel: false,
          visibility: NotificationVisibility.public,
          audioAttributesUsage: AudioAttributesUsage.alarm,
          additionalFlags: Int32List.fromList([4]),
          actions: const [
            AndroidNotificationAction(ackActionId, 'Acknowledge'),
            AndroidNotificationAction(snoozeActionId, 'Snooze 15m'),
          ],
        ),
      ),
    );
  }

  static Future<void> showFromPush(Map<String, dynamic> data) async {
    final alert = AlertRef.fromPushData(data);
    if (alert != null) await show(alert);
  }

  static Future<void> cancel(String alertId) async {
    await NotificationsHub.ensureInitialized();
    await NotificationsHub.plugin.cancel(id: notificationId(alertId));
  }
}

Future<bool> queueNotificationAction(NotificationResponse response) async {
  final alert = AlertRef.decode(response.payload);
  final action = response.actionId;
  if (alert == null || isLocalTestAlert(alert.id)) return false;
  if (action != ackActionId && action != snoozeActionId) return false;
  await AckQueue.enqueue(buildAckFrame(
    id: const Uuid().v4(),
    alertId: alert.id,
    action: action == snoozeActionId ? 'snooze' : 'ack',
    ackToken: alert.ackToken,
    snoozeMs: action == snoozeActionId ? 15 * 60 * 1000 : null,
  ));
  try {
    await CriticalAlerts.cancel(alert.id);
  } catch (_) {}
  return true;
}

@pragma('vm:entry-point')
Future<void> alertNotificationBackground(NotificationResponse response) async {
  await queueNotificationAction(response);
}
