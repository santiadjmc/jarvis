import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../control/capability_probe.dart';
import '../../control/control_controller.dart';
import '../theme/jarvis_theme.dart';

class CapabilitiesState {
  const CapabilitiesState({this.rows = const [], this.sdk, this.loaded = false});

  final List<CapabilityRow> rows;
  final int? sdk;
  final bool loaded;
}

class CapabilitiesController extends Notifier<CapabilitiesState> {
  @override
  CapabilitiesState build() => const CapabilitiesState();

  Future<void> refresh() async {
    final probe = ref.read(capabilityProbeProvider);
    final sdk = await probe.sdkInt();
    final rows = await probe.rows();
    if (ref.mounted) state = CapabilitiesState(rows: rows, sdk: sdk, loaded: true);
  }
}

final capabilitiesProvider = NotifierProvider<CapabilitiesController, CapabilitiesState>(CapabilitiesController.new);

(IconData, Color, String) _look(CapabilityStatus status) => switch (status) {
      CapabilityStatus.ready => (Icons.check_circle_outline, JarvisColors.signal, 'Ready'),
      CapabilityStatus.needsSetup => (Icons.error_outline, JarvisColors.danger, 'Needs setup'),
      CapabilityStatus.notNeeded => (Icons.remove_circle_outline, JarvisColors.inkFaint, 'Not needed'),
      CapabilityStatus.unavailable => (Icons.block, JarvisColors.inkFaint, 'Not available'),
      CapabilityStatus.onDemand => (Icons.schedule, JarvisColors.cyanDim, 'Asked when first used'),
      CapabilityStatus.unknown => (Icons.help_outline, JarvisColors.inkMuted, 'Could not check'),
    };

class PermissionsCenterScreen extends ConsumerStatefulWidget {
  const PermissionsCenterScreen({super.key});

  @override
  ConsumerState<PermissionsCenterScreen> createState() => _PermissionsCenterScreenState();
}

class _PermissionsCenterScreenState extends ConsumerState<PermissionsCenterScreen> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.microtask(() {
      unawaited(ref.read(capabilitiesProvider.notifier).refresh());
      unawaited(ref.read(controlControllerProvider.notifier).refreshAudit());
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(ref.read(capabilitiesProvider.notifier).refresh());
      unawaited(ref.read(controlControllerProvider.notifier).reloadFromDisk());
    }
  }

  @override
  Widget build(BuildContext context) {
    final control = ref.watch(controlControllerProvider);
    final caps = ref.watch(capabilitiesProvider);
    final controller = ref.read(controlControllerProvider.notifier);
    final stopped = control.kill.killed;
    return Scaffold(
      backgroundColor: JarvisColors.void_,
      appBar: AppBar(
        title: const Text('Permissions & control'),
        backgroundColor: JarvisColors.void_,
      ),
      body: ListView(
        key: const ValueKey('permissions-center'),
        padding: const EdgeInsets.all(JarvisSpace.lg),
        children: [
          SwitchListTile(
            key: const ValueKey('control-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Let Jarvis act on this phone', style: JarvisText.label),
            subtitle: Text(
              stopped
                  ? 'Stopped from ${_sourceLabel(control.kill.source)}. Nothing runs until you switch this back on here.'
                  : 'The STOP button on the Jarvis notification does the same thing. It works without the server.',
              style: JarvisText.caption,
            ),
            value: !stopped,
            onChanged: control.loaded ? (on) => on ? controller.resume() : controller.kill() : null,
          ),
          if (control.serverKilledAll)
            const Padding(
              key: ValueKey('server-off'),
              padding: EdgeInsets.only(bottom: JarvisSpace.md),
              child: Text('The server has device control switched off for every device.', style: JarvisText.caption),
            ),
          const SizedBox(height: JarvisSpace.lg),
          const Text('CAPABILITIES', style: JarvisText.overline),
          const SizedBox(height: JarvisSpace.sm),
          if (!caps.loaded)
            const Text('Checking…', style: JarvisText.bodySmall)
          else if (caps.rows.isEmpty)
            const Text('Capability checks are only available on Android.', style: JarvisText.bodySmall)
          else
            for (final row in caps.rows) _CapabilityTile(row),
          if (caps.sdk != null)
            Padding(
              padding: const EdgeInsets.only(top: JarvisSpace.sm),
              child: Text('Android API level ${caps.sdk}. Nothing new is requested from this screen.', style: JarvisText.caption),
            ),
          const SizedBox(height: JarvisSpace.lg),
          const Text('CONTROL SESSIONS', style: JarvisText.overline),
          const SizedBox(height: JarvisSpace.sm),
          _Sessions(control),
          const SizedBox(height: JarvisSpace.lg),
          Row(children: [
            const Expanded(child: Text('RECENT ACTIVITY', style: JarvisText.overline)),
            if (control.check != null)
              Text(
                control.check!.ok ? 'Log verified (${control.check!.checked})' : 'Log broken at #${control.check!.brokenAt}',
                key: const ValueKey('chain-badge'),
                style: JarvisText.caption.copyWith(color: control.check!.ok ? JarvisColors.signal : JarvisColors.danger),
              ),
          ]),
          const SizedBox(height: JarvisSpace.sm),
          if (control.audit.isEmpty)
            const Text('Nothing yet. Every action Jarvis takes on this phone is listed here.', style: JarvisText.bodySmall)
          else
            for (final e in control.audit)
              ListTile(
                key: ValueKey('audit-${e.seq}'),
                contentPadding: EdgeInsets.zero,
                dense: true,
                title: Text('${e.tool}  ${e.risk}', style: JarvisText.label),
                subtitle: Text('${e.args}\n${e.summary}', style: JarvisText.monoSmall),
                trailing: Text(_outcomeLabel(e.outcome), style: JarvisText.caption),
              ),
        ],
      ),
    );
  }
}

String _outcomeLabel(String outcome) => switch (outcome) {
      'ok' => 'Done',
      'error' => 'Failed',
      'denied' => 'Refused',
      'killed' => 'Stopped',
      _ => outcome,
    };

String _sourceLabel(String? source) => switch (source) {
      'notification' => 'the notification',
      'remote' => 'the server',
      'ui' => 'this screen',
      _ => 'this phone',
    };

class _CapabilityTile extends StatelessWidget {
  const _CapabilityTile(this.row);

  final CapabilityRow row;

  @override
  Widget build(BuildContext context) {
    final (icon, color, label) = _look(row.status);
    return ListTile(
      key: ValueKey('cap-${row.id}'),
      contentPadding: EdgeInsets.zero,
      leading: Icon(icon, color: color),
      title: Text(row.title, style: JarvisText.label),
      subtitle: Text(row.detail == null ? row.description : '${row.description}\n${row.detail}', style: JarvisText.caption),
      trailing: Text(label, style: JarvisText.caption.copyWith(color: color)),
    );
  }
}

class _Sessions extends StatelessWidget {
  const _Sessions(this.control);

  final ControlState control;

  @override
  Widget build(BuildContext context) {
    if (control.sessions.isEmpty) {
      return const Text(
        'No active session. Without one, actions follow your autonomy setting and ask first.',
        key: ValueKey('no-sessions'),
        style: JarvisText.bodySmall,
      );
    }
    return Column(children: [
      for (final s in control.sessions)
        ListTile(
          key: ValueKey('session-${s.id}'),
          contentPadding: EdgeInsets.zero,
          dense: true,
          title: Text('${s.scopes.join(', ')} · up to ${s.maxRisk}', style: JarvisText.label),
          subtitle: Text('Ends ${s.expiresAt.toLocal().toString().substring(11, 16)}', style: JarvisText.caption),
        ),
    ]);
  }
}
