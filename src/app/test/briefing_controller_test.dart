import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_content.dart';
import 'package:jarvis/briefing/briefing_controller.dart';
import 'package:jarvis/briefing/briefing_platform.dart';
import 'package:jarvis/briefing/briefing_schedule.dart';
import 'package:jarvis/briefing/briefing_speaker.dart';
import 'package:jarvis/briefing/briefing_settings.dart';
import 'package:jarvis/chat/proactive_controller.dart';
import 'package:jarvis/core/app_config.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/voice/tts_controller.dart';
import 'package:jarvis/services/voice/voice_controller.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/scripted_connection.dart';
import 'support/briefing_fakes.dart';
import 'support/home_rig.dart' show FakeSpeaker;

const utcZone = FixedZone(0);

class PlayingTts extends TtsController {
  @override
  TtsState build() => const TtsState(status: TtsStatus.playing);
}

class ListeningVoice extends VoiceController {
  @override
  VoiceState build() => const VoiceState(status: VoiceStatus.listening);
}

class Rig {
  Rig({
    BriefingPlatform? platform,
    ConnectionState? connection,
    Object? weatherError,
    Set<String> features = const {},
    bool speakerAvailable = true,
    bool speakerBusy = false,
    bool voiceReplies = true,
    bool ttsPlaying = false,
    bool listening = false,
  })  : platform = (platform as FakeBriefingPlatform?) ?? FakeBriefingPlatform(),
        speaker = FakeSpeaker(available: speakerAvailable, speaking: speakerBusy),
        clock = utc(2026, 12, 22, 7, 0) {
    conn = ScriptedConnection(
      initial: connection ?? ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true, features: features, admin: true),
      handler: (f) {
        switch (f['type']) {
          case 'agenda_get':
            agendaCalls++;
            return parseFrame({
              'type': 'agenda_response',
              'id': 'a',
              'requestId': f['id'],
              'tasks': [
                {'id': 't1', 'instructions': 'Send the weekly report', 'dueAt': clock + 3600000, 'recurringEveryMs': null, 'status': 'pending', 'lastError': null},
              ],
              'events': [
                {'id': 'e1', 'title': 'Dentist', 'location': 'Main St', 'startAt': clock + 7200000, 'endAt': null},
              ],
            });
          case 'weather_get':
            weatherLocations.add(f['location'] as String?);
            if (weatherError != null) throw weatherError;
            return parseFrame({
              'type': 'weather_response',
              'id': 'w',
              'requestId': f['id'],
              'location': 'Berlin, Germany',
              'tempC': 4,
              'feelsLikeC': 1,
              'humidityPercent': 80,
              'windKmph': 12,
              'description': 'Light rain',
            });
        }
        throw StateError('unhandled ${f['type']}');
      },
    );
    container = ProviderContainer(overrides: [
      connectionControllerProvider.overrideWith(() => conn),
      briefingPlatformProvider.overrideWithValue(this.platform),
      briefingClockProvider.overrideWithValue(() => clock),
      briefingZoneProvider.overrideWithValue(utcZone),
      briefingSpeakerProvider.overrideWithValue(speaker),
      if (ttsPlaying) ttsControllerProvider.overrideWith(PlayingTts.new),
      if (listening) voiceControllerProvider.overrideWith(ListeningVoice.new),
    ]);
    addTearDown(container.dispose);
    if (!voiceReplies) container.read(settingsControllerProvider.notifier).state = const AppConfig(voiceReplies: false);
  }

  final FakeBriefingPlatform platform;
  late final ScriptedConnection conn;
  late final ProviderContainer container;
  int clock;
  int agendaCalls = 0;
  final weatherLocations = <String?>[];
  final FakeSpeaker speaker;
  List<String> get spoken => speaker.spoken;

  Iterable<Map<String, dynamic>> get serverSpeech => [for (final f in conn.sent) if (f['type'] == 'speak') f];

  BriefingController get controller => container.read(briefingControllerProvider.notifier);
  BriefingState get state => container.read(briefingControllerProvider);
}

Future<void> flush() => Future<void>.delayed(const Duration(milliseconds: 10));

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('permissions', () {
    test('nothing is requested until the user turns a briefing on', () async {
      final rig = Rig();
      await rig.controller.start();
      await rig.controller.update(const BriefingSettings(notify: false));
      expect(rig.platform.requests, isEmpty);
    });

    test('turning a briefing on asks once, for notifications and exact alarms', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true);
      expect(rig.platform.requests, [(notifications: true, exact: true)]);
      expect(rig.state.settings.morning.enabled, true);
      expect(rig.state.permissions, BriefingPermissions.granted);
    });

    test('changing the time or turning one off does not ask again', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true);
      await rig.controller.setSlot(BriefingKind.morning, time: '07:30');
      await rig.controller.setSlot(BriefingKind.morning, enabled: false);
      await rig.controller.setSlot(BriefingKind.evening, enabled: true);
      expect(rig.platform.requests.length, 2);
    });

    test('denied notifications keep the briefing on Home and explain it', () async {
      final platform = FakeBriefingPlatform(permissions: const BriefingPermissions(notifications: false, exactAlarms: false));
      final rig = Rig(platform: platform);
      await rig.controller.start();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true, time: '07:00');
      expect(rig.state.notificationsBlocked, true);
      expect(rig.state.error, contains('Notifications are blocked'));
      await rig.controller.tick();
      expect(rig.state.card, isNotNull);
      expect(platform.shown, isEmpty);
    });

    test('exact alarms denied still schedules, as inexact alarms', () async {
      final platform = FakeBriefingPlatform(permissions: const BriefingPermissions(notifications: true, exactAlarms: false));
      final rig = Rig(platform: platform);
      await rig.controller.load();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true);
      expect(rig.state.exactBlocked, true);
      expect(platform.alarms, isNotEmpty);
      expect(platform.lastExact, false);
    });

    test('granting later switches the alarms to exact on the next look', () async {
      final platform = FakeBriefingPlatform(permissions: const BriefingPermissions(notifications: true, exactAlarms: false));
      final rig = Rig(platform: platform);
      await rig.controller.load();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true);
      platform.permissions = BriefingPermissions.granted;
      await rig.controller.refreshPermissions();
      expect(platform.lastExact, true);
      expect(rig.state.exactBlocked, false);
    });
  });

  group('delivery', () {
    Future<Rig> ready({BriefingSettings? settings, Rig? rig}) async {
      final r = rig ?? Rig();
      await r.controller.load();
      await r.controller.update(settings ?? const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      return r;
    }

    test('shows a notification and the Home card at the set time', () async {
      final rig = await ready();
      await rig.controller.start();
      expect(rig.state.card, isNull);
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      final card = rig.state.card!;
      expect(card.kind, BriefingKind.morning);
      expect(card.headline, '1 event, 1 task');
      expect(card.sections.map((s) => s.id), contains('weather'));
      final note = rig.platform.shown.single;
      expect(note['id'], 4001);
      expect(note['title'], 'Good morning');
      expect(note['body'], card.headline);
      expect(note['bigText'], contains('Dentist'));
      expect(note['payload'], 'briefing:morning');
    });

    test('goes out once a day', () async {
      final rig = await ready();
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      await rig.controller.dismiss();
      rig.clock = utc(2026, 12, 22, 8, 20);
      await rig.controller.tick();
      await rig.controller.tick();
      expect(rig.platform.shown.length, 1);
      expect(rig.state.card, isNull);
      rig.clock = utc(2026, 12, 23, 8, 0);
      await rig.controller.tick();
      expect(rig.platform.shown.length, 2);
    });

    test('opening the app within 90 minutes catches up, later does not', () async {
      final early = await ready();
      early.clock = utc(2026, 12, 22, 9, 25);
      await early.controller.start();
      expect(early.state.card, isNotNull);

      SharedPreferences.setMockInitialValues({});
      final late = await ready();
      late.clock = utc(2026, 12, 22, 9, 40);
      await late.controller.start();
      expect(late.state.card, isNull);
      expect(late.platform.shown, isEmpty);
    });

    test('waits for the connection instead of marking the day as done', () async {
      final rig = await ready(rig: Rig(connection: const ConnectionState(status: ConnectionStatus.retrying, hasConnectedOnce: true)));
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 5);
      await rig.controller.tick();
      expect(rig.state.card, isNull);
      expect(rig.state.fired.morning, isNull);
      rig.conn.emit(const ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true));
      await flush();
      await flush();
      expect(rig.state.card, isNotNull);
      expect(rig.state.fired.morning, '2026-12-22');
    });

    test('quiet hours hold the briefing back, then it arrives when they end', () async {
      final rig = await ready(settings: const BriefingSettings(morning: BriefingSlot(enabled: true, time: '06:30'), quiet: QuietHours(enabled: true, start: '22:00', end: '07:00')));
      rig.clock = utc(2026, 12, 22, 6, 45);
      await rig.controller.start();
      expect(rig.state.card, isNull);
      rig.clock = utc(2026, 12, 22, 7, 0);
      await rig.controller.tick();
      expect(rig.state.card, isNotNull);
      expect(rig.platform.shown.length, 1);
    });

    test('notifications can be switched off while the card still appears', () async {
      final rig = await ready(settings: const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), notify: false, quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      expect(rig.state.card, isNotNull);
      expect(rig.platform.shown, isEmpty);
      expect(rig.state.lastNotified, false);
    });

    test('unread results and recent failures from Jarvis go into the briefing', () async {
      final rig = await ready();
      rig.container.read(proactiveControllerProvider.notifier).receive([
        ProactiveEntry(id: 'p1', title: 'Backup', firedAt: utc(2026, 12, 22, 3, 0), status: 'ok', content: 'All good'),
        ProactiveEntry(id: 'p2', title: 'Sync', firedAt: utc(2026, 12, 22, 4, 0), status: 'failed', content: 'Broke'),
      ]);
      rig.container.read(proactiveControllerProvider.notifier).reportSeen();
      rig.container.read(proactiveControllerProvider.notifier).receive([
        ProactiveEntry(id: 'p3', title: 'Digest', firedAt: utc(2026, 12, 22, 6, 0), status: 'ok', content: 'Three items'),
      ]);
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      final ids = rig.state.card!.sections.map((s) => s.id).toList();
      expect(ids, containsAll(['results', 'highlights']));
      expect(rig.state.card!.sections.firstWhere((s) => s.id == 'results').items.single.text, 'Digest');
    });

    test('the weather location from settings is used, and a failing lookup does not block the briefing', () async {
      final rig = await ready(rig: Rig(weatherError: const ServerRequestError('HANDLER_ERROR', 'Weather is not available right now.')));
      await rig.controller.update(rig.state.settings.copyWith(weatherLocation: 'Lisbon'));
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      expect(rig.weatherLocations, ['Lisbon']);
      expect(rig.state.card!.sections.map((s) => s.id), isNot(contains('weather')));
    });

    test('an evening briefing skips the weather lookup', () async {
      final rig = await ready(settings: const BriefingSettings(evening: BriefingSlot(enabled: true, time: '18:30'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 18, 30);
      await rig.controller.tick();
      expect(rig.weatherLocations, isEmpty);
      expect(rig.platform.shown.single['id'], 4002);
    });
  });

  group('brief me now', () {
    test('builds a card without a notification and leaves the daily slot alone', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.update(const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      await rig.controller.briefNow();
      expect(rig.state.card, isNotNull);
      expect(rig.state.card!.kind, BriefingKind.manual);
      expect(rig.platform.shown, isEmpty);
      expect(rig.state.fired.morning, isNull);
    });

    test('needs a connection', () async {
      final rig = Rig(connection: const ConnectionState(status: ConnectionStatus.disconnected));
      await rig.controller.load();
      await rig.controller.briefNow();
      expect(rig.state.card, isNull);
      expect(rig.state.error, contains('Connect'));
    });
  });

  group('snooze and dismiss', () {
    Future<Rig> withCard() async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.update(const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      expect(rig.state.card, isNotNull);
      return rig;
    }

    test('snoozing hides the card, clears the notification and brings it back on time', () async {
      final rig = await withCard();
      await rig.controller.snooze(15);
      expect(rig.state.card, isNull);
      expect(rig.platform.cancelled, contains(4001));
      expect(rig.state.snoozes.single.atMs, utc(2026, 12, 22, 8, 15));
      expect(rig.platform.alarms.any((a) => a.id == briefingSnoozeAlarmId), true);
      rig.clock = utc(2026, 12, 22, 8, 14);
      await rig.controller.tick();
      expect(rig.state.card, isNull);
      rig.clock = utc(2026, 12, 22, 8, 15);
      await rig.controller.tick();
      expect(rig.state.card, isNotNull);
      expect(rig.state.snoozes, isEmpty);
      expect(rig.platform.shown.length, 2);
    });

    test('an hour snooze waits an hour', () async {
      final rig = await withCard();
      await rig.controller.snooze(60);
      expect(rig.state.snoozes.single.atMs, utc(2026, 12, 22, 9, 0));
      rig.clock = utc(2026, 12, 22, 8, 59);
      await rig.controller.tick();
      expect(rig.state.card, isNull);
    });

    test('dismissing removes the card and the notification for good', () async {
      final rig = await withCard();
      await rig.controller.dismiss();
      expect(rig.state.card, isNull);
      expect(rig.platform.cancelled, contains(4001));
      expect(rig.state.snoozes, isEmpty);
      rig.clock = utc(2026, 12, 22, 8, 30);
      await rig.controller.tick();
      expect(rig.state.card, isNull);
    });

    test('a snooze survives the app being restarted', () async {
      final rig = await withCard();
      await rig.controller.snooze(15);
      final again = Rig();
      again.clock = utc(2026, 12, 22, 8, 16);
      await again.controller.start();
      expect(again.state.card, isNotNull);
    });
  });

  group('spoken briefing', () {
    Future<Rig> run({required bool speak, Rig? rig, bool quiet = false, String time = '08:00'}) async {
      final r = rig ?? Rig();
      await r.controller.load();
      await r.controller.update(BriefingSettings(
        morning: BriefingSlot(enabled: true, time: time),
        speak: speak,
        quiet: QuietHours(enabled: quiet, start: '22:00', end: '07:00'),
      ));
      await r.controller.start();
      r.clock = utc(2026, 12, 22, 8, 0);
      await r.controller.tick();
      return r;
    }

    test('is off by default', () async {
      final rig = await run(speak: false);
      expect(rig.spoken, isEmpty);
      expect(rig.state.lastSpeech, SpeakReason.disabled);
    });

    test('reads the briefing once when switched on', () async {
      final rig = await run(speak: true);
      expect(rig.spoken.length, 1);
      expect(rig.spoken.single, rig.state.card!.spoken);
      expect(rig.serverSpeech, isEmpty);
      expect(rig.conn.requests.where((r) => r['type'] == 'speak'), isEmpty);
      expect(rig.state.lastSpeech, SpeakReason.ok);
    });

    test('stays quiet while Voice replies is off or the phone has no voice', () async {
      final off = await run(speak: true, rig: Rig(voiceReplies: false));
      expect(off.spoken, isEmpty);
      expect(off.state.lastSpeech, SpeakReason.voiceOff);
      SharedPreferences.setMockInitialValues({});
      final none = await run(speak: true, rig: Rig(speakerAvailable: false));
      expect(none.state.error, isNull);
      expect(none.spoken, isEmpty);
      expect(none.state.lastSpeech, SpeakReason.unavailable);
    });

    test('is skipped in quiet hours', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.update(const BriefingSettings(
        morning: BriefingSlot(enabled: true, time: '08:00'),
        speak: true,
        quiet: QuietHours(enabled: true, start: '07:30', end: '09:00'),
      ));
      await rig.controller.briefNow();
      expect(rig.state.lastSpeech, SpeakReason.ok);
      rig.clock = utc(2026, 12, 22, 8, 0);
      rig.spoken.clear();
      await rig.controller.dismiss();
      await rig.controller.briefNow();
      expect(rig.spoken, isEmpty);
      expect(rig.state.lastSpeech, SpeakReason.quiet);
    });

    test('works without any server voice and never asks the server to speak', () async {
      final rig = await run(speak: true, rig: Rig(features: const {}));
      expect(rig.spoken.length, 1);
      expect(rig.serverSpeech, isEmpty);
      await rig.controller.dismiss();
      expect(rig.speaker.stops, 1);
      expect(rig.serverSpeech, isEmpty);
    });

    test('does not talk over Jarvis that is already speaking or listening', () async {
      for (final rig in [Rig(ttsPlaying: true), Rig(listening: true), Rig(speakerBusy: true)]) {
        await rig.controller.load();
        await rig.controller.update(const BriefingSettings(speak: true, quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
        await rig.controller.briefNow();
        expect(rig.spoken, isEmpty);
        expect(rig.state.lastSpeech, SpeakReason.busy);
        SharedPreferences.setMockInitialValues({});
      }
    });
  });

  group('persistence and taps', () {
    test('the card is still there after a restart, until dismissed', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.briefNow();
      final id = rig.state.card!.id;
      final again = Rig();
      await again.controller.load();
      expect(again.state.card!.id, id);
      await again.controller.dismiss();
      final third = Rig();
      await third.controller.load();
      expect(third.state.card, isNull);
    });

    test('a card from more than a day ago is dropped', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.briefNow();
      final old = Rig();
      old.clock = utc(2026, 12, 24, 7, 0);
      await old.controller.load();
      expect(old.state.card, isNull);
    });

    test('tapping the notification opens Home and builds a missed briefing', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.update(const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      rig.clock = utc(2026, 12, 22, 12, 0);
      final before = rig.state.focusToken;
      await rig.controller.handleTap(BriefingKind.morning);
      expect(rig.state.focusToken, before + 1);
      expect(rig.state.card, isNotNull);
      expect(rig.state.fired.morning, '2026-12-22');
    });

    test('tapping twice does not build a second briefing', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.handleTap(BriefingKind.morning);
      final first = rig.state.card!.id;
      rig.clock += 1000;
      await rig.controller.handleTap(BriefingKind.morning);
      expect(rig.state.card!.id, first);
      expect(rig.agendaCalls, 1);
    });

    test('the app launched from a notification picks the tap up', () async {
      final platform = FakeBriefingPlatform()..launch = 'briefing:evening';
      final rig = Rig(platform: platform);
      await rig.controller.start();
      await flush();
      await flush();
      expect(rig.state.card?.kind, BriefingKind.evening);
    });

    test('taps from the system while running are routed too', () async {
      final rig = Rig();
      await rig.controller.start();
      rig.platform.tapController.add('briefing:morning');
      await flush();
      await flush();
      expect(rig.state.card?.kind, BriefingKind.morning);
      rig.platform.tapController.add('something-else');
      await flush();
    });
  });

  group('backup alarms', () {
    test('are planned for the coming week and refreshed after a delivery', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.update(const BriefingSettings(morning: BriefingSlot(enabled: true, time: '08:00'), quiet: QuietHours(enabled: false, start: '22:00', end: '07:00')));
      expect(rig.platform.alarms.length, 7);
      expect(rig.platform.alarms.first.atMs, utc(2026, 12, 22, 8, 1));
      expect(rig.platform.alarms.first.payload, 'briefing:morning');
      await rig.controller.start();
      rig.clock = utc(2026, 12, 22, 8, 0);
      await rig.controller.tick();
      expect(rig.platform.alarms.length, 6);
      expect(rig.platform.alarms.first.atMs, utc(2026, 12, 23, 8, 1));
    });

    test('turning everything off clears them', () async {
      final rig = Rig();
      await rig.controller.load();
      await rig.controller.setSlot(BriefingKind.morning, enabled: true);
      expect(rig.platform.alarms, isNotEmpty);
      await rig.controller.setSlot(BriefingKind.morning, enabled: false);
      expect(rig.platform.alarms, isEmpty);
    });
  });
}
