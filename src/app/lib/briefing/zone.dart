abstract class Zone {
  const Zone();

  Duration offsetAt(int utcMs);
}

class DeviceZone extends Zone {
  const DeviceZone();

  @override
  Duration offsetAt(int utcMs) => DateTime.fromMillisecondsSinceEpoch(utcMs).timeZoneOffset;
}

class LocalParts {
  const LocalParts(this.year, this.month, this.day, this.minute);

  final int year;
  final int month;
  final int day;
  final int minute;

  String get dateKey => '${year.toString().padLeft(4, '0')}-${month.toString().padLeft(2, '0')}-${day.toString().padLeft(2, '0')}';

  @override
  bool operator ==(Object other) => other is LocalParts && other.year == year && other.month == month && other.day == day && other.minute == minute;

  @override
  int get hashCode => Object.hash(year, month, day, minute);

  @override
  String toString() => '$dateKey+$minute';
}

const _minuteMs = 60000;
const _dayMs = 86400000;

LocalParts partsOf(Zone zone, int utcMs) {
  final shifted = DateTime.fromMillisecondsSinceEpoch(utcMs + zone.offsetAt(utcMs).inMilliseconds, isUtc: true);
  return LocalParts(shifted.year, shifted.month, shifted.day, shifted.hour * 60 + shifted.minute);
}

String dateKeyOf(Zone zone, int utcMs) => partsOf(zone, utcMs).dateKey;

int instantOf(Zone zone, int year, int month, int day, int minute) {
  final naive = DateTime.utc(year, month, day, minute ~/ 60, minute % 60).millisecondsSinceEpoch;
  int? pick(int naiveMs) {
    int? best;
    final offsets = {zone.offsetAt(naiveMs - _dayMs).inMilliseconds, zone.offsetAt(naiveMs + _dayMs).inMilliseconds};
    for (final offset in offsets) {
      final candidate = naiveMs - offset;
      if (zone.offsetAt(candidate).inMilliseconds == offset && (best == null || candidate < best)) best = candidate;
    }
    return best;
  }

  final direct = pick(naive);
  if (direct != null) return direct;
  for (var step = 1; step <= 240; step++) {
    final shifted = pick(naive + step * _minuteMs);
    if (shifted != null) return shifted;
  }
  return naive - zone.offsetAt(naive).inMilliseconds;
}

int startOfDay(Zone zone, int utcMs, [int offsetDays = 0]) {
  final p = partsOf(zone, utcMs);
  return instantOf(zone, p.year, p.month, p.day + offsetDays, 0);
}

String clockOf(Zone zone, int utcMs) {
  final minute = partsOf(zone, utcMs).minute;
  return '${(minute ~/ 60).toString().padLeft(2, '0')}:${(minute % 60).toString().padLeft(2, '0')}';
}
