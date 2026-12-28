import 'dart:async';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../services/notifications/notifications_hub.dart';
import 'alerts_controller.dart';
import 'critical_alerts.dart';

final alertResponsesProvider = Provider<Stream<NotificationResponse>>((ref) => NotificationsHub.alertResponses);

final alertLaunchProvider = Provider<Future<NotificationResponse?> Function()>((ref) => () async {
      try {
        await NotificationsHub.ensureInitialized();
        final details = await NotificationsHub.plugin.getNotificationAppLaunchDetails();
        if (details == null || !details.didNotificationLaunchApp) return null;
        return details.notificationResponse;
      } catch (_) {
        return null;
      }
    });

final alertBridgeProvider = Provider<void>((ref) {
  final controller = ref.read(alertsControllerProvider.notifier);

  void handle(NotificationResponse? response) {
    final alert = AlertRef.decode(response?.payload);
    if (alert == null) return;
    unawaited(controller.handleNotification(alert, response?.actionId));
  }

  final sub = ref.read(alertResponsesProvider).listen(handle);
  ref.onDispose(sub.cancel);
  unawaited(ref.read(alertLaunchProvider)().then(handle));
});
