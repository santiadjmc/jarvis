import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../services/notifications/notifications_hub.dart';
import 'critical_alerts.dart';

enum AlertPermission { notifications, dnd, fullScreen, battery }

class AlertPermissionStatus {
  const AlertPermissionStatus({this.notifications = false, this.dnd = false, this.fullScreen = false, this.battery = false});

  final bool notifications;
  final bool dnd;
  final bool fullScreen;
  final bool battery;

  bool granted(AlertPermission p) => switch (p) {
        AlertPermission.notifications => notifications,
        AlertPermission.dnd => dnd,
        AlertPermission.fullScreen => fullScreen,
        AlertPermission.battery => battery,
      };

  List<AlertPermission> get missing => [for (final p in AlertPermission.values) if (!granted(p)) p];

  bool get complete => missing.isEmpty;
}

abstract class AlertPermissionsPlatform {
  bool get supported;

  Future<AlertPermissionStatus> status();

  Future<void> fix(AlertPermission permission);

  Future<void> sendTestAlert();
}

class AndroidAlertPermissions implements AlertPermissionsPlatform {
  static const _channel = MethodChannel('jarvis/alerts');

  @override
  bool get supported => !kIsWeb && Platform.isAndroid;

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      NotificationsHub.plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  Future<bool> _flag(String method) async {
    try {
      return (await _channel.invokeMethod<bool>(method)) ?? false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<AlertPermissionStatus> status() async {
    if (!supported) return const AlertPermissionStatus();
    await NotificationsHub.ensureInitialized();
    return AlertPermissionStatus(
      notifications: await _android?.areNotificationsEnabled() ?? false,
      dnd: await _android?.hasNotificationPolicyAccess() ?? false,
      fullScreen: await _flag('canUseFullScreenIntent'),
      battery: await _flag('isIgnoringBatteryOptimizations'),
    );
  }

  @override
  Future<void> fix(AlertPermission permission) async {
    if (!supported) return;
    await NotificationsHub.ensureInitialized();
    switch (permission) {
      case AlertPermission.notifications:
        await _android?.requestNotificationsPermission();
      case AlertPermission.dnd:
        await _android?.requestNotificationPolicyAccess();
      case AlertPermission.fullScreen:
        await _flag('openFullScreenSettings');
      case AlertPermission.battery:
        await _flag('openBatterySettings');
    }
  }

  @override
  Future<void> sendTestAlert() async {
    final now = DateTime.now().millisecondsSinceEpoch;
    await CriticalAlerts.show(
      AlertRef(id: 'local-test-$now', title: 'Jarvis test alert'),
      body: 'If you can see and hear this on the lock screen, critical alerts will reach you.',
    );
  }
}

final alertPermissionsProvider = Provider<AlertPermissionsPlatform>((ref) => AndroidAlertPermissions());
