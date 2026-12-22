import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/core/app_info.dart';
import 'package:jarvis/models/models_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/home/home_screen.dart';
import 'package:jarvis/ui/models/models_section.dart';
import 'package:jarvis/ui/settings_sheet.dart';
import 'package:jarvis/ui/theme/jarvis_theme.dart';
import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:package_info_plus/package_info_plus.dart';

import 'support/harness.dart';
import 'support/home_rig.dart';

ProviderInfo provider(String id, String type, Map<String, Object?> health, {bool isDefault = false}) =>
    ProviderInfo.fromJson({'id': id, 'type': type, 'enabled': true, 'isDefault': isDefault, 'keyConfigured': true, 'health': health});

final providers = [
  provider('claude-cli', 'claude-cli', {'state': 'ok', 'latencyMs': 840, 'modelCount': 3, 'detail': 'claude 2.1.332, logged in'}, isDefault: true),
  provider('anthropic', 'anthropic', {'state': 'ok', 'latencyMs': 120, 'modelCount': 5}),
  provider('cli-out', 'claude-cli', {'state': 'down', 'error': 'Claude CLI is not logged in.', 'detail': 'claude 2.1.332, not logged in'}),
];

class ModelsFake extends FakeModels {
  ModelsFake(this.list) : super(const ModelsState());
  final List<ProviderInfo> list;

  @override
  ModelsState build() => ModelsState(supported: true, loadedOnce: true, providers: list, roles: const RoleAssignments(fast: 'a/b', deep: 'a/c'));
}

List<Override> rigWith(HomeRig rig, ModelsFake models) => [...rig.overrides]
  ..removeAt(8)
  ..add(modelsControllerProvider.overrideWith(() => models));

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('provider health detail', () {
    test('parses and tidies the optional detail', () {
      expect(ProviderHealth.fromJson({'state': 'ok', 'detail': '  claude 2.1.332,\n logged in '}).detail, 'claude 2.1.332, logged in');
      expect(ProviderHealth.fromJson({'state': 'ok'}).detail, isNull);
      expect(ProviderHealth.fromJson({'state': 'ok', 'detail': '   '}).detail, isNull);
      expect(ProviderHealth.fromJson({'state': 'ok', 'detail': 42}).detail, isNull);
      expect(ProviderHealth.fromJson({'state': 'ok', 'detail': 'x' * 300}).detail!.length, 120);
    });

    testWidgets('the Models section shows it under the provider and tolerates its absence', (tester) async {
      final rig = HomeRig();
      await tester.pumpWidget(harnessApp(
        const Scaffold(body: SingleChildScrollView(child: ModelsSettingsSection())),
        rigWith(rig, ModelsFake(providers)),
        serverVersion: '1.0.0',
      ));
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byKey(const ValueKey('provider-claude-cli')), matching: find.text('claude 2.1.332, logged in')), findsOneWidget);
      expect(find.byKey(const ValueKey('provider-detail-claude-cli')), findsOneWidget);
      expect(find.byKey(const ValueKey('provider-detail-anthropic')), findsNothing);
      expect(find.descendant(of: find.byKey(const ValueKey('provider-anthropic')), matching: find.textContaining('5 models')), findsOneWidget);
      expect(find.text('claude 2.1.332, not logged in'), findsOneWidget);
      expect(find.byKey(const ValueKey('models-server-version')), findsOneWidget);
      expect(find.text('Server 1.0.0'), findsOneWidget);
    });

    testWidgets('the Models section shows no server line when the server does not report a version', (tester) async {
      final rig = HomeRig();
      await tester.pumpWidget(harnessApp(const Scaffold(body: SingleChildScrollView(child: ModelsSettingsSection())), rigWith(rig, ModelsFake(providers))));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('models-server-version')), findsNothing);
    });

    testWidgets('the Home status card lists providers that report detail and the server version', (tester) async {
      final rig = HomeRig();
      await tester.pumpWidget(harnessApp(
        const Scaffold(body: SingleChildScrollView(child: StatusCard())),
        rigWith(rig, ModelsFake(providers)),
        serverVersion: '1.0.0',
      ));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('status-provider-claude-cli')), findsOneWidget);
      expect(find.text('claude 2.1.332, logged in'), findsOneWidget);
      expect(find.byKey(const ValueKey('status-provider-cli-out')), findsOneWidget);
      expect(find.byKey(const ValueKey('status-provider-anthropic')), findsNothing);
      expect(find.byKey(const ValueKey('status-server-version')), findsOneWidget);
      expect(find.text('1.0.0'), findsOneWidget);
    });

    testWidgets('the Home status card is unchanged for an older server without detail or version', (tester) async {
      final rig = HomeRig();
      await tester.pumpWidget(harnessApp(
        const Scaffold(body: SingleChildScrollView(child: StatusCard())),
        rigWith(rig, ModelsFake([provider('anthropic', 'anthropic', {'state': 'ok'})])),
      ));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('status-server-version')), findsNothing);
      expect(find.byKey(const ValueKey('status-provider-anthropic')), findsNothing);
      expect(find.byKey(const ValueKey('status-fast')), findsOneWidget);
    });
  });

  group('versions', () {
    test('the server version comes from the root document', () {
      expect(parseServerVersion('{"name":"Jarvis","version":"1.0.0","status":"running"}'), '1.0.0');
      expect(parseServerVersion('{"name":"Jarvis"}'), isNull);
      expect(parseServerVersion('{"version":7}'), isNull);
      expect(parseServerVersion('<html></html>'), isNull);
      expect(parseServerVersion('[]'), isNull);
      expect(parseServerVersion('{"version":"  "}'), isNull);
    });

    test('pubspec carries 1.1.0+2', () {
      final line = File('pubspec.yaml').readAsLinesSync().firstWhere((l) => l.startsWith('version:'));
      expect(line, 'version: 1.1.0+2');
    });

    test('the app version is read from the installed package', () async {
      PackageInfo.setMockInitialValues(appName: 'jarvis', packageName: 'com.jarvis.jarvis', version: '1.1.0', buildNumber: '2', buildSignature: '');
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final version = await container.read(appVersionProvider.future);
      expect(version.name, '1.1.0');
      expect(version.build, '2');
      expect(version.label, '1.1.0 (2)');
    });

    testWidgets('Settings has an About section with both versions and a licenses entry', (tester) async {
      tester.view.physicalSize = const Size(1080, 2340);
      tester.view.devicePixelRatio = 3.0;
      addTearDown(tester.view.reset);
      final rig = HomeRig();
      await tester.pumpWidget(harnessApp(const Scaffold(body: SettingsSheet()), rig.overrides, serverVersion: '1.0.0'));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(find.byKey(const ValueKey('settings-about')), 300, scrollable: find.byType(Scrollable).first);
      await tester.pumpAndSettle();
      expect(find.text('ABOUT'), findsOneWidget);
      expect(find.descendant(of: find.byKey(const ValueKey('about-app-version')), matching: find.text('1.1.0 (2)')), findsOneWidget);
      expect(find.descendant(of: find.byKey(const ValueKey('about-server-version')), matching: find.text('1.0.0')), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('about-licenses')));
      await tester.pumpAndSettle();
      expect(find.byType(LicensePage), findsOneWidget);
      expect(find.text('Jarvis'), findsWidgets);
      expect(find.text('1.1.0 (2)'), findsWidgets);
    });

    testWidgets('About says so when the server is offline or does not report a version', (tester) async {
      tester.view.physicalSize = const Size(1080, 2340);
      tester.view.devicePixelRatio = 3.0;
      addTearDown(tester.view.reset);
      final rig = HomeRig(connection: const ConnectionState(status: ConnectionStatus.disconnected));
      await tester.pumpWidget(harnessApp(const Scaffold(body: SettingsSheet()), rig.overrides));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(find.byKey(const ValueKey('settings-about')), 300, scrollable: find.byType(Scrollable).first);
      expect(find.descendant(of: find.byKey(const ValueKey('about-server-version')), matching: find.text('Not connected')), findsOneWidget);

      final connected = HomeRig();
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(harnessApp(const Scaffold(body: SettingsSheet()), connected.overrides));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(find.byKey(const ValueKey('settings-about')), 300, scrollable: find.byType(Scrollable).first);
      expect(find.descendant(of: find.byKey(const ValueKey('about-server-version')), matching: find.text('Not reported')), findsOneWidget);
    });
  });

  group('holographic core', () {
    Widget core(CoreState state, {bool reduced = false}) => harnessApp(
          Scaffold(body: Center(child: HoloCore(size: 48, state: state))),
          [],
          disableAnimations: reduced,
        );

    testWidgets('animates while working', (tester) async {
      await tester.pumpWidget(core(CoreState.thinking));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('stays still when the system asks for reduced motion', (tester) async {
      await tester.pumpWidget(core(CoreState.thinking, reduced: true));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isFalse);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(core(CoreState.idle, reduced: true));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isFalse);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('picks motion back up when the setting turns off', (tester) async {
      await tester.pumpWidget(core(CoreState.thinking, reduced: true));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isFalse);
      await tester.pumpWidget(core(CoreState.thinking));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('stops in the background and resumes in the foreground', (tester) async {
      await tester.pumpWidget(core(CoreState.thinking));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isFalse);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('offline and error render a static frame and describe themselves', (tester) async {
      final handle = tester.ensureSemantics();
      await tester.pumpWidget(core(CoreState.offline));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isFalse);
      expect(find.bySemanticsLabel('Jarvis is offline'), findsOneWidget);
      await tester.pumpWidget(core(CoreState.error));
      expect(find.bySemanticsLabel('Jarvis has a problem'), findsOneWidget);
      handle.dispose();
      await tester.pumpWidget(const SizedBox());
    });
  });
}
