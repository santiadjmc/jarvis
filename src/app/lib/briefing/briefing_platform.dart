import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:timezone/timezone.dart' as tz;

import '../services/notifications/notifications_hub.dart';

const briefingChannelId = 'jarvis_briefings';
const briefingPayloadPrefix = 'briefing:';

class BriefingPermissions {
  const BriefingPermissions({required this.notifications, required this.exactAlarms});

  final bool notifications;
  final bool exactAlarms;

  static const granted = BriefingPermissions(notifications: true, exactAlarms: true);

  @override
  bool operator ==(Object other) => other is BriefingPermissions && other.notifications == notifications && other.exactAlarms == exactAlarms;

  @override
  int get hashCode => Object.hash(notifications, exactAlarms);
}

class AlarmSpec {
  const AlarmSpec({required this.id, required this.atMs, required this.title, required this.body, required this.payload});

  final int id;
  final int atMs;
  final String title;
  final String body;
  final String payload;
}

abstract class BriefingPlatform {
  Stream<String> get taps;

  Future<BriefingPermissions> status();

  Future<BriefingPermissions> request({required bool notifications, required bool exact});

  Future<void> show({required int id, required String title, required String body, String? bigText, required String payload});

  Future<void> cancel(int id);

  Future<void> armAlarms(List<AlarmSpec> alarms, List<int> clear, {required bool exact});

  Future<String?> launchPayload();

  Future<bool> isShowing(int id);

  Future<void> openSettings();
}

class LocalNotificationsPlatform implements BriefingPlatform {
  LocalNotificationsPlatform({@visibleForTesting bool? supported}) : _forced = supported;

  final bool? _forced;

  bool get _supported => _forced ?? (!kIsWeb && Platform.isAndroid);

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      NotificationsHub.plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  @override
  Stream<String> get taps => NotificationsHub.taps;

  @override
  Future<BriefingPermissions> status() async {
    if (!_supported) return const BriefingPermissions(notifications: false, exactAlarms: false);
    await NotificationsHub.ensureInitialized();
    final android = _android;
    return BriefingPermissions(
      notifications: await android?.areNotificationsEnabled() ?? false,
      exactAlarms: await android?.canScheduleExactNotifications() ?? false,
    );
  }

  @override
  Future<BriefingPermissions> request({required bool notifications, required bool exact}) async {
    if (!_supported) return status();
    await NotificationsHub.ensureInitialized();
    final android = _android;
    var current = await status();
    if (notifications && !current.notifications) {
      await android?.requestNotificationsPermission();
      current = await status();
    }
    if (exact && !current.exactAlarms) {
      await android?.requestExactAlarmsPermission();
      current = await status();
    }
    return current;
  }

  NotificationDetails _details(String? bigText, String body) => NotificationDetails(
        android: AndroidNotificationDetails(
          briefingChannelId,
          'Briefings',
          channelDescription: 'Your morning and evening briefing from Jarvis',
          importance: Importance.high,
          priority: Priority.high,
          category: AndroidNotificationCategory.reminder,
          styleInformation: BigTextStyleInformation(bigText ?? body),
        ),
      );

  @override
  Future<void> show({required int id, required String title, required String body, String? bigText, required String payload}) async {
    if (!_supported) return;
    await NotificationsHub.ensureInitialized();
    await NotificationsHub.plugin.show(id: id, title: title, body: body, notificationDetails: _details(bigText, body), payload: payload);
  }

  @override
  Future<void> cancel(int id) async {
    if (!_supported) return;
    await NotificationsHub.ensureInitialized();
    await NotificationsHub.plugin.cancel(id: id);
  }

  @override
  Future<void> armAlarms(List<AlarmSpec> alarms, List<int> clear, {required bool exact}) async {
    if (!_supported) return;
    await NotificationsHub.ensureInitialized();
    final keep = {for (final a in alarms) a.id};
    for (final id in clear) {
      if (!keep.contains(id)) await NotificationsHub.plugin.cancel(id: id);
    }
    for (final a in alarms) {
      await NotificationsHub.plugin.zonedSchedule(
        id: a.id,
        scheduledDate: tz.TZDateTime.fromMillisecondsSinceEpoch(tz.UTC, a.atMs),
        notificationDetails: _details(null, a.body),
        androidScheduleMode: exact ? AndroidScheduleMode.exactAllowWhileIdle : AndroidScheduleMode.inexactAllowWhileIdle,
        title: a.title,
        body: a.body,
        payload: a.payload,
      );
    }
  }

  @override
  Future<String?> launchPayload() async {
    if (!_supported) return null;
    await NotificationsHub.ensureInitialized();
    final details = await NotificationsHub.plugin.getNotificationAppLaunchDetails();
    if (details == null || !details.didNotificationLaunchApp) return null;
    return details.notificationResponse?.payload;
  }

  @override
  Future<void> openSettings() async {
    if (!_supported) return;
    await NotificationsHub.ensureInitialized();
    await NotificationsHub.plugin.openAppNotificationSettings();
  }

  @override
  Future<bool> isShowing(int id) async {
    if (!_supported) return false;
    await NotificationsHub.ensureInitialized();
    final active = await NotificationsHub.plugin.getActiveNotifications();
    return active.any((n) => n.id == id);
  }
}

