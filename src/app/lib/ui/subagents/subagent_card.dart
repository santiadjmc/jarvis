import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../protocol/jarvis_protocol.dart';
import '../../subagents/subagent_controller.dart';
import '../theme/jarvis_theme.dart';

({IconData icon, Color color, String label}) subagentStatusStyle(SubagentStatus s) => switch (s) {
      SubagentStatus.queued => (icon: Icons.hourglass_empty, color: JarvisColors.inkMuted, label: 'queued'),
      SubagentStatus.running => (icon: Icons.autorenew, color: JarvisColors.cyan, label: 'running'),
      SubagentStatus.succeeded => (icon: Icons.check_circle_outline, color: JarvisColors.signal, label: 'succeeded'),
      SubagentStatus.failed => (icon: Icons.error_outline, color: JarvisColors.danger, label: 'failed'),
      SubagentStatus.cancelled => (icon: Icons.block, color: JarvisColors.inkMuted, label: 'cancelled'),
      SubagentStatus.timeout => (icon: Icons.timer_off_outlined, color: JarvisColors.amber, label: 'timeout'),
    };

/// "1m 05s" / "12s" / "0.4s".
String formatElapsed(Duration d) {
  final ms = d.inMilliseconds;
  if (ms < 1000) return '${(ms / 1000).toStringAsFixed(1)}s';
  final s = d.inSeconds;
  if (s < 60) return '${s}s';
  final m = s ~/ 60;
  if (m < 60) return '${m}m ${(s % 60).toString().padLeft(2, '0')}s';
  return '${m ~/ 60}h ${(m % 60).toString().padLeft(2, '0')}m';
}

/// Status chip: icon (spinner while running) + label.
class SubagentStatusChip extends StatelessWidget {
  const SubagentStatusChip({super.key, required this.status});
  final SubagentStatus status;

  @override
  Widget build(BuildContext context) {
    final st = subagentStatusStyle(status);
    return Semantics(
      label: 'Status ${st.label}',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: st.color.withValues(alpha: 0.12),
          border: Border.all(color: st.color.withValues(alpha: 0.5)),
          borderRadius: BorderRadius.circular(JarvisRadius.sm),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          status == SubagentStatus.running
              ? SizedBox(width: 11, height: 11, child: CircularProgressIndicator(strokeWidth: 1.5, color: st.color))
              : Icon(st.icon, size: 12, color: st.color),
          const SizedBox(width: 5),
          Text(st.label, style: JarvisText.monoSmall.copyWith(color: st.color)),
        ]),
      ),
    );
  }
}

/// Elapsed-time text that ticks once a second while [run] is active.
class ElapsedText extends StatefulWidget {
  const ElapsedText({super.key, required this.run, this.now});
  final SubagentRun run;

  /// Clock override for tests.
  final DateTime Function()? now;

  @override
  State<ElapsedText> createState() => _ElapsedTextState();
}

class _ElapsedTextState extends State<ElapsedText> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(ElapsedText old) {
    super.didUpdateWidget(old);
    _sync();
  }

  void _sync() {
    if (widget.run.isActive) {
      _timer ??= Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
    } else {
      _timer?.cancel();
      _timer = null;
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Text(
        formatElapsed(widget.run.elapsed((widget.now ?? DateTime.now)())),
        style: JarvisText.monoSmall,
      );
}

/// Live card for one subagent run in the chat: agent, status, elapsed time, streaming progress,
/// collapsible final result and a cancel button while the run is active.
class SubagentRunCard extends ConsumerStatefulWidget {
  const SubagentRunCard({super.key, required this.runId, this.onCancel, this.now});

  final String runId;

  /// Override for tests; defaults to the subagent controller.
  final void Function(String runId)? onCancel;
  final DateTime Function()? now;

  @override
  ConsumerState<SubagentRunCard> createState() => _SubagentRunCardState();
}

class _SubagentRunCardState extends ConsumerState<SubagentRunCard> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final run = ref.watch(subagentControllerProvider.select((s) => s.runs[widget.runId]));
    if (run == null) return const SizedBox.shrink();
    return SubagentCardBody(
      run: run,
      expanded: _expanded,
      onToggle: () => setState(() => _expanded = !_expanded),
      onCancel: () => (widget.onCancel ?? ref.read(subagentControllerProvider.notifier).cancel)(run.runId),
      now: widget.now,
    );
  }
}

/// Stateless presentation of a run (used by the chat card and the Subagents sheet).
class SubagentCardBody extends StatelessWidget {
  const SubagentCardBody({
    super.key,
    required this.run,
    required this.expanded,
    required this.onToggle,
    required this.onCancel,
    this.now,
    this.showTask = false,
  });

  final SubagentRun run;
  final bool expanded;
  final VoidCallback onToggle;
  final VoidCallback onCancel;
  final DateTime Function()? now;
  final bool showTask;

  @override
  Widget build(BuildContext context) {
    final st = subagentStatusStyle(run.status);
    final finalText = run.status == SubagentStatus.succeeded ? run.result : null;
    final problem = run.isActive || run.status == SubagentStatus.succeeded ? null : run.error;
    final live = run.isActive && run.progress.isNotEmpty;
    final lastLines = live ? _tail(run.progress) : null;

    return Semantics(
      container: true,
      label: 'Subagent ${run.agent}, ${st.label}',
      child: HudPanel(
        key: ValueKey('subagent-card-${run.runId}'),
        color: JarvisColors.void_,
        accentColor: run.isActive ? JarvisColors.cyanDim : null,
        padding: const EdgeInsets.all(10),
        bevel: JarvisRadius.md,
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              const Icon(Icons.hub_outlined, size: 16, color: JarvisColors.cyan),
              const SizedBox(width: JarvisSpace.sm),
              Expanded(child: Text(run.agent, style: JarvisText.label, overflow: TextOverflow.ellipsis)),
              SubagentStatusChip(status: run.status),
              const SizedBox(width: JarvisSpace.sm),
              ElapsedText(run: run, now: now),
            ]),
            if (showTask && (run.task ?? '').isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(run.task!, style: JarvisText.bodySmall, maxLines: expanded ? null : 2, overflow: expanded ? null : TextOverflow.ellipsis),
            ],
            if (run.model != null || run.toolCalls > 0 || run.currentTool != null) ...[
              const SizedBox(height: 4),
              Text(
                [
                  if (run.model != null) run.model!,
                  if (run.currentTool != null) 'using ${run.currentTool}' else if (run.toolCalls > 0) '${run.toolCalls} tool calls',
                ].join(' · '),
                style: JarvisText.monoSmall,
                overflow: TextOverflow.ellipsis,
              ),
            ],
            if (lastLines != null) ...[
              const SizedBox(height: 6),
              Text(lastLines, key: const ValueKey('subagent-progress'), style: JarvisText.mono.copyWith(fontSize: 11.5), maxLines: 4, overflow: TextOverflow.ellipsis),
            ],
            if (problem != null) ...[
              const SizedBox(height: 6),
              Text(problem, style: const TextStyle(color: JarvisColors.danger, fontSize: 12)),
            ],
            if (finalText != null && finalText.isNotEmpty) ...[
              const SizedBox(height: 6),
              InkWell(
                key: const ValueKey('subagent-result-toggle'),
                onTap: onToggle,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 32),
                  child: Row(children: [
                    Icon(expanded ? Icons.expand_less : Icons.expand_more, size: 18, color: JarvisColors.cyan),
                    const SizedBox(width: 4),
                    Text(expanded ? 'Hide result' : 'Show result', style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan)),
                  ]),
                ),
              ),
              if (expanded) SelectableText(finalText, key: const ValueKey('subagent-result'), style: JarvisText.body.copyWith(fontSize: 13.5)),
            ],
            if (run.isActive) ...[
              const SizedBox(height: JarvisSpace.sm),
              Align(
                alignment: Alignment.centerRight,
                child: OutlinedButton.icon(
                  key: const ValueKey('subagent-cancel'),
                  onPressed: onCancel,
                  style: OutlinedButton.styleFrom(
                    foregroundColor: JarvisColors.danger,
                    side: const BorderSide(color: JarvisColors.danger),
                    minimumSize: const Size(0, 40),
                  ),
                  icon: const Icon(Icons.stop_circle_outlined, size: 16),
                  label: const Text('Cancel', style: TextStyle(fontSize: 13)),
                ),
              ),
            ],
          ]),
        ),
      ),
    );
  }

  static String _tail(String text) {
    final trimmed = text.trim();
    return trimmed.length <= 400 ? trimmed : '…${trimmed.substring(trimmed.length - 400)}';
  }
}
