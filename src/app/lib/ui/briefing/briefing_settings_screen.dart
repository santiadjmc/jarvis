import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../briefing/briefing_content.dart';
import '../../briefing/briefing_controller.dart';
import '../../briefing/briefing_settings.dart';
import '../../core/app_config.dart';
import '../theme/jarvis_theme.dart';

String speechNote(SpeakReason? reason) => switch (reason) {
      SpeakReason.disabled => 'Not read aloud: spoken briefings are off.',
      SpeakReason.voiceOff => 'Not read aloud: Voice replies are off in settings.',
      SpeakReason.quiet => 'Not read aloud: quiet hours.',
      SpeakReason.busy => 'Not read aloud: Jarvis was already speaking or listening.',
      SpeakReason.unavailable => 'Not read aloud: this phone has no text-to-speech voice available.',
      SpeakReason.ok => 'Read aloud.',
      null => '',
    };

class BriefingSettingsScreen extends ConsumerStatefulWidget {
  const BriefingSettingsScreen({super.key});

  @override
  ConsumerState<BriefingSettingsScreen> createState() => _BriefingSettingsScreenState();
}

class _BriefingSettingsScreenState extends ConsumerState<BriefingSettingsScreen> {
  late final TextEditingController _location;

  @override
  void initState() {
    super.initState();
    _location = TextEditingController();
    Future.microtask(() async {
      await ref.read(briefingControllerProvider.notifier).load();
      if (mounted) {
        _location.text = ref.read(briefingControllerProvider).settings.weatherLocation;
        unawaited(ref.read(briefingControllerProvider.notifier).refreshPermissions());
      }
    });
  }

  @override
  void dispose() {
    _location.dispose();
    super.dispose();
  }

  Future<void> _pick(String current, ValueChanged<String> onPicked) async {
    final minutes = parseHm(current) ?? 0;
    final picked = await showTimePicker(context: context, initialTime: TimeOfDay(hour: minutes ~/ 60, minute: minutes % 60));
    if (picked != null) onPicked(formatHm(picked.hour * 60 + picked.minute));
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(briefingControllerProvider);
    final controller = ref.read(briefingControllerProvider.notifier);
    final s = state.settings;
    final voiceReplies = ref.watch(settingsControllerProvider.select((c) => c.voiceReplies));

    Widget timeRow(String label, String value, bool enabled, ValueChanged<String> onChanged, Key key) => ListTile(
          key: key,
          contentPadding: EdgeInsets.zero,
          enabled: enabled,
          title: Text(label, style: JarvisText.label),
          trailing: Text(value, style: JarvisText.mono.copyWith(fontSize: 15, color: enabled ? JarvisColors.cyan : JarvisColors.inkFaint)),
          onTap: enabled ? () => _pick(value, onChanged) : null,
        );

    return Scaffold(
      appBar: AppBar(title: const Text('BRIEFINGS')),
      body: ListView(
        padding: const EdgeInsets.all(JarvisSpace.lg),
        children: [
          if (state.notificationsBlocked)
            _Warn(
              key: const ValueKey('notifications-blocked'),
              text: 'Notifications are blocked for Jarvis. Briefings still appear on Home when you open the app. Allow notifications in system settings to get them as they arrive.',
              action: TextButton(onPressed: () => unawaited(controller.fixPermissions()), child: const Text('Allow')),
            ),
          if (state.exactBlocked)
            _Warn(
              key: const ValueKey('exact-blocked'),
              text: 'Exact alarms are off, so a briefing may arrive a few minutes late when Jarvis is not running. Allow "Alarms & reminders" for exact timing.',
              action: TextButton(onPressed: () => unawaited(controller.fixPermissions()), child: const Text('Allow')),
            ),
          if (state.error != null && !state.notificationsBlocked) _Warn(key: const ValueKey('briefing-error'), text: state.error!),
          _Group(title: 'Schedule', children: [
          SwitchListTile(
            key: const ValueKey('morning-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Morning briefing', style: JarvisText.label),
            subtitle: const Text('Your agenda, tasks, new results from Jarvis and the weather.', style: JarvisText.caption),
            value: s.morning.enabled,
            onChanged: (v) => unawaited(controller.setSlot(BriefingKind.morning, enabled: v)),
          ),
          timeRow('Morning at', s.morning.time, s.morning.enabled, (t) => unawaited(controller.setSlot(BriefingKind.morning, time: t)), const ValueKey('morning-time')),
          SwitchListTile(
            key: const ValueKey('evening-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Evening wrap-up', style: JarvisText.label),
            subtitle: const Text('What got done, what is still open and what tomorrow looks like.', style: JarvisText.caption),
            value: s.evening.enabled,
            onChanged: (v) => unawaited(controller.setSlot(BriefingKind.evening, enabled: v)),
          ),
          timeRow('Evening at', s.evening.time, s.evening.enabled, (t) => unawaited(controller.setSlot(BriefingKind.evening, time: t)), const ValueKey('evening-time')),
          ]),
          _Group(title: 'Delivery', children: [
          SwitchListTile(
            key: const ValueKey('notify-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Notify me', style: JarvisText.label),
            subtitle: const Text('A notification when a briefing arrives.', style: JarvisText.caption),
            value: s.notify,
            onChanged: (v) => unawaited(controller.update(s.copyWith(notify: v))),
          ),
          SwitchListTile(
            key: const ValueKey('speak-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Read briefings aloud', style: JarvisText.label),
            subtitle: Text(
              voiceReplies
                  ? 'Spoken with your phone\'s own voice, nothing leaves the device. Never during quiet hours or while you are talking to Jarvis.'
                  : 'Voice replies are off in settings, so briefings stay silent too.',
              style: JarvisText.caption,
            ),
            value: s.speak,
            onChanged: (v) => unawaited(controller.update(s.copyWith(speak: v))),
          ),
          SwitchListTile(
            key: const ValueKey('weather-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Include the weather', style: JarvisText.label),
            subtitle: const Text('Morning briefings only.', style: JarvisText.caption),
            value: s.weather,
            onChanged: (v) => unawaited(controller.update(s.copyWith(weather: v))),
          ),
          Padding(
            padding: const EdgeInsets.only(top: JarvisSpace.xs, bottom: JarvisSpace.sm),
            child: TextField(
              key: const ValueKey('weather-location'),
              controller: _location,
              textInputAction: TextInputAction.done,
              onSubmitted: (v) => unawaited(controller.update(s.copyWith(weatherLocation: v.trim()))),
              onTapOutside: (_) => unawaited(controller.update(s.copyWith(weatherLocation: _location.text.trim()))),
              decoration: const InputDecoration(labelText: 'Weather location', hintText: 'Leave blank to let the server detect it'),
            ),
          ),
          ]),
          _Group(title: 'Quiet hours', children: [
          SwitchListTile(
            key: const ValueKey('quiet-switch'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Quiet hours', style: JarvisText.label),
            subtitle: const Text('A briefing that falls inside waits until quiet hours end. Nothing is read aloud or notified during them.', style: JarvisText.caption),
            value: s.quiet.enabled,
            onChanged: (v) => unawaited(controller.update(s.copyWith(quiet: s.quiet.copyWith(enabled: v)))),
          ),
          timeRow('Quiet from', s.quiet.start, s.quiet.enabled, (t) => unawaited(controller.update(s.copyWith(quiet: s.quiet.copyWith(start: t)))), const ValueKey('quiet-start')),
          timeRow('Quiet until', s.quiet.end, s.quiet.enabled, (t) => unawaited(controller.update(s.copyWith(quiet: s.quiet.copyWith(end: t)))), const ValueKey('quiet-end')),
          ]),
          FilledButton.icon(
            key: const ValueKey('brief-now'),
            onPressed: state.working ? null : () => unawaited(controller.briefNow().then((_) {
                  if (context.mounted && ref.read(briefingControllerProvider).card != null) Navigator.of(context).maybePop();
                })),
            icon: state.working
                ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.wb_twilight, size: 18),
            label: const Text('Brief me now'),
          ),
          if (state.lastSpeech != null && s.speak)
            Padding(padding: const EdgeInsets.only(top: JarvisSpace.sm), child: Text(speechNote(state.lastSpeech), style: JarvisText.caption)),
          const SizedBox(height: JarvisSpace.lg),
          const Text(
            'Briefings need Jarvis to be reachable at the time. If the phone was off or offline, a missed briefing is still delivered when you reopen the app within 90 minutes.',
            style: JarvisText.caption,
          ),
        ],
      ),
    );
  }
}

class _Warn extends StatelessWidget {
  const _Warn({super.key, required this.text, this.action});

  final String text;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: JarvisSpace.md),
      child: HudPanel(
        color: JarvisSurface.warnPanel,
        borderColor: JarvisColors.amber.withValues(alpha: 0.5),
        radius: JarvisRadius.md,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Icon(Icons.info_outline, size: 18, color: JarvisColors.amber),
            const SizedBox(width: JarvisSpace.sm),
            Expanded(child: Text(text, style: JarvisText.bodySmall.copyWith(color: JarvisColors.amber))),
            ?action,
          ],
        ),
      ),
    );
  }
}

class _Group extends StatelessWidget {
  const _Group({required this.title, required this.children});

  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: JarvisSpace.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.only(left: JarvisSpace.xs, bottom: JarvisSpace.sm),
            child: Semantics(header: true, child: Text(title.toUpperCase(), style: JarvisText.overline)),
          ),
          HudPanel(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.lg, vertical: JarvisSpace.sm),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
          ),
        ],
      ),
    );
  }
}
