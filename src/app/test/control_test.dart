import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart' show Size, ValueKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:geolocator/geolocator.dart';
import 'package:jarvis/alerts/alert_permissions.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/control/audit_chain.dart';
import 'package:jarvis/control/audit_log.dart';
import 'package:jarvis/control/capability_probe.dart';
import 'package:jarvis/control/control_controller.dart';
import 'package:jarvis/control/device_control.dart';
import 'package:jarvis/control/kill_switch.dart';
import 'package:jarvis/core/app_config.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/device_tools/device_tool_executor.dart';
import 'package:jarvis/ui/control/permissions_center.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/harness.dart';
import 'support/home_rig.dart';

AuditEntry entry(int seq, String prev, {String tool = 'pc_media', String summary = 'ok'}) => AuditEntry.chained(
      seq: seq,
      ts: 1700000000000 + seq,
      deviceId: 'phone-1',
      sessionId: 's1',
      tool: tool,
      risk: 'R1',
      outcome: 'ok',
      durationMs: 5,
      args: '{}',
      summary: summary,
      prevHash: prev,
    );

Directory scratch() {
  final dir = Directory.systemTemp.createTempSync('jarvis-control-');
  addTearDown(() => dir.deleteSync(recursive: true));
  return dir;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('audit chain', () {
    test('hashes exactly like the server and the desktop', () {
      final e = AuditEntry.chained(
        seq: 0,
        ts: 1700000000000,
        deviceId: 'pc-1',
        sessionId: 's1',
        tool: 'pc_media',
        risk: 'R1',
        outcome: 'ok',
        durationMs: 5,
        args: '{"action":"play"}',
        summary: 'ok',
        prevHash: genesisHash,
      );
      expect(e.hash, '5339654056f9fb7808438a128db1e64c08f9c137697d45db8f8ca3f184d55fa4');
    });

    test('editing, removing or reordering an entry breaks the chain', () {
      final a = entry(0, genesisHash);
      final b = entry(1, a.hash);
      final c = entry(2, b.hash);
      expect(verifyChain([a, b, c]).ok, isTrue);
      expect(verifyChain([a, entry(1, a.hash, tool: 'pc_exec'), c]).brokenAt, 2);
      expect(verifyChain([a, c]).ok, isFalse);
      expect(verifyChain([b, a, c]).ok, isFalse);
      expect(verifyChain([b, c]).ok, isTrue);
    });

    test('secrets and typed content never reach the log', () {
      final args = summarizeArgs({
        'action': 'type',
        'text': 'hunter2 and my whole diary',
        'password': 'x',
        'url': 'https://user:pw@example.com/path?token=abc#frag',
        'blob': 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd',
      });
      for (final leaked in ['hunter2', 'diary', 'pw@', 'token=abc', 'AbCdEfGh']) {
        expect(args.contains(leaked), isFalse, reason: leaked);
      }
      expect(args, contains('<26 chars>'));
      expect(args, contains('https://example.com/path'));
      expect(summarizeOutcome(success: true, data: {'clipboard': 'secret stuff'}), 'ok keys=clipboard');
      expect(summarizeOutcome(success: false, error: 'bad AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd'), contains('[redacted]'));
    });
  });

  group('audit log', () {
    test('chains, survives a reopen and tracks the sync cursor', () {
      final dir = scratch();
      final log = AuditLog(directory: dir, deviceId: 'phone-1');
      final first = log.append(ts: 1, sessionId: '', tool: 'a', risk: 'R0', outcome: 'ok', durationMs: 1, args: '{}', summary: 'ok');
      log.append(ts: 2, sessionId: '', tool: 'b', risk: 'R1', outcome: 'error', durationMs: 1, args: '{}', summary: 'no');
      expect(first.prevHash, genesisHash);
      final reopened = AuditLog(directory: dir, deviceId: 'phone-1');
      final third = reopened.append(ts: 3, sessionId: '', tool: 'c', risk: 'R1', outcome: 'ok', durationMs: 1, args: '{}', summary: 'ok');
      expect(third.seq, 2);
      expect(reopened.verify().ok, isTrue);
      expect(reopened.after(null, 10), hasLength(3));
      reopened.acknowledge(1);
      reopened.acknowledge(0);
      expect(reopened.cursor, 1);
      expect(reopened.after(reopened.cursor, 10).map((e) => e.seq), [2]);
      expect(reopened.recent(2).first.tool, 'c');
    });

    test('a hand-edited file fails verification', () {
      final dir = scratch();
      final log = AuditLog(directory: dir, deviceId: 'phone-1');
      for (final tool in ['a', 'b', 'c']) {
        log.append(ts: 1, sessionId: '', tool: tool, risk: 'R1', outcome: 'ok', durationMs: 1, args: '{}', summary: 'ok');
      }
      log.file.writeAsStringSync(log.file.readAsStringSync().replaceFirst('"tool":"b"', '"tool":"pc_exec"'));
      final check = AuditLog(directory: dir, deviceId: 'phone-1').verify();
      expect(check.ok, isFalse);
      expect(check.brokenAt, 1);
    });

    test('each device id gets its own file', () {
      expect(AuditLog.fileNameFor('a/b c'), 'audit-a_b_c');
      expect(AuditLog.fileNameFor('x'), isNot(AuditLog.fileNameFor('y')));
    });
  });

  group('kill switch', () {
    test('survives a restart and needs a deliberate resume', () async {
      expect((await KillSwitch.read()).killed, isFalse);
      final state = await KillSwitch.trigger('notification');
      expect(state.killed, isTrue);
      expect((await KillSwitch.read()).source, 'notification');
      expect((await KillSwitch.trigger('ui')).source, 'notification');
      await KillSwitch.resume();
      expect((await KillSwitch.read()).killed, isFalse);
    });

    test('a garbled stored value does not block startup', () {
      expect(KillSwitch.parse('{not json').killed, isFalse);
      expect(KillSwitch.parse(null).killed, isFalse);
    });
  });

  group('device control gate', () {
    DeviceControl gate(AuditLog log, {Duration poll = const Duration(milliseconds: 20)}) =>
        DeviceControl(resolveLog: (_) async => log, pollInterval: poll);

    Future<DeviceToolResult> run(DeviceControl g, String id, Future<DeviceToolResult> Function() action) => g.run(
          deviceId: 'phone-1',
          callId: id,
          tool: 'device_vibrate',
          params: {'ms': 10},
          sessionId: 's1',
          risk: 'R1',
          action: action,
        );

    test('records a finished action once', () async {
      final log = AuditLog(directory: scratch(), deviceId: 'phone-1');
      final g = gate(log);
      final result = await run(g, 'c1', () async => const DeviceToolResult(success: true, data: {'a': 1}));
      await run(g, 'c1', () async => const DeviceToolResult(success: true));
      expect(result.success, isTrue);
      final entries = log.after(null, 10);
      expect(entries, hasLength(1));
      expect(entries.single.outcome, 'ok');
      expect(entries.single.sessionId, 's1');
      expect(log.verify().ok, isTrue);
    });

    test('refuses while the switch is on and records the refusal', () async {
      final log = AuditLog(directory: scratch(), deviceId: 'phone-1');
      await KillSwitch.trigger('ui');
      var ran = false;
      final result = await run(gate(log), 'c1', () async {
        ran = true;
        return const DeviceToolResult(success: true);
      });
      expect(result.success, isFalse);
      expect(ran, isFalse);
      expect(log.after(null, 10).single.outcome, 'denied');
    });

    test('stops an action that is already running when the switch is pulled', () async {
      final log = AuditLog(directory: scratch(), deviceId: 'phone-1');
      final never = Completer<DeviceToolResult>();
      final pending = run(gate(log), 'c1', () => never.future);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      await KillSwitch.trigger('notification');
      final result = await pending.timeout(const Duration(seconds: 2));
      expect(result.success, isFalse);
      expect(result.error, stoppedMessage);
      expect(log.after(null, 10).single.outcome, 'killed');
    });

    test('a throwing action is reported as an error', () async {
      final log = AuditLog(directory: scratch(), deviceId: 'phone-1');
      final result = await run(gate(log), 'c1', () async => throw StateError('boom'));
      expect(result.success, isFalse);
      expect(log.after(null, 10).single.outcome, 'error');
    });
  });

  group('capabilities', () {
    const granted = AlertPermissionStatus(notifications: true, dnd: true, fullScreen: true, battery: true);

    CapabilityRow row(List<CapabilityRow> rows, String id) => rows.firstWhere((r) => r.id == id);

    test('adapts to the Android version instead of assuming one', () {
      final old = buildRows(sdk: 29, accessibility: false, alerts: const AlertPermissionStatus(), location: LocationPermission.denied);
      expect(row(old, 'notifications').status, CapabilityStatus.notNeeded);
      expect(row(old, 'full_screen').status, CapabilityStatus.notNeeded);
      expect(row(old, 'accessibility').detail, isNull);
      final modern = buildRows(sdk: 36, accessibility: false, alerts: const AlertPermissionStatus(), location: LocationPermission.denied);
      expect(row(modern, 'notifications').status, CapabilityStatus.needsSetup);
      expect(row(modern, 'full_screen').status, CapabilityStatus.needsSetup);
      expect(row(modern, 'accessibility').detail, contains('restricted settings'));
    });

    test('a failed check degrades to unknown instead of throwing', () {
      final rows = buildRows(sdk: null, accessibility: null, alerts: null, location: null);
      expect(row(rows, 'accessibility').status, CapabilityStatus.unknown);
      expect(row(rows, 'location').status, CapabilityStatus.unknown);
      expect(row(rows, 'battery').status, CapabilityStatus.unknown);
    });

    test('granted permissions show as ready and untouched ones as asked later', () {
      final rows = buildRows(sdk: 34, accessibility: true, alerts: granted, location: LocationPermission.whileInUse);
      expect(row(rows, 'accessibility').status, CapabilityStatus.ready);
      expect(row(rows, 'location').status, CapabilityStatus.ready);
      expect(row(rows, 'phone_sms').status, CapabilityStatus.onDemand);
      expect(row(rows, 'contacts').status, CapabilityStatus.onDemand);
    });

    test('guarded turns an exception into null', () async {
      expect(await guarded<int>(() async => throw PlatformException(code: 'x')), isNull);
      expect(await guarded<int>(() async => 4), 4);
    });
  });

  group('protocol', () {
    test('tool calls carry the session and risk tier', () {
      final call = ServerMessage.fromRaw(
        '{"type":"tool_call","id":"1","requestId":"r","tool":"pc_media","callId":"c","params":{},"approvalRequired":false,"executor":"device","sessionId":"s1","risk":"R2"}',
      ) as ToolCallMessage;
      expect(call.sessionId, 's1');
      expect(call.risk, 'R2');
    });

    test('control frames parse', () {
      final revoke = ServerMessage.fromRaw('{"type":"control_revoke","id":"1","kill":true,"reason":"kill_switch"}');
      expect(revoke, isA<ControlRevokeMessage>());
      expect((revoke as ControlRevokeMessage).kill, isTrue);
      final state = ServerMessage.fromRaw(
        '{"type":"control_state","id":"1","killedAll":false,"killedDevices":["a"],"sessions":[{"id":"s","deviceId":"a","scopes":["pc:*"],"maxRisk":"R2","startedAt":1,"expiresAt":2000,"startedBy":"cli"}]}',
      ) as ControlStateMessage;
      expect(state.killedDevices, ['a']);
      expect(state.sessions.single.scopes, ['pc:*']);
      final ack = ServerMessage.fromRaw('{"type":"audit_sync_ack","id":"1","requestId":"r","accepted":2,"lastSeq":1}') as AuditSyncAckMessage;
      expect(ack.lastSeq, 1);
    });

    test('outgoing frames match the server schema', () {
      expect(const DeviceControlStateMessage(id: 'i', killed: true, source: 'notification').toJson(), {
        'type': 'device_control_state',
        'id': 'i',
        'killed': true,
        'source': 'notification',
      });
      expect(const AuditSyncMessage(id: 'i', entries: []).toJson()['type'], 'audit_sync');
    });
  });

  group('permissions center', () {
    testWidgets('shows the switch, capabilities and recent activity, and stops from the switch', (tester) async {
      setSurface(tester, const Size(420, 3000));
      final dir = scratch();
      final log = AuditLog(directory: dir, deviceId: 'phone-1')
        ..append(ts: 1700000000000, sessionId: '', tool: 'device_vibrate', risk: 'R1', outcome: 'ok', durationMs: 3, args: '{}', summary: 'ok');
      final probe = FakeProbe(buildRows(sdk: 34, accessibility: true, alerts: const AlertPermissionStatus(notifications: true), location: LocationPermission.denied));
      await tester.pumpWidget(harnessApp(const PermissionsCenterScreen(), [
        ...fakeOverrides(chat: const ChatState()),
        settingsControllerProvider.overrideWith(() => FakeSettings(const AppConfig(deviceId: 'phone-1'))),
        capabilityProbeProvider.overrideWithValue(probe),
        auditDirectoryProvider.overrideWithValue(() async => dir),
      ]));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('cap-accessibility')), findsOneWidget);
      expect(find.text('Asked when first used'), findsWidgets);
      expect(find.byKey(const ValueKey('audit-0')), findsOneWidget);
      expect(find.byKey(const ValueKey('chain-badge')), findsOneWidget);
      expect(find.byKey(const ValueKey('no-sessions')), findsOneWidget);
      expect(find.textContaining('Android API level 34'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('control-switch')));
      await tester.pumpAndSettle();
      expect((await KillSwitch.read()).killed, isTrue);
      expect(find.textContaining('Stopped from this screen'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('control-switch')));
      await tester.pumpAndSettle();
      expect((await KillSwitch.read()).killed, isFalse);
      expect(log.verify().ok, isTrue);
    });
  });
}

class FakeProbe implements CapabilityProbe {
  FakeProbe(this._rows);

  final List<CapabilityRow> _rows;

  @override
  bool get supported => true;

  @override
  Future<int?> sdkInt() async => 34;

  @override
  Future<List<CapabilityRow>> rows() async => _rows;
}
