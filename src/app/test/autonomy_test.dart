import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/autonomy/autonomy_controller.dart';
import 'package:jarvis/core/app_config.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/autonomy/autonomy_control.dart';
import 'package:jarvis/ui/settings_sheet.dart';
import 'package:jarvis/ui/theme/jarvis_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/harness.dart';
import 'support/scripted_connection.dart';

ConnectionState state({Autonomy? level = Autonomy.ask, bool? admin = true, bool reported = true, ConnectionStatus status = ConnectionStatus.connected}) =>
    ConnectionState(status: status, hasConnectedOnce: true, autonomy: level, autonomyReported: reported, admin: admin);

class FakeServer {
  FakeServer({required this.reportAutonomy, this.autonomy = 'ask', this.autoApprove = false, this.admin = true});

  final bool reportAutonomy;
  String autonomy;
  bool autoApprove;
  bool admin;
  late HttpServer http;
  final received = <Map<String, dynamic>>[];
  final sockets = <WebSocket>[];
  bool autoApproveFirst = false;

  Future<void> start() async {
    http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    http.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request);
      sockets.add(socket);
      socket.add(jsonEncode({
        'type': 'connected',
        'clientId': 'c1',
        'deviceId': null,
        'serverTime': 1,
        'features': ['models'],
        if (reportAutonomy) 'autonomy': autonomy,
        if (reportAutonomy) 'admin': admin,
      }));
      socket.listen((raw) {
        final frame = jsonDecode(raw as String) as Map<String, dynamic>;
        received.add(frame);
        if (frame['type'] != 'config') return;
        if (frame['action'] == 'get' && frame['key'] == 'autoApprove') {
          socket.add(jsonEncode({'type': 'config_response', 'id': frame['id'], 'key': 'autoApprove', 'value': autoApprove}));
        } else if (frame['action'] == 'set') {
          if (frame['key'] == 'autonomy') {
            autonomy = frame['value'] as String;
            autoApprove = autonomy != 'ask';
          } else {
            autoApprove = frame['value'] as bool;
            autonomy = autoApprove ? 'on' : 'ask';
          }
          broadcast(frame['id'] as String);
        }
      });
    });
  }

  void broadcast(String id) {
    final frames = [
      if (reportAutonomy) {'type': 'config_response', 'id': id, 'key': 'autonomy', 'value': autonomy},
      {'type': 'config_response', 'id': id, 'key': 'autoApprove', 'value': autoApprove},
    ];
    final ordered = autoApproveFirst ? frames.reversed.toList() : frames;
    for (final socket in sockets) {
      for (final f in ordered) {
        socket.add(jsonEncode(f));
      }
    }
  }

  Future<void> stop() async {
    for (final s in sockets) {
      await s.close();
    }
    await http.close(force: true);
  }
}

Future<ProviderContainer> connectTo(FakeServer server) async {
  final container = ProviderContainer();
  addTearDown(container.dispose);
  final settings = container.read(settingsControllerProvider.notifier);
  await settings.loaded;
  await settings.save(allowInsecureWs: true);
  expect(await container.read(connectionControllerProvider.notifier).connect('127.0.0.1:${server.http.port}', 'key'), true);
  return container;
}

Future<void> until(bool Function() done) async {
  final deadline = DateTime.now().add(const Duration(seconds: 5));
  while (!done()) {
    if (DateTime.now().isAfter(deadline)) fail('timed out');
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('AutonomyView', () {
    test('admins can pick anything the server supports', () {
      const view = AutonomyView(connected: true, level: Autonomy.ask, admin: true);
      expect([for (final l in Autonomy.values) view.canChoose(l)], [true, true, true]);
      expect(view.canLower, false);
      expect(const AutonomyView(connected: true, level: Autonomy.full, admin: true).canLower, true);
    });

    test('non-admins can only go back to Ask', () {
      const view = AutonomyView(connected: true, level: Autonomy.full, admin: false);
      expect(view.readOnly, true);
      expect(view.canChoose(Autonomy.ask), true);
      expect(view.canChoose(Autonomy.on), false);
      expect(view.canChoose(Autonomy.full), false);
      expect(view.canLower, true);
    });

    test('legacy servers cannot do Full; nothing works offline or before the level is known', () {
      const legacy = AutonomyView(connected: true, level: Autonomy.ask, admin: null, legacy: true);
      expect(legacy.canChoose(Autonomy.on), true);
      expect(legacy.canChoose(Autonomy.full), false);
      expect(const AutonomyView(connected: false, level: Autonomy.ask, admin: true).canChoose(Autonomy.on), false);
      expect(const AutonomyView(connected: true).canChoose(Autonomy.ask), false);
    });

    test('raising is relative to the current level', () {
      expect(Autonomy.on.isRaiseFrom(Autonomy.ask), true);
      expect(Autonomy.full.isRaiseFrom(Autonomy.on), true);
      expect(Autonomy.ask.isRaiseFrom(Autonomy.full), false);
      expect(Autonomy.on.isRaiseFrom(Autonomy.on), false);
      expect(Autonomy.on.isRaiseFrom(null), true);
      expect(Autonomy.parse('full'), Autonomy.full);
      expect(Autonomy.parse('maximum'), isNull);
    });

    test('connected frames carry autonomy and admin; old frames carry neither', () {
      final modern = parseFrame({'type': 'connected', 'clientId': 'c', 'deviceId': null, 'serverTime': 1, 'features': [], 'autonomy': 'on', 'admin': false}) as ConnectedMessage;
      expect(modern.autonomy, Autonomy.on);
      expect(modern.admin, false);
      final old = parseFrame({'type': 'connected', 'clientId': 'c', 'deviceId': null, 'serverTime': 1, 'features': []}) as ConnectedMessage;
      expect(old.autonomy, isNull);
      expect(old.admin, isNull);
    });
  });

  group('AutonomyController', () {
    ProviderContainer make(ScriptedConnection conn) {
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      return c;
    }

    test('sets the level with the autonomy key', () async {
      final conn = ScriptedConnection();
      final c = make(conn);
      expect(await c.read(autonomyControllerProvider.notifier).setLevel(Autonomy.full), true);
      expect(conn.configSets.single, ('autonomy', 'full'));
      expect(c.read(autonomyControllerProvider).busy, false);
      expect(c.read(autonomyControllerProvider).error, isNull);
    });

    test('lowering goes straight to Ask and does nothing when already there', () async {
      final conn = ScriptedConnection(initial: state(level: Autonomy.on));
      final c = make(conn);
      expect(await c.read(autonomyControllerProvider.notifier).lower(), true);
      expect(conn.configSets.single, ('autonomy', 'ask'));
      conn.emit(state(level: Autonomy.ask));
      expect(await c.read(autonomyControllerProvider.notifier).lower(), false);
      expect(conn.configSets.length, 1);
    });

    test('older servers get the boolean key, and Full is refused locally', () async {
      final conn = ScriptedConnection(initial: state(level: Autonomy.ask, admin: null, reported: false));
      final c = make(conn);
      final controller = c.read(autonomyControllerProvider.notifier);
      expect(await controller.setLevel(Autonomy.on), true);
      expect(conn.configSets.last, ('autoApprove', true));
      expect(await controller.setLevel(Autonomy.ask), true);
      expect(conn.configSets.last, ('autoApprove', false));
      expect(await controller.setLevel(Autonomy.full), false);
      expect(c.read(autonomyControllerProvider).error, contains('too old'));
      expect(conn.configSets.length, 2);
    });

    test('server refusals and being offline are reported', () async {
      final conn = ScriptedConnection(configHandler: (k, v) => throw const ServerRequestError('PERMISSION_DENIED', 'Switching autonomy to "on" requires an admin API key.'));
      final c = make(conn);
      expect(await c.read(autonomyControllerProvider.notifier).setLevel(Autonomy.on), false);
      expect(c.read(autonomyControllerProvider).error, contains('admin API key'));
      c.read(autonomyControllerProvider.notifier).clearError();
      expect(c.read(autonomyControllerProvider).error, isNull);
      conn.emit(state(status: ConnectionStatus.retrying));
      expect(await c.read(autonomyControllerProvider.notifier).setLevel(Autonomy.on), false);
      expect(c.read(autonomyControllerProvider).error, contains('Connect'));
    });
  });

  group('connection state from a real socket', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));

    test('modern server: level and admin come from connected, broadcasts follow in either order', () async {
      HttpOverrides.global = null;
      final server = FakeServer(reportAutonomy: true, autonomy: 'on', autoApprove: true, admin: false);
      await server.start();
      addTearDown(server.stop);
      final c = await connectTo(server);
      final s = c.read(connectionControllerProvider);
      expect(s.autonomy, Autonomy.on);
      expect(s.autonomyReported, true);
      expect(s.admin, false);
      expect(server.received.where((f) => f['type'] == 'config' && f['key'] == 'autoApprove'), isEmpty);

      server.autonomy = 'full';
      server.autoApprove = true;
      server.broadcast('x');
      await until(() => c.read(connectionControllerProvider).autonomy == Autonomy.full);
      server.autonomy = 'ask';
      server.autoApprove = false;
      server.autoApproveFirst = true;
      server.broadcast('y');
      await until(() => c.read(connectionControllerProvider).autonomy == Autonomy.ask);
      await c.read(connectionControllerProvider.notifier).disconnect();
    });

    test('setting the level round-trips through the server and updates the state', () async {
      HttpOverrides.global = null;
      final server = FakeServer(reportAutonomy: true);
      await server.start();
      addTearDown(server.stop);
      final c = await connectTo(server);
      expect(await c.read(autonomyControllerProvider.notifier).setLevel(Autonomy.full), true);
      Map<String, dynamic> lastConfig() => server.received.lastWhere((f) => f['type'] == 'config' && f['action'] == 'set');
      expect(lastConfig()['key'], 'autonomy');
      expect(lastConfig()['value'], 'full');
      expect(c.read(connectionControllerProvider).autonomy, Autonomy.full);
      expect(await c.read(autonomyControllerProvider.notifier).lower(), true);
      expect(c.read(connectionControllerProvider).autonomy, Autonomy.ask);
      await c.read(connectionControllerProvider.notifier).disconnect();
    });

    test('legacy server: only autoApprove exists, and it maps to Ask / Auto-approve', () async {
      HttpOverrides.global = null;
      final server = FakeServer(reportAutonomy: false, autoApprove: true);
      await server.start();
      addTearDown(server.stop);
      final c = await connectTo(server);
      await until(() => c.read(connectionControllerProvider).autonomy == Autonomy.on);
      expect(c.read(connectionControllerProvider).autonomyReported, false);
      expect(c.read(autonomyViewProvider).legacy, true);
      expect(c.read(autonomyViewProvider).canChoose(Autonomy.full), false);
      expect(await c.read(autonomyControllerProvider.notifier).lower(), true);
      Map<String, dynamic> lastSet() => server.received.lastWhere((f) => f['type'] == 'config' && f['action'] == 'set');
      expect(lastSet()['key'], 'autoApprove');
      expect(lastSet()['value'], false);
      await until(() => c.read(connectionControllerProvider).autonomy == Autonomy.ask);
      expect(await c.read(autonomyControllerProvider.notifier).setLevel(Autonomy.on), true);
      expect(lastSet()['value'], true);
      await until(() => c.read(connectionControllerProvider).autonomy == Autonomy.on);
      await c.read(connectionControllerProvider.notifier).disconnect();
    });
  });

  group('AutonomyControl', () {
    Future<ScriptedConnection> pumpControl(WidgetTester tester, ConnectionState initial) async {
      setSurface(tester, const Size(412, 900));
      final conn = ScriptedConnection(initial: initial);
      await tester.pumpWidget(harnessApp(
        const Scaffold(body: Padding(padding: EdgeInsets.all(16), child: AutonomyControl())),
        [connectionControllerProvider.overrideWith(() => conn)],
      ));
      await tester.pump();
      return conn;
    }

    bool enabled(WidgetTester tester, Autonomy level) {
      final button = tester.widget<SegmentedButton<Autonomy>>(find.byType(SegmentedButton<Autonomy>));
      return button.segments.firstWhere((s) => s.value == level).enabled;
    }

    testWidgets('shows the three levels with the current one selected and its explanation', (tester) async {
      await pumpControl(tester, state(level: Autonomy.on));
      expect(find.text('Ask'), findsOneWidget);
      expect(find.text('Auto-approve'), findsOneWidget);
      expect(find.text('Full'), findsOneWidget);
      expect(tester.widget<SegmentedButton<Autonomy>>(find.byType(SegmentedButton<Autonomy>)).selected, {Autonomy.on});
      expect(find.textContaining('protections stay in place'), findsOneWidget);
      expect(find.text('Full autonomous mode'), findsNothing);
    });

    testWidgets('labels stay on one line at 360dp and the selected segment is a tinted rounded fill', (tester) async {
      setSurface(tester, const Size(360, 800));
      for (final level in Autonomy.values) {
        final conn = ScriptedConnection(initial: state(level: level));
        await tester.pumpWidget(harnessApp(
          const Scaffold(body: Padding(padding: EdgeInsets.all(24), child: AutonomyControl())),
          [connectionControllerProvider.overrideWith(() => conn)],
        ));
        await tester.pump();
        for (final other in Autonomy.values) {
          final size = tester.getSize(find.byKey(ValueKey('autonomy-${other.name}')));
          expect(size.height, lessThan(24), reason: '${other.name} wraps');
        }
        final button = tester.widget<SegmentedButton<Autonomy>>(find.byType(SegmentedButton<Autonomy>));
        final fill = button.style!.backgroundColor!.resolve({WidgetState.selected})!;
        expect(fill.a, lessThan(0.3));
        expect(button.style!.backgroundColor!.resolve({})!.a, 1.0);
        final shape = button.style!.shape!.resolve({}) as RoundedRectangleBorder;
        expect(shape.borderRadius, isNot(BorderRadius.zero));
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('raising to Auto-approve asks first; cancelling changes nothing', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.ask));
      await tester.tap(find.byKey(const ValueKey('autonomy-on')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('autonomy-confirm-on')), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(conn.configSets, isEmpty);
      await tester.tap(find.byKey(const ValueKey('autonomy-on')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('autonomy-confirm')));
      await tester.pumpAndSettle();
      expect(conn.configSets.single, ('autonomy', 'on'));
    });

    testWidgets('Full needs the tick box and spells out the risks', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.on));
      await tester.tap(find.byKey(const ValueKey('autonomy-full')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('autonomy-confirm-full')), findsOneWidget);
      expect(find.textContaining('files, secrets and private networks'), findsOneWidget);
      expect(find.textContaining('prompt injection'), findsOneWidget);
      final confirm = find.byKey(const ValueKey('autonomy-confirm'));
      expect(tester.widget<FilledButton>(confirm).onPressed, isNull);
      await tester.tap(find.byKey(const ValueKey('autonomy-confirm')), warnIfMissed: false);
      await tester.pumpAndSettle();
      expect(conn.configSets, isEmpty);
      Color? background() => tester.widget<FilledButton>(confirm).style!.backgroundColor!.resolve({if (tester.widget<FilledButton>(confirm).onPressed == null) WidgetState.disabled});
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, false);
      expect(background(), JarvisColors.panelRaised);
      await tester.tap(find.byType(Checkbox));
      await tester.pump();
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, true);
      expect(tester.widget<FilledButton>(confirm).onPressed, isNotNull);
      expect(background(), JarvisColors.danger);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(conn.configSets.single, ('autonomy', 'full'));
    });

    testWidgets('lowering is one tap with no dialog', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.full));
      await tester.tap(find.byKey(const ValueKey('autonomy-ask')));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsNothing);
      expect(conn.configSets.single, ('autonomy', 'ask'));
      conn.configSets.clear();
      await tester.tap(find.byKey(const ValueKey('autonomy-on')));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsNothing);
      expect(conn.configSets.single, ('autonomy', 'on'));
    });

    testWidgets('a non-admin key sees the level, cannot raise it, and can still go back to Ask', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.on, admin: false));
      expect(enabled(tester, Autonomy.ask), true);
      expect(enabled(tester, Autonomy.on), true);
      expect(enabled(tester, Autonomy.full), false);
      expect(find.textContaining('needs the admin key'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('autonomy-back-to-ask')));
      await tester.pumpAndSettle();
      expect(conn.configSets.single, ('autonomy', 'ask'));
      conn.emit(state(level: Autonomy.ask, admin: false));
      await tester.pump();
      expect(enabled(tester, Autonomy.on), false);
      expect(enabled(tester, Autonomy.full), false);
    });

    testWidgets('an older server shows Ask and Auto-approve only, and uses the boolean', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.ask, admin: null, reported: false));
      expect(enabled(tester, Autonomy.full), false);
      await tester.tap(find.byKey(const ValueKey('autonomy-on')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('autonomy-confirm')));
      await tester.pumpAndSettle();
      expect(conn.configSets.single, ('autoApprove', true));
    });

    testWidgets('follows live changes from other devices, and disables itself offline', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.ask));
      expect(tester.widget<SegmentedButton<Autonomy>>(find.byType(SegmentedButton<Autonomy>)).selected, {Autonomy.ask});
      conn.emit(state(level: Autonomy.full));
      await tester.pump();
      expect(tester.widget<SegmentedButton<Autonomy>>(find.byType(SegmentedButton<Autonomy>)).selected, {Autonomy.full});
      conn.emit(state(level: Autonomy.full, status: ConnectionStatus.retrying));
      await tester.pump();
      expect(enabled(tester, Autonomy.ask), false);
      expect(find.text('Connect to change this setting.'), findsOneWidget);
    });

    testWidgets('a server refusal is shown under the control', (tester) async {
      final conn = await pumpControl(tester, state(level: Autonomy.ask));
      conn.configHandler = (k, v) => throw const ServerRequestError('PERMISSION_DENIED', 'Switching autonomy to "on" requires an admin API key.');
      await tester.tap(find.byKey(const ValueKey('autonomy-on')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('autonomy-confirm')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('autonomy-error')), findsOneWidget);
      expect(find.textContaining('admin API key'), findsOneWidget);
    });
  });

  group('AutonomyBadge', () {
    Future<ScriptedConnection> pumpBadge(WidgetTester tester, ConnectionState initial) async {
      setSurface(tester, const Size(412, 300));
      final conn = ScriptedConnection(initial: initial);
      await tester.pumpWidget(harnessApp(
        Scaffold(appBar: AppBar(actions: const [AutonomyBadge()])),
        [connectionControllerProvider.overrideWith(() => conn)],
      ));
      await tester.pump();
      return conn;
    }

    Color borderOf(WidgetTester tester) {
      final box = tester.widget<Container>(find.descendant(of: find.byKey(const ValueKey('autonomy-badge')), matching: find.byType(Container)).first);
      return ((box.decoration! as BoxDecoration).border! as Border).top.color;
    }

    testWidgets('each level has its label; Full is visibly different', (tester) async {
      await pumpBadge(tester, state(level: Autonomy.ask));
      expect(find.text('Ask'), findsOneWidget);
      final ask = borderOf(tester);
      final conn = ProviderScope.containerOf(tester.element(find.byType(AutonomyBadge))).read(connectionControllerProvider.notifier) as ScriptedConnection;
      conn.emit(state(level: Autonomy.on));
      await tester.pump();
      expect(find.text('Auto'), findsOneWidget);
      final on = borderOf(tester);
      conn.emit(state(level: Autonomy.full));
      await tester.pump();
      expect(find.text('Full'), findsOneWidget);
      final full = borderOf(tester);
      expect({ask.toARGB32(), on.toARGB32(), full.toARGB32()}.length, 3);
      expect(full.toARGB32(), JarvisColors.danger.withValues(alpha: 0.9).toARGB32());
    });

    testWidgets('tapping a raised badge drops back to Ask; the Ask badge is not a button', (tester) async {
      final conn = await pumpBadge(tester, state(level: Autonomy.full));
      expect(find.byTooltip('Go back to Ask'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('autonomy-badge')));
      await tester.pump();
      expect(conn.configSets.single, ('autonomy', 'ask'));
      conn.emit(state(level: Autonomy.ask));
      await tester.pump();
      expect(find.byTooltip('Go back to Ask'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('autonomy-badge')));
      expect(conn.configSets.length, 1);
    });

    testWidgets('a non-admin key can still lower from the badge', (tester) async {
      final conn = await pumpBadge(tester, state(level: Autonomy.on, admin: false));
      await tester.tap(find.byKey(const ValueKey('autonomy-badge')));
      await tester.pump();
      expect(conn.configSets.single, ('autonomy', 'ask'));
    });

    testWidgets('hidden while offline or when the level is unknown', (tester) async {
      final conn = await pumpBadge(tester, state(level: Autonomy.on, status: ConnectionStatus.retrying));
      expect(find.byKey(const ValueKey('autonomy-badge')), findsNothing);
      conn.emit(state(level: null));
      await tester.pump();
      expect(find.byKey(const ValueKey('autonomy-badge')), findsNothing);
    });
  });

  group('Settings', () {
    testWidgets('the Safety section hosts the autonomy control instead of the old switch', (tester) async {
      setSurface(tester, const Size(412, 1600));
      final conn = ScriptedConnection(initial: state(level: Autonomy.on));
      await tester.pumpWidget(harnessApp(const Scaffold(body: SettingsSheet()), [connectionControllerProvider.overrideWith(() => conn)]));
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.byKey(const ValueKey('autonomy-control')), findsOneWidget);
      expect(find.byType(SwitchListTile), findsWidgets);
      expect(find.text('Full autonomous mode'), findsNothing);
      await tester.pump(const Duration(seconds: 5));
    });
  });
}
