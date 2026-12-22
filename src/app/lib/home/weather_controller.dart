import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../data/data_controller.dart';
import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

class WeatherState {
  const WeatherState({this.weather, this.loaded = false, this.loading = false, this.unsupported = false, this.error});

  final WeatherResponse? weather;
  final bool loaded;
  final bool loading;
  final bool unsupported;
  final String? error;
}

class WeatherController extends Notifier<WeatherState> {
  @override
  WeatherState build() {
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected && prev != ConnectionStatus.connected) unawaited(load());
    });
    return const WeatherState();
  }

  Future<WeatherResponse?> load({String? location}) async {
    if (ref.read(connectionControllerProvider).status != ConnectionStatus.connected) return state.weather;
    state = WeatherState(weather: state.weather, loaded: state.loaded, loading: true, unsupported: state.unsupported);
    final c = ref.read(connectionControllerProvider.notifier);
    try {
      final reply = await c.request<WeatherResponse>(DataRequests.weather(c.newRequestId(), location: location), timeout: const Duration(seconds: 20));
      state = WeatherState(weather: reply, loaded: true);
      return reply;
    } catch (e) {
      final problem = classifyProblem(e);
      state = WeatherState(
        weather: state.weather,
        loaded: true,
        unsupported: problem == DataProblem.unsupported,
        error: e is ServerRequestError ? e.message : 'Weather is not available right now.',
      );
      return null;
    }
  }
}

final weatherControllerProvider = NotifierProvider<WeatherController, WeatherState>(WeatherController.new);
