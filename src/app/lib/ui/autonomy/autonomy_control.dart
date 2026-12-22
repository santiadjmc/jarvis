import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../autonomy/autonomy_controller.dart';
import '../../protocol/jarvis_protocol.dart';
import '../theme/jarvis_theme.dart';

Color autonomyColor(Autonomy level) => switch (level) {
      Autonomy.ask => JarvisColors.signal,
      Autonomy.on => JarvisColors.amber,
      Autonomy.full => JarvisColors.danger,
    };

String autonomyBadgeLabel(Autonomy level) => switch (level) {
      Autonomy.ask => 'Asks first',
      Autonomy.on => 'Auto-approve',
      Autonomy.full => 'Full autonomy',
    };

class AutonomyBadge extends ConsumerWidget {
  const AutonomyBadge({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final view = ref.watch(autonomyViewProvider);
    final level = view.level;
    if (level == null || !view.connected) return const SizedBox.shrink();
    final color = autonomyColor(level);
    final lowerable = view.canLower;
    final label = 'Autonomy: ${autonomyBadgeLabel(level)}';
    final full = level == Autonomy.full;
    final chip = Container(
      constraints: const BoxConstraints(minHeight: 28),
      padding: const EdgeInsets.symmetric(horizontal: 8),
      decoration: BoxDecoration(
        color: full ? JarvisSurface.dangerPanel : Colors.transparent,
        border: Border.all(color: color.withValues(alpha: full ? 0.9 : 0.5)),
        borderRadius: BorderRadius.circular(JarvisRadius.lg),
      ),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        Container(width: 7, height: 7, decoration: BoxDecoration(shape: BoxShape.circle, color: color)),
        const SizedBox(width: 6),
        Text(autonomyInfo(level).short, style: JarvisText.monoSmall.copyWith(color: color, fontWeight: FontWeight.w600)),
      ]),
    );
    return Semantics(
      label: lowerable ? '$label. Double tap to go back to Ask' : label,
      button: lowerable,
      child: lowerable
          ? Tooltip(
              message: 'Go back to Ask',
              child: InkWell(
                key: const ValueKey('autonomy-badge'),
                borderRadius: BorderRadius.circular(JarvisRadius.lg),
                onTap: () => ref.read(autonomyControllerProvider.notifier).lower(),
                child: ConstrainedBox(constraints: const BoxConstraints(minHeight: 40), child: Center(child: chip)),
              ),
            )
          : KeyedSubtree(key: const ValueKey('autonomy-badge'), child: chip),
    );
  }
}

Future<bool> confirmAutonomyRaise(BuildContext context, Autonomy target) async {
  final result = await showDialog<bool>(
    context: context,
    builder: (_) => target == Autonomy.full ? const _FullConfirmDialog() : const _OnConfirmDialog(),
  );
  return result == true;
}

class _OnConfirmDialog extends StatelessWidget {
  const _OnConfirmDialog();

  @override
  Widget build(BuildContext context) => AlertDialog(
        key: const ValueKey('autonomy-confirm-on'),
        backgroundColor: JarvisColors.panel,
        title: const Text('Turn on auto-approve?'),
        content: const Text(
          'Jarvis will run the tools it decides to use, including shell commands, file writes and device actions, '
          'without asking you first. This applies to every connected device. The file, secret and private-network '
          'protections stay on.',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          FilledButton(
            key: const ValueKey('autonomy-confirm'),
            onPressed: () => Navigator.of(context).pop(true),
            style: FilledButton.styleFrom(backgroundColor: JarvisColors.amber, foregroundColor: JarvisColors.void_),
            child: const Text('Turn on'),
          ),
        ],
      );
}

class _FullConfirmDialog extends StatefulWidget {
  const _FullConfirmDialog();

  @override
  State<_FullConfirmDialog> createState() => _FullConfirmDialogState();
}

class _FullConfirmDialogState extends State<_FullConfirmDialog> {
  bool _understood = false;

  @override
  Widget build(BuildContext context) => AlertDialog(
        key: const ValueKey('autonomy-confirm-full'),
        backgroundColor: JarvisColors.panel,
        title: const Text('Turn on full autonomy?'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'In full mode Jarvis never asks, and the limits on files, secrets and private networks are lifted too. '
                'It can read and change files outside its normal area, reach other machines on your network and use '
                'stored secrets.',
              ),
              const SizedBox(height: JarvisSpace.md),
              const Text(
                'Text from a web page, a file or an email can contain instructions meant to trick it. With full '
                'autonomy, such a prompt injection could make Jarvis act on them without asking you.',
              ),
              const SizedBox(height: JarvisSpace.sm),
              CheckboxListTile(
                key: const ValueKey('autonomy-full-ack'),
                contentPadding: EdgeInsets.zero,
                controlAffinity: ListTileControlAffinity.leading,
                value: _understood,
                onChanged: (v) => setState(() => _understood = v ?? false),
                title: const Text('I understand and want to turn it on', style: JarvisText.label),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          FilledButton(
            key: const ValueKey('autonomy-confirm'),
            onPressed: _understood ? () => Navigator.of(context).pop(true) : null,
            style: FilledButton.styleFrom(
              backgroundColor: JarvisColors.danger,
              foregroundColor: JarvisColors.void_,
              disabledBackgroundColor: JarvisColors.panelRaised,
              disabledForegroundColor: JarvisColors.inkFaint,
            ),
            child: const Text('Turn on Full'),
          ),
        ],
      );
}

class AutonomyControl extends ConsumerWidget {
  const AutonomyControl({super.key});

  Future<void> _choose(BuildContext context, WidgetRef ref, AutonomyView view, Autonomy target) async {
    if (target == view.level) return;
    final controller = ref.read(autonomyControllerProvider.notifier);
    if (target.isRaiseFrom(view.level)) {
      final ok = await confirmAutonomyRaise(context, target);
      if (!ok) return;
    }
    await controller.setLevel(target);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final view = ref.watch(autonomyViewProvider);
    final ui = ref.watch(autonomyControllerProvider);
    final level = view.level;
    final hint = !view.connected
        ? 'Connect to change this setting.'
        : level == null
            ? 'This key cannot read the autonomy level.'
            : view.readOnly
                ? 'This key can see the level but not raise it. Raising needs the admin key.'
                : autonomyInfo(level).summary;
    final accent = switch (level) {
      null => JarvisColors.inkMuted,
      Autonomy.ask => JarvisColors.cyan,
      _ => autonomyColor(level),
    };
    return Column(
      key: const ValueKey('autonomy-control'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text('Autonomy', style: JarvisText.label),
        const SizedBox(height: JarvisSpace.sm),
        SegmentedButton<Autonomy>(
          showSelectedIcon: false,
          emptySelectionAllowed: true,
          selected: level == null ? const {} : {level},
          onSelectionChanged: ui.busy ? null : (set) => set.isEmpty ? null : _choose(context, ref, view, set.first),
          style: ButtonStyle(
            visualDensity: VisualDensity.standard,
            padding: const WidgetStatePropertyAll(EdgeInsets.symmetric(horizontal: 6)),
            textStyle: const WidgetStatePropertyAll(TextStyle(fontFamily: JarvisType.display, fontSize: 13, fontWeight: FontWeight.w600)),
            shape: WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.circular(JarvisRadius.md))),
            side: WidgetStateProperty.resolveWith((states) =>
                BorderSide(color: states.contains(WidgetState.selected) ? accent.withValues(alpha: 0.7) : JarvisColors.hairline)),
            foregroundColor: WidgetStateProperty.resolveWith((states) {
              if (states.contains(WidgetState.disabled)) return JarvisColors.inkFaint;
              return states.contains(WidgetState.selected) ? accent : JarvisColors.ink;
            }),
            backgroundColor: WidgetStateProperty.resolveWith((states) =>
                states.contains(WidgetState.selected) ? accent.withValues(alpha: 0.16) : JarvisColors.panel),
          ),
          segments: [
            for (final info in autonomyLevels)
              ButtonSegment<Autonomy>(
                value: info.level,
                enabled: !ui.busy && view.connected && (view.canChoose(info.level) || info.level == level),
                label: FittedBox(fit: BoxFit.scaleDown, child: Text(info.label, key: ValueKey('autonomy-${info.level.name}'), maxLines: 1, softWrap: false)),
              ),
          ],
        ),
        const SizedBox(height: JarvisSpace.sm),
        Text(hint, style: JarvisText.caption.copyWith(color: level == Autonomy.full ? JarvisColors.danger : JarvisColors.inkMuted)),
        if (ui.error != null)
          Padding(
            padding: const EdgeInsets.only(top: JarvisSpace.sm),
            child: Text(ui.error!, key: const ValueKey('autonomy-error'), style: JarvisText.caption.copyWith(color: JarvisColors.danger)),
          ),
        if (view.readOnly && view.canLower)
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              key: const ValueKey('autonomy-back-to-ask'),
              onPressed: () => ref.read(autonomyControllerProvider.notifier).lower(),
              child: const Text('Back to Ask'),
            ),
          ),
      ],
    );
  }
}
