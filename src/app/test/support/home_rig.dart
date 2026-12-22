import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:jarvis/briefing/briefing_controller.dart';
import 'package:jarvis/briefing/briefing_speaker.dart';
import 'package:jarvis/briefing/zone.dart';
import 'package:jarvis/ui/home/home_screen.dart' show homeClockProvider;
import 'package:jarvis/core/app_config.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/models/models_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/subagents/subagent_controller.dart';

import 'harness.dart';
import 'scripted_connection.dart';
import 'briefing_fakes.dart';

final homeNow = DateTime(2026, 12, 22, 9, 0);

int at(Duration d) => homeNow.add(d).millisecondsSinceEpoch;

class FakeSpeaker implements BriefingSpeaker {
  FakeSpeaker({this.available = true, this.speaking = false});

  @override
  bool available;

  @override
  bool speaking;

  final spoken = <String>[];
  int stops = 0;

  @override
  Future<void> speak(String text) async => spoken.add(text);

  @override
  Future<void> stop() async => stops++;
}

class FakeSettings extends SettingsController {
  FakeSettings(this.initial);
  final AppConfig initial;

  @override
  AppConfig build() => initial;
}

class RecordingChat extends FakeChat {
  RecordingChat() : super(const ChatState());
  final opened = <String>[];
  int newChats = 0;

  @override
  Future<void> openSession(String id) async => opened.add(id);

  @override
  void newChat() => newChats++;
}

class FakeModels extends ModelsController {
  FakeModels(this.initial);
  final ModelsState initial;

  @override
  ModelsState build() => initial;

  @override
  Future<void> refresh({bool live = false}) async {}
}

class FakeSubagents extends SubagentController {
  FakeSubagents(this.running);
  final int running;

  @override
  SubagentState build() => SubagentState(
        runs: {
          for (var i = 0; i < running; i++) 'r$i': SubagentRun(runId: 'r$i', agent: 'researcher', status: SubagentStatus.running, mode: 'run', depth: 0),
        },
        order: [for (var i = 0; i < running; i++) 'r$i'],
      );
}

class HomeRig {
  HomeRig({
    ConnectionState? connection,
    this.agendaError,
    this.weatherError,
    this.running = 0,
    List<Map<String, dynamic>>? sessions,
    Set<String> features = const {'voice'},
    this.zone = const FixedZone(0),
  })  : platform = FakeBriefingPlatform(),
        chat = RecordingChat() {
    conn = ScriptedConnection(
      initial: connection ??
          ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true, features: features, autonomy: Autonomy.on, autonomyReported: true, admin: true, latencyMs: 38),
      handler: (f) {
        switch (f['type']) {
          case 'agenda_get':
            if (agendaError != null) throw agendaError!;
            return parseFrame({
              'type': 'agenda_response',
              'id': 'a',
              'requestId': f['id'],
              'tasks': [
                {'id': 't1', 'instructions': 'Send the weekly report', 'dueAt': at(const Duration(hours: 5)), 'recurringEveryMs': 604800000, 'status': 'pending', 'lastError': null},
                {'id': 't2', 'instructions': 'Renew the certificate', 'dueAt': at(const Duration(hours: -2)), 'recurringEveryMs': null, 'status': 'failed', 'lastError': 'The renewal endpoint timed out'},
              ],
              'events': [
                {'id': 'e1', 'title': 'Dentist', 'location': 'Main Street 4', 'startAt': at(const Duration(hours: 2)), 'endAt': at(const Duration(hours: 3))},
                {'id': 'e2', 'title': 'Team lunch', 'location': null, 'startAt': at(const Duration(hours: 27)), 'endAt': null},
              ],
            });
          case 'weather_get':
            if (weatherError != null) throw weatherError!;
            return parseFrame({
              'type': 'weather_response',
              'id': 'w',
              'requestId': f['id'],
              'location': 'Berlin, Germany',
              'tempC': 4.4,
              'feelsLikeC': 1.2,
              'humidityPercent': 81,
              'windKmph': 14,
              'description': 'Light rain',
            });
          case 'sessions_list':
            return parseFrame(sessionsReply(f['id'] as String, this.sessions));
        }
        throw StateError('unhandled ${f['type']}');
      },
    );
    this.sessions = sessions ??
        [
          sessionJson('jarvis-proactive', 'Jarvis', updatedAt: at(const Duration(minutes: -30)), preview: 'Backups finished'),
          sessionJson('s1', 'Trip to Lisbon', updatedAt: at(const Duration(minutes: -12)), preview: 'Flights are cheapest on Tuesday'),
          sessionJson('s2', 'Pasta recipes', updatedAt: at(const Duration(hours: -5)), preview: 'Carbonara needs guanciale'),
        ];
  }

  final FakeBriefingPlatform platform;
  final RecordingChat chat;
  final Object? agendaError;
  final Object? weatherError;
  final int running;
  final Zone zone;
  late final ScriptedConnection conn;
  late List<Map<String, dynamic>> sessions;

  List<Override> get overrides => [
        connectionControllerProvider.overrideWith(() => conn),
        settingsControllerProvider.overrideWith(() => FakeSettings(const AppConfig(host: 'jarvis.local:3000', apiKey: 'jvs_test'))),
        chatControllerProvider.overrideWith(() => chat),
        briefingPlatformProvider.overrideWithValue(platform),
        briefingClockProvider.overrideWithValue(() => homeNow.millisecondsSinceEpoch),
        briefingZoneProvider.overrideWithValue(zone),
        homeClockProvider.overrideWithValue(() => homeNow),
        briefingSpeakerProvider.overrideWithValue(FakeSpeaker()),
        modelsControllerProvider.overrideWith(
          () => FakeModels(const ModelsState(
            supported: true,
            loadedOnce: true,
            roles: RoleAssignments(fast: 'anthropic/claude-haiku', deep: 'anthropic/claude-sonnet'),
            models: [
              ModelInfo(ref: 'anthropic/claude-haiku', provider: 'anthropic', model: 'claude-haiku', displayName: 'Claude Haiku'),
              ModelInfo(ref: 'anthropic/claude-sonnet', provider: 'anthropic', model: 'claude-sonnet', displayName: 'Claude Sonnet'),
            ],
          )),
        ),
        subagentControllerProvider.overrideWith(() => FakeSubagents(running)),
      ];
}
