import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../chat/chat_controller.dart';
import '../theme/jarvis_theme.dart';

({IconData icon, Color color, String label}) toolStatusStyle(ToolStepStatus s) => switch (s) {
      ToolStepStatus.running => (icon: Icons.build, color: JarvisColors.cyan, label: 'running'),
      ToolStepStatus.awaitingApproval => (icon: Icons.lock_outline, color: JarvisColors.amber, label: 'needs approval'),
      ToolStepStatus.done => (icon: Icons.check_circle_outline, color: JarvisColors.signal, label: 'done'),
      ToolStepStatus.denied => (icon: Icons.block, color: JarvisColors.inkMuted, label: 'denied'),
      ToolStepStatus.failed => (icon: Icons.error_outline, color: JarvisColors.danger, label: 'failed'),
    };

/// Compact card for one tool call. Approval requests show full parameters and
/// Allow / Deny buttons; finished calls collapse to one line and expand on tap.
class ToolCard extends ConsumerStatefulWidget {
  const ToolCard({super.key, required this.step, this.onApprove, this.onDeny});

  final ToolStep step;

  /// Overrides for tests; default to the chat controller.
  final VoidCallback? onApprove;
  final VoidCallback? onDeny;

  @override
  ConsumerState<ToolCard> createState() => _ToolCardState();
}

class _ToolCardState extends ConsumerState<ToolCard> {
  bool _expanded = false;

  static String _short(Object? v) {
    final s = v.toString();
    return s.length > 40 ? '${s.substring(0, 40)}…' : s;
  }

  @override
  Widget build(BuildContext context) {
    final step = widget.step;
    final style = toolStatusStyle(step.status);
    final pending = step.status == ToolStepStatus.awaitingApproval;
    final params = step.params.entries
        .map((e) => '${e.key}=${step.requiresApproval ? e.value : _short(e.value)}')
        .join(', ');
    final result = step.result ?? '';
    final canExpand = result.length > 140 || (step.requiresApproval == false && params.length > 80);

    return Semantics(
      container: true,
      label: 'Tool ${step.name}, ${style.label}',
      child: HudPanel(
        color: JarvisColors.void_,
        accentColor: pending ? JarvisColors.amber : null,
        padding: const EdgeInsets.all(10),
        radius: JarvisRadius.md,
        child: SizedBox(
          width: double.infinity,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(style.icon, size: 16, color: style.color),
                  const SizedBox(width: JarvisSpace.sm),
                  Expanded(
                    child: Text(step.name,
                        style: JarvisText.label.copyWith(fontSize: 13), overflow: TextOverflow.ellipsis),
                  ),
                  if (step.isDeviceTool) ...[
                    const SizedBox(width: 6),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      decoration: BoxDecoration(
                        color: JarvisColors.cyanDim.withValues(alpha: 0.3),
                        borderRadius: BorderRadius.circular(JarvisRadius.sm),
                      ),
                      child: const Row(mainAxisSize: MainAxisSize.min, children: [
                        Icon(Icons.smartphone, size: 11, color: JarvisColors.cyan),
                        SizedBox(width: 3),
                        Text('device', style: TextStyle(color: JarvisColors.cyan, fontFamily: JarvisType.mono, fontSize: 10)),
                      ]),
                    ),
                  ],
                  const SizedBox(width: 6),
                  if (step.status == ToolStepStatus.running)
                    SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(strokeWidth: 1.6, color: style.color),
                    )
                  else
                    Text(style.label, style: JarvisText.monoSmall.copyWith(color: style.color)),
                ],
              ),
              if (params.isNotEmpty) ...[
                const SizedBox(height: JarvisSpace.xs),
                pending
                    ? SelectableText(params, style: JarvisText.mono.copyWith(fontSize: 11.5))
                    : Text(params,
                        style: JarvisText.monoSmall.copyWith(color: JarvisColors.inkMuted),
                        maxLines: _expanded ? null : 2,
                        overflow: _expanded ? null : TextOverflow.ellipsis),
              ],
              if (step.error != null) ...[
                const SizedBox(height: 6),
                Text(step.error!, style: const TextStyle(color: JarvisColors.danger, fontSize: 12)),
              ],
              if (result.isNotEmpty) ...[
                const SizedBox(height: 6),
                InkWell(
                  onTap: canExpand ? () => setState(() => _expanded = !_expanded) : null,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: 28),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        _expanded || result.length <= 140 ? result : '${result.substring(0, 140)}… (show more)',
                        style: JarvisText.monoSmall,
                      ),
                    ),
                  ),
                ),
              ],
              if (pending) ...[
                const SizedBox(height: JarvisSpace.sm),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: widget.onDeny ?? () => ref.read(chatControllerProvider.notifier).denyTool(step.callId),
                        style: OutlinedButton.styleFrom(
                          foregroundColor: JarvisColors.danger,
                          side: const BorderSide(color: JarvisColors.danger),
                          minimumSize: const Size(0, 44),
                        ),
                        icon: const Icon(Icons.block, size: 14),
                        label: const Text('Deny', style: TextStyle(fontSize: 13)),
                      ),
                    ),
                    const SizedBox(width: JarvisSpace.sm),
                    Expanded(
                      child: FilledButton.icon(
                        onPressed: widget.onApprove ?? () => ref.read(chatControllerProvider.notifier).approveTool(step.callId),
                        style: FilledButton.styleFrom(
                          backgroundColor: JarvisColors.signal,
                          foregroundColor: JarvisColors.void_,
                          minimumSize: const Size(0, 44),
                        ),
                        icon: const Icon(Icons.check, size: 14),
                        label: const Text('Allow', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                      ),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class ToolsSection extends StatelessWidget {
  const ToolsSection({super.key, required this.tools});

  final List<ToolStep> tools;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final step in tools) ...[
          ToolCard(step: step),
          const SizedBox(height: 6),
        ],
      ],
    );
  }
}
