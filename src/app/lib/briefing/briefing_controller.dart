import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../chat/chat_controller.dart';
import '../chat/proactive_controller.dart';
import '../home/agenda_controller.dart';
import '../home/weather_controller.dart';
import '../services/voice/tts_controller.dart';
import '../services/voice/voice_controller.dart';
import '../services/ws/connection_controller.dart';
import '../core/app_config.dart';
import 'briefing_content.dart';
import 'briefing_platform.dart';
import 'briefing_schedule.dart';
import 'briefing_settings.dart';
import 'zone.dart';

const _kSettings = 'jarvis.briefing.settings';
const _kFired = 'jarvis.briefing.fired';
const _kSnoozes = 'jarvis.briefing.snoozes';
const _kCard = 'jarvis.briefing.card';

const briefingWeatherTimeout = Duration(seconds: 8);
const briefingCardMaxAge = Duration(hours: 24);
const briefingRetryWhileOffline = Duration(seconds: 30);

final briefingPlatformProvider = Provider<BriefingPlatform>((ref) => LocalNotificationsPlatform());

final briefingClockProvider = Provider<int Function()>((ref) => () => DateTime.now().millisecondsSinceEpoch);

final briefingZoneProvider = Provider<Zone>((ref) => const DeviceZone());

final briefingSpeakProvider = Provider<void Function(String id, String text)>(
  (ref) => (id, text) => ref.read(chatControllerProvider.notifier).speakMessage(id, text),
);

int noticeId(BriefingKind kind) => switch (kind) {
      BriefingKind.morning => 4001,
      BriefingKind.evening => 4002,
      BriefingKind.manual => 4003,
    };

class BriefingState {
  const BriefingState({
    this.settings = const BriefingSettings(),
    this.fired = const LastFired(),
    this.snoozes = const [],
    this.card,
    this.loaded = false,
    this.permissions,
    this.working = false,
    this.error,
    this.lastSpeech,
    this.lastNotified,
    this.focusToken = 0,
  });

  final BriefingSettings settings;
  final LastFired fired;
  final List<Snooze> snoozes;
  final BriefingCard? card;
  final bool loaded;
  final BriefingPermissions? permissions;
  final bool working;
  final String? error;
  final SpeakReason? lastSpeech;
  final bool? lastNotified;
  final int focusToken;

  bool get notificationsBlocked => settings.anyEnabled && permissions != null && !permissions!.notifications;

  bool get exactBlocked => settings.anyEnabled && permissions != null && permissions!.notifications && !permissions!.exactAlarms;

  BriefingState copyWith({
    BriefingSettings? settings,
    LastFired? fired,
    List<Snooze>? snoozes,
    BriefingCard? card,
    bool? loaded,
    BriefingPermissions? permissions,
    bool? working,
    String? error,
    SpeakReason? lastSpeech,
    bool? lastNotified,
    int? focusToken,
    bool clearCard = false,
    bool clearError = false,
  }) =>
      BriefingState(
        settings: settings ?? this.settings,
        fired: fired ?? this.fired,
        snoozes: snoozes ?? this.snoozes,
        card: clearCard ? null : (card ?? this.card),
        loaded: loaded ?? this.loaded,
        permissions: permissions ?? this.permissions,
        working: working ?? this.working,
        error: clearError ? null : (error ?? this.error),
        lastSpeech: lastSpeech ?? this.lastSpeech,
        lastNotified: lastNotified ?? this.lastNotified,
        focusToken: focusToken ?? this.focusToken,
      );
}

class BriefingController extends Notifier<BriefingState> {
  Timer? _timer;
  StreamSubscription<String>? _tapSub;
  bool _presenting = false;
  bool _started = false;
  BriefingKind? _pendingTap;
  String? _speakingId;
  Future<void>? _loading;

  BriefingPlatform get _platform => ref.read(briefingPlatformProvider);
  int get _now => ref.read(briefingClockProvider)();
  Zone get _zone => ref.read(briefingZoneProvider);
  bool get _connected => ref.read(connectionControllerProvider).status == ConnectionStatus.connected;

  @override
  BriefingState build() {
    ref.onDispose(() {
      _timer?.cancel();
      _tapSub?.cancel();
    });
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected && prev != ConnectionStatus.connected && _started) {
        unawaited(_runPendingTap());
        unawaited(tick());
      }
    });
    return const BriefingState();
  }

  Future<void> load() => _loading ??= _load();

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final settings = BriefingSettings.decode(prefs.getString(_kSettings));
    final fired = LastFired.decode(prefs.getString(_kFired));
    final snoozes = Snooze.decode(prefs.getString(_kSnoozes));
    var card = BriefingCard.decode(prefs.getString(_kCard));
    if (card != null && _now - card.createdAt > briefingCardMaxAge.inMilliseconds) {
      card = null;
      await prefs.remove(_kCard);
    }
    BriefingPermissions? permissions;
    if (settings.anyEnabled) {
      try {
        permissions = await _platform.status();
      } catch (_) {}
    }
    state = BriefingState(settings: settings, fired: fired, snoozes: snoozes, card: card, loaded: true, permissions: permissions, focusToken: state.focusToken);
  }

  Future<void> start() async {
    if (_started) return;
    _started = true;
    await load();
    _tapSub = _platform.taps.listen(_onTapPayload);
    try {
      final launch = await _platform.launchPayload();
      if (launch != null) _onTapPayload(launch);
    } catch (_) {}
    await rearm();
    await tick();
  }

  Future<void> onResume() async {
    if (!state.loaded) return;
    await refreshPermissions();
    await tick();
  }

  void _onTapPayload(String payload) {
    if (!payload.startsWith(briefingPayloadPrefix)) return;
    final kind = BriefingKind.parse(payload.substring(briefingPayloadPrefix.length));
    if (kind == null) return;
    unawaited(handleTap(kind));
  }

  Future<void> handleTap(BriefingKind kind) async {
    await load();
    state = state.copyWith(focusToken: state.focusToken + 1);
    final key = dateKeyOf(_zone, _now);
    if (kind == BriefingKind.manual || state.card != null || state.fired.of(kind) == key) return;
    if (!_connected) {
      _pendingTap = kind;
      return;
    }
    await _present(kind, 'tap', markDate: key);
  }

  Future<void> _runPendingTap() async {
    final kind = _pendingTap;
    if (kind == null) return;
    _pendingTap = null;
    final key = dateKeyOf(_zone, _now);
    if (state.card != null || state.fired.of(kind) == key) return;
    await _present(kind, 'tap', markDate: key);
  }

  Future<void> _save() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kSettings, state.settings.encode());
    await prefs.setString(_kFired, state.fired.encode());
    await prefs.setString(_kSnoozes, Snooze.encodeAll(state.snoozes));
    final card = state.card;
    if (card == null) {
      await prefs.remove(_kCard);
    } else {
      await prefs.setString(_kCard, card.encode());
    }
  }

  Future<void> update(BriefingSettings next) async {
    await load();
    state = state.copyWith(settings: next);
    await _save();
    await rearm();
    if (_started) await tick();
  }

  Future<void> setSlot(BriefingKind kind, {bool? enabled, String? time}) async {
    await load();
    final current = state.settings.slot(kind);
    final slot = current.copyWith(enabled: enabled, time: time);
    final next = kind == BriefingKind.evening ? state.settings.copyWith(evening: slot) : state.settings.copyWith(morning: slot);
    final enabling = enabled == true && !current.enabled;
    if (enabling) await ensurePermissions();
    await update(next);
  }

  Future<BriefingPermissions?> ensurePermissions() async {
    try {
      final result = await _platform.request(notifications: true, exact: true);
      state = state.copyWith(permissions: result, clearError: true);
      if (!result.notifications) {
        state = state.copyWith(error: 'Notifications are blocked for Jarvis, so briefings will only show on the Home screen.');
      }
      return result;
    } catch (e) {
      state = state.copyWith(error: 'Could not ask for notification permission: $e');
      return null;
    }
  }

  Future<void> fixPermissions() async {
    final result = await ensurePermissions();
    if (result == null) return;
    try {
      if (!result.notifications) await _platform.openSettings();
    } catch (_) {}
  }

  Future<void> refreshPermissions() async {
    if (!state.settings.anyEnabled) return;
    try {
      final result = await _platform.status();
      if (result != state.permissions) {
        state = state.copyWith(permissions: result);
        await rearm();
      }
    } catch (_) {}
  }

  Future<void> rearm() async {
    try {
      final settings = state.settings;
      final plan = settings.anyEnabled || state.snoozes.isNotEmpty
          ? planAlarms(settings: settings, fired: state.fired, snoozes: state.snoozes, nowMs: _now, zone: _zone)
          : const <PlannedAlarm>[];
      final alarms = [
        for (final a in plan)
          AlarmSpec(
            id: a.id,
            atMs: a.atMs,
            title: a.kind == BriefingKind.evening ? 'Evening wrap-up' : 'Good morning',
            body: 'Your briefing is ready. Tap to open it.',
            payload: '$briefingPayloadPrefix${a.kind.name}',
          ),
      ];
      await _platform.armAlarms(alarms, allAlarmIds(), exact: state.permissions?.exactAlarms ?? false);
    } catch (_) {}
  }

  Future<void> tick() async {
    _timer?.cancel();
    if (!_started) return;
    await load();
    final step = nextStep(settings: state.settings, fired: state.fired, snoozes: state.snoozes, nowMs: _now, zone: _zone);
    switch (step) {
      case FireStep():
        if (!_connected || _presenting) {
          _arm(briefingRetryWhileOffline);
          return;
        }
        await _present(step.kind, step.reason, markDate: step.markDate, snoozeAtMs: step.snoozeAtMs);
        _arm(const Duration(seconds: 1));
      case WaitStep():
        _arm(step.duration);
    }
  }

  void _arm(Duration d) {
    _timer?.cancel();
    if (!_started) return;
    _timer = Timer(d, () => unawaited(tick()));
  }

  Future<BriefingCard> _assemble(BriefingKind kind, {String? id}) async {
    final settings = state.settings;
    final agenda = await ref.read(agendaControllerProvider.notifier).load();
    BriefingWeather? weather;
    if (settings.weather && kind != BriefingKind.evening) {
      try {
        final reply = await ref
            .read(weatherControllerProvider.notifier)
            .load(location: settings.weatherLocation.isEmpty ? null : settings.weatherLocation)
            .timeout(briefingWeatherTimeout);
        if (reply != null) weather = BriefingWeather.fromResponse(reply);
      } catch (_) {}
    }
    final proactive = ref.read(proactiveControllerProvider);
    return assembleBriefing(
      kind: kind,
      now: _now,
      zone: _zone,
      events: agenda.events,
      tasks: agenda.tasks,
      unread: proactive.unread,
      recent: proactive.recent,
      weather: weather,
      id: id,
    );
  }

  Future<void> briefNow() async {
    if (state.working || _presenting) return;
    if (!_connected) {
      state = state.copyWith(error: 'Connect to Jarvis to build a briefing.');
      return;
    }
    state = state.copyWith(clearError: true);
    await _present(BriefingKind.manual, 'manual');
  }

  Future<void> _present(BriefingKind kind, String reason, {String? markDate, int? snoozeAtMs}) async {
    if (_presenting) return;
    _presenting = true;
    state = state.copyWith(working: true);
    try {
      final card = await _assemble(kind);
      var fired = state.fired;
      if (markDate != null) fired = fired.mark(kind, markDate);
      final snoozes = snoozeAtMs == null ? state.snoozes : [for (final s in state.snoozes) if (!(s.kind == kind && s.atMs == snoozeAtMs)) s];
      state = state.copyWith(card: card, fired: fired, snoozes: snoozes);
      await _save();

      final settings = state.settings;
      final quiet = isQuietAt(settings.quiet, _zone, _now);
      final blocked = state.permissions != null && !state.permissions!.notifications;
      final notify = settings.notify && !quiet && !blocked && reason != 'manual';
      if (notify) {
        try {
          await _platform.show(
            id: noticeId(kind),
            title: card.title,
            body: card.headline,
            bigText: card.bigText.isEmpty ? card.headline : card.bigText,
            payload: '$briefingPayloadPrefix${kind.name}',
          );
        } catch (_) {}
      }
      state = state.copyWith(lastNotified: notify);

      final decision = speakDecision(SpeakGate(
        enabled: settings.speak,
        voiceReplies: ref.read(settingsControllerProvider).voiceReplies,
        quiet: quiet,
        busy: ref.read(voiceControllerProvider).status == VoiceStatus.listening ||
            ref.read(voiceControllerProvider).status == VoiceStatus.transcribing ||
            ref.read(ttsControllerProvider).status == TtsStatus.playing,
        canSpeak: _connected && ref.read(connectionControllerProvider).features.contains('voice'),
      ));
      state = state.copyWith(lastSpeech: decision);
      if (decision == SpeakReason.ok && card.spoken.isNotEmpty) {
        _speakingId = card.id;
        ref.read(briefingSpeakProvider)(card.id, card.spoken);
      }
      await rearm();
    } catch (e) {
      state = state.copyWith(error: 'Could not build the briefing: $e');
    } finally {
      _presenting = false;
      state = state.copyWith(working: false);
    }
  }

  void _stopSpeech(String id) {
    if (_speakingId != id) return;
    _speakingId = null;
    ref.read(ttsControllerProvider.notifier).clear();
  }

  Future<void> dismiss() async {
    final card = state.card;
    if (card == null) return;
    state = state.copyWith(clearCard: true);
    _stopSpeech(card.id);
    await _save();
    try {
      await _platform.cancel(noticeId(card.kind));
    } catch (_) {}
  }

  Future<void> snooze(int minutes) async {
    final card = state.card;
    if (card == null) return;
    final capped = minutes.clamp(1, briefingMaxSnoozeMinutes);
    final kind = card.kind;
    final at = _now + capped * 60000;
    state = state.copyWith(clearCard: true, snoozes: [for (final s in state.snoozes) if (s.kind != kind) s, Snooze(kind: kind, atMs: at)]);
    _stopSpeech(card.id);
    await _save();
    try {
      await _platform.cancel(noticeId(kind));
    } catch (_) {}
    await rearm();
    if (_started) await tick();
  }

  void clearError() => state = state.copyWith(clearError: true);
}

final briefingControllerProvider = NotifierProvider<BriefingController, BriefingState>(BriefingController.new);
