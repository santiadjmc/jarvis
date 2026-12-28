import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';
import 'ack_queue.dart';
import 'alert_models.dart';
import 'critical_alerts.dart';

const snoozeMs = 15 * 60 * 1000;

class AlertsState {
  const AlertsState({this.alerts = const [], this.digest, this.digestLoading = false, this.presentedId});

  final List<AlertItem> alerts;
  final DigestData? digest;
  final bool digestLoading;
  final String? presentedId;

  List<AlertItem> get open => [for (final a in alerts) if (!a.status.closed && a.status != AlertStatus.snoozed) a];

  AlertItem? get presented {
    for (final a in alerts) {
      if (a.id == presentedId) return a;
    }
    return null;
  }

  AlertsState copyWith({
    List<AlertItem>? alerts,
    DigestData? digest,
    bool? digestLoading,
    String? presentedId,
    bool clearPresented = false,
  }) =>
      AlertsState(
        alerts: alerts ?? this.alerts,
        digest: digest ?? this.digest,
        digestLoading: digestLoading ?? this.digestLoading,
        presentedId: clearPresented ? null : (presentedId ?? this.presentedId),
      );
}

final alertCancelProvider = Provider<Future<void> Function(String alertId)>((ref) => (id) async {
      try {
        await CriticalAlerts.cancel(id);
      } catch (_) {}
    });

class AlertsController extends Notifier<AlertsState> {
  StreamSubscription<ServerMessage>? _sub;

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  @override
  AlertsState build() {
    _sub?.cancel();
    _sub = _connection.messages.listen(_onFrame, onError: (Object _) {});
    ref.onDispose(() => _sub?.cancel());
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected) unawaited(flushQueue());
    });
    return const AlertsState();
  }

  void _onFrame(ServerMessage msg) {
    switch (msg) {
      case AlertFrame m:
        upsert(m.alert);
      case AlertPendingFrame m:
        for (final a in m.alerts) {
          upsert(a);
        }
      case AlertUpdateFrame m:
        applyUpdate(m);
      case DigestFrame m:
        state = state.copyWith(digest: m.digest, digestLoading: false);
      default:
        break;
    }
  }

  void upsert(AlertItem alert) {
    final rest = [for (final a in state.alerts) if (a.id != alert.id) a];
    final merged = alert.ackToken == null
        ? alert.copyWith(ackToken: state.alerts.where((a) => a.id == alert.id).map((a) => a.ackToken).firstOrNull)
        : alert;
    final next = [merged, ...rest]..sort((a, b) => b.urgency - a.urgency != 0 ? b.urgency - a.urgency : b.createdAt - a.createdAt);
    state = state.copyWith(alerts: next.take(50).toList());
  }

  void applyUpdate(AlertUpdateFrame update) {
    final next = [
      for (final a in state.alerts)
        if (a.id != update.id)
          a
        else
          a.copyWith(status: update.status, title: update.title, body: update.body, urgency: update.urgency),
    ];
    final closing = update.status.closed || update.status == AlertStatus.snoozed;
    state = state.copyWith(alerts: next, clearPresented: closing && state.presentedId == update.id);
  }

  void present(AlertRef ref) {
    final known = state.alerts.any((a) => a.id == ref.id);
    if (!known) {
      upsert(AlertItem(
        id: ref.id,
        title: ref.title,
        body: '',
        urgency: 3,
        status: AlertStatus.delivered,
        createdAt: DateTime.now().millisecondsSinceEpoch,
        ackToken: ref.ackToken,
        critical: true,
      ));
    }
    state = state.copyWith(presentedId: ref.id);
  }

  Future<void> handleNotification(AlertRef alert, String? actionId) async {
    present(alert);
    if (actionId == ackActionId) return ack(alert.id);
    if (actionId == snoozeActionId) return snooze(alert.id);
  }

  void dismissPresented() => state = state.copyWith(clearPresented: true);

  Future<void> ack(String alertId, {String action = 'ack', String? suggestionId}) async {
    final alert = state.alerts.where((a) => a.id == alertId).firstOrNull;
    final frame = buildAckFrame(
      id: _connection.newRequestId(),
      alertId: alertId,
      action: action,
      ackToken: alert?.ackToken,
      suggestionId: suggestionId,
      snoozeMs: action == 'snooze' ? snoozeMs : null,
    );
    if (!isLocalTestAlert(alertId) && !_connection.sendFrame(frame)) await AckQueue.enqueue(frame);
    await ref.read(alertCancelProvider)(alertId);
    final status = action == 'snooze' ? AlertStatus.snoozed : AlertStatus.acked;
    applyUpdate(AlertUpdateFrame(id: alertId, status: status));
  }

  Future<void> snooze(String alertId) => ack(alertId, action: 'snooze');

  Future<int> flushQueue() => AckQueue.drain(_connection.sendFrame);

  bool requestDigest() {
    final sent = _connection.sendFrame({'type': 'digest_request', 'id': _connection.newRequestId()});
    state = state.copyWith(digestLoading: sent);
    return sent;
  }
}

final alertsControllerProvider = NotifierProvider<AlertsController, AlertsState>(AlertsController.new);
