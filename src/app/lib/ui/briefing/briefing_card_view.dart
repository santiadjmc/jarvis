import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../briefing/briefing_content.dart';
import '../../briefing/briefing_controller.dart';
import '../../briefing/briefing_settings.dart';
import '../../briefing/zone.dart';
import '../theme/jarvis_theme.dart';

class BriefingCardView extends ConsumerWidget {
  const BriefingCardView({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final card = ref.watch(briefingControllerProvider.select((b) => b.card));
    if (card == null) return const SizedBox.shrink();
    final zone = ref.watch(briefingZoneProvider);
    final controller = ref.read(briefingControllerProvider.notifier);
    return BriefingCardPanel(
      card: card,
      time: clockOf(zone, card.createdAt),
      onSnooze: (m) => unawaited(controller.snooze(m)),
      onDismiss: () => unawaited(controller.dismiss()),
    );
  }
}

class BriefingCardPanel extends StatelessWidget {
  const BriefingCardPanel({super.key, required this.card, required this.time, required this.onSnooze, required this.onDismiss});

  final BriefingCard card;
  final String time;
  final void Function(int minutes) onSnooze;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final evening = card.kind == BriefingKind.evening;
    return Semantics(
      container: true,
      label: card.title,
      child: HudPanel(
        key: const ValueKey('briefing-card'),
        accentColor: JarvisColors.cyan,
        padding: const EdgeInsets.all(JarvisSpace.lg),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(children: [
              Icon(evening ? Icons.nights_stay_outlined : Icons.wb_twilight, size: 20, color: JarvisColors.cyan),
              const SizedBox(width: JarvisSpace.sm),
              Expanded(child: Text(card.title, style: JarvisText.title, maxLines: 1, overflow: TextOverflow.ellipsis)),
              Text(time, style: JarvisText.mono),
            ]),
            const SizedBox(height: JarvisSpace.sm),
            Text(card.headline, style: JarvisText.body),
            for (final section in card.sections) ...[
              const SizedBox(height: JarvisSpace.lg),
              Text(section.title.toUpperCase(), style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan, letterSpacing: 1.1)),
              const SizedBox(height: JarvisSpace.xs),
              for (final item in section.items)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 3),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(item.text, style: JarvisText.body.copyWith(color: item.warning ? JarvisColors.amber : JarvisColors.ink)),
                      if (item.detail != null && item.detail!.isNotEmpty) Text(item.detail!, style: JarvisText.bodySmall),
                    ],
                  ),
                ),
            ],
            const SizedBox(height: JarvisSpace.md),
            Wrap(
              spacing: JarvisSpace.sm,
              runSpacing: JarvisSpace.xs,
              children: [
                TextButton(key: const ValueKey('snooze-15'), onPressed: () => onSnooze(15), child: const Text('Snooze 15 min')),
                TextButton(key: const ValueKey('snooze-60'), onPressed: () => onSnooze(60), child: const Text('Snooze 1 hour')),
                FilledButton.tonal(key: const ValueKey('briefing-dismiss'), onPressed: onDismiss, child: const Text('Dismiss')),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
