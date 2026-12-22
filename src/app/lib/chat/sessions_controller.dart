import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';
import 'chat_controller.dart';

const sessionsPageSize = 30;

enum SessionBusy { renaming, deleting }

List<SessionSummary> sortSessions(Iterable<SessionSummary> items) {
  final list = [...items];
  list.sort((a, b) {
    final byTime = b.updatedAt.compareTo(a.updatedAt);
    return byTime != 0 ? byTime : a.sessionId.compareTo(b.sessionId);
  });
  return list;
}

List<SessionSummary> mergeSessionPage(List<SessionSummary> existing, List<SessionSummary> page) {
  final byId = {for (final s in existing) s.sessionId: s};
  for (final item in page) {
    final known = byId[item.sessionId];
    byId[item.sessionId] = known != null && known.updatedAt > item.updatedAt ? known : item;
  }
  return sortSessions(byId.values);
}

class SessionsState {
  const SessionsState({
    this.items = const [],
    this.query = '',
    this.nextCursor,
    this.loaded = false,
    this.loading = false,
    this.loadingMore = false,
    this.error,
    this.busy = const {},
  });

  final List<SessionSummary> items;
  final String query;
  final String? nextCursor;
  final bool loaded;
  final bool loading;
  final bool loadingMore;
  final String? error;
  final Map<String, SessionBusy> busy;

  SessionSummary? get proactive => items.where((s) => s.sessionId == proactiveSessionId).firstOrNull;

  List<SessionSummary> get regular => [for (final s in items) if (s.sessionId != proactiveSessionId) s];

  SessionsState copyWith({
    List<SessionSummary>? items,
    String? query,
    String? nextCursor,
    bool? loaded,
    bool? loading,
    bool? loadingMore,
    String? error,
    Map<String, SessionBusy>? busy,
    bool clearCursor = false,
    bool clearError = false,
  }) =>
      SessionsState(
        items: items ?? this.items,
        query: query ?? this.query,
        nextCursor: clearCursor ? null : (nextCursor ?? this.nextCursor),
        loaded: loaded ?? this.loaded,
        loading: loading ?? this.loading,
        loadingMore: loadingMore ?? this.loadingMore,
        error: clearError ? null : (error ?? this.error),
        busy: busy ?? this.busy,
      );
}

class SessionsController extends Notifier<SessionsState> {
  int _generation = 0;
  StreamSubscription<ServerMessage>? _sub;

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  @override
  SessionsState build() {
    _sub?.cancel();
    _sub = _connection.messages.listen(_onFrame, onError: (Object _) {});
    ref.onDispose(() => _sub?.cancel());
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected && prev != ConnectionStatus.connected) unawaited(reload());
    });
    if (ref.read(connectionControllerProvider).status == ConnectionStatus.connected) {
      scheduleMicrotask(reload);
    }
    return const SessionsState();
  }

  void _onFrame(ServerMessage msg) {
    switch (msg) {
      case SessionUpdatedMessage m:
        applyUpdated(m);
      case SessionDeletedMessage m:
        applyDeleted(m.sessionId);
      default:
        break;
    }
  }

  bool get _connected => ref.read(connectionControllerProvider).status == ConnectionStatus.connected;

  Future<void> reload() => _run(reset: true);

  Future<void> loadMore() async {
    if (state.nextCursor == null || state.loading || state.loadingMore) return;
    await _run(reset: false);
  }

  Future<void> setQuery(String query) async {
    if (query == state.query) return;
    state = state.copyWith(query: query, clearCursor: true);
    await _run(reset: true);
  }

  Future<void> _run({required bool reset}) async {
    if (!_connected) return;
    _generation += 1;
    final mine = _generation;
    state = reset ? state.copyWith(loading: true, loadingMore: false, clearError: true) : state.copyWith(loadingMore: true);
    final c = _connection;
    try {
      final reply = await c.request<SessionsListResponse>(
        SessionRequests.list(
          c.newRequestId(),
          limit: sessionsPageSize,
          before: reset ? null : state.nextCursor,
          query: state.query,
        ),
        timeout: const Duration(seconds: 15),
      );
      if (mine != _generation) return;
      state = state.copyWith(
        items: reset ? sortSessions(reply.sessions) : mergeSessionPage(state.items, reply.sessions),
        nextCursor: reply.nextCursor,
        clearCursor: reply.nextCursor == null,
        loaded: true,
        loading: false,
        loadingMore: false,
        clearError: true,
      );
    } catch (e) {
      if (mine != _generation) return;
      state = state.copyWith(loading: false, loadingMore: false, loaded: true, error: '$e');
    }
  }

  Future<String?> rename(String sessionId, String title) async {
    final clean = title.trim();
    if (clean.isEmpty) return 'Give the chat a name.';
    state = state.copyWith(busy: {...state.busy, sessionId: SessionBusy.renaming});
    final c = _connection;
    try {
      final reply = await c.request<SessionRenameResponse>(SessionRequests.rename(c.newRequestId(), sessionId, clean));
      state = state.copyWith(items: [
        for (final s in state.items) s.sessionId == sessionId ? s.copyWith(title: reply.title) : s,
      ]);
      return null;
    } catch (e) {
      return '$e';
    } finally {
      state = state.copyWith(busy: {...state.busy}..remove(sessionId));
    }
  }

  Future<String?> remove(String sessionId) async {
    state = state.copyWith(busy: {...state.busy, sessionId: SessionBusy.deleting});
    final c = _connection;
    try {
      await c.request<SessionDeleteResponse>(SessionRequests.delete(c.newRequestId(), sessionId));
      applyDeleted(sessionId);
      ref.read(chatControllerProvider.notifier).onSessionDeleted(sessionId);
      return null;
    } catch (e) {
      return '$e';
    } finally {
      state = state.copyWith(busy: {...state.busy}..remove(sessionId));
    }
  }

  void applyUpdated(SessionUpdatedMessage update) {
    final known = state.items.any((s) => s.sessionId == update.sessionId);
    if (known) {
      state = state.copyWith(items: sortSessions([
        for (final s in state.items)
          s.sessionId == update.sessionId
              ? s.copyWith(title: update.title, updatedAt: update.updatedAt, messageCount: update.messageCount)
              : s,
      ]));
      return;
    }
    if (state.query.trim().isNotEmpty) return;
    state = state.copyWith(items: sortSessions([
      SessionSummary(
        sessionId: update.sessionId,
        title: update.title,
        createdAt: update.updatedAt,
        updatedAt: update.updatedAt,
        messageCount: update.messageCount,
      ),
      ...state.items,
    ]));
  }

  void applyDeleted(String sessionId) {
    if (!state.items.any((s) => s.sessionId == sessionId)) return;
    state = state.copyWith(items: [for (final s in state.items) if (s.sessionId != sessionId) s]);
  }
}

final sessionsControllerProvider = NotifierProvider<SessionsController, SessionsState>(SessionsController.new);
