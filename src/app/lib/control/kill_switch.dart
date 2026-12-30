import 'dart:async';
import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

const _killKey = 'jarvis.control.killed';

class KillState {
  const KillState({required this.killed, this.since, this.source});

  const KillState.on() : this(killed: false);

  final bool killed;
  final DateTime? since;
  final String? source;

  @override
  bool operator ==(Object other) =>
      other is KillState && other.killed == killed && other.since == since && other.source == source;

  @override
  int get hashCode => Object.hash(killed, since, source);
}

class KillSwitch {
  KillSwitch._();

  static final _changes = StreamController<KillState>.broadcast();

  static Stream<KillState> get changes => _changes.stream;

  static Future<KillState> read() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    return parse(prefs.getString(_killKey));
  }

  static KillState parse(String? raw) {
    if (raw == null || raw.isEmpty) return const KillState.on();
    try {
      final map = jsonDecode(raw) as Map<String, dynamic>;
      final since = map['since'];
      return KillState(
        killed: true,
        since: since is num ? DateTime.fromMillisecondsSinceEpoch(since.toInt()) : null,
        source: map['source'] as String?,
      );
    } catch (_) {
      return const KillState.on();
    }
  }

  static Future<KillState> trigger(String source, {DateTime? now}) async {
    final current = await read();
    if (current.killed) return current;
    final at = now ?? DateTime.now();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_killKey, jsonEncode({'since': at.millisecondsSinceEpoch, 'source': source}));
    final state = KillState(killed: true, since: at, source: source);
    _changes.add(state);
    return state;
  }

  static Future<KillState> resume() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_killKey);
    const state = KillState.on();
    _changes.add(state);
    return state;
  }

  static void announce(KillState state) => _changes.add(state);
}
