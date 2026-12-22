import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../chat/chat_controller.dart';
import '../chat/sessions_controller.dart';
import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';
import 'export_service.dart';

const memoryPageSize = 30;
const memorySearchLimit = 100;
const exportSessionPage = 100;
const exportHistoryPage = 200;

enum DataProblem { unsupported, forbidden, failed }

enum DataWork { export, clear }

DataProblem classifyProblem(Object error) {
  if (error is ServerRequestError) {
    if (error.code == 'PERMISSION_DENIED') return DataProblem.forbidden;
    if (error.code == 'UNKNOWN_TYPE' || error.code == 'VALIDATION_ERROR') return DataProblem.unsupported;
  }
  return DataProblem.failed;
}

String problemText(DataProblem problem, [String? detail]) => switch (problem) {
      DataProblem.unsupported => 'This server is too old for memory tools. Update the Jarvis server to use them here.',
      DataProblem.forbidden => 'Memory tools need the admin key.',
      DataProblem.failed => (detail == null || detail.isEmpty) ? 'Could not reach the server.' : detail,
    };

class DataState {
  const DataState({
    this.stats,
    this.statsProblem,
    this.memories = const [],
    this.query = '',
    this.pinnedOnly = false,
    this.hasMore = false,
    this.loading = false,
    this.loadingMore = false,
    this.loaded = false,
    this.problem,
    this.problemDetail,
    this.deleting = const {},
    this.work,
    this.progress,
    this.lastExport,
    this.actionError,
    this.notice,
  });

  final DataStats? stats;
  final DataProblem? statsProblem;
  final List<MemoryItem> memories;
  final String query;
  final bool pinnedOnly;
  final bool hasMore;
  final bool loading;
  final bool loadingMore;
  final bool loaded;
  final DataProblem? problem;
  final String? problemDetail;
  final Set<String> deleting;
  final DataWork? work;
  final String? progress;
  final String? lastExport;
  final String? actionError;
  final String? notice;

  bool get unsupported => problem == DataProblem.unsupported || statsProblem == DataProblem.unsupported;

  DataState copyWith({
    DataStats? stats,
    DataProblem? statsProblem,
    List<MemoryItem>? memories,
    String? query,
    bool? pinnedOnly,
    bool? hasMore,
    bool? loading,
    bool? loadingMore,
    bool? loaded,
    DataProblem? problem,
    String? problemDetail,
    Set<String>? deleting,
    DataWork? work,
    String? progress,
    String? lastExport,
    String? actionError,
    String? notice,
    bool clearStats = false,
    bool clearStatsProblem = false,
    bool clearProblem = false,
    bool clearWork = false,
    bool clearActionError = false,
    bool clearNotice = false,
  }) =>
      DataState(
        stats: clearStats ? null : (stats ?? this.stats),
        statsProblem: clearStatsProblem ? null : (statsProblem ?? this.statsProblem),
        memories: memories ?? this.memories,
        query: query ?? this.query,
        pinnedOnly: pinnedOnly ?? this.pinnedOnly,
        hasMore: hasMore ?? this.hasMore,
        loading: loading ?? this.loading,
        loadingMore: loadingMore ?? this.loadingMore,
        loaded: loaded ?? this.loaded,
        problem: clearProblem ? null : (problem ?? this.problem),
        problemDetail: clearProblem ? null : (problemDetail ?? this.problemDetail),
        deleting: deleting ?? this.deleting,
        work: clearWork ? null : (work ?? this.work),
        progress: clearWork ? null : (progress ?? this.progress),
        lastExport: lastExport ?? this.lastExport,
        actionError: clearActionError ? null : (actionError ?? this.actionError),
        notice: clearNotice ? null : (notice ?? this.notice),
      );
}

final exportSinkProvider = Provider<ExportSink>((ref) => ShareExportSink());

final dataClockProvider = Provider<DateTime Function()>((ref) => DateTime.now);

class DataController extends Notifier<DataState> {
  int _generation = 0;

  ConnectionController get _connection => ref.read(connectionControllerProvider.notifier);

  @override
  DataState build() {
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next != ConnectionStatus.connected) _generation++;
    });
    return const DataState();
  }

  bool get _connected => ref.read(connectionControllerProvider).status == ConnectionStatus.connected;

  Future<void> loadStats() async {
    if (!_connected) return;
    final c = _connection;
    try {
      final reply = await c.request<DataStatsResponse>(DataRequests.stats(c.newRequestId()));
      state = state.copyWith(stats: reply.stats, clearStatsProblem: true);
    } catch (e) {
      state = state.copyWith(statsProblem: classifyProblem(e));
    }
  }

  Future<void> refresh() async {
    await Future.wait([loadStats(), loadMemories()]);
  }

  Future<void> loadMemories() => _fetch(reset: true);

  Future<void> loadMore() async {
    if (!state.hasMore || state.loading || state.loadingMore || state.query.isNotEmpty) return;
    await _fetch(reset: false);
  }

  Future<void> search(String query) async {
    final clean = query.trim();
    if (clean == state.query) return;
    state = state.copyWith(query: clean);
    await _fetch(reset: true);
  }

  Future<void> setPinnedOnly(bool value) async {
    if (value == state.pinnedOnly) return;
    state = state.copyWith(pinnedOnly: value);
    await _fetch(reset: true);
  }

  Future<void> _fetch({required bool reset}) async {
    if (!_connected) return;
    _generation++;
    final mine = _generation;
    final query = state.query;
    final searching = query.isNotEmpty;
    state = reset ? state.copyWith(loading: true, loadingMore: false, clearProblem: true) : state.copyWith(loadingMore: true);
    final c = _connection;
    try {
      final reply = await c.request<MemoriesListResponse>(
        DataRequests.memories(
          c.newRequestId(),
          query: query,
          pinnedOnly: state.pinnedOnly,
          limit: searching ? memorySearchLimit : memoryPageSize,
          offset: reset || searching ? 0 : state.memories.length,
        ),
        timeout: const Duration(seconds: 15),
      );
      if (mine != _generation) return;
      final known = {for (final m in state.memories) m.id};
      state = state.copyWith(
        memories: reset || searching ? reply.memories : [...state.memories, for (final m in reply.memories) if (!known.contains(m.id)) m],
        hasMore: reply.hasMore && !searching,
        loading: false,
        loadingMore: false,
        loaded: true,
        clearProblem: true,
      );
    } catch (e) {
      if (mine != _generation) return;
      state = state.copyWith(
        loading: false,
        loadingMore: false,
        loaded: true,
        problem: classifyProblem(e),
        problemDetail: e is ServerRequestError ? e.message : '$e',
      );
    }
  }

  Future<bool> removeMemory(String id) async {
    if (!_connected || state.deleting.contains(id)) return false;
    state = state.copyWith(deleting: {...state.deleting, id}, clearActionError: true);
    final c = _connection;
    try {
      final reply = await c.request<MemoryDeleteResponse>(DataRequests.deleteMemory(c.newRequestId(), id));
      state = state.copyWith(
        deleting: {...state.deleting}..remove(id),
        memories: [for (final m in state.memories) if (m.id != id) m],
      );
      unawaited(loadStats());
      return reply.deleted;
    } catch (e) {
      state = state.copyWith(
        deleting: {...state.deleting}..remove(id),
        actionError: e is ServerRequestError ? e.message : 'Could not delete the memory.',
      );
      return false;
    }
  }

  Future<List<SessionSummary>> _allSessions(void Function(int count) onPage) async {
    final out = <SessionSummary>[];
    String? before;
    final c = _connection;
    for (var page = 0; page < 1000; page++) {
      final reply = await c.request<SessionsListResponse>(
        SessionRequests.list(c.newRequestId(), limit: exportSessionPage, before: before),
        timeout: const Duration(seconds: 20),
      );
      out.addAll(reply.sessions);
      onPage(out.length);
      if (reply.nextCursor == null) break;
      before = reply.nextCursor;
    }
    return out;
  }

  Future<List<HistoryMessage>> _fullHistory(String sessionId) async {
    final chunks = <List<HistoryMessage>>[];
    String? before;
    final c = _connection;
    for (var page = 0; page < 1000; page++) {
      final reply = await c.request<HistoryResponse>(
        SessionRequests.history(c.newRequestId(), sessionId, limit: exportHistoryPage, before: before),
        timeout: const Duration(seconds: 20),
      );
      chunks.insert(0, reply.messages);
      if (reply.nextCursor == null) break;
      before = reply.nextCursor;
    }
    return [for (final chunk in chunks) ...chunk];
  }

  Future<String?> exportChats() async {
    if (!_connected || state.work != null) return null;
    state = state.copyWith(work: DataWork.export, progress: 'Reading your chats', clearActionError: true, clearNotice: true);
    try {
      final sessions = await _allSessions((n) => state = state.copyWith(progress: 'Found $n chats'));
      final exported = <Map<String, dynamic>>[];
      for (var i = 0; i < sessions.length; i++) {
        state = state.copyWith(progress: 'Reading chat ${i + 1} of ${sessions.length}');
        exported.add(exportedSessionJson(sessions[i], await _fullHistory(sessions[i].sessionId)));
      }
      final now = ref.read(dataClockProvider)();
      final bytes = utf8.encode(encodeExport(now, exported));
      final path = await ref.read(exportSinkProvider).save(exportFileName(now), bytes);
      state = state.copyWith(clearWork: true, lastExport: path, notice: 'Saved ${exported.length} chats.');
      return path;
    } catch (e) {
      state = state.copyWith(clearWork: true, actionError: e is ServerRequestError ? e.message : 'The export failed: $e');
      return null;
    }
  }

  Future<int?> clearChats() async {
    if (!_connected || state.work != null) return null;
    state = state.copyWith(work: DataWork.clear, progress: 'Looking for chats', clearActionError: true, clearNotice: true);
    var removed = 0;
    try {
      final sessions = await _allSessions((_) {});
      final c = _connection;
      for (final s in sessions) {
        state = state.copyWith(progress: 'Deleting chat ${removed + 1} of ${sessions.length}');
        await c.request<SessionDeleteResponse>(SessionRequests.delete(c.newRequestId(), s.sessionId));
        removed++;
      }
      state = state.copyWith(clearWork: true, notice: removed == 1 ? 'Deleted 1 chat.' : 'Deleted $removed chats.');
      _afterChatsRemoved();
      unawaited(loadStats());
      return removed;
    } catch (e) {
      final base = e is ServerRequestError ? e.message : 'Clearing failed: $e';
      if (removed > 0) _afterChatsRemoved();
      state = state.copyWith(
        clearWork: true,
        actionError: removed > 0 ? '$base $removed chats were deleted before it stopped.' : base,
      );
      return null;
    }
  }

  void _afterChatsRemoved() {
    ref.read(chatControllerProvider.notifier).newChat();
    unawaited(ref.read(sessionsControllerProvider.notifier).reload());
  }

  void clearMessages() => state = state.copyWith(clearActionError: true, clearNotice: true);
}

final dataControllerProvider = NotifierProvider<DataController, DataState>(DataController.new);
