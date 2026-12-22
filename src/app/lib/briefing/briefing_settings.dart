import 'dart:convert';

enum BriefingKind {
  morning,
  evening,
  manual;

  static BriefingKind? parse(Object? value) {
    for (final k in BriefingKind.values) {
      if (k.name == value) return k;
    }
    return null;
  }
}

int? parseHm(String text) {
  final match = RegExp(r'^(\d{2}):(\d{2})$').firstMatch(text.trim());
  if (match == null) return null;
  final hours = int.parse(match.group(1)!);
  final minutes = int.parse(match.group(2)!);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

String formatHm(int minuteOfDay) =>
    '${(minuteOfDay ~/ 60).toString().padLeft(2, '0')}:${(minuteOfDay % 60).toString().padLeft(2, '0')}';

String _fixTime(String value, String fallback) {
  final minute = parseHm(value);
  return minute == null ? fallback : formatHm(minute);
}

class BriefingSlot {
  const BriefingSlot({required this.enabled, required this.time});

  final bool enabled;
  final String time;

  BriefingSlot copyWith({bool? enabled, String? time}) => BriefingSlot(enabled: enabled ?? this.enabled, time: time ?? this.time);

  Map<String, dynamic> toJson() => {'enabled': enabled, 'time': time};

  factory BriefingSlot.fromJson(Object? json, BriefingSlot fallback) {
    if (json is! Map) return fallback;
    return BriefingSlot(enabled: json['enabled'] as bool? ?? fallback.enabled, time: _fixTime('${json['time'] ?? ''}', fallback.time));
  }

  @override
  bool operator ==(Object other) => other is BriefingSlot && other.enabled == enabled && other.time == time;

  @override
  int get hashCode => Object.hash(enabled, time);
}

class QuietHours {
  const QuietHours({required this.enabled, required this.start, required this.end});

  final bool enabled;
  final String start;
  final String end;

  QuietHours copyWith({bool? enabled, String? start, String? end}) =>
      QuietHours(enabled: enabled ?? this.enabled, start: start ?? this.start, end: end ?? this.end);

  Map<String, dynamic> toJson() => {'enabled': enabled, 'start': start, 'end': end};

  factory QuietHours.fromJson(Object? json, QuietHours fallback) {
    if (json is! Map) return fallback;
    return QuietHours(
      enabled: json['enabled'] as bool? ?? fallback.enabled,
      start: _fixTime('${json['start'] ?? ''}', fallback.start),
      end: _fixTime('${json['end'] ?? ''}', fallback.end),
    );
  }

  @override
  bool operator ==(Object other) => other is QuietHours && other.enabled == enabled && other.start == start && other.end == end;

  @override
  int get hashCode => Object.hash(enabled, start, end);
}

class BriefingSettings {
  const BriefingSettings({
    this.morning = const BriefingSlot(enabled: false, time: '08:00'),
    this.evening = const BriefingSlot(enabled: false, time: '18:30'),
    this.speak = false,
    this.notify = true,
    this.weather = true,
    this.weatherLocation = '',
    this.quiet = const QuietHours(enabled: true, start: '22:00', end: '07:00'),
  });

  final BriefingSlot morning;
  final BriefingSlot evening;
  final bool speak;
  final bool notify;
  final bool weather;
  final String weatherLocation;
  final QuietHours quiet;

  bool get anyEnabled => morning.enabled || evening.enabled;

  BriefingSlot slot(BriefingKind kind) => kind == BriefingKind.evening ? evening : morning;

  BriefingSettings copyWith({
    BriefingSlot? morning,
    BriefingSlot? evening,
    bool? speak,
    bool? notify,
    bool? weather,
    String? weatherLocation,
    QuietHours? quiet,
  }) =>
      BriefingSettings(
        morning: morning ?? this.morning,
        evening: evening ?? this.evening,
        speak: speak ?? this.speak,
        notify: notify ?? this.notify,
        weather: weather ?? this.weather,
        weatherLocation: weatherLocation ?? this.weatherLocation,
        quiet: quiet ?? this.quiet,
      );

  Map<String, dynamic> toJson() => {
        'morning': morning.toJson(),
        'evening': evening.toJson(),
        'speak': speak,
        'notify': notify,
        'weather': weather,
        'weatherLocation': weatherLocation,
        'quiet': quiet.toJson(),
      };

  factory BriefingSettings.fromJson(Object? json) {
    const d = BriefingSettings();
    if (json is! Map) return d;
    return BriefingSettings(
      morning: BriefingSlot.fromJson(json['morning'], d.morning),
      evening: BriefingSlot.fromJson(json['evening'], d.evening),
      speak: json['speak'] as bool? ?? d.speak,
      notify: json['notify'] as bool? ?? d.notify,
      weather: json['weather'] as bool? ?? d.weather,
      weatherLocation: (json['weatherLocation'] as String? ?? '').trim(),
      quiet: QuietHours.fromJson(json['quiet'], d.quiet),
    );
  }

  static BriefingSettings decode(String? raw) {
    if (raw == null || raw.isEmpty) return const BriefingSettings();
    try {
      return BriefingSettings.fromJson(jsonDecode(raw));
    } catch (_) {
      return const BriefingSettings();
    }
  }

  String encode() => jsonEncode(toJson());

  @override
  bool operator ==(Object other) =>
      other is BriefingSettings &&
      other.morning == morning &&
      other.evening == evening &&
      other.speak == speak &&
      other.notify == notify &&
      other.weather == weather &&
      other.weatherLocation == weatherLocation &&
      other.quiet == quiet;

  @override
  int get hashCode => Object.hash(morning, evening, speak, notify, weather, weatherLocation, quiet);
}

class LastFired {
  const LastFired({this.morning, this.evening});

  final String? morning;
  final String? evening;

  String? of(BriefingKind kind) => switch (kind) {
        BriefingKind.morning => morning,
        BriefingKind.evening => evening,
        BriefingKind.manual => null,
      };

  LastFired mark(BriefingKind kind, String dateKey) => switch (kind) {
        BriefingKind.morning => LastFired(morning: dateKey, evening: evening),
        BriefingKind.evening => LastFired(morning: morning, evening: dateKey),
        BriefingKind.manual => this,
      };

  Map<String, dynamic> toJson() => {'morning': morning, 'evening': evening};

  factory LastFired.fromJson(Object? json) {
    if (json is! Map) return const LastFired();
    return LastFired(morning: json['morning'] as String?, evening: json['evening'] as String?);
  }

  static LastFired decode(String? raw) {
    if (raw == null || raw.isEmpty) return const LastFired();
    try {
      return LastFired.fromJson(jsonDecode(raw));
    } catch (_) {
      return const LastFired();
    }
  }

  String encode() => jsonEncode(toJson());
}

class Snooze {
  const Snooze({required this.kind, required this.atMs});

  final BriefingKind kind;
  final int atMs;

  Map<String, dynamic> toJson() => {'kind': kind.name, 'atMs': atMs};

  static Snooze? fromJson(Object? json) {
    if (json is! Map) return null;
    final kind = BriefingKind.parse(json['kind']);
    final at = json['atMs'];
    if (kind == null || at is! num) return null;
    return Snooze(kind: kind, atMs: at.toInt());
  }

  static List<Snooze> decode(String? raw) {
    if (raw == null || raw.isEmpty) return const [];
    try {
      final list = jsonDecode(raw);
      if (list is! List) return const [];
      return [for (final item in list) ?Snooze.fromJson(item)];
    } catch (_) {
      return const [];
    }
  }

  static String encodeAll(List<Snooze> snoozes) => jsonEncode([for (final s in snoozes) s.toJson()]);
}
