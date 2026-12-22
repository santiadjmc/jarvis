import 'dart:convert';

import '../protocol/jarvis_protocol.dart';
import 'briefing_settings.dart';
import 'zone.dart';

const _taskLimit = 5;
const _eventLimit = 6;
const _resultLimit = 4;
const _dayMs = 86400000;

class BriefingItem {
  const BriefingItem({required this.text, this.detail, this.warning = false});

  final String text;
  final String? detail;
  final bool warning;

  Map<String, dynamic> toJson() => {'text': text, 'detail': ?detail, if (warning) 'warning': true};

  factory BriefingItem.fromJson(Map<String, dynamic> json) =>
      BriefingItem(text: json['text'] as String? ?? '', detail: json['detail'] as String?, warning: json['warning'] as bool? ?? false);
}

class BriefingSection {
  const BriefingSection({required this.id, required this.title, required this.items});

  final String id;
  final String title;
  final List<BriefingItem> items;

  Map<String, dynamic> toJson() => {'id': id, 'title': title, 'items': [for (final i in items) i.toJson()]};

  factory BriefingSection.fromJson(Map<String, dynamic> json) => BriefingSection(
        id: json['id'] as String? ?? '',
        title: json['title'] as String? ?? '',
        items: [for (final i in json['items'] as List<dynamic>? ?? const []) BriefingItem.fromJson(i as Map<String, dynamic>)],
      );
}

class BriefingCard {
  const BriefingCard({
    required this.id,
    required this.kind,
    required this.title,
    required this.headline,
    required this.createdAt,
    required this.sections,
    required this.spoken,
  });

  final String id;
  final BriefingKind kind;
  final String title;
  final String headline;
  final int createdAt;
  final List<BriefingSection> sections;
  final String spoken;

  Map<String, dynamic> toJson() => {
        'id': id,
        'kind': kind.name,
        'title': title,
        'headline': headline,
        'createdAt': createdAt,
        'sections': [for (final s in sections) s.toJson()],
        'spoken': spoken,
      };

  static BriefingCard? fromJson(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    final kind = BriefingKind.parse(json['kind']);
    if (kind == null || json['id'] is! String) return null;
    return BriefingCard(
      id: json['id'] as String,
      kind: kind,
      title: json['title'] as String? ?? '',
      headline: json['headline'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      sections: [for (final s in json['sections'] as List<dynamic>? ?? const []) BriefingSection.fromJson(s as Map<String, dynamic>)],
      spoken: json['spoken'] as String? ?? '',
    );
  }

  static BriefingCard? decode(String? raw) {
    if (raw == null || raw.isEmpty) return null;
    try {
      return fromJson(jsonDecode(raw));
    } catch (_) {
      return null;
    }
  }

  String encode() => jsonEncode(toJson());

  String get bigText {
    final lines = <String>[];
    for (final section in sections) {
      lines.add(section.title);
      for (final item in section.items) {
        lines.add('• ${item.text}${item.detail == null ? '' : ' (${item.detail})'}');
      }
    }
    return lines.join('\n');
  }
}

class BriefingWeather {
  const BriefingWeather({required this.location, required this.tempC, required this.feelsLikeC, required this.description});

  final String location;
  final double tempC;
  final double feelsLikeC;
  final String description;

  factory BriefingWeather.fromResponse(WeatherResponse r) =>
      BriefingWeather(location: r.location, tempC: r.tempC, feelsLikeC: r.feelsLikeC, description: r.description);
}

String weatherLine(BriefingWeather weather) {
  final feels = weather.feelsLikeC.round() != weather.tempC.round() ? ', feels like ${weather.feelsLikeC.round()}°' : '';
  final sky = weather.description.isNotEmpty ? '${weather.description}, ' : '';
  return '$sky${weather.tempC.round()}°C$feels';
}

String _trim(String text, int limit) {
  final flat = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  return flat.length > limit ? '${flat.substring(0, limit - 1)}…' : flat;
}

String _sentence(String text) => RegExp(r'[.!?…]$').hasMatch(text) ? text : '$text.';

String _plural(int count, String noun) => '$count $noun${count == 1 ? '' : 's'}';

String briefingTitle(BriefingKind kind, int nowMs, Zone zone) {
  if (kind == BriefingKind.morning) return 'Good morning';
  if (kind == BriefingKind.evening) return 'Evening wrap-up';
  final hour = partsOf(zone, nowMs).minute ~/ 60;
  if (hour < 12) return 'Good morning';
  return hour < 18 ? 'Your briefing' : 'Evening briefing';
}

BriefingCard assembleBriefing({
  required BriefingKind kind,
  required int now,
  required Zone zone,
  required List<AgendaEvent> events,
  required List<AgendaTask> tasks,
  required List<ProactiveEntry> unread,
  required List<ProactiveEntry> recent,
  BriefingWeather? weather,
  String? id,
}) {
  String time(int at) => clockOf(zone, at);
  final dayEnd = startOfDay(zone, now, 1);
  final nextDayEnd = startOfDay(zone, now, 2);
  final dayStart = startOfDay(zone, now);
  final evening = kind == BriefingKind.evening;
  final sections = <BriefingSection>[];
  final unreadIds = {for (final e in unread) e.id};
  final failures = [
    for (final e in recent)
      if (e.failed && now - e.firedAt <= _dayMs && !unreadIds.contains(e.id)) e,
  ];

  final todaysEvents = [
    for (final e in events)
      if (e.startAt < dayEnd && (e.endAt ?? e.startAt) >= now) e,
  ]..sort((a, b) => a.startAt.compareTo(b.startAt));
  final todaysTasks = [
    for (final t in tasks)
      if (t.dueAt < dayEnd) t,
  ]..sort((a, b) => a.dueAt.compareTo(b.dueAt));

  BriefingItem eventItem(AgendaEvent e) {
    final location = e.location;
    return BriefingItem(text: '${time(e.startAt)} · ${e.title}', detail: location != null && location.isNotEmpty ? location : null);
  }

  BriefingItem taskItem(AgendaTask t) => BriefingItem(
        text: _trim(t.instructions, 110),
        detail: t.failed ? (t.lastError ?? 'Failed last time') : (t.dueAt < now ? 'Overdue' : 'Due ${time(t.dueAt)}'),
        warning: t.failed,
      );

  BriefingItem entryItem(ProactiveEntry e) =>
      BriefingItem(text: e.title.trim().isNotEmpty ? e.title : 'Jarvis', detail: _trim(e.content, 140), warning: e.failed);

  if (!evening) {
    if (todaysEvents.isNotEmpty) {
      sections.add(BriefingSection(id: 'agenda', title: 'Today', items: [for (final e in todaysEvents.take(_eventLimit)) eventItem(e)]));
    }
    if (weather != null) {
      sections.add(BriefingSection(id: 'weather', title: 'Weather in ${weather.location}', items: [BriefingItem(text: weatherLine(weather))]));
    }
  }
  if (todaysTasks.isNotEmpty) {
    sections.add(BriefingSection(
      id: 'tasks',
      title: evening ? 'Still open today' : 'Tasks',
      items: [for (final t in todaysTasks.take(_taskLimit)) taskItem(t)],
    ));
  }
  if (unread.isNotEmpty) {
    sections.add(BriefingSection(id: 'results', title: 'New from Jarvis', items: [for (final e in unread.take(_resultLimit)) entryItem(e)]));
  }
  if (failures.isNotEmpty) {
    sections.add(BriefingSection(id: 'highlights', title: 'Worth a look', items: [for (final e in failures.take(_resultLimit)) entryItem(e)]));
  }

  var tomorrow = <AgendaEvent>[];
  if (evening) {
    final done = [
      for (final e in recent)
        if (e.firedAt >= dayStart && !e.failed) e,
    ];
    if (done.isNotEmpty) {
      sections.add(BriefingSection(id: 'today', title: 'Done today', items: [for (final e in done.take(_resultLimit)) entryItem(e)]));
    }
    tomorrow = [
      for (final e in events)
        if (e.startAt >= dayEnd && e.startAt < nextDayEnd) e,
    ]..sort((a, b) => a.startAt.compareTo(b.startAt));
    if (tomorrow.isNotEmpty) {
      sections.add(BriefingSection(id: 'tomorrow', title: 'Tomorrow', items: [for (final e in tomorrow.take(_eventLimit)) eventItem(e)]));
    }
  }

  final counts = <String>[];
  if (todaysEvents.isNotEmpty && !evening) counts.add(_plural(todaysEvents.length, 'event'));
  if (todaysTasks.isNotEmpty) counts.add('${_plural(todaysTasks.length, 'task')}${evening ? ' still open' : ''}');
  if (unread.isNotEmpty) counts.add(_plural(unread.length, 'new result'));
  if (evening && tomorrow.isNotEmpty) counts.add('${_plural(tomorrow.length, 'event')} tomorrow');
  final headline = counts.isNotEmpty ? counts.join(', ') : (evening ? 'All wrapped up for today.' : 'Nothing on your plate today.');

  final title = briefingTitle(kind, now, zone);
  final spoken = _spokenText(
    title: title,
    evening: evening,
    events: todaysEvents,
    tasks: todaysTasks,
    unread: unread,
    weather: weather,
    tomorrow: tomorrow,
    time: time,
  );
  return BriefingCard(
    id: id ?? 'briefing-${kind.name}-$now',
    kind: kind,
    title: title,
    headline: headline,
    createdAt: now,
    sections: sections,
    spoken: spoken,
  );
}

String _spokenText({
  required String title,
  required bool evening,
  required List<AgendaEvent> events,
  required List<AgendaTask> tasks,
  required List<ProactiveEntry> unread,
  required BriefingWeather? weather,
  required List<AgendaEvent> tomorrow,
  required String Function(int) time,
}) {
  final parts = <String>['$title.'];
  if (!evening) {
    if (events.isEmpty) {
      parts.add('You have no events left today.');
    } else {
      final first = events.first;
      parts.add('You have ${_plural(events.length, 'event')} today. First up, ${first.title} at ${time(first.startAt)}.');
    }
  }
  if (tasks.isNotEmpty) {
    parts.add('${_plural(tasks.length, 'task')} ${evening ? 'still open' : 'need attention'}. ${_trim(tasks.first.instructions, 80)}.');
  }
  if (unread.isNotEmpty) {
    final first = unread.first;
    parts.add(unread.length == 1
        ? 'One new message from me: ${_sentence(_trim(first.content, 100))}'
        : '${_plural(unread.length, 'new message')} from me, including ${_trim(first.title.isNotEmpty ? first.title : first.content, 60)}.');
  }
  if (!evening && weather != null) parts.add('Outside it is ${weatherLine(weather)}.');
  if (evening) {
    parts.add(tomorrow.isNotEmpty ? 'Tomorrow starts with ${tomorrow.first.title} at ${time(tomorrow.first.startAt)}.' : 'Nothing is scheduled for tomorrow yet.');
  }
  return parts.join(' ').replaceAll(RegExp(r'\s+'), ' ').trim();
}

enum SpeakReason { ok, disabled, voiceOff, quiet, busy, unavailable }

class SpeakGate {
  const SpeakGate({
    required this.enabled,
    required this.voiceReplies,
    required this.quiet,
    required this.busy,
    required this.canSpeak,
  });

  final bool enabled;
  final bool voiceReplies;
  final bool quiet;
  final bool busy;
  final bool canSpeak;
}

SpeakReason speakDecision(SpeakGate gate) {
  if (!gate.enabled) return SpeakReason.disabled;
  if (!gate.voiceReplies) return SpeakReason.voiceOff;
  if (gate.quiet) return SpeakReason.quiet;
  if (gate.busy) return SpeakReason.busy;
  if (!gate.canSpeak) return SpeakReason.unavailable;
  return SpeakReason.ok;
}
