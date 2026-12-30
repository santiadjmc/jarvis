import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

import '../../control/kill_switch.dart';

const controlStopButtonId = 'jarvis_control_stop';
const _stopButton = NotificationButton(id: controlStopButtonId, text: 'STOP');

@pragma('vm:entry-point')
void jarvisForegroundTaskCallback() {
  FlutterForegroundTask.setTaskHandler(_JarvisTaskHandler());
}

class _JarvisTaskHandler extends TaskHandler {
  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {}

  @override
  void onRepeatEvent(DateTime timestamp) {}

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {}

  @override
  void onNotificationButtonPressed(String id) {
    if (id != controlStopButtonId) return;
    unawaited(_stopControl());
  }

  Future<void> _stopControl() async {
    await KillSwitch.trigger('notification');
    FlutterForegroundTask.sendDataToMain({'control': 'killed'});
    try {
      await FlutterForegroundTask.updateService(
        notificationTitle: 'Jarvis',
        notificationText: BackgroundConnectionService.stoppedText,
        notificationButtons: const [],
      );
    } catch (_) {
      return;
    }
  }

  @override
  void onNotificationPressed() {
    FlutterForegroundTask.launchApp('/');
  }

  @override
  void onNotificationDismissed() {}
}

class BackgroundConnectionService {
  BackgroundConnectionService._();

  static bool _initialized = false;
  static const stoppedText = 'Device control is stopped. Resume it in Permissions & control.';
  static String _lastText = 'Connected';
  static bool _controlStopped = false;

  static bool get _supported => !kIsWeb && Platform.isAndroid;

  static void init() {
    if (!_supported || _initialized) return;
    _initialized = true;
    FlutterForegroundTask.initCommunicationPort();
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(
        channelId: 'jarvis_connection',
        channelName: 'Jarvis connection',
        channelDescription: 'Keeps Jarvis connected in the background so it can reach this device anytime.',
        onlyAlertOnce: true,
      ),
      iosNotificationOptions: const IOSNotificationOptions(
        showNotification: false,
        playSound: false,
      ),
      foregroundTaskOptions: ForegroundTaskOptions(
        eventAction: ForegroundTaskEventAction.nothing(),
        autoRunOnBoot: false,
        autoRunOnMyPackageReplaced: false,
        allowWakeLock: true,
        allowWifiLock: true,
      ),
    );
  }

  static bool _permissionsRequested = false;

  /// Asks for the notification permission at most once per app run, instead of
  /// re-prompting on every reconnect.
  static Future<void> requestPermissions() async {
    if (!_supported || _permissionsRequested) return;
    _permissionsRequested = true;
    final permission = await FlutterForegroundTask.checkNotificationPermission();
    if (permission != NotificationPermission.granted) {
      await FlutterForegroundTask.requestNotificationPermission();
    }
  }

  static Future<void> start({required String text}) async {
    if (!_supported) return;
    init();
    _lastText = text;
    _controlStopped = (await KillSwitch.read()).killed;
    final shown = _controlStopped ? stoppedText : text;
    final buttons = _controlStopped ? const <NotificationButton>[] : const [_stopButton];
    try {
      if (await FlutterForegroundTask.isRunningService) {
        await FlutterForegroundTask.updateService(
          notificationTitle: 'Jarvis',
          notificationText: shown,
          notificationButtons: buttons,
        );
        return;
      }
      await FlutterForegroundTask.startService(
        serviceId: 821,
        serviceTypes: const [ForegroundServiceTypes.dataSync],
        notificationTitle: 'Jarvis',
        notificationText: shown,
        notificationButtons: buttons,
        callback: jarvisForegroundTaskCallback,
      );
    } catch (_) {}
  }

  static Future<void> refreshControlNotification({required bool killed}) async {
    if (!_supported) return;
    _controlStopped = killed;
    try {
      if (!await FlutterForegroundTask.isRunningService) return;
      await FlutterForegroundTask.updateService(
        notificationTitle: 'Jarvis',
        notificationText: killed ? stoppedText : _lastText,
        notificationButtons: killed ? const <NotificationButton>[] : const [_stopButton],
      );
    } catch (_) {
      return;
    }
  }

  static Future<void> stop() async {
    if (!_supported) return;
    try {
      await FlutterForegroundTask.stopService();
    } catch (_) {}
  }
}
