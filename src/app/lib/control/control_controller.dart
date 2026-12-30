import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import 'package:uuid/uuid.dart';

import '../core/app_config.dart';
import '../protocol/jarvis_protocol.dart';
import '../services/background/background_connection_service.dart';
import '../services/ws/connection_controller.dart';
import 'audit_chain.dart';
import 'audit_log.dart';
import 'device_control.dart';
import 'kill_switch.dart';

const _uuid = Uuid();

@immutable
class ControlState {
  const ControlState({
    this.kill = const KillState.on(),
    this.loaded = false,
    this.sessions = const [],
    this.serverKilledAll = false,
    this.audit = const [],
    this.check,
  });

  final KillState kill;
  final bool loaded;
  final List<ControlSessionInfo> sessions;
  final bool serverKilledAll;
  final List<AuditEntry> audit;
  final ChainCheck? check;

  ControlState copyWith({
    KillState? kill,
    bool? loaded,
    List<ControlSessionInfo>? sessions,
    bool? serverKilledAll,
    List<AuditEntry>? audit,
    ChainCheck? check,
  }) =>
      ControlState(
        kill: kill ?? this.kill,
        loaded: loaded ?? this.loaded,
        sessions: sessions ?? this.sessions,
        serverKilledAll: serverKilledAll ?? this.serverKilledAll,
        audit: audit ?? this.audit,
        check: check ?? this.check,
      );
}

final auditDirectoryProvider = Provider<Future<Directory> Function()>((ref) => () async {
      final base = await getApplicationSupportDirectory();
      return Directory('${base.path}/control');
    });

final auditLogProvider = Provider<AuditLogResolver>((ref) {
  AuditLog? cached;
  return (deviceId) async {
    if (cached != null && cached!.deviceId == deviceId) return cached;
    final directory = await ref.read(auditDirectoryProvider)();
    return cached = AuditLog(directory: directory, deviceId: deviceId);
  };
});

final deviceControlProvider = Provider<DeviceControl>((ref) => DeviceControl(resolveLog: ref.read(auditLogProvider)));

class ControlController extends Notifier<ControlState> {
  StreamSubscription<KillState>? _kills;
  StreamSubscription<ServerMessage>? _messages;
  bool _flushing = false;

  @override
  ControlState build() {
    _kills = KillSwitch.changes.listen(_onKillChanged);
    _messages = ref.read(connectionControllerProvider.notifier).messages.listen(_onMessage);
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected && prev != ConnectionStatus.connected) unawaited(_onConnected());
    });
    ref.onDispose(() {
      _kills?.cancel();
      _messages?.cancel();
    });
    unawaited(_load());
    return const ControlState();
  }

  Future<void> _load() async {
    final kill = await KillSwitch.read();
    state = state.copyWith(kill: kill, loaded: true);
    await refreshAudit();
  }

  String get _deviceId => ref.read(settingsControllerProvider).effectiveDeviceId;

  Future<void> refreshAudit() async {
    try {
      final log = await ref.read(auditLogProvider)(_deviceId);
      if (log == null) return;
      state = state.copyWith(audit: log.recent(12), check: log.verify());
    } catch (_) {
      return;
    }
  }

  Future<void> kill({String source = 'ui'}) async {
    final next = await KillSwitch.trigger(source);
    state = state.copyWith(kill: next);
    await _announce(next, source);
    await BackgroundConnectionService.refreshControlNotification(killed: true);
  }

  Future<void> resume() async {
    final next = await KillSwitch.resume();
    state = state.copyWith(kill: next);
    await _announce(next, 'resume');
    await BackgroundConnectionService.refreshControlNotification(killed: false);
  }

  Future<void> reloadFromDisk() async {
    final kill = await KillSwitch.read();
    if (kill != state.kill) state = state.copyWith(kill: kill);
  }

  void _onKillChanged(KillState next) {
    if (next != state.kill) state = state.copyWith(kill: next);
  }

  Future<void> _announce(KillState kill, String source) async {
    ref.read(connectionControllerProvider.notifier).sendFrame(
          DeviceControlStateMessage(id: _uuid.v4(), killed: kill.killed, source: _reportable(source)).toJson(),
        );
  }

  static String _reportable(String source) => const {'notification', 'remote', 'resume', 'startup', 'ui'}.contains(source) ? source : 'ui';

  Future<void> _onConnected() async {
    final kill = await KillSwitch.read();
    if (kill != state.kill) state = state.copyWith(kill: kill);
    if (kill.killed) await _announce(kill, kill.source ?? 'startup');
    ref.read(connectionControllerProvider.notifier).sendFrame({
      'type': 'control_command',
      'id': _uuid.v4(),
      'action': 'status',
    });
    await flushAudit();
  }

  void _onMessage(ServerMessage msg) {
    switch (msg) {
      case ControlRevokeMessage(kill: final stop) when stop:
        unawaited(kill(source: 'remote'));
      case ControlStateMessage snapshot:
        state = state.copyWith(sessions: snapshot.sessions, serverKilledAll: snapshot.killedAll);
      case AuditSyncAckMessage ack:
        unawaited(_onAck(ack));
      case ToolResultMessage():
        unawaited(refreshAudit().then((_) => flushAudit()));
      default:
        break;
    }
  }

  Future<void> _onAck(AuditSyncAckMessage ack) async {
    if (ack.rejected != null || ack.lastSeq < 0) return;
    final log = await ref.read(auditLogProvider)(_deviceId);
    if (log == null) return;
    log.acknowledge(ack.lastSeq);
    if (log.after(log.cursor, 1).isNotEmpty) await flushAudit();
  }

  Future<void> flushAudit() async {
    if (_flushing) return;
    _flushing = true;
    try {
      final log = await ref.read(auditLogProvider)(_deviceId);
      if (log == null) return;
      final pending = log.after(log.cursor, 100);
      if (pending.isEmpty) return;
      ref.read(connectionControllerProvider.notifier).sendFrame(
            AuditSyncMessage(id: _uuid.v4(), entries: [for (final e in pending) e.toJson()]).toJson(),
          );
    } catch (_) {
      return;
    } finally {
      _flushing = false;
    }
  }
}

final controlControllerProvider = NotifierProvider<ControlController, ControlState>(ControlController.new);

final controlBridgeProvider = Provider<void>((ref) {
  ref.read(controlControllerProvider);
  void onTaskData(Object data) {
    if (data is Map && data['control'] == 'killed') {
      unawaited(ref.read(controlControllerProvider.notifier).reloadFromDisk());
    }
  }

  if (!kIsWeb && Platform.isAndroid) {
    FlutterForegroundTask.addTaskDataCallback(onTaskData);
    ref.onDispose(() => FlutterForegroundTask.removeTaskDataCallback(onTaskData));
  }
});
