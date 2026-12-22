import 'briefing_settings.dart';
import 'zone.dart';

const briefingGraceMinutes = 90;
const briefingMaxWait = Duration(minutes: 5);
const briefingMaxSnoozeMinutes = 240;
const briefingBackupLeadMs = 60000;
const briefingAlarmDays = 7;

bool inQuiet(int start, int end, int minute) {
  if (start == end) return false;
  if (start < end) return minute >= start && minute < end;
  return minute >= start || minute < end;
}

bool isQuietAt(QuietHours quiet, Zone zone, int utcMs) {
  if (!quiet.enabled) return false;
  final start = parseHm(quiet.start);
  final end = parseHm(quiet.end);
  if (start == null || end == null) return false;
  return inQuiet(start, end, partsOf(zone, utcMs).minute);
}

int deferOutOfQuiet(QuietHours quiet, Zone zone, int utcMs) {
  if (!quiet.enabled) return utcMs;
  final start = parseHm(quiet.start);
  final end = parseHm(quiet.end);
  if (start == null || end == null) return utcMs;
  final parts = partsOf(zone, utcMs);
  if (!inQuiet(start, end, parts.minute)) return utcMs;
  final nextDay = !(start < end || parts.minute < end);
  final resumed = instantOf(zone, parts.year, parts.month, parts.day + (nextDay ? 1 : 0), end);
  return resumed > utcMs ? resumed : utcMs;
}

sealed class BriefingStep {
  const BriefingStep();
}

class FireStep extends BriefingStep {
  const FireStep({required this.kind, required this.reason, this.markDate, this.snoozeAtMs});

  final BriefingKind kind;
  final String reason;
  final String? markDate;
  final int? snoozeAtMs;

  @override
  String toString() => 'Fire($kind, $reason, $markDate, $snoozeAtMs)';
}

class WaitStep extends BriefingStep {
  const WaitStep(this.duration);

  final Duration duration;
}

BriefingStep nextStep({
  required BriefingSettings settings,
  required LastFired fired,
  required List<Snooze> snoozes,
  required int nowMs,
  required Zone zone,
}) {
  final today = partsOf(zone, nowMs);
  final graceMs = briefingGraceMinutes * 60000;
  int? bestAt;
  FireStep? best;

  void consider(int at, FireStep step) {
    if (bestAt == null || at < bestAt!) {
      bestAt = at;
      best = step;
    }
  }

  for (final kind in const [BriefingKind.morning, BriefingKind.evening]) {
    final slot = settings.slot(kind);
    final minute = parseHm(slot.time);
    if (!slot.enabled || minute == null) continue;
    for (final offset in const [0, 1]) {
      final scheduled = instantOf(zone, today.year, today.month, today.day + offset, minute);
      final key = partsOf(zone, scheduled).dateKey;
      if (fired.of(kind) == key) continue;
      final due = deferOutOfQuiet(settings.quiet, zone, scheduled);
      if (partsOf(zone, due).dateKey != key || nowMs > due + graceMs) continue;
      consider(due, FireStep(kind: kind, reason: 'scheduled', markDate: key));
    }
  }
  for (final snooze in snoozes) {
    final at = deferOutOfQuiet(settings.quiet, zone, snooze.atMs);
    consider(at, FireStep(kind: snooze.kind, reason: 'snooze', snoozeAtMs: snooze.atMs));
  }

  final step = best;
  final at = bestAt;
  if (step == null || at == null) return const WaitStep(briefingMaxWait);
  if (at <= nowMs) return step;
  final wait = Duration(milliseconds: at - nowMs);
  return WaitStep(wait > briefingMaxWait ? briefingMaxWait : wait);
}

class PlannedAlarm {
  const PlannedAlarm({required this.id, required this.kind, required this.atMs, required this.reason});

  final int id;
  final BriefingKind kind;
  final int atMs;
  final String reason;

  @override
  bool operator ==(Object other) => other is PlannedAlarm && other.id == id && other.kind == kind && other.atMs == atMs && other.reason == reason;

  @override
  int get hashCode => Object.hash(id, kind, atMs, reason);

  @override
  String toString() => 'Alarm($id, $kind, $atMs, $reason)';
}

const briefingAlarmBase = 4100;
const briefingSnoozeAlarmId = 4200;

int alarmId(BriefingKind kind, int dayOffset) => briefingAlarmBase + (kind == BriefingKind.evening ? 10 : 0) + dayOffset;

List<PlannedAlarm> planAlarms({
  required BriefingSettings settings,
  required LastFired fired,
  required List<Snooze> snoozes,
  required int nowMs,
  required Zone zone,
  int days = briefingAlarmDays,
}) {
  final today = partsOf(zone, nowMs);
  final out = <PlannedAlarm>[];
  for (final kind in const [BriefingKind.morning, BriefingKind.evening]) {
    final slot = settings.slot(kind);
    final minute = parseHm(slot.time);
    if (!slot.enabled || minute == null) continue;
    for (var offset = 0; offset < days; offset++) {
      final scheduled = instantOf(zone, today.year, today.month, today.day + offset, minute);
      final key = partsOf(zone, scheduled).dateKey;
      if (fired.of(kind) == key) continue;
      final due = deferOutOfQuiet(settings.quiet, zone, scheduled);
      if (partsOf(zone, due).dateKey != key) continue;
      final at = due + briefingBackupLeadMs;
      if (at <= nowMs) continue;
      out.add(PlannedAlarm(id: alarmId(kind, offset), kind: kind, atMs: at, reason: 'scheduled'));
    }
  }
  if (snoozes.isNotEmpty) {
    final sorted = [...snoozes]..sort((a, b) => a.atMs.compareTo(b.atMs));
    final s = sorted.first;
    final at = deferOutOfQuiet(settings.quiet, zone, s.atMs) + briefingBackupLeadMs;
    if (at > nowMs) out.add(PlannedAlarm(id: briefingSnoozeAlarmId, kind: s.kind, atMs: at, reason: 'snooze'));
  }
  return out;
}

List<int> allAlarmIds() => [
      for (final kind in const [BriefingKind.morning, BriefingKind.evening])
        for (var d = 0; d < briefingAlarmDays; d++) alarmId(kind, d),
      briefingSnoozeAlarmId,
    ];
