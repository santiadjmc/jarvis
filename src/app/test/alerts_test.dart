import 'dart:async';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/alerts/ack_queue.dart';
import 'package:jarvis/alerts/alert_models.dart';
import 'package:jarvis/alerts/alerts_controller.dart';
import 'package:jarvis/alerts/critical_alerts.dart';
import 'package:jarvis/alerts/push_service.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/scripted_connection.dart';

class FakeGateway implements PushGateway {
  FakeGateway({this.available = true, this.initialToken = 'tok-1'});

  final bool available;
  final String? initialToken;
  final refresh = StreamController<String>.broadcast();

  @override
  Future<bool> initialize() async => available;

  @override
  Future<String?> token() async => initialToken;

  @override
  Stream<String> get tokenRefresh => refresh.stream;
}

class DownConnection extends ScriptedConnection {
  DownConnection() : super(initial: const ConnectionState(status: ConnectionStatus.disconnected));

  bool up = false;

  @override
  bool sendFrame(Map<String, dynamic> frame) {
    if (!up) return false;
    return super.sendFrame(frame);
  }
}

Map<String, dynamic> alertJson(String id, {String state = 'delivered', List<Map<String, String>> suggestions = const [], String? token}) => {
      'type': 'alert',
      'id': id,
      'alertKey': 'k-$id',
      'urgency': 3,
      'title': 'Disk full',
      'body': 'The disk is full',
      'eventCount': 1,
      'createdAt': 1000,
      'state': state,
      'requireAck': true,
      'ackToken': token ?? 'tk-$id',
      'suggestions': suggestions,
      'actions': ['ack'],
      'route': {'speak': true, 'overlay': true, 'fullScreen': true},
    };

ProviderContainer rig(ScriptedConnection conn, {PushGateway? gateway, List<String>? cancelled}) {
  final container = ProviderContainer(overrides: [
    connectionControllerProvider.overrideWith(() => conn),
    alertCancelProvider.overrideWithValue((id) async => cancelled?.add(id)),
    if (gateway != null) pushGatewayProvider.overrideWithValue(gateway),
  ]);
  addTearDown(container.dispose);
  return container;
}

Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('alert ack', () {
    test('sends ackToken and suggestionId', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1', suggestions: [
        {'id': 's1', 'label': 'Free space'},
      ]));
      await settle();
      expect(container.read(alertsControllerProvider).alerts.single.suggestions.single.label, 'Free space');
      await container.read(alertsControllerProvider.notifier).ack('a1', suggestionId: 's1');
      final frame = conn.sent.single;
      expect(frame['type'], 'alert_ack');
      expect(frame['ids'], ['a1']);
      expect(frame['action'], 'ack');
      expect(frame['suggestionId'], 's1');
      expect(frame['ackToken'], 'tk-a1');
      expect(frame.containsKey('snoozeMs'), isFalse);
      expect(container.read(alertsControllerProvider).alerts.single.status, AlertStatus.acked);
    });

    test('snooze sends fifteen minutes', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1'));
      await settle();
      await container.read(alertsControllerProvider.notifier).snooze('a1');
      expect(conn.sent.single['action'], 'snooze');
      expect(conn.sent.single['snoozeMs'], 900000);
    });

    test('queues the ack offline and sends it on reconnect', () async {
      final conn = DownConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1'));
      await settle();
      await container.read(alertsControllerProvider.notifier).ack('a1');
      expect(conn.sent, isEmpty);
      expect((await AckQueue.read()).single['ids'], ['a1']);
      conn.up = true;
      conn.emit(const ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true));
      await settle();
      expect(conn.sent.single['ackToken'], 'tk-a1');
      expect(await AckQueue.read(), isEmpty);
    });

    test('keeps frames queued when the send fails', () async {
      final conn = DownConnection();
      await AckQueue.enqueue(buildAckFrame(id: 'x', alertId: 'a9', action: 'ack'));
      expect(await AckQueue.drain(conn.sendFrame), 0);
      expect(await AckQueue.read(), hasLength(1));
    });

    test('a background notification action is queued with the token', () async {
      final queued = await queueNotificationAction(
        NotificationResponse(
          notificationResponseType: NotificationResponseType.selectedNotificationAction,
          payload: const AlertRef(id: 'a2', title: 't', ackToken: 'tk2').encode(),
          actionId: snoozeActionId,
        ),
      );
      expect(queued, isTrue);
      final frame = (await AckQueue.read()).single;
      expect(frame['action'], 'snooze');
      expect(frame['ackToken'], 'tk2');
      expect(frame['snoozeMs'], 900000);
    });

    test('local test alerts are never sent', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider.notifier).present(const AlertRef(id: 'local-test-1', title: 'Test'));
      await container.read(alertsControllerProvider.notifier).ack('local-test-1');
      expect(conn.sent, isEmpty);
      expect(await AckQueue.read(), isEmpty);
    });
  });

  group('alert state', () {
    test('expired_unacked stays visible and is marked', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1'));
      await settle();
      conn.push({'type': 'alert_update', 'id': 'a1', 'state': 'expired_unacked'});
      await settle();
      final open = container.read(alertsControllerProvider).open;
      expect(open.single.expiredUnacked, isTrue);
    });

    test('an ack elsewhere closes the presented alert', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      conn.push(alertJson('a1'));
      await settle();
      container.read(alertsControllerProvider.notifier).present(const AlertRef(id: 'a1', title: 'Disk full'));
      expect(container.read(alertsControllerProvider).presented?.id, 'a1');
      conn.push({'type': 'alert_update', 'id': 'a1', 'state': 'acked'});
      await settle();
      expect(container.read(alertsControllerProvider).presented, isNull);
    });

    test('digest frames are stored and requested', () async {
      final conn = ScriptedConnection();
      final container = rig(conn);
      container.read(alertsControllerProvider);
      expect(container.read(alertsControllerProvider.notifier).requestDigest(), isTrue);
      expect(conn.sent.single['type'], 'digest_request');
      expect(container.read(alertsControllerProvider).digestLoading, isTrue);
      conn.push({
        'type': 'digest',
        'id': 'd1',
        'generatedAt': 5,
        'since': 1,
        'held': [
          {'id': 'h1', 'title': 'Held thing', 'urgency': 2, 'createdAt': 1, 'state': 'pending'},
        ],
        'expiredUnacked': [],
        'lowPriority': [],
        'watchers': {'total': 2, 'enabled': 2, 'failing': [], 'events': {}, 'alerts': 1},
        'suggestions': [
          {'alertId': 'a1', 'alertTitle': 'Disk full', 'suggestionId': 's1', 'label': 'Free space'},
        ],
        'text': 'All quiet',
      });
      await settle();
      final state = container.read(alertsControllerProvider);
      expect(state.digestLoading, isFalse);
      expect(state.digest?.held.single.title, 'Held thing');
      expect(state.digest?.suggestions.single.label, 'Free space');
    });
  });

  group('push token', () {
    test('registers the token when connected and again on refresh', () async {
      final conn = ScriptedConnection();
      final gateway = FakeGateway();
      final container = rig(conn, gateway: gateway);
      container.read(pushControllerProvider);
      await settle();
      final first = conn.sent.single;
      expect(first['type'], 'device_push_token');
      expect(first['token'], 'tok-1');
      expect(first['provider'], 'fcm');
      expect(container.read(pushControllerProvider).registered, isTrue);
      gateway.refresh.add('tok-2');
      await settle();
      expect(conn.sent.last['token'], 'tok-2');
      expect(conn.sent, hasLength(2));
    });

    test('waits for the connection before sending', () async {
      final conn = DownConnection();
      final container = rig(conn, gateway: FakeGateway());
      container.read(pushControllerProvider);
      await settle();
      expect(conn.sent, isEmpty);
      conn.up = true;
      conn.emit(const ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true));
      await settle();
      expect(conn.sent.single['token'], 'tok-1');
    });

    test('without Firebase push is disabled and nothing is sent', () async {
      final conn = ScriptedConnection();
      final container = rig(conn, gateway: FakeGateway(available: false));
      container.read(pushControllerProvider);
      await settle();
      final state = container.read(pushControllerProvider);
      expect(state.disabled, isTrue);
      expect(state.token, isNull);
      expect(conn.sent, isEmpty);
    });
  });

  test('push data parses into an alert reference', () {
    final ref = AlertRef.fromPushData({'type': 'alert', 'alertId': 'a1', 'ackToken': 'tk', 'title': 'Disk full'});
    expect(ref?.id, 'a1');
    expect(ref?.ackToken, 'tk');
    expect(AlertRef.decode(ref!.encode())?.title, 'Disk full');
    expect(AlertRef.fromPushData({'type': 'other'}), isNull);
    expect(AlertRef.fromPushData({'type': 'alert', 'alertId': 'a1', 'ackToken': ''})?.ackToken, isNull);
  });
}
