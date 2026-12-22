import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_content.dart';
import 'package:jarvis/briefing/briefing_settings.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'support/briefing_fakes.dart';


final now = utc(2026, 12, 22, 7, 0);

AgendaEvent event(String id, String title, int startAt, {String? location, int? endAt}) =>
    AgendaEvent(id: id, title: title, startAt: startAt, location: location, endAt: endAt);

AgendaTask task(String id, String text, int dueAt, {String status = 'pending', String? error}) =>
    AgendaTask(id: id, instructions: text, dueAt: dueAt, status: status, lastError: error);

ProactiveEntry entry(String id, String title, String content, {String status = 'ok', int? firedAt}) =>
    ProactiveEntry(id: id, title: title, firedAt: firedAt ?? now - 3600000, status: status, content: content);

BriefingCard build(
  BriefingKind kind, {
  List<AgendaEvent> events = const [],
  List<AgendaTask> tasks = const [],
  List<ProactiveEntry> unread = const [],
  List<ProactiveEntry> recent = const [],
  BriefingWeather? weather,
  int? at,
}) =>
    assembleBriefing(kind: kind, now: at ?? now, zone: berlin2026, events: events, tasks: tasks, unread: unread, recent: recent, weather: weather);

void main() {
  const weather = BriefingWeather(location: 'Berlin, Germany', tempC: 4.4, feelsLikeC: 1.2, description: 'Light rain');

  test('a morning briefing gathers agenda, tasks, results and weather', () {
    final card = build(
      BriefingKind.morning,
      events: [
        event('e2', 'Team lunch', utc(2026, 12, 22, 11, 30), location: 'Canteen'),
        event('e1', 'Dentist', utc(2026, 12, 22, 8, 0)),
        event('past', 'Early run', utc(2026, 12, 22, 5, 0), endAt: utc(2026, 12, 22, 6, 0)),
        event('tomorrow', 'Flight', utc(2026, 12, 23, 9, 0)),
      ],
      tasks: [
        task('t1', 'Send the weekly report', utc(2026, 12, 22, 9, 0)),
        task('t2', 'Renew the certificate', utc(2026, 12, 21, 9, 0), status: 'failed', error: 'Endpoint timed out'),
        task('t3', 'Next week thing', utc(2026, 12, 30, 9, 0)),
      ],
      unread: [entry('p1', 'Backup report', 'All 12 volumes backed up.')],
      weather: weather,
    );
    expect(card.title, 'Good morning');
    expect(card.headline, '2 events, 2 tasks, 1 new result');
    expect([for (final s in card.sections) s.id], ['agenda', 'weather', 'tasks', 'results']);
    final agenda = card.sections[0].items;
    expect([for (final i in agenda) i.text], ['09:00 · Dentist', '12:30 · Team lunch']);
    expect(agenda[1].detail, 'Canteen');
    expect(card.sections[1].title, 'Weather in Berlin, Germany');
    expect(card.sections[1].items.single.text, 'Light rain, 4°C, feels like 1°');
    final tasks = card.sections[2].items;
    expect(tasks[0].text, 'Renew the certificate');
    expect(tasks[0].detail, 'Endpoint timed out');
    expect(tasks[0].warning, true);
    expect(tasks[1].detail, 'Due 10:00');
    expect(card.sections[3].items.single.detail, 'All 12 volumes backed up.');
    expect(card.id, 'briefing-morning-$now');
  });

  test('an empty day says so', () {
    final card = build(BriefingKind.morning);
    expect(card.sections, isEmpty);
    expect(card.headline, 'Nothing on your plate today.');
    expect(card.spoken, 'Good morning. You have no events left today.');
  });

  test('today and tomorrow boundaries follow local midnight, not UTC', () {
    final lateNow = utc(2026, 12, 22, 22, 30);
    final card = build(
      BriefingKind.morning,
      at: lateNow,
      events: [event('a', 'Late show', utc(2026, 12, 22, 22, 45)), event('b', 'After midnight', utc(2026, 12, 22, 23, 30))],
    );
    expect([for (final i in card.sections.first.items) i.text], ['23:45 · Late show']);
  });

  test('the evening wrap-up lists what is still open, done and tomorrow', () {
    final eveningNow = utc(2026, 12, 22, 17, 30);
    final card = build(
      BriefingKind.evening,
      at: eveningNow,
      events: [event('x', 'Gym', utc(2026, 12, 22, 16, 0)), event('t', 'Standup', utc(2026, 12, 23, 8, 30))],
      tasks: [task('t1', 'File the expenses', utc(2026, 12, 22, 20, 0))],
      unread: [entry('u', 'Digest', 'Three items')],
      recent: [
        entry('d1', 'Backups', 'ok', firedAt: utc(2026, 12, 22, 6, 0)),
        entry('d0', 'Yesterday job', 'ok', firedAt: utc(2026, 12, 21, 6, 0)),
        entry('f1', 'Cert renewal', 'It failed', status: 'failed', firedAt: utc(2026, 12, 22, 12, 0)),
      ],
      weather: weather,
    );
    expect(card.title, 'Evening wrap-up');
    expect([for (final s in card.sections) s.id], ['tasks', 'results', 'highlights', 'today', 'tomorrow']);
    expect(card.sections[0].title, 'Still open today');
    expect([for (final i in card.sections[3].items) i.text], ['Backups']);
    expect(card.sections[4].items.single.text, '09:30 · Standup');
    expect(card.headline, '1 task still open, 1 new result, 1 event tomorrow');
    expect(card.spoken, contains('Tomorrow starts with Standup at 09:30.'));
    expect(card.spoken, isNot(contains('Light rain')));
  });

  test('a failure that was already unread is not repeated under worth a look', () {
    final fail = entry('f', 'Sync', 'broke', status: 'failed');
    final card = build(BriefingKind.morning, unread: [fail], recent: [fail]);
    expect([for (final s in card.sections) s.id], ['results']);
    expect(card.sections.single.items.single.warning, true);
  });

  test('long text is trimmed and lists are capped', () {
    final card = build(
      BriefingKind.morning,
      tasks: [for (var i = 0; i < 9; i++) task('t$i', 'Task $i ${'very ' * 60}', utc(2026, 12, 22, 9, i))],
      unread: [for (var i = 0; i < 7; i++) entry('p$i', 'R$i', 'x' * 400)],
    );
    final tasks = card.sections.firstWhere((s) => s.id == 'tasks').items;
    expect(tasks.length, 5);
    expect(tasks.first.text.length, lessThanOrEqualTo(110));
    expect(tasks.first.text, endsWith('…'));
    final results = card.sections.firstWhere((s) => s.id == 'results');
    expect(results.items.length, 4);
    expect(results.items.first.detail!.length, lessThanOrEqualTo(140));
    expect(card.headline, '9 tasks, 7 new results');
  });

  test('the spoken text covers the essentials once', () {
    final card = build(
      BriefingKind.morning,
      events: [event('e', 'Dentist', utc(2026, 12, 22, 8, 0))],
      tasks: [task('t', 'Send the weekly report', utc(2026, 12, 22, 9, 0))],
      unread: [entry('p', 'Backup', 'All good')],
      weather: weather,
    );
    expect(card.spoken, 'Good morning. You have 1 event today. First up, Dentist at 09:00. 1 task need attention. Send the weekly report. One new message from me: All good. Outside it is Light rain, 4°C, feels like 1°.');
  });

  test('manual briefings pick their title from the hour', () {
    expect(build(BriefingKind.manual, at: utc(2026, 12, 22, 8, 0)).title, 'Good morning');
    expect(build(BriefingKind.manual, at: utc(2026, 12, 22, 12, 0)).title, 'Your briefing');
    expect(build(BriefingKind.manual, at: utc(2026, 12, 22, 19, 0)).title, 'Evening briefing');
  });

  test('a card survives storage and reads as the same briefing', () {
    final card = build(BriefingKind.morning, events: [event('e', 'Dentist', utc(2026, 12, 22, 8, 0), location: 'Main St')], weather: weather);
    final back = BriefingCard.decode(card.encode())!;
    expect(back.id, card.id);
    expect(back.kind, BriefingKind.morning);
    expect(back.sections.first.items.first.detail, 'Main St');
    expect(back.spoken, card.spoken);
    expect(BriefingCard.decode('{}'), isNull);
    expect(BriefingCard.decode('oops'), isNull);
    expect(card.bigText, contains('• 09:00 · Dentist (Main St)'));
  });

  group('spoken gating', () {
    SpeakReason decide({bool enabled = true, bool voice = true, bool quiet = false, bool busy = false, bool can = true}) =>
        speakDecision(SpeakGate(enabled: enabled, voiceReplies: voice, quiet: quiet, busy: busy, canSpeak: can));

    test('speaks only when everything allows it', () {
      expect(decide(), SpeakReason.ok);
    });

    test('off by default and silenced by each blocker in turn', () {
      expect(decide(enabled: false), SpeakReason.disabled);
      expect(decide(voice: false), SpeakReason.voiceOff);
      expect(decide(quiet: true), SpeakReason.quiet);
      expect(decide(busy: true), SpeakReason.busy);
      expect(decide(can: false), SpeakReason.unavailable);
    });

    test('quiet hours win over a willing speaker', () {
      expect(decide(quiet: true, busy: false, can: true), SpeakReason.quiet);
      expect(decide(enabled: false, quiet: true), SpeakReason.disabled);
    });
  });
}
