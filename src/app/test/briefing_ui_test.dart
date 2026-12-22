import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_controller.dart';
import 'package:jarvis/briefing/briefing_platform.dart';
import 'package:jarvis/briefing/briefing_settings.dart';
import 'package:jarvis/ui/briefing/briefing_settings_screen.dart';
import 'package:jarvis/ui/shell/app_shell.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/harness.dart';
import 'support/home_rig.dart';
import 'support/phone.dart';

Future<ProviderContainer> pumpSettings(WidgetTester tester, HomeRig rig) async {
  useTallPhone(tester);
  await tester.pumpWidget(harnessApp(const BriefingSettingsScreen(), rig.overrides));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  return ProviderScope.containerOf(tester.element(find.byType(BriefingSettingsScreen)));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('opening the screen asks for nothing', (tester) async {
    final rig = HomeRig();
    await pumpSettings(tester, rig);
    expect(rig.platform.requests, isEmpty);
    expect(find.text('Morning briefing'), findsOneWidget);
    expect(find.text('Evening wrap-up'), findsOneWidget);
    expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('morning-switch'))).value, false);
    expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('speak-switch'))).value, false);
    expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('quiet-switch'))).value, true);
  });

  testWidgets('turning on the morning briefing asks for permission, once', (tester) async {
    final rig = HomeRig();
    final container = await pumpSettings(tester, rig);
    await tester.tap(find.byKey(const ValueKey('morning-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(rig.platform.requests, [(notifications: true, exact: true)]);
    expect(container.read(briefingControllerProvider).settings.morning.enabled, true);
    expect(find.byKey(const ValueKey('notifications-blocked')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('notify-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(rig.platform.requests.length, 1);
  });

  testWidgets('blocked notifications are explained with a way to allow them', (tester) async {
    final rig = HomeRig();
    rig.platform.permissions = const BriefingPermissions(notifications: false, exactAlarms: false);
    await pumpSettings(tester, rig);
    await tester.tap(find.byKey(const ValueKey('evening-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('notifications-blocked')), findsOneWidget);
    expect(find.textContaining('Briefings still appear on Home'), findsOneWidget);
    await tester.tap(find.text('Allow'));
    await tester.pump(const Duration(milliseconds: 100));
    expect(rig.platform.settingsOpened, 1);
    expect(find.byKey(const ValueKey('notifications-blocked')), findsOneWidget);
    rig.platform.requestResult = BriefingPermissions.granted;
    await tester.tap(find.text('Allow'));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('notifications-blocked')), findsNothing);
  });

  testWidgets('missing exact alarm access is a hint, not an error', (tester) async {
    final rig = HomeRig();
    rig.platform.permissions = const BriefingPermissions(notifications: true, exactAlarms: false);
    await pumpSettings(tester, rig);
    await tester.tap(find.byKey(const ValueKey('morning-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('exact-blocked')), findsOneWidget);
    expect(find.byKey(const ValueKey('notifications-blocked')), findsNothing);
    expect(find.textContaining('a few minutes late'), findsOneWidget);
  });

  testWidgets('spoken briefings are off by default and can be switched on', (tester) async {
    final rig = HomeRig();
    final container = await pumpSettings(tester, rig);
    expect(find.textContaining("phone's own voice"), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('speak-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(container.read(briefingControllerProvider).settings.speak, true);
    expect(rig.platform.requests, isEmpty);
  });

  testWidgets('quiet hours and weather switches update the settings', (tester) async {
    final rig = HomeRig();
    final container = await pumpSettings(tester, rig);
    await tester.tap(find.byKey(const ValueKey('quiet-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.tap(find.byKey(const ValueKey('weather-switch')));
    await tester.pump(const Duration(milliseconds: 100));
    final s = container.read(briefingControllerProvider).settings;
    expect(s.quiet.enabled, false);
    expect(s.weather, false);
  });

  testWidgets('the weather location is saved when submitted', (tester) async {
    final rig = HomeRig();
    final container = await pumpSettings(tester, rig);
    await tester.enterText(find.byKey(const ValueKey('weather-location')), '  Lisbon ');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pump(const Duration(milliseconds: 100));
    expect(container.read(briefingControllerProvider).settings.weatherLocation, 'Lisbon');
  });

  testWidgets('saved settings come back when the screen reopens', (tester) async {
    SharedPreferences.setMockInitialValues({
      'jarvis.briefing.settings': const BriefingSettings(
        morning: BriefingSlot(enabled: true, time: '06:45'),
        speak: true,
        quiet: QuietHours(enabled: true, start: '23:00', end: '06:30'),
      ).encode(),
    });
    final rig = HomeRig();
    await pumpSettings(tester, rig);
    await tester.pump(const Duration(milliseconds: 100));
    expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('morning-switch'))).value, true);
    expect(find.text('06:45'), findsOneWidget);
    expect(find.text('23:00'), findsOneWidget);
    expect(find.text('06:30'), findsOneWidget);
    expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('speak-switch'))).value, true);
  });

  testWidgets('Brief me now from settings builds the card', (tester) async {
    final rig = HomeRig();
    final container = await pumpSettings(tester, rig);
    await tester.ensureVisible(find.byKey(const ValueKey('brief-now')));
    await tester.tap(find.byKey(const ValueKey('brief-now')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(container.read(briefingControllerProvider).card, isNotNull);
  });

  group('shell', () {
    Future<ProviderContainer> pumpShell(WidgetTester tester, HomeRig rig) async {
      useTallPhone(tester);
      await tester.pumpWidget(harnessApp(const AppShell(), rig.overrides));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump(const Duration(milliseconds: 100));
      return ProviderScope.containerOf(tester.element(find.byType(AppShell)));
    }

    testWidgets('lands on Home and switches to Chat and back', (tester) async {
      final rig = HomeRig();
      final container = await pumpShell(tester, rig);
      expect(container.read(shellTabProvider), ShellTab.home);
      expect(find.byKey(const ValueKey('card-coming-up')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('tab-chat')));
      await tester.pump(const Duration(milliseconds: 100));
      expect(container.read(shellTabProvider), ShellTab.chat);
      await tester.tap(find.byKey(const ValueKey('tab-home')));
      await tester.pump(const Duration(milliseconds: 100));
      expect(container.read(shellTabProvider), ShellTab.home);
    });

    testWidgets('tapping a briefing notification brings Home to the front', (tester) async {
      final rig = HomeRig();
      final container = await pumpShell(tester, rig);
      container.read(shellTabProvider.notifier).show(ShellTab.chat);
      await tester.pump();
      rig.platform.tapController.add('briefing:morning');
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump(const Duration(milliseconds: 100));
      expect(container.read(shellTabProvider), ShellTab.home);
      expect(find.byKey(const ValueKey('briefing-card')), findsOneWidget);
    });

    testWidgets('the app starting from a notification opens Home with the card', (tester) async {
      final rig = HomeRig();
      rig.platform.launch = 'briefing:morning';
      final container = await pumpShell(tester, rig);
      await tester.pump(const Duration(milliseconds: 200));
      expect(container.read(shellTabProvider), ShellTab.home);
      expect(container.read(briefingControllerProvider).card, isNotNull);
    });
  });
}
