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

  /// False when the server predates the models protocol: the UI falls back to a plain model name.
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

  /// Chat-capable models grouped by provider id (insertion order = provider order).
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

/// Provider health, model catalogue and role assignments from the server. Read-only apart from
/// [setRole]; providers and API keys are managed with the server CLI, never from the app.
class ModelsController extends Notifier<ModelsState> {
  @override
  ModelsState build() {
    final features = ref.watch(connectionControllerProvider.select((c) => c.features));
    return ModelsState(supported: features.contains('models'));
  }

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  /// Loads providers, models and roles. [live] makes the server probe providers and re-discover models.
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

  /// Older servers: only the active model list from `config get models` is available.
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
      // No list at all: the picker still allows typing a model name.
      state = state.copyWith(loading: false, loadedOnce: true);
    }
  }

  /// Checks [model] (`null` = automatic) for a conversation. Returns the canonical ref to use, or throws
  /// a [StateError] with the reason. Older servers can't validate: the name is accepted as typed.
  Future<String?> validateSelection(String? model, {String? sessionId}) async {
    if (model == null || model.trim().isEmpty) return null;
    if (!state.supported) return model.trim();
    final c = _connection;
    final reply = await c.request<ModelSelectResponse>(ModelsRequests.select(c.newRequestId(), sessionId: sessionId, model: model.trim()));
    if (!reply.ok) throw StateError(reply.error ?? 'That model is not available.');
    return reply.model ?? model.trim();
  }

  /// Changes a role on the server. Returns an error message, or null on success.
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
