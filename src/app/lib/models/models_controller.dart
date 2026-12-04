import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

class ModelsState {
  const ModelsState({
    this.supported = false,
    this.loading = false,
    this.providers = const [],
    this.models = const [],
    this.roles,
    this.canEdit = false,
    this.error,
    this.discoveryErrors = const {},
    this.restartRequired = false,
    this.loadedOnce = false,
  });

  final bool supported;
  final bool loading;
  final List<ProviderInfo> providers;
  final List<ModelInfo> models;
  final RoleAssignments? roles;
  final bool canEdit;
  final String? error;
  final Map<String, String> discoveryErrors;
  final bool restartRequired;
  final bool loadedOnce;

  Map<String, List<ModelInfo>> get chatModelsByProvider {
    final out = <String, List<ModelInfo>>{};
    for (final m in models.where((m) => !m.isEmbedding)) {
      (out[m.provider] ??= []).add(m);
    }
    return out;
  }

  ModelInfo? find(String? ref) {
    if (ref == null) return null;
    for (final m in models) {
      if (m.ref == ref || m.alias == ref) return m;
    }
    return null;
  }

  ModelsState copyWith({
    bool? supported,
    bool? loading,
    List<ProviderInfo>? providers,
    List<ModelInfo>? models,
    RoleAssignments? roles,
    bool? canEdit,
    String? error,
    Map<String, String>? discoveryErrors,
    bool? restartRequired,
    bool? loadedOnce,
    bool clearError = false,
  }) =>
      ModelsState(
        supported: supported ?? this.supported,
        loading: loading ?? this.loading,
        providers: providers ?? this.providers,
        models: models ?? this.models,
        roles: roles ?? this.roles,
        canEdit: canEdit ?? this.canEdit,
        error: clearError ? null : (error ?? this.error),
        discoveryErrors: discoveryErrors ?? this.discoveryErrors,
        restartRequired: restartRequired ?? this.restartRequired,
        loadedOnce: loadedOnce ?? this.loadedOnce,
      );
}

class ModelsController extends Notifier<ModelsState> {
  @override
  ModelsState build() {
    final features = ref.watch(connectionControllerProvider.select((c) => c.features));
    return ModelsState(supported: features.contains('models'));
  }

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  Future<void> refresh({bool live = false}) async {
    if (state.loading) return;
    state = state.copyWith(loading: true, clearError: true);
    try {
      if (!state.supported) {
        await _loadLegacy();
        return;
      }
      final c = _connection;
      final results = await Future.wait<ServerMessage>([
        c.request<ModelsProvidersResponse>(ModelsRequests.providers(c.newRequestId(), refresh: live), timeout: const Duration(seconds: 20)),
        c.request<ModelsListResponse>(ModelsRequests.list(c.newRequestId(), refresh: live), timeout: const Duration(seconds: 25)),
        c.request<ModelsRolesResponse>(ModelsRequests.roles(c.newRequestId())),
      ]);
      final providers = results[0] as ModelsProvidersResponse;
      final models = results[1] as ModelsListResponse;
      final roles = results[2] as ModelsRolesResponse;
      state = state.copyWith(
        loading: false,
        loadedOnce: true,
        providers: providers.providers,
        models: models.models,
        discoveryErrors: models.errors,
        roles: roles.roles,
        canEdit: roles.canEdit,
      );
    } catch (e) {
      state = state.copyWith(loading: false, loadedOnce: true, error: _message(e));
    }
  }

  Future<void> _loadLegacy() async {
    try {
      final value = await _connection.requestConfig('models');
      final names = value is List
          ? [for (final e in value) if (e is Map && e['isEmbedding'] != true) (e['name'] ?? e['displayName'])?.toString() ?? ''].where((n) => n.isNotEmpty)
          : const <String>[];
      state = state.copyWith(
        loading: false,
        loadedOnce: true,
        models: [for (final n in names) ModelInfo(ref: n, provider: '', model: n)],
      );
    } catch (_) {
      state = state.copyWith(loading: false, loadedOnce: true);
    }
  }

  Future<String?> validateSelection(String? model, {String? sessionId}) async {
    if (model == null || model.trim().isEmpty) return null;
    if (!state.supported) return model.trim();
    final c = _connection;
    final reply = await c.request<ModelSelectResponse>(ModelsRequests.select(c.newRequestId(), sessionId: sessionId, model: model.trim()));
    if (!reply.ok) throw StateError(reply.error ?? 'That model is not available.');
    return reply.model ?? model.trim();
  }

  Future<String?> setRole(String role, String? model) async {
    try {
      final c = _connection;
      final reply = await c.request<ModelsSetRoleResponse>(ModelsRequests.setRole(c.newRequestId(), role, model), timeout: const Duration(seconds: 15));
      if (!reply.ok) return reply.error ?? 'The server refused the change.';
      state = state.copyWith(roles: reply.roles, restartRequired: state.restartRequired || reply.restartRequired);
      if (reply.roles == null) unawaited(refresh());
      return reply.restartRequired ? (reply.error ?? 'Saved. Restart the server to apply.') : null;
    } catch (e) {
      return _message(e);
    }
  }

  static String _message(Object e) => e is StateError ? e.message : '$e';
}

final modelsControllerProvider = NotifierProvider<ModelsController, ModelsState>(ModelsController.new);
