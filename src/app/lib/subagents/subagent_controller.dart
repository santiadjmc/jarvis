import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

/// Live view of one subagent run, built from `subagent_event` frames (or a `subagent_list` row).
class SubagentRun {
  const SubagentRun({
    required this.runId,
    required this.agent,
    required this.status,
    this.parentRunId,
    this.mode = 'background',
    this.depth = 0,
    this.model,
    this.task,
    this.progress = '',
    this.currentTool,
    this.toolCalls = 0,
    this.step,
    this.result,
    this.error,
    this.createdAt,
    this.startedAt,
    this.finishedAt,
    this.durationMs,
  });

  static const progressLimit = 4000;

  final String runId;
  final String? parentRunId;
  final String agent;
  final SubagentStatus status;
  final String mode;
  final int depth;
  final String? model;
  final String? task;

  /// Streamed assistant text so far (tail, capped).
  final String progress;
  final String? currentTool;
  final int toolCalls;
  final int? step;
  final String? result;
  final String? error;
  final DateTime? createdAt;
  final DateTime? startedAt;
  final DateTime? finishedAt;
  final int? durationMs;

  bool get isActive => status.isActive;

  /// Time spent running: the server's duration when finished, else measured against [now].
  Duration elapsed(DateTime now) {
    if (durationMs != null && !isActive) return Duration(milliseconds: durationMs!);
    final start = startedAt ?? createdAt;
    if (start == null) return Duration.zero;
    final end = finishedAt ?? now;
    final d = end.difference(start);
    return d.isNegative ? Duration.zero : d;
  }

  SubagentRun apply(SubagentEvent e) {
    final ts = e.timestamp != null ? DateTime.fromMillisecondsSinceEpoch(e.timestamp!) : DateTime.now();
    var progressText = progress;
    if (e.event == 'progress' && e.delta != null) {
      progressText += e.delta!;
      if (progressText.length > progressLimit) progressText = progressText.substring(progressText.length - progressLimit);
    }
    final terminal = !e.status.isActive;
    return SubagentRun(
      runId: runId,
      parentRunId: e.parentRunId ?? parentRunId,
      agent: e.agent,
      status: e.status,
      mode: e.mode,
      depth: e.depth,
      model: e.model ?? model,
      task: task,
      progress: progressText,
      currentTool: e.event == 'tool_call' ? e.tool : (e.event == 'tool_result' || terminal ? null : currentTool),
      toolCalls: e.event == 'tool_call' ? toolCalls + 1 : toolCalls,
      step: e.step ?? step,
      result: e.result ?? result,
      error: e.error ?? error,
      createdAt: createdAt ?? ts,
      startedAt: e.event == 'started' ? ts : (startedAt ?? (e.status == SubagentStatus.running ? ts : null)),
      finishedAt: terminal ? ts : finishedAt,
      durationMs: e.durationMs ?? durationMs,
    );
  }

  factory SubagentRun.fromSummary(SubagentRunSummary s) => SubagentRun(
        runId: s.runId,
        parentRunId: s.parentRunId,
        agent: s.agent,
        status: s.status,
        mode: s.mode,
        model: s.model,
        task: s.task,
        result: s.result,
        error: s.error,
        createdAt: DateTime.fromMillisecondsSinceEpoch(s.createdAt),
        startedAt: s.startedAt != null ? DateTime.fromMillisecondsSinceEpoch(s.startedAt!) : null,
        finishedAt: s.finishedAt != null ? DateTime.fromMillisecondsSinceEpoch(s.finishedAt!) : null,
        durationMs: s.startedAt != null && s.finishedAt != null ? s.finishedAt! - s.startedAt! : null,
      );

  factory SubagentRun.fromEvent(SubagentEvent e) =>
      SubagentRun(runId: e.runId, agent: e.agent, status: SubagentStatus.queued).apply(e);
}

class SubagentState {
  const SubagentState({this.runs = const {}, this.order = const []});

  final Map<String, SubagentRun> runs;

  /// Run ids, newest first.
  final List<String> order;

  int get activeCount => runs.values.where((r) => r.isActive).length;

  SubagentRun? run(String id) => runs[id];
}

/// Tracks subagent runs seen on the socket. The chat controller forwards `subagent_event` frames here
/// (single subscription), the Subagents sheet merges in `subagent_list` results.
class SubagentController extends Notifier<SubagentState> {
  @override
  SubagentState build() => const SubagentState();

  /// Returns true if the run is new.
  bool onEvent(SubagentEvent e) {
    final existing = state.runs[e.runId];
    final isNew = existing == null;
    final next = (existing ?? SubagentRun.fromEvent(e));
    final updated = isNew ? next : next.apply(e);
    state = SubagentState(
      runs: {...state.runs, e.runId: updated},
      order: isNew ? [e.runId, ...state.order] : state.order,
    );
    return isNew;
  }

  /// Folds server-side history into the store without overriding fresher live state of active runs.
  void merge(List<SubagentRunSummary> summaries) {
    final runs = {...state.runs};
    final order = [...state.order];
    for (final s in summaries) {
      final live = runs[s.runId];
      if (live != null && (live.isActive || live.progress.isNotEmpty) && s.status.isActive == live.isActive) continue;
      final fromServer = SubagentRun.fromSummary(s);
      runs[s.runId] = live == null
          ? fromServer
          : SubagentRun(
              runId: fromServer.runId,
              parentRunId: fromServer.parentRunId,
              agent: fromServer.agent,
              status: fromServer.status,
              mode: fromServer.mode,
              depth: live.depth,
              model: fromServer.model ?? live.model,
              task: fromServer.task,
              progress: live.progress,
              toolCalls: live.toolCalls,
              step: live.step,
              result: fromServer.result,
              error: fromServer.error,
              createdAt: fromServer.createdAt,
              startedAt: fromServer.startedAt,
              finishedAt: fromServer.finishedAt,
              durationMs: fromServer.durationMs,
            );
      if (live == null) order.add(s.runId);
    }
    order.sort((a, b) => (runs[b]!.createdAt ?? DateTime(0)).compareTo(runs[a]!.createdAt ?? DateTime(0)));
    state = SubagentState(runs: runs, order: order);
  }

  /// Fetches recent runs from the server. Throws a [StateError] if the server can't answer.
  Future<void> refresh({int limit = 100}) async {
    final connection = ref.read(connectionControllerProvider.notifier);
    final reply = await connection.request<SubagentListResponse>(
      ModelsRequests.subagentList(connection.newRequestId(), limit: limit),
    );
    merge(reply.runs);
  }

  void cancel(String runId) {
    final connection = ref.read(connectionControllerProvider.notifier);
    connection.sendFrame(ModelsRequests.subagentCancel(connection.newRequestId(), runId));
  }
}

final subagentControllerProvider = NotifierProvider<SubagentController, SubagentState>(SubagentController.new);

/// Whether the connected server advertises the subagent protocol.
final subagentsSupportedProvider = Provider<bool>(
  (ref) => ref.watch(connectionControllerProvider.select((c) => c.features.contains('subagents'))),
);
