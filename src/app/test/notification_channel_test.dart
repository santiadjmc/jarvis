import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_platform.dart';
import 'package:timezone/data/latest.dart' as tzdata;

const channel = MethodChannel('dexterous.com/flutter/local_notifications');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final calls = <MethodCall>[];

  setUpAll(tzdata.initializeTimeZones);

  setUp(() {
    calls.clear();
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      switch (call.method) {
        case 'initialize':
        case 'areNotificationsEnabled':
        case 'canScheduleExactNotifications':
        case 'requestNotificationsPermission':
        case 'requestExactAlarmsPermission':
          return true;
        case 'getActiveNotifications':
          return <Map<String, Object?>>[];
        default:
          return null;
      }
    });
  });

  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, null);
  });

  test('scheduling a briefing reaches the plugin with the exact alarm mode and full payload', () async {
    final platform = LocalNotificationsPlatform(supported: true);
    final when = DateTime.utc(DateTime.now().year + 1, 1, 15, 7, 30);
    final at = when.millisecondsSinceEpoch;
    await platform.armAlarms(
      [AlarmSpec(id: 41001, atMs: at, title: 'Good morning', body: 'Three things today', payload: 'briefing:morning')],
      const [41002],
      exact: true,
    );

    expect(calls.map((c) => c.method), containsAllInOrder(['initialize', 'cancel', 'zonedSchedule']));
    final scheduled = calls.firstWhere((c) => c.method == 'zonedSchedule').arguments as Map<Object?, Object?>;
    expect(scheduled['id'], 41001);
    expect(scheduled['title'], 'Good morning');
    expect(scheduled['body'], 'Three things today');
    expect(scheduled['payload'], 'briefing:morning');
    expect(scheduled['scheduledDateTimeISO8601'], when.toIso8601String());
    final details = scheduled['platformSpecifics'] as Map<Object?, Object?>;
    expect(details['scheduleMode'], 'exactAllowWhileIdle');
    expect(details['channelId'], briefingChannelId);
    expect(details['category'], 'reminder');
    expect((details['styleInformation'] as Map<Object?, Object?>)['bigText'], 'Three things today');
  });

  test('inexact scheduling and permission checks use the same channel', () async {
    final platform = LocalNotificationsPlatform(supported: true);
    await platform.armAlarms(
      [AlarmSpec(id: 41002, atMs: DateTime.utc(DateTime.now().year + 1, 1, 15, 18, 30).millisecondsSinceEpoch, title: 'Evening', body: 'Wrap-up', payload: 'briefing:evening')],
      const [],
      exact: false,
    );
    final scheduled = calls.firstWhere((c) => c.method == 'zonedSchedule').arguments as Map<Object?, Object?>;
    expect((scheduled['platformSpecifics'] as Map<Object?, Object?>)['scheduleMode'], 'inexactAllowWhileIdle');

    final status = await platform.status();
    expect(status, BriefingPermissions.granted);
  });

  test('an unsupported platform never touches the plugin', () async {
    final platform = LocalNotificationsPlatform(supported: false);
    await platform.armAlarms(
      [AlarmSpec(id: 1, atMs: 0, title: 't', body: 'b', payload: 'p')],
      const [],
      exact: true,
    );
    expect(calls, isEmpty);
  });
}
