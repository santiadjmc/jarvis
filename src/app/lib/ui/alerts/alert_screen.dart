import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../alerts/alert_models.dart';
import '../../alerts/alerts_controller.dart';
import '../theme/jarvis_theme.dart';

class AlertOverlay extends ConsumerWidget {
  const AlertOverlay({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final alert = ref.watch(alertsControllerProvider.select((s) => s.presented));
    return Stack(
      fit: StackFit.expand,
      children: [
        child,
        if (alert != null) AlertScreen(key: ValueKey('alert-screen-${alert.id}'), alert: alert),
      ],
    );
  }
}

class AlertScreen extends ConsumerWidget {
  const AlertScreen({super.key, required this.alert});

  final AlertItem alert;

  Future<void> _close(WidgetRef ref, Future<void> action) async {
    await action;
    ref.read(alertsControllerProvider.notifier).dismissPresented();
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final controller = ref.read(alertsControllerProvider.notifier);
    return Material(
      color: JarvisColors.void_,
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(JarvisSpace.xl),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(children: [
                const Icon(Icons.warning_amber_rounded, color: JarvisColors.danger, size: 28),
                const SizedBox(width: JarvisSpace.md),
                Text(alert.expiredUnacked ? 'EXPIRED, NOT ACKNOWLEDGED' : 'CRITICAL ALERT', style: JarvisText.overline.copyWith(color: JarvisColors.danger)),
              ]),
              const SizedBox(height: JarvisSpace.xl),
              Text(alert.title, key: const ValueKey('alert-title'), style: JarvisText.title),
              if (alert.body.isNotEmpty) ...[
                const SizedBox(height: JarvisSpace.md),
                Text(alert.body, style: JarvisText.body),
              ],
              const Spacer(),
              for (final s in alert.suggestions) ...[
                OutlinedButton(
                  key: ValueKey('alert-suggestion-${s.id}'),
                  onPressed: () => _close(ref, controller.ack(alert.id, suggestionId: s.id)),
                  child: Text(s.label),
                ),
                const SizedBox(height: JarvisSpace.sm),
              ],
              FilledButton(
                key: const ValueKey('alert-ack'),
                onPressed: () => _close(ref, controller.ack(alert.id)),
                child: const Text('Acknowledge'),
              ),
              const SizedBox(height: JarvisSpace.sm),
              OutlinedButton(
                key: const ValueKey('alert-snooze'),
                onPressed: () => _close(ref, controller.snooze(alert.id)),
                child: const Text('Snooze 15m'),
              ),
              TextButton(
                key: const ValueKey('alert-later'),
                onPressed: controller.dismissPresented,
                child: const Text('Close'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
