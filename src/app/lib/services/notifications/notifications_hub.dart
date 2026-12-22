import 'dart:async';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';

class NotificationsHub {
  NotificationsHub._();

  static final plugin = FlutterLocalNotificationsPlugin();
  static final _taps = StreamController<String>.broadcast();
  static Future<void>? _init;

  static Stream<String> get taps => _taps.stream;

  static Future<void> ensureInitialized() => _init ??= _initialize().catchError((Object e) {
        _init = null;
        throw e;
      });

  static Future<void> _initialize() async {
    await plugin.initialize(
      settings: const InitializationSettings(android: AndroidInitializationSettings('@mipmap/ic_launcher')),
      onDidReceiveNotificationResponse: (response) {
        final payload = response.payload;
        if (payload != null && payload.isNotEmpty) _taps.add(payload);
      },
    );
  }
}
