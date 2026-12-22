import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

class AutonomyInfo {
  const AutonomyInfo(this.level, this.label, this.short, this.summary);

  final Autonomy level;
  final String label;
  final String short;
  final String summary;
}

const autonomyLevels = [
  AutonomyInfo(Autonomy.ask, 'Ask', 'Ask', 'Jarvis asks before risky actions like shell commands and file writes.'),
  AutonomyInfo(
    Autonomy.on,
    'Auto-approve',
    'Auto',
    'Tool calls run without asking. File, secret and private-network protections stay in place.',
  ),
  AutonomyInfo(
    Autonomy.full,
    'Full',
    'Full',
    'Nothing asks and the file, secret and private-network protections are lifted as well.',
  ),
];

AutonomyInfo autonomyInfo(Autonomy level) => autonomyLevels.firstWhere((i) => i.level == level);

@immutable
class AutonomyView {
  const AutonomyView({required this.connected, this.level, this.admin, this.legacy = false});

  final bool connected;
  final Autonomy? level;
  final bool? admin;
  final bool legacy;

  bool get known => level != null;
  bool get readOnly => admin == false;

  bool canChoose(Autonomy target) {
    if (!connected || !known) return false;
    if (legacy && target == Autonomy.full) return false;
    if (readOnly && target != Autonomy.ask) return false;
    return true;
  }

  bool get canLower => connected && known && level != Autonomy.ask;

  @override
  bool operator ==(Object other) =>
      other is AutonomyView && other.connected == connected && other.level == level && other.admin == admin && other.legacy == legacy;

  @override
  int get hashCode => Object.hash(connected, level, admin, legacy);
}

final autonomyViewProvider = Provider<AutonomyView>((ref) {
  final c = ref.watch(connectionControllerProvider);
  return AutonomyView(
    connected: c.status == ConnectionStatus.connected,
    level: c.autonomy,
    admin: c.admin,
    legacy: !c.autonomyReported,
  );
});

class AutonomyUi {
  const AutonomyUi({this.busy = false, this.error});

  final bool busy;
  final String? error;
}

class AutonomyController extends Notifier<AutonomyUi> {
  @override
  AutonomyUi build() => const AutonomyUi();

  Future<bool> setLevel(Autonomy level) async {
    final view = ref.read(autonomyViewProvider);
    if (!view.connected) {
      state = const AutonomyUi(error: 'Connect to change this setting.');
      return false;
    }
    if (view.legacy && level == Autonomy.full) {
      state = const AutonomyUi(error: 'This server is too old for full autonomy. Update it first.');
      return false;
    }
    state = const AutonomyUi(busy: true);
    final connection = ref.read(connectionControllerProvider.notifier);
    try {
      if (view.legacy) {
        await connection.setConfig('autoApprove', level == Autonomy.on);
      } else {
        await connection.setConfig('autonomy', level.wire);
      }
      state = const AutonomyUi();
      return true;
    } catch (e) {
      state = AutonomyUi(error: '$e');
      return false;
    }
  }

  Future<bool> lower() async {
    final view = ref.read(autonomyViewProvider);
    if (!view.canLower) return false;
    return setLevel(Autonomy.ask);
  }

  void clearError() => state = const AutonomyUi();
}

final autonomyControllerProvider = NotifierProvider<AutonomyController, AutonomyUi>(AutonomyController.new);
