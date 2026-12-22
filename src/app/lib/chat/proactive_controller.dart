import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

const proactiveAckBatch = 100;
const proactiveRecentLimit = 20;

class ProactiveState {
  const ProactiveState({this.unread = const [], this.acked = const [], this.recent = const []});

  final List<ProactiveEntry> unread;
  final List<String> acked;
  final List<ProactiveEntry> recent;

  int get unreadCount => unread.length;
}

class ProactiveController extends Notifier<ProactiveState> {
  StreamSubscription<ServerMessage>? _sub;

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  @override
  ProactiveState build() {
    _sub?.cancel();
    _sub = _connection.messages.listen(_onFrame, onError: (Object _) {});
    ref.onDispose(() => _sub?.cancel());
    return const ProactiveState();
  }

  void _onFrame(ServerMessage msg) {
    switch (msg) {
      case ProactivePendingMessage m:
        receive(m.messages);
      case ProactiveMessage m:
        receive([m.message]);
      default:
        break;
    }
  }

  void receive(List<ProactiveEntry> entries) {
    final known = {...state.unread.map((e) => e.id), ...state.acked};
    final fresh = [for (final e in entries) if (!known.contains(e.id)) e];
    if (fresh.isEmpty) return;
    final recent = [...fresh.reversed, ...state.recent];
    state = ProactiveState(
      unread: [...state.unread, ...fresh],
      acked: state.acked,
      recent: recent.length > proactiveRecentLimit ? recent.sublist(0, proactiveRecentLimit) : recent,
    );
  }

  int reportSeen() {
    final unread = state.unread;
    if (unread.isEmpty) return 0;
    final batch = unread.take(proactiveAckBatch).toList();
    final ids = [for (final e in batch) e.id];
    final sent = _connection.sendFrame(SessionRequests.proactiveAck(_connection.newRequestId(), ids));
    if (!sent) return 0;
    final gone = ids.toSet();
    final acked = [...state.acked, ...ids];
    state = ProactiveState(
      unread: [for (final e in state.unread) if (!gone.contains(e.id)) e],
      acked: acked.length > 500 ? acked.sublist(acked.length - 500) : acked,
      recent: state.recent,
    );
    return ids.length;
  }
}

final proactiveControllerProvider = NotifierProvider<ProactiveController, ProactiveState>(ProactiveController.new);
