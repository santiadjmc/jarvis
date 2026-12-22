import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../chat/chat_controller.dart';
import '../../protocol/jarvis_protocol.dart' show ChatStatus;
import '../format.dart';
import '../theme/jarvis_theme.dart';
import 'attachment_widgets.dart';
import 'markdown_view.dart';
import '../subagents/subagent_card.dart';
import 'tool_card.dart';

/// Vertical gap between messages: tight inside a run from one sender.
double messageGap({required bool sameRoleAsPrevious}) => sameRoleAsPrevious ? JarvisSpace.sm : JarvisSpace.lg;

class MessageBubble extends StatelessWidget {
  const MessageBubble({super.key, required this.message, this.onRetry, this.onSpeak});

  final ChatMessage message;

  /// Shown on error states; only passed for the latest message.
  final VoidCallback? onRetry;
  final void Function(String id, String text)? onSpeak;

  @override
  Widget build(BuildContext context) {
    final runId = message.subagentRunId;
    if (runId != null) return SubagentRunCard(runId: runId);
    return switch (message.role) {
        MessageRole.user => UserBubble(message: message),
        MessageRole.assistant => AssistantBubble(message: message, onRetry: onRetry, onSpeak: onSpeak),
        MessageRole.error => ErrorBubble(message: message, onRetry: onRetry),
      };
  }
}

/// "Today" / "14:03" style divider between runs of messages.
class TimeDivider extends StatelessWidget {
  const TimeDivider({super.key, required this.time, this.now});

  final DateTime time;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final label = '${formatDay(time, now ?? DateTime.now())} · ${formatClock(time)}';
    return Semantics(
      label: label,
      child: Padding(
        padding: const EdgeInsets.only(bottom: JarvisSpace.md),
        child: Row(
          children: [
            const Expanded(child: Divider()),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.md),
              child: Text(label, style: JarvisText.monoSmall),
            ),
            const Expanded(child: Divider()),
          ],
        ),
      ),
    );
  }
}

Future<void> _copyText(BuildContext context, String text) async {
  await Clipboard.setData(ClipboardData(text: text));
  if (!context.mounted) return;
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)));
}

class _FooterButton extends StatelessWidget {
  const _FooterButton({required this.icon, required this.tooltip, required this.onPressed});

  final IconData icon;
  final String tooltip;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
        onPressed: onPressed,
        tooltip: tooltip,
        icon: Icon(icon, size: 18),
        color: JarvisColors.inkMuted,
        visualDensity: VisualDensity.compact,
        constraints: const BoxConstraints(minWidth: 40, minHeight: 40),
        padding: EdgeInsets.zero,
      );
}

/// Messages longer than this are collapsed behind "Show more".
const longMessageChars = 700;
const longMessageLines = 12;

bool isLongMessage(String s) => s.length > longMessageChars || '\n'.allMatches(s).length >= longMessageLines;

class UserBubble extends StatefulWidget {
  const UserBubble({super.key, required this.message});

  final ChatMessage message;

  @override
  State<UserBubble> createState() => _UserBubbleState();
}

class _UserBubbleState extends State<UserBubble> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final m = widget.message;
    final long = isLongMessage(m.content);
    return Align(
      alignment: Alignment.centerRight,
      child: Semantics(
        label: 'You, ${formatClock(m.createdAt)}',
        child: HudPanel(
          margin: const EdgeInsets.only(left: 48),
          color: const Color(0xFF0F2740),
          borderColor: JarvisColors.cyan.withValues(alpha: 0.3),
          padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.lg, vertical: 11),
          radius: JarvisRadius.bubble,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              MessageAttachments(attachments: m.attachments),
              if (m.content.isNotEmpty)
                SelectableText(
                  m.content,
                  maxLines: long && !_expanded ? longMessageLines : null,
                  style: JarvisText.body,
                ),
              if (long)
                TextButton(
                  onPressed: () => setState(() => _expanded = !_expanded),
                  style: TextButton.styleFrom(minimumSize: const Size(48, 40)),
                  child: Text(_expanded ? 'Show less' : 'Show more'),
                ),
              const SizedBox(height: 2),
              Text(formatClock(m.createdAt), style: JarvisText.monoSmall.copyWith(fontSize: 10.5)),
            ],
          ),
        ),
      ),
    );
  }
}

class AssistantBubble extends StatelessWidget {
  const AssistantBubble({super.key, required this.message, this.onRetry, this.onSpeak});

  final ChatMessage message;
  final VoidCallback? onRetry;
  final void Function(String id, String text)? onSpeak;

  @override
  Widget build(BuildContext context) {
    final m = message;
    final streaming = !m.complete;
    final hasActivity = m.status != null || m.thinking.isNotEmpty || m.tools.isNotEmpty;

    return Semantics(
      container: true,
      label: streaming ? 'Jarvis, answering' : 'Jarvis, ${formatClock(m.createdAt)}',
      child: HudPanel(
        margin: const EdgeInsets.only(right: 48),
        accentColor: m.proactive ? JarvisColors.cyan.withValues(alpha: 0.5) : null,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (m.proactive) ...[
              Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(m.subagent ? Icons.smart_toy_outlined : Icons.bolt, size: 14, color: JarvisColors.cyan),
                const SizedBox(width: 4),
                Text(
                  m.subagent ? 'Subagent report' : 'Jarvis reached out',
                  style: const TextStyle(color: JarvisColors.cyan, fontSize: 11.5, fontWeight: FontWeight.w600),
                ),
              ]),
              const SizedBox(height: 6),
            ],
            if (m.status != null || streaming) StatusChip(status: m.status, streaming: streaming),
            if (m.thinking.isNotEmpty) ...[
              const SizedBox(height: JarvisSpace.sm),
              ThinkingDrawer(thinking: m.thinking, streaming: streaming),
            ],
            if (m.tools.isNotEmpty) ...[
              const SizedBox(height: JarvisSpace.sm),
              ToolsSection(tools: m.tools),
            ],
            if (m.content.isNotEmpty) ...[
              const SizedBox(height: JarvisSpace.xs),
              JarvisMarkdown(data: m.content),
              if (streaming) const _StreamingCursor(),
            ] else if (streaming && !hasActivity)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 4),
                child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
              ),
            if (m.errorMessage != null) ...[
              const SizedBox(height: JarvisSpace.sm),
              _InlineError(message: m.errorMessage!, onRetry: onRetry),
            ],
            if (!streaming && m.content.isNotEmpty) _AssistantFooter(message: m, onSpeak: onSpeak),
          ],
        ),
      ),
    );
  }
}

class _StreamingCursor extends StatefulWidget {
  const _StreamingCursor();

  @override
  State<_StreamingCursor> createState() => _StreamingCursorState();
}

class _StreamingCursorState extends State<_StreamingCursor> with SingleTickerProviderStateMixin {
  late final AnimationController _c =
      AnimationController(vsync: this, duration: const Duration(milliseconds: 700))..repeat(reverse: true);

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (MediaQuery.of(context).disableAnimations) {
      return Container(width: 8, height: 14, color: JarvisColors.cyan);
    }
    return ExcludeSemantics(
      child: FadeTransition(
        opacity: Tween(begin: 0.2, end: 1.0).animate(_c),
        child: Container(width: 8, height: 14, color: JarvisColors.cyan),
      ),
    );
  }
}

class _AssistantFooter extends StatelessWidget {
  const _AssistantFooter({required this.message, this.onSpeak});

  final ChatMessage message;
  final void Function(String id, String text)? onSpeak;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: JarvisSpace.xs),
      child: Wrap(
        alignment: WrapAlignment.end,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: JarvisSpace.xs,
        children: [
          Text(
            [formatClock(message.createdAt), if (message.model != null) message.model!].join(' · '),
            style: JarvisText.monoSmall.copyWith(fontSize: 10.5),
          ),
          _FooterButton(
            icon: Icons.copy_rounded,
            tooltip: 'Copy message',
            onPressed: () => _copyText(context, message.content),
          ),
          if (onSpeak != null)
            _FooterButton(
              icon: Icons.volume_up_outlined,
              tooltip: 'Read aloud',
              onPressed: () => onSpeak!(message.id, message.content),
            ),
        ],
      ),
    );
  }
}

class _InlineError extends StatelessWidget {
  const _InlineError({required this.message, this.onRetry});

  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Padding(
            padding: EdgeInsets.only(top: 2, right: 6),
            child: Icon(Icons.error_outline, size: 16, color: JarvisColors.danger),
          ),
          Expanded(child: Text(message, style: const TextStyle(color: JarvisColors.danger, fontSize: 13))),
          if (onRetry != null)
            TextButton.icon(
              onPressed: onRetry,
              style: TextButton.styleFrom(foregroundColor: JarvisColors.danger, minimumSize: const Size(48, 40)),
              icon: const Icon(Icons.refresh, size: 16),
              label: const Text('Retry'),
            ),
        ],
      ),
    );
  }
}

class ErrorBubble extends StatelessWidget {
  const ErrorBubble({super.key, required this.message, this.onRetry});

  final ChatMessage message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.centerLeft,
      child: HudPanel(
        margin: const EdgeInsets.only(right: 48),
        color: JarvisSurface.dangerPanel,
        borderColor: JarvisColors.danger,
        child: _InlineError(message: message.errorMessage ?? 'Something went wrong', onRetry: onRetry),
      ),
    );
  }
}

class StatusChip extends StatelessWidget {
  const StatusChip({super.key, required this.status, required this.streaming});

  final ChatStatus? status;
  final bool streaming;

  @override
  Widget build(BuildContext context) {
    final label = switch (status) {
      ChatStatus.reasoning => 'reasoning',
      ChatStatus.toolCalling => 'using tools',
      ChatStatus.searching => 'searching',
      ChatStatus.generating => 'generating',
      ChatStatus.thinking => 'thinking',
      _ => streaming ? 'working' : null,
    };
    if (label == null) return const SizedBox.shrink();
    final color = status == ChatStatus.reasoning ? JarvisColors.amber : JarvisColors.cyan;
    return Semantics(
      liveRegion: true,
      label: 'Jarvis is $label',
      child: ExcludeSemantics(
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          SizedBox(width: 10, height: 10, child: CircularProgressIndicator(strokeWidth: 1.6, color: color)),
          const SizedBox(width: 6),
          Text(label, style: JarvisText.monoSmall.copyWith(color: color, fontSize: 11.5)),
        ]),
      ),
    );
  }
}

class ThinkingDrawer extends StatefulWidget {
  const ThinkingDrawer({super.key, required this.thinking, required this.streaming});

  final String thinking;
  final bool streaming;

  @override
  State<ThinkingDrawer> createState() => _ThinkingDrawerState();
}

class _ThinkingDrawerState extends State<ThinkingDrawer> {
  bool _autoOpened = false;
  final _tile = ExpansibleController();

  @override
  void didUpdateWidget(covariant ThinkingDrawer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_autoOpened && widget.streaming && widget.thinking.isNotEmpty) {
      _autoOpened = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_tile.isExpanded) _tile.expand();
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: BoxDecoration(
        color: Colors.white.withValues(alpha: 0.03),
        borderRadius: BorderRadius.circular(JarvisRadius.md),
      ),
      child: Theme(
        data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
        child: ExpansionTile(
          controller: _tile,
          tilePadding: const EdgeInsets.symmetric(horizontal: JarvisSpace.md),
          childrenPadding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
          expandedAlignment: Alignment.centerLeft,
          title: const Text('Thought process', style: JarvisText.caption),
          iconColor: JarvisColors.inkMuted,
          collapsedIconColor: JarvisColors.inkMuted,
          children: [
            SelectableText(
              widget.thinking,
              style: JarvisText.mono.copyWith(fontSize: 12.5, height: 1.4),
            ),
          ],
        ),
      ),
    );
  }
}

/// Convenience for screens: retry that reads the chat controller.
VoidCallback retryCallback(WidgetRef ref, {String? model}) =>
    () => ref.read(chatControllerProvider.notifier).retryLast(model: model);
