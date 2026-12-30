import 'dart:async';

import '../services/device_tools/device_tool_executor.dart';
import 'audit_chain.dart';
import 'audit_log.dart';
import 'kill_switch.dart';

typedef AuditLogResolver = Future<AuditLog?> Function(String deviceId);
typedef KillReader = Future<KillState> Function();

const killedMessage = 'Device control is switched off on this phone. Switch it back on in Permissions & control.';
const stoppedMessage = 'Stopped by the kill switch before it finished.';

class DeviceControl {
  DeviceControl({
    required this.resolveLog,
    KillReader? readKill,
    this.pollInterval = const Duration(milliseconds: 400),
    DateTime Function()? clock,
  })  : _readKill = readKill ?? KillSwitch.read,
        _clock = clock ?? DateTime.now;

  final AuditLogResolver resolveLog;
  final KillReader _readKill;
  final Duration pollInterval;
  final DateTime Function() _clock;
  final Set<String> _audited = {};

  Future<DeviceToolResult> run({
    required String deviceId,
    required String callId,
    required String tool,
    required Map<String, dynamic> params,
    required Future<DeviceToolResult> Function() action,
    String? sessionId,
    String? risk,
  }) async {
    final started = _clock();
    Future<void> record(String outcome, String summary) async {
      if (!_audited.add(callId)) return;
      if (_audited.length > 256) _audited.remove(_audited.first);
      try {
        final log = await resolveLog(deviceId);
        log?.append(
          ts: started.millisecondsSinceEpoch,
          sessionId: sessionId ?? '',
          tool: tool,
          risk: risk ?? 'unknown',
          outcome: outcome,
          durationMs: _clock().difference(started).inMilliseconds,
          args: summarizeArgs(params),
          summary: summary,
        );
      } catch (_) {
        return;
      }
    }

    if ((await _readKill()).killed) {
      await record('denied', killedMessage);
      return DeviceToolResult.failure(killedMessage);
    }

    final stop = Completer<void>();
    final timer = Timer.periodic(pollInterval, (_) async {
      if (stop.isCompleted) return;
      if ((await _readKill()).killed && !stop.isCompleted) stop.complete();
    });
    try {
      final first = await Future.any<DeviceToolResult?>([
        action(),
        stop.future.then((_) => null),
      ]);
      if (first == null) {
        await record('killed', stoppedMessage);
        return DeviceToolResult.failure(stoppedMessage);
      }
      await record(
        first.success ? 'ok' : 'error',
        summarizeOutcome(success: first.success, data: first.data, error: first.error),
      );
      return first;
    } catch (e) {
      await record('error', summarizeOutcome(success: false, error: '$e'));
      return DeviceToolResult.failure('Device action failed: $e');
    } finally {
      timer.cancel();
    }
  }
}
