import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../alerts/alert_permissions.dart';
import '../../alerts/push_service.dart';
import '../theme/jarvis_theme.dart';

class AlertHealthController extends Notifier<AlertPermissionStatus?> {
  @override
  AlertPermissionStatus? build() => null;

  Future<void> refresh() async {
    final next = await ref.read(alertPermissionsProvider).status();
    if (ref.mounted) state = next;
  }

  Future<void> fix(AlertPermission permission) async {
    await ref.read(alertPermissionsProvider).fix(permission);
    await refresh();
  }
}

final alertHealthProvider = NotifierProvider<AlertHealthController, AlertPermissionStatus?>(AlertHealthController.new);

const _labels = {
  AlertPermission.notifications: ('Notifications', 'Allow Jarvis to post notifications', 'Allow'),
  AlertPermission.dnd: ('Do Not Disturb access', 'Lets critical alerts ring through Do Not Disturb', 'Open settings'),
  AlertPermission.fullScreen: ('Full-screen alerts', 'Lets an alert take over the lock screen (Android 14+)', 'Open settings'),
  AlertPermission.battery: ('Unrestricted battery', 'On Samsung: Settings, Apps, Jarvis, Battery, Unrestricted', 'Open settings'),
};

class AlertHealthCard extends ConsumerStatefulWidget {
  const AlertHealthCard({super.key});

  @override
  ConsumerState<AlertHealthCard> createState() => _AlertHealthCardState();
}

class _AlertHealthCardState extends ConsumerState<AlertHealthCard> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.microtask(() => ref.read(alertHealthProvider.notifier).refresh());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(ref.read(alertHealthProvider.notifier).refresh());
  }

  @override
  Widget build(BuildContext context) {
    final platform = ref.watch(alertPermissionsProvider);
    final status = ref.watch(alertHealthProvider);
    final push = ref.watch(pushControllerProvider);
    final controller = ref.read(alertHealthProvider.notifier);
    if (!platform.supported) return const SizedBox.shrink();
    return Column(
      key: const ValueKey('alert-health'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (status == null) const Text('Checking…', style: JarvisText.bodySmall),
        if (status != null)
          for (final p in AlertPermission.values)
            ListTile(
              key: ValueKey('perm-${p.name}'),
              contentPadding: EdgeInsets.zero,
              leading: Icon(
                status.granted(p) ? Icons.check_circle_outline : Icons.error_outline,
                color: status.granted(p) ? JarvisColors.signal : JarvisColors.danger,
              ),
              title: Text(_labels[p]!.$1, style: JarvisText.label),
              subtitle: Text(_labels[p]!.$2, style: JarvisText.caption),
              trailing: status.granted(p)
                  ? null
                  : TextButton(key: ValueKey('fix-${p.name}'), onPressed: () => controller.fix(p), child: Text(_labels[p]!.$3)),
            ),
        if (push.disabled)
          const Padding(
            key: ValueKey('push-disabled'),
            padding: EdgeInsets.symmetric(vertical: JarvisSpace.sm),
            child: Text(
              'Push is off: this build has no Firebase configuration. Alerts still arrive while Jarvis is connected.',
              style: JarvisText.caption,
            ),
          ),
        const SizedBox(height: JarvisSpace.sm),
        OutlinedButton(
          key: const ValueKey('send-test-alert'),
          onPressed: () => platform.sendTestAlert(),
          child: const Text('Send test critical alert'),
        ),
      ],
    );
  }
}
