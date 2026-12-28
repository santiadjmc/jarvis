import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../alerts/alert_models.dart';
import '../../alerts/alerts_controller.dart';
import '../home/home_screen.dart' show HomeCard;
import '../theme/jarvis_theme.dart';

class AlertsCard extends ConsumerWidget {
  const AlertsCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(alertsControllerProvider);
    final controller = ref.read(alertsControllerProvider.notifier);
    final shown = [for (final a in state.alerts) if (!a.status.closed && a.status != AlertStatus.snoozed) a];
    return HomeCard(
      title: 'Alerts',
      action: TextButton(
        key: const ValueKey('digest-now'),
        onPressed: state.digestLoading ? null : controller.requestDigest,
        child: Text(state.digestLoading ? 'Preparing…' : 'Digest now'),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (shown.isEmpty) const Text('Nothing needs you right now.', style: JarvisText.bodySmall),
          for (final a in shown) AlertTile(alert: a),
          if (state.digest != null) DigestView(digest: state.digest!),
        ],
      ),
    );
  }
}

class AlertTile extends ConsumerWidget {
  const AlertTile({super.key, required this.alert});

  final AlertItem alert;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final controller = ref.read(alertsControllerProvider.notifier);
    return Padding(
      key: ValueKey('alert-${alert.id}'),
      padding: const EdgeInsets.only(bottom: JarvisSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(alert.title, style: JarvisText.label),
          if (alert.expiredUnacked)
            Text('Expired without an acknowledgement', key: ValueKey('expired-${alert.id}'), style: JarvisText.caption.copyWith(color: JarvisColors.danger)),
          if (alert.body.isNotEmpty) Text(alert.body, style: JarvisText.bodySmall),
          const SizedBox(height: JarvisSpace.sm),
          Wrap(spacing: JarvisSpace.sm, runSpacing: JarvisSpace.xs, children: [
            for (final s in alert.suggestions)
              OutlinedButton(
                key: ValueKey('suggestion-${alert.id}-${s.id}'),
                onPressed: () => controller.ack(alert.id, suggestionId: s.id),
                child: Text(s.label),
              ),
            FilledButton(key: ValueKey('ack-${alert.id}'), onPressed: () => controller.ack(alert.id), child: const Text('Acknowledge')),
            OutlinedButton(key: ValueKey('snooze-${alert.id}'), onPressed: () => controller.snooze(alert.id), child: const Text('Snooze 15m')),
          ]),
        ],
      ),
    );
  }
}

class DigestView extends StatelessWidget {
  const DigestView({super.key, required this.digest});

  final DigestData digest;

  Widget _group(String title, List<DigestItem> items) => items.isEmpty
      ? const SizedBox.shrink()
      : Padding(
          padding: const EdgeInsets.only(top: JarvisSpace.sm),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(title, style: JarvisText.label),
            for (final i in items) Text('• ${i.title}', style: JarvisText.bodySmall),
          ]),
        );

  @override
  Widget build(BuildContext context) {
    return Container(
      key: const ValueKey('digest-view'),
      margin: const EdgeInsets.only(top: JarvisSpace.md),
      padding: const EdgeInsets.only(top: JarvisSpace.md),
      decoration: const BoxDecoration(border: Border(top: BorderSide(color: JarvisColors.hairline))),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Text('DIGEST', style: JarvisText.overline),
        const SizedBox(height: JarvisSpace.sm),
        if (digest.summary != null) Text(digest.summary!, style: JarvisText.body) else Text(digest.text, style: JarvisText.bodySmall),
        _group('Held overnight', digest.held),
        _group('Expired without acknowledgement', digest.expiredUnacked),
        _group('Low priority', digest.lowPriority),
        if (digest.failingWatchers.isNotEmpty) _group('Failing watchers', [for (final w in digest.failingWatchers) DigestItem(id: w, title: w, urgency: 0)]),
        if (digest.suggestions.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: JarvisSpace.sm),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              const Text('Suggestions', style: JarvisText.label),
              for (final s in digest.suggestions) Text('• ${s.label} (${s.alertTitle})', style: JarvisText.bodySmall),
            ]),
          ),
      ]),
    );
  }
}
