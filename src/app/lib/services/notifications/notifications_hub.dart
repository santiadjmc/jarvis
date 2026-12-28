import 'dart:async';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import '../../alerts/critical_alerts.dart';

class NotificationsHub {
  NotificationsHub._();

  static final plugin = FlutterLocalNotificationsPlugin();
  static final _taps = StreamController<String>.broadcast();
  static Future<void>? _init;

  static final _alertResponses = StreamController<NotificationResponse>.broadcast();

  static Stream<String> get taps => _taps.stream;
  static Stream<NotificationResponse> get alertResponses => _alertResponses.stream;

  static Future<void> ensureInitialized() => _init ??= _initialize().catchError((Object e) {
        _init = null;
        throw e;
      });

  static Future<void> _initialize() async {
    await plugin.initialize(
      settings: const InitializationSettings(android: AndroidInitializationSettings('@mipmap/ic_launcher')),
      onDidReceiveBackgroundNotificationResponse: alertNotificationBackground,
      onDidReceiveNotificationResponse: (response) {
        final payload = response.payload;
        if (payload != null && payload.startsWith(alertPayloadPrefix)) {
          _alertResponses.add(response);
          return;
        }
        if (payload != null && payload.isNotEmpty) _taps.add(payload);
      },
    );
  }
}
