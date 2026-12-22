import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../data/data_controller.dart';
import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

const agendaHorizonHours = 48;

class AgendaState {
  const AgendaState({this.tasks = const [], this.events = const [], this.loaded = false, this.loading = false, this.unsupported = false, this.error});

  final List<AgendaTask> tasks;
  final List<AgendaEvent> events;
  final bool loaded;
  final bool loading;
  final bool unsupported;
  final String? error;
}

class AgendaController extends Notifier<AgendaState> {
  @override
  AgendaState build() {
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected && prev != ConnectionStatus.connected) unawaited(load());
    });
    return const AgendaState();
  }

  Future<AgendaState> load() async {
    if (ref.read(connectionControllerProvider).status != ConnectionStatus.connected) return state;
    state = AgendaState(tasks: state.tasks, events: state.events, loaded: state.loaded, loading: true, unsupported: state.unsupported);
    final c = ref.read(connectionControllerProvider.notifier);
    try {
      final reply = await c.request<AgendaResponse>(DataRequests.agenda(c.newRequestId(), horizonHours: agendaHorizonHours), timeout: const Duration(seconds: 15));
      state = AgendaState(tasks: reply.tasks, events: reply.events, loaded: true);
    } catch (e) {
      final problem = classifyProblem(e);
      state = AgendaState(
        tasks: state.tasks,
        events: state.events,
        loaded: true,
        unsupported: problem == DataProblem.unsupported,
        error: e is ServerRequestError ? e.message : 'Could not load your agenda.',
      );
    }
    return state;
  }
}

final agendaControllerProvider = NotifierProvider<AgendaController, AgendaState>(AgendaController.new);
