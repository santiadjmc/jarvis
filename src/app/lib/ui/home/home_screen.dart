import 'dart:async';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../autonomy/autonomy_controller.dart';
import '../../briefing/briefing_controller.dart';
import '../../chat/chat_controller.dart';
import '../../chat/proactive_controller.dart';
import '../../chat/sessions_controller.dart';
import '../../core/app_config.dart';
import '../../core/app_info.dart';
import '../../home/agenda_controller.dart';
import '../../home/google_status.dart';
import '../../home/weather_controller.dart';
import '../../models/models_controller.dart';
import '../../protocol/jarvis_protocol.dart' show Autonomy, ProviderHealthState;
import '../../services/ws/connection_controller.dart';
import '../../subagents/subagent_controller.dart';
import '../autonomy/autonomy_control.dart';
import '../alerts/alerts_card.dart';
import '../briefing/briefing_card_view.dart';
import '../briefing/briefing_settings_screen.dart';
import '../chat/connection_badge.dart';
import '../chat_screen.dart' show showSettings;
import '../data/memory_screen.dart';
import '../format.dart';
import '../history/history_drawer.dart' show sessionTitle;
import '../shell/app_shell.dart';
import '../theme/jarvis_theme.dart';

final homeClockProvider = Provider<DateTime Function()>((ref) => DateTime.now);

const homeRefreshInterval = Duration(minutes: 1);
const homeRecentChats = 5;
const homeAgendaRows = 8;

class HomeScreen extends ConsumerStatefulWidget {
  const HomeScreen({super.key, this.now});

  final DateTime Function()? now;

  @override
  ConsumerState<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends ConsumerState<HomeScreen> {
  Timer? _timer;
  late DateTime _now;

  DateTime _clock() => widget.now?.call() ?? ref.read(homeClockProvider)();

  @override
  void initState() {
    super.initState();
    _now = _clock();
    Future.microtask(() {
      if (!mounted) return;
      ref.read(googleStatusProvider);
      unawaited(_refresh());
    });
    _timer = Timer.periodic(homeRefreshInterval, (_) {
      if (!mounted) return;
      setState(() => _now = _clock());
      unawaited(ref.read(agendaControllerProvider.notifier).load());
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      await ref.read(briefingControllerProvider.notifier).load();
    } catch (_) {}
    if (!mounted) return;
    final location = ref.read(briefingControllerProvider).settings.weatherLocation;
    final models = ref.read(modelsControllerProvider);
    await Future.wait([
      ref.read(agendaControllerProvider.notifier).load(),
      ref.read(weatherControllerProvider.notifier).load(location: location.isEmpty ? null : location),
      ref.read(sessionsControllerProvider.notifier).reload(),
      if (!models.loadedOnce) ref.read(modelsControllerProvider.notifier).refresh(),
    ]);
  }

  Future<void> _reconnect() async {
    final cfg = ref.read(settingsControllerProvider);
    if (!cfg.isConfigured) return;
    await ref.read(connectionControllerProvider.notifier).connect(cfg.host, cfg.apiKey!);
  }

  void _openChat(String sessionId) {
    unawaited(ref.read(chatControllerProvider.notifier).openSession(sessionId));
    ref.read(shellTabProvider.notifier).show(ShellTab.chat);
  }

  void _newChat() {
    ref.read(chatControllerProvider.notifier).newChat();
    ref.read(shellTabProvider.notifier).show(ShellTab.chat);
  }

  @override
  Widget build(BuildContext context) {
    final connection = ref.watch(connectionControllerProvider);
    final working = ref.watch(briefingControllerProvider.select((b) => b.working));
    final now = _now;
    return Scaffold(
      appBar: AppBar(
        title: Row(mainAxisSize: MainAxisSize.min, children: [HoloCore(size: 24, state: coreStateFor(connection, busy: working)), const SizedBox(width: 10), const Flexible(child: Text('HOME', overflow: TextOverflow.ellipsis))]),
        actions: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.xs),
            child: Center(child: ConnectionBadge(connection: connection)),
          ),
          IconButton(icon: const Icon(Icons.settings_outlined), tooltip: 'Settings', onPressed: () => showSettings(context)),
          const SizedBox(width: JarvisSpace.xs),
        ],
      ),
      body: Column(
        children: [
          ConnectionBanner(connection: connection, onRetry: _reconnect),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _refresh,
              child: ListView(
                key: const ValueKey('home-list'),
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(JarvisSpace.lg),
                children: [
                  Text(greeting(now), style: JarvisText.title.copyWith(fontSize: 26)),
                  const SizedBox(height: 2),
                  Text(_dateLine(now), style: JarvisText.bodySmall),
                  const SizedBox(height: JarvisSpace.md),
                  Row(children: [
                    FilledButton.icon(
                      key: const ValueKey('home-brief-now'),
                      onPressed: connection.status == ConnectionStatus.connected && !working
                          ? () => unawaited(ref.read(briefingControllerProvider.notifier).briefNow())
                          : null,
                      icon: working
                          ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Icon(Icons.wb_twilight, size: 18),
                      label: const Text('Brief me now'),
                    ),
                    const SizedBox(width: JarvisSpace.sm),
                    IconButton(
                      key: const ValueKey('open-briefing-settings'),
                      tooltip: 'Briefing settings',
                      icon: const Icon(Icons.tune),
                      onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const BriefingSettingsScreen())),
                    ),
                  ]),
                  const _BriefingError(),
                  const SizedBox(height: JarvisSpace.lg),
                  const BriefingCardView(),
                  if (ref.watch(briefingControllerProvider.select((b) => b.card != null))) const SizedBox(height: JarvisSpace.lg),
                  const AlertsCard(),
                  const SizedBox(height: JarvisSpace.lg),
                  ComingUpCard(now: now),
                  const SizedBox(height: JarvisSpace.lg),
                  const WeatherCard(),
                  const SizedBox(height: JarvisSpace.lg),
                  FromJarvisCard(now: now, onOpen: () => _openChat(proactiveSessionId)),
                  const SizedBox(height: JarvisSpace.lg),
                  RecentChatsCard(now: now, onOpen: _openChat, onNew: _newChat),
                  const SizedBox(height: JarvisSpace.lg),
                  const StatusCard(),
                  const SizedBox(height: JarvisSpace.lg),
                  _LinkTile(
                    key: const ValueKey('open-memory'),
                    icon: Icons.psychology_outlined,
                    title: 'Memory & data',
                    subtitle: 'Browse what Jarvis remembers, export or clear your chats.',
                    onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const MemoryScreen())),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  static String _dateLine(DateTime now) {
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    return '${days[now.weekday - 1]}, ${months[now.month - 1]} ${now.day}';
  }
}

class _BriefingError extends ConsumerWidget {
  const _BriefingError();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final error = ref.watch(briefingControllerProvider.select((b) => b.error));
    if (error == null) return const SizedBox.shrink();
    return Padding(padding: const EdgeInsets.only(top: JarvisSpace.sm), child: Text(error, style: JarvisText.bodySmall.copyWith(color: JarvisColors.amber)));
  }
}

class HomeCard extends StatelessWidget {
  const HomeCard({super.key, required this.title, required this.child, this.action});

  final String title;
  final Widget child;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    return HudPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(children: [
            Expanded(child: Semantics(header: true, child: Text(title.toUpperCase(), style: JarvisText.overline))),
            ?action,
          ]),
          const SizedBox(height: JarvisSpace.md),
          child,
        ],
      ),
    );
  }
}

class _Empty extends StatelessWidget {
  const _Empty(this.text, {this.color = JarvisColors.inkMuted, this.icon = Icons.check_circle_outline});

  final String text;
  final Color color;
  final IconData icon;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: JarvisSpace.xs),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, size: 18, color: color),
          const SizedBox(width: JarvisSpace.md),
          Expanded(child: Text(text, style: JarvisText.bodySmall.copyWith(color: color))),
        ]),
      );
}

class AgendaRow {
  const AgendaRow({required this.key, required this.at, required this.title, required this.isEvent, this.detail, this.repeat = '', this.failed = false});

  final String key;
  final int at;
  final String title;
  final bool isEvent;
  final String? detail;
  final String repeat;
  final bool failed;
}

List<AgendaRow> buildAgendaRows(AgendaState agenda) {
  final rows = [
    for (final e in agenda.events) AgendaRow(key: 'e-${e.id}', at: e.startAt, title: e.title, isEvent: true, detail: e.location),
    for (final t in agenda.tasks)
      AgendaRow(
        key: 't-${t.id}',
        at: t.dueAt,
        title: t.instructions,
        isEvent: false,
        detail: t.failed ? t.lastError : null,
        repeat: formatRepeat(t.recurringEveryMs),
        failed: t.failed,
      ),
  ]..sort((a, b) => a.at.compareTo(b.at));
  return rows;
}

class ComingUpCard extends ConsumerWidget {
  const ComingUpCard({super.key, required this.now});

  final DateTime now;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final agenda = ref.watch(agendaControllerProvider);
    final rows = buildAgendaRows(agenda);
    final shown = rows.take(homeAgendaRows).toList();
    return HomeCard(
      key: const ValueKey('card-coming-up'),
      title: 'Coming up',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (agenda.unsupported)
            const _Empty('This server is too old to share your schedule. Update the Jarvis server to see it here.', color: JarvisColors.amber, icon: Icons.system_update_alt)
          else if (agenda.error != null && !agenda.loaded || (agenda.error != null && rows.isEmpty))
            _Empty(agenda.error!, color: JarvisColors.danger, icon: Icons.error_outline)
          else if (!agenda.loaded)
            const Center(child: Padding(padding: EdgeInsets.all(JarvisSpace.sm), child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))))
          else if (rows.isEmpty)
            const _Empty('Nothing scheduled for the next two days.', icon: Icons.event_available_outlined),
          for (final r in shown)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(r.isEvent ? Icons.event_outlined : Icons.schedule, size: 18, color: r.failed ? JarvisColors.amber : JarvisColors.cyanDim),
                  const SizedBox(width: JarvisSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(r.title, maxLines: 2, overflow: TextOverflow.ellipsis, style: JarvisText.body.copyWith(color: r.failed ? JarvisColors.amber : JarvisColors.ink)),
                        if (r.detail != null && r.detail!.isNotEmpty) Text(r.detail!, maxLines: 2, overflow: TextOverflow.ellipsis, style: JarvisText.bodySmall),
                      ],
                    ),
                  ),
                  const SizedBox(width: JarvisSpace.sm),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Text(formatUpcomingDay(DateTime.fromMillisecondsSinceEpoch(r.at), now), style: JarvisText.caption),
                      Text(
                        '${formatClock(DateTime.fromMillisecondsSinceEpoch(r.at))}${r.repeat.isEmpty ? '' : ' · ${r.repeat}'}',
                        style: JarvisText.mono.copyWith(fontSize: 12.5, color: JarvisColors.ink),
                      ),
                      if (r.failed) Text('Failed', style: JarvisText.caption.copyWith(color: JarvisColors.amber)),
                    ],
                  ),
                ],
              ),
            ),
          if (rows.length > shown.length) Padding(padding: const EdgeInsets.only(top: JarvisSpace.sm), child: Text('+${rows.length - shown.length} more', style: JarvisText.caption)),
        ],
      ),
    );
  }
}

class WeatherCard extends ConsumerWidget {
  const WeatherCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(weatherControllerProvider);
    final w = state.weather;
    return HomeCard(
      key: const ValueKey('card-weather'),
      title: 'Weather',
      child: w != null
          ? Row(
              children: [
                const Icon(Icons.wb_cloudy_outlined, size: 34, color: JarvisColors.cyan),
                const SizedBox(width: JarvisSpace.lg),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('${w.tempC.round()}°C', style: JarvisText.title.copyWith(fontSize: 26)),
                      Text(w.description.isEmpty ? w.location : '${w.description} · ${w.location}', maxLines: 2, overflow: TextOverflow.ellipsis, style: JarvisText.bodySmall),
                      Text('Feels like ${w.feelsLikeC.round()}° · ${w.humidityPercent.round()}% humidity · ${w.windKmph.round()} km/h wind', style: JarvisText.caption),
                    ],
                  ),
                ),
              ],
            )
          : state.unsupported
              ? const _Empty('This server is too old to share the weather. Update the Jarvis server to see it here.', color: JarvisColors.amber, icon: Icons.system_update_alt)
              : state.error != null
                  ? _Empty(state.error!, color: JarvisColors.danger, icon: Icons.cloud_off_outlined)
                  : const _Empty('Loading the weather…', icon: Icons.cloud_queue),
    );
  }
}

class FromJarvisCard extends ConsumerWidget {
  const FromJarvisCard({super.key, required this.now, required this.onOpen});

  final DateTime now;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final proactive = ref.watch(proactiveControllerProvider);
    final unread = proactive.unreadCount;
    return HomeCard(
      key: const ValueKey('card-from-jarvis'),
      title: unread > 0 ? 'From Jarvis · $unread new' : 'From Jarvis',
      action: TextButton(key: const ValueKey('open-jarvis-chat'), onPressed: onOpen, child: const Text('Open')),
      child: proactive.recent.isEmpty
          ? const _Empty('No new messages. Reminders and scheduled results show up here.', icon: Icons.inbox_outlined)
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final e in proactive.recent.take(4))
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(children: [
                          Expanded(
                            child: Text(
                              e.title.trim().isEmpty ? 'Jarvis' : e.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: JarvisText.label.copyWith(color: e.failed ? JarvisColors.amber : JarvisColors.ink),
                            ),
                          ),
                          Text(formatRelative(DateTime.fromMillisecondsSinceEpoch(e.firedAt), now), style: JarvisText.caption),
                        ]),
                        Text(e.content.replaceAll(RegExp(r'\s+'), ' ').trim(), maxLines: 2, overflow: TextOverflow.ellipsis, style: JarvisText.bodySmall),
                      ],
                    ),
                  ),
              ],
            ),
    );
  }
}

class RecentChatsCard extends ConsumerWidget {
  const RecentChatsCard({super.key, required this.now, required this.onOpen, required this.onNew});

  final DateTime now;
  final void Function(String sessionId) onOpen;
  final VoidCallback onNew;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final sessions = ref.watch(sessionsControllerProvider);
    final items = sessions.regular.take(homeRecentChats).toList();
    return HomeCard(
      key: const ValueKey('card-recent-chats'),
      title: 'Recent chats',
      action: TextButton.icon(key: const ValueKey('home-new-chat'), onPressed: onNew, icon: const Icon(Icons.add, size: 16), label: const Text('New chat')),
      child: items.isEmpty
          ? _Empty(sessions.loaded ? 'No chats yet. Start one.' : 'Loading your chats…', icon: Icons.chat_bubble_outline)
          : Column(
              children: [
                for (final s in items)
                  InkWell(
                    key: ValueKey('recent-${s.sessionId}'),
                    onTap: () => onOpen(s.sessionId),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: JarvisSpace.minTap),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 6),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(children: [
                              Expanded(child: Text(sessionTitle(s), maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.label)),
                              Text(formatRelative(DateTime.fromMillisecondsSinceEpoch(s.updatedAt), now), style: JarvisText.caption),
                            ]),
                            if (s.preview.trim().isNotEmpty) Text(s.preview.trim(), maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.bodySmall),
                          ],
                        ),
                      ),
                    ),
                  ),
              ],
            ),
    );
  }
}

class StatusCard extends ConsumerWidget {
  const StatusCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final connection = ref.watch(connectionControllerProvider);
    final models = ref.watch(modelsControllerProvider);
    final running = ref.watch(subagentControllerProvider.select((s) => s.activeCount));
    final autonomy = ref.watch(autonomyViewProvider);
    final google = ref.watch(googleStatusProvider);
    final cfg = ref.watch(settingsControllerProvider);
    final serverVersion = ref.watch(serverVersionProvider).asData?.value;
    final presentation = connectionPresentation(connection);
    final roles = models.roles;
    String modelText(String? ref) {
      if (ref == null) return models.loading ? '…' : 'Unknown';
      final info = models.find(ref);
      return info == null ? modelLabel(ref) : info.displayName;
    }

    Widget row(String label, Widget value, {Key? key}) => Padding(
          key: key,
          padding: const EdgeInsets.symmetric(vertical: 5),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              SizedBox(width: 108, child: Text(label, style: JarvisText.bodySmall)),
              Expanded(child: Align(alignment: Alignment.centerRight, child: value)),
            ],
          ),
        );

    return HomeCard(
      key: const ValueKey('card-status'),
      title: 'Status',
      child: Column(
        children: [
          row('Connection', HudReadout(label: presentation.label, color: presentation.color), key: const ValueKey('status-connection')),
          if (cfg.host.isNotEmpty) row('Server', Text(cfg.host, style: JarvisText.mono, overflow: TextOverflow.ellipsis)),
          if (serverVersion != null) row('Server version', Text(serverVersion, style: JarvisText.mono), key: const ValueKey('status-server-version')),
          for (final provider in models.providers)
            if (provider.health.detail != null)
              row(
                provider.id,
                Text(provider.health.detail!, style: JarvisText.monoSmall.copyWith(color: provider.health.state == ProviderHealthState.down ? JarvisColors.danger : JarvisColors.cyanBright), textAlign: TextAlign.right, maxLines: 2, overflow: TextOverflow.ellipsis),
                key: ValueKey('status-provider-${provider.id}'),
              ),
          row('Fast model', Text(modelText(roles?.fast), style: JarvisText.label, overflow: TextOverflow.ellipsis), key: const ValueKey('status-fast')),
          row('Deep model', Text(modelText(roles?.deep), style: JarvisText.label, overflow: TextOverflow.ellipsis), key: const ValueKey('status-deep')),
          row('Subagents', Text(running == 0 ? 'None running' : '$running running', style: JarvisText.label), key: const ValueKey('status-subagents')),
          row(
            'Autonomy',
            autonomy.level == null ? const Text('Unknown', style: JarvisText.label) : _AutonomyChip(level: autonomy.level!),
            key: const ValueKey('status-autonomy'),
          ),
          row(
            'Google',
            Text(google == null ? 'Not reported' : (google ? 'Connected' : 'Not connected'), style: JarvisText.label.copyWith(color: google == true ? JarvisColors.signal : JarvisColors.ink)),
            key: const ValueKey('status-google'),
          ),
        ],
      ),
    );
  }
}

class _AutonomyChip extends StatelessWidget {
  const _AutonomyChip({required this.level});

  final Autonomy level;

  @override
  Widget build(BuildContext context) {
    final color = autonomyColor(level);
    return Container(
      key: const ValueKey('status-autonomy-badge'),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
      decoration: BoxDecoration(
        color: level == Autonomy.full ? JarvisSurface.dangerPanel : Colors.transparent,
        border: Border.all(color: color.withValues(alpha: 0.6)),
        borderRadius: BorderRadius.circular(JarvisRadius.lg),
      ),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        Container(width: 7, height: 7, decoration: BoxDecoration(shape: BoxShape.circle, color: color)),
        const SizedBox(width: 6),
        Text(autonomyBadgeLabel(level), style: JarvisText.monoSmall.copyWith(color: color, fontWeight: FontWeight.w600)),
      ]),
    );
  }
}

class _LinkTile extends StatelessWidget {
  const _LinkTile({super.key, required this.icon, required this.title, required this.subtitle, required this.onTap});

  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return HudPanel(
      padding: EdgeInsets.zero,
      child: Material(
        type: MaterialType.transparency,
        child: ListTile(
          leading: Icon(icon, color: JarvisColors.cyan),
          title: Text(title, style: JarvisText.label),
          subtitle: Text(subtitle, style: JarvisText.caption),
          trailing: const Icon(Icons.chevron_right, color: JarvisColors.inkMuted),
          onTap: onTap,
        ),
      ),
    );
  }
}
