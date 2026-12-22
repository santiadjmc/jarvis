import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_schedule.dart';
import 'package:jarvis/briefing/briefing_settings.dart';
import 'package:jarvis/briefing/zone.dart';
import 'support/briefing_fakes.dart';


const utcZone = FixedZone(0);

BriefingSettings morning(String time, {bool quiet = false, String quietStart = '22:00', String quietEnd = '07:00'}) => BriefingSettings(
      morning: BriefingSlot(enabled: true, time: time),
      quiet: QuietHours(enabled: quiet, start: quietStart, end: quietEnd),
    );

BriefingStep step(BriefingSettings s, int now, {LastFired fired = const LastFired(), List<Snooze> snoozes = const [], Zone zone = utcZone}) =>
    nextStep(settings: s, fired: fired, snoozes: snoozes, nowMs: now, zone: zone);

String describe(BriefingStep s) => switch (s) {
      FireStep() => 'fire:${s.kind.name}:${s.reason}',
      WaitStep() => 'wait:${s.duration.inMinutes}',
    };

void main() {
  group('settings', () {
    test('times parse strictly and bad ones fall back to the defaults', () {
      expect(parseHm('07:05'), 425);
      expect(parseHm('23:59'), 1439);
      for (final bad in ['7:05', '24:00', '12:60', 'noon', '', '12-30']) {
        expect(parseHm(bad), isNull, reason: bad);
      }
      final s = BriefingSettings.fromJson({
        'morning': {'enabled': true, 'time': 'soon'},
        'evening': {'enabled': true, 'time': ' 19:45 '},
        'quiet': {'enabled': true, 'start': '25:00', 'end': '06:30'},
      });
      expect(s.morning.time, '08:00');
      expect(s.evening.time, '19:45');
      expect(s.quiet.start, '22:00');
      expect(s.quiet.end, '06:30');
    });

    test('defaults are off, quiet overnight, not spoken', () {
      const s = BriefingSettings();
      expect(s.anyEnabled, false);
      expect(s.speak, false);
      expect(s.notify, true);
      expect(s.quiet.enabled, true);
      expect((s.quiet.start, s.quiet.end), ('22:00', '07:00'));
      expect(BriefingSettings.decode('not json'), const BriefingSettings());
      expect(BriefingSettings.decode(s.copyWith(speak: true).encode()).speak, true);
    });
  });

  group('quiet hours', () {
    test('overnight and daytime windows', () {
      expect(inQuiet(1320, 420, 1380), true);
      expect(inQuiet(1320, 420, 60), true);
      expect(inQuiet(1320, 420, 420), false);
      expect(inQuiet(1320, 420, 720), false);
      expect(inQuiet(780, 840, 800), true);
      expect(inQuiet(600, 600, 600), false);
    });

    test('a briefing inside quiet hours waits for them to end', () {
      final s = morning('06:30', quiet: true);
      expect(describe(step(s, utc(2026, 12, 22, 6, 45))), 'wait:5');
      expect(describe(step(s, utc(2026, 12, 22, 6, 59, ))), 'wait:1');
      expect(describe(step(s, utc(2026, 12, 22, 7, 0))), 'fire:morning:scheduled');
    });

    test('a briefing that would land after midnight in quiet hours is skipped', () {
      final s = BriefingSettings(evening: const BriefingSlot(enabled: true, time: '23:00'), quiet: const QuietHours(enabled: true, start: '22:00', end: '07:00'));
      expect(describe(step(s, utc(2026, 12, 22, 23, 5))), 'wait:5');
    });

    test('quiet hours off means exactly on time', () {
      final s = morning('06:30');
      expect(describe(step(s, utc(2026, 12, 22, 6, 30))), 'fire:morning:scheduled');
    });

    test('deferral follows the device zone', () {
      final s = morning('06:30', quiet: true);
      expect(describe(step(s, utc(2026, 12, 22, 5, 59), zone: berlin2026)), 'wait:1');
      expect(describe(step(s, utc(2026, 12, 22, 6, 0), zone: berlin2026)), 'fire:morning:scheduled');
    });
  });

  group('once per day and catch-up', () {
    test('fires once, then not again that day', () {
      final s = morning('08:00');
      final now = utc(2026, 12, 22, 8, 1);
      final first = step(s, now) as FireStep;
      expect(first.markDate, '2026-12-22');
      final fired = const LastFired().mark(BriefingKind.morning, first.markDate!);
      expect(describe(step(s, now, fired: fired)), 'wait:5');
      expect(describe(step(s, utc(2026, 12, 23, 8, 0), fired: fired)), 'fire:morning:scheduled');
    });

    test('a missed briefing is delivered up to 90 minutes late', () {
      final s = morning('08:00');
      expect(describe(step(s, utc(2026, 12, 22, 9, 30))), 'fire:morning:scheduled');
      expect(describe(step(s, utc(2026, 12, 22, 9, 31))), 'wait:5');
    });

    test('catch-up after quiet hours counts from when quiet hours ended', () {
      final s = morning('06:30', quiet: true);
      expect(describe(step(s, utc(2026, 12, 22, 8, 29))), 'fire:morning:scheduled');
      expect(describe(step(s, utc(2026, 12, 22, 8, 31))), 'wait:5');
    });

    test('waits are capped at five minutes', () {
      final s = morning('18:00');
      expect(describe(step(s, utc(2026, 12, 22, 7, 0))), 'wait:5');
      expect(describe(step(s, utc(2026, 12, 22, 17, 58))), 'wait:2');
    });

    test('disabled slots never fire', () {
      expect(describe(step(const BriefingSettings(), utc(2026, 12, 22, 8, 0))), 'wait:5');
    });

    test('morning and evening are tracked separately', () {
      const s = BriefingSettings(
        morning: BriefingSlot(enabled: true, time: '08:00'),
        evening: BriefingSlot(enabled: true, time: '18:30'),
        quiet: QuietHours(enabled: false, start: '22:00', end: '07:00'),
      );
      final fired = const LastFired().mark(BriefingKind.morning, '2026-12-22');
      expect(describe(step(s, utc(2026, 12, 22, 18, 30), fired: fired)), 'fire:evening:scheduled');
      expect(describe(step(s, utc(2026, 12, 22, 8, 10), fired: fired)), 'wait:5');
    });
  });

  group('snooze', () {
    test('fires when it comes due, not before', () {
      final s = morning('08:00');
      final fired = const LastFired().mark(BriefingKind.morning, '2026-12-22');
      final snooze = [Snooze(kind: BriefingKind.morning, atMs: utc(2026, 12, 22, 12, 15))];
      expect(describe(step(s, utc(2026, 12, 22, 12, 10), fired: fired, snoozes: snooze)), 'wait:5');
      final due = step(s, utc(2026, 12, 22, 12, 15), fired: fired, snoozes: snooze) as FireStep;
      expect(due.reason, 'snooze');
      expect(due.snoozeAtMs, utc(2026, 12, 22, 12, 15));
    });

    test('a snooze that lands in quiet hours waits until they end', () {
      final s = morning('08:00', quiet: true);
      final fired = const LastFired().mark(BriefingKind.morning, '2026-12-22');
      final snooze = [Snooze(kind: BriefingKind.morning, atMs: utc(2026, 12, 22, 22, 30))];
      expect(describe(step(s, utc(2026, 12, 22, 22, 31), fired: fired, snoozes: snooze)), 'wait:5');
      expect(describe(step(s, utc(2026, 12, 23, 7, 0), fired: fired.mark(BriefingKind.morning, '2026-12-23'), snoozes: snooze)), 'fire:morning:snooze');
    });

    test('snoozes round trip through storage', () {
      final list = [Snooze(kind: BriefingKind.evening, atMs: 5)];
      final back = Snooze.decode(Snooze.encodeAll(list));
      expect(back.single.kind, BriefingKind.evening);
      expect(back.single.atMs, 5);
      expect(Snooze.decode('garbage'), isEmpty);
    });
  });

  group('time zones and DST', () {
    test('a fixed local time is a different instant in summer and winter', () {
      expect(instantOf(berlin2026, 2026, 1, 15, 8 * 60), utc(2026, 1, 15, 7));
      expect(instantOf(berlin2026, 2026, 7, 15, 8 * 60), utc(2026, 7, 15, 6));
      expect(instantOf(newYork2026, 2026, 7, 15, 8 * 60), utc(2026, 7, 15, 12));
      expect(instantOf(newYork2026, 2026, 12, 15, 8 * 60), utc(2026, 12, 15, 13));
    });

    test('a time skipped by spring forward lands just after the gap', () {
      expect(instantOf(berlin2026, 2026, 3, 29, 2 * 60 + 30), utc(2026, 3, 29, 1, 0));
      expect(instantOf(newYork2026, 2026, 3, 8, 2 * 60 + 30), utc(2026, 3, 8, 7, 0));
    });

    test('a time repeated by fall back uses the first occurrence', () {
      expect(instantOf(berlin2026, 2026, 10, 25, 2 * 60 + 30), utc(2026, 10, 25, 0, 30));
      expect(instantOf(newYork2026, 2026, 11, 1, 1 * 60 + 30), utc(2026, 11, 1, 5, 30));
    });

    test('days are 23 and 25 hours long on the change days', () {
      final spring = startOfDay(berlin2026, utc(2026, 3, 29, 12));
      final springNext = startOfDay(berlin2026, utc(2026, 3, 29, 12), 1);
      expect((springNext - spring) ~/ 3600000, 23);
      final fall = startOfDay(berlin2026, utc(2026, 10, 25, 12));
      final fallNext = startOfDay(berlin2026, utc(2026, 10, 25, 12), 1);
      expect((fallNext - fall) ~/ 3600000, 25);
    });

    test('the morning briefing keeps its local hour across the change', () {
      final s = morning('08:00');
      final before = step(s, utc(2026, 3, 28, 7, 0), zone: berlin2026);
      expect(describe(before), 'fire:morning:scheduled');
      final fired = const LastFired().mark(BriefingKind.morning, '2026-03-28');
      expect(describe(step(s, utc(2026, 3, 29, 5, 59), fired: fired, zone: berlin2026)), 'wait:1');
      expect(describe(step(s, utc(2026, 3, 29, 6, 0), fired: fired, zone: berlin2026)), 'fire:morning:scheduled');
    });

    test('a briefing set inside the skipped hour still fires once that day', () {
      final s = morning('02:30');
      expect(describe(step(s, utc(2026, 3, 29, 0, 59), zone: berlin2026)), 'wait:1');
      expect(describe(step(s, utc(2026, 3, 29, 1, 0), zone: berlin2026)), 'fire:morning:scheduled');
    });

    test('a briefing set inside the repeated hour fires once, at the first pass', () {
      final s = morning('02:30');
      final at = utc(2026, 10, 25, 0, 30);
      final first = step(s, at, zone: berlin2026) as FireStep;
      expect(first.markDate, '2026-10-25');
      final fired = const LastFired().mark(BriefingKind.morning, first.markDate!);
      expect(describe(step(s, utc(2026, 10, 25, 1, 30), fired: fired, zone: berlin2026)), 'wait:5');
    });

    test('moving to another time zone shifts the instant but not the local hour', () {
      final s = morning('08:00');
      expect(describe(step(s, utc(2026, 12, 22, 7, 0), zone: berlin2026)), 'fire:morning:scheduled');
      expect(describe(step(s, utc(2026, 12, 22, 7, 0), zone: newYork2026)), 'wait:5');
      expect(describe(step(s, utc(2026, 12, 22, 13, 0), zone: newYork2026)), 'fire:morning:scheduled');
    });
  });

  group('backup alarms', () {
    test('plans a week ahead, one minute after the briefing time', () {
      final s = morning('08:00');
      final plan = planAlarms(settings: s, fired: const LastFired(), snoozes: const [], nowMs: utc(2026, 12, 22, 6, 0), zone: utcZone);
      expect(plan.length, 7);
      expect(plan.first.atMs, utc(2026, 12, 22, 8, 1));
      expect(plan.first.id, alarmId(BriefingKind.morning, 0));
      expect(plan.last.atMs, utc(2026, 12, 28, 8, 1));
      expect({for (final a in plan) a.id}.length, 7);
    });

    test('skips what already went out today and what is in the past', () {
      final s = morning('08:00');
      final fired = const LastFired().mark(BriefingKind.morning, '2026-12-22');
      final plan = planAlarms(settings: s, fired: fired, snoozes: const [], nowMs: utc(2026, 12, 22, 9, 0), zone: utcZone);
      expect(plan.length, 6);
      expect(plan.first.atMs, utc(2026, 12, 23, 8, 1));
      final late = planAlarms(settings: s, fired: const LastFired(), snoozes: const [], nowMs: utc(2026, 12, 22, 9, 0), zone: utcZone);
      expect(late.first.atMs, utc(2026, 12, 23, 8, 1));
    });

    test('follows quiet hours and DST', () {
      final s = morning('06:30', quiet: true);
      final plan = planAlarms(settings: s, fired: const LastFired(), snoozes: const [], nowMs: utc(2026, 3, 27, 0), zone: berlin2026, days: 4);
      expect([for (final a in plan) a.atMs], [
        utc(2026, 3, 27, 6, 1),
        utc(2026, 3, 28, 6, 1),
        utc(2026, 3, 29, 5, 1),
        utc(2026, 3, 30, 5, 1),
      ]);
    });

    test('nothing is planned when everything is off, and a snooze gets its own alarm', () {
      expect(planAlarms(settings: const BriefingSettings(), fired: const LastFired(), snoozes: const [], nowMs: 0, zone: utcZone), isEmpty);
      final plan = planAlarms(
        settings: const BriefingSettings(),
        fired: const LastFired(),
        snoozes: [Snooze(kind: BriefingKind.morning, atMs: utc(2026, 12, 22, 9, 15))],
        nowMs: utc(2026, 12, 22, 9, 0),
        zone: utcZone,
      );
      expect(plan.single.id, briefingSnoozeAlarmId);
      expect(plan.single.reason, 'snooze');
    });
  });
}
