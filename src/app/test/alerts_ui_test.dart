import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/alerts/alert_permissions.dart';
import 'package:jarvis/alerts/alerts_controller.dart';
import 'package:jarvis/alerts/critical_alerts.dart';
import 'package:jarvis/alerts/push_service.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/alerts/alert_health_card.dart';
import 'package:jarvis/ui/alerts/alert_screen.dart';
import 'package:jarvis/ui/alerts/alerts_card.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'alerts_test.dart' show FakeGateway, alertJson;
import 'support/harness.dart';
import 'support/scripted_connection.dart';

class FakePermissions implements AlertPermissionsPlatform {
  FakePermissions(this.current, {this.supported = true});

  AlertPermissionStatus current;
  final fixed = <AlertPermission>[];
  int tests = 0;

  @override
  final bool supported;

  @override
  Future<AlertPermissionStatus> status() async => current;

  @override
  Future<void> fix(AlertPermission permission) async {
    fixed.add(permission);
    current = AlertPermissionStatus(
      notifications: current.notifications || permission == AlertPermission.notifications,
      dnd: current.dnd || permission == AlertPermission.dnd,
      fullScreen: current.fullScreen || permission == AlertPermission.fullScreen,
      battery: current.battery || permission == AlertPermission.battery,
    );
  }

  @override
  Future<void> sendTestAlert() async => tests++;
}

Future<ScriptedConnection> pump(
  WidgetTester tester,
  Widget child, {
  FakePermissions? permissions,
  PushGateway? gateway,
}) async {
  SharedPreferences.setMockInitialValues({});
  final conn = ScriptedConnection();
  await tester.pumpWidget(ProviderScope(
    overrides: [
      connectionControllerProvider.overrideWith(() => conn),
      alertCancelProvider.overrideWithValue((id) async {}),
      if (permissions != null) alertPermissionsProvider.overrideWithValue(permissions),
      pushGatewayProvider.overrideWithValue(gateway ?? FakeGateway()),
    ],
    child: MaterialApp(home: Scaffold(body: SingleChildScrollView(child: child))),
  ));
  await tester.pump();
  return conn;
}

void main() {
  setUpAll(loadAppFonts);

  group('permission card', () {
    testWidgets('lists what is missing with one-tap fixes', (tester) async {
      final perms = FakePermissions(const AlertPermissionStatus(notifications: true));
      await pump(tester, const AlertHealthCard(), permissions: perms);
      await tester.pump();
      expect(find.byKey(const ValueKey('fix-notifications')), findsNothing);
      expect(find.byKey(const ValueKey('fix-dnd')), findsOneWidget);
      expect(find.byKey(const ValueKey('fix-fullScreen')), findsOneWidget);
      expect(find.byKey(const ValueKey('fix-battery')), findsOneWidget);
      expect(find.textContaining('Samsung'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('fix-dnd')));
      await tester.pump();
      await tester.pump();
      expect(perms.fixed, [AlertPermission.dnd]);
      expect(find.byKey(const ValueKey('fix-dnd')), findsNothing);
    });

    testWidgets('shows no fixes when everything is granted', (tester) async {
      final perms = FakePermissions(const AlertPermissionStatus(notifications: true, dnd: true, fullScreen: true, battery: true));
      await pump(tester, const AlertHealthCard(), permissions: perms);
      await tester.pump();
      expect(find.textContaining('Open settings'), findsNothing);
      expect(find.byKey(const ValueKey('perm-battery')), findsOneWidget);
    });

    testWidgets('the test button raises a test alert', (tester) async {
      final perms = FakePermissions(const AlertPermissionStatus());
      await pump(tester, const AlertHealthCard(), permissions: perms);
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('send-test-alert')));
      expect(perms.tests, 1);
    });

    testWidgets('explains that push is off without Firebase', (tester) async {
      final perms = FakePermissions(const AlertPermissionStatus());
      await pump(tester, const AlertHealthCard(), permissions: perms, gateway: FakeGateway(available: false));
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const ValueKey('push-disabled')), findsOneWidget);
    });
  });

  group('alerts card', () {
    testWidgets('suggestion, acknowledge and expired state', (tester) async {
      final conn = await pump(tester, const AlertsCard());
      conn.push(alertJson('a1', suggestions: [
        {'id': 's1', 'label': 'Free space'},
      ]));
      conn.push(alertJson('a2', state: 'expired_unacked'));
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const ValueKey('expired-a2')), findsOneWidget);
      expect(find.byKey(const ValueKey('expired-a1')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('suggestion-a1-s1')));
      await tester.pump();
      expect(conn.sent.single['suggestionId'], 's1');
      expect(conn.sent.single['ackToken'], 'tk-a1');
    });

    testWidgets('digest now requests and renders the digest', (tester) async {
      final conn = await pump(tester, const AlertsCard());
      await tester.tap(find.byKey(const ValueKey('digest-now')));
      await tester.pump();
      expect(conn.sent.single['type'], 'digest_request');
      conn.push({
        'type': 'digest',
        'id': 'd1',
        'generatedAt': 5,
        'since': 1,
        'held': [
          {'id': 'h1', 'title': 'Held thing', 'urgency': 2, 'createdAt': 1, 'state': 'pending'},
        ],
        'expiredUnacked': [
          {'id': 'e1', 'title': 'Nobody answered', 'urgency': 3, 'createdAt': 1, 'state': 'expired_unacked'},
        ],
        'lowPriority': [],
        'watchers': {
          'total': 1,
          'enabled': 1,
          'failing': [
            {'name': 'router', 'error': 'timeout'},
          ],
          'events': {},
          'alerts': 2,
        },
        'suggestions': [],
        'text': 'All quiet',
      });
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const ValueKey('digest-view')), findsOneWidget);
      expect(find.text('• Held thing'), findsOneWidget);
      expect(find.text('• Nobody answered'), findsOneWidget);
      expect(find.text('• router'), findsOneWidget);
    });
  });

  group('alert screen', () {
    testWidgets('shows over the app and acknowledges with the token', (tester) async {
      SharedPreferences.setMockInitialValues({});
      final conn = ScriptedConnection();
      final container = ProviderContainer(overrides: [
        connectionControllerProvider.overrideWith(() => conn),
        alertCancelProvider.overrideWithValue((id) async {}),
      ]);
      addTearDown(container.dispose);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: const MaterialApp(home: AlertOverlay(child: Scaffold(body: Text('app')))),
      ));
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1', suggestions: [
        {'id': 's1', 'label': 'Free space'},
      ]));
      await tester.pump(const Duration(milliseconds: 50));
      container.read(alertsControllerProvider.notifier).present(const AlertRef(id: 'a1', title: 'Disk full', ackToken: 'tk-a1'));
      await tester.pump();
      expect(find.byKey(const ValueKey('alert-title')), findsOneWidget);
      expect(find.byKey(const ValueKey('alert-suggestion-s1')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('alert-ack')));
      await tester.pump();
      await tester.pump();
      expect(conn.sent.single['action'], 'ack');
      expect(conn.sent.single['ackToken'], 'tk-a1');
      expect(find.byKey(const ValueKey('alert-title')), findsNothing);
    });
  });
}
