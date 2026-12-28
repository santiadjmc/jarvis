import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

class AckQueue {
  AckQueue._();

  static const key = 'jarvis.alert_ack_queue';
  static const limit = 50;

  static Future<List<Map<String, dynamic>>> read() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    final raw = prefs.getString(key);
    if (raw == null || raw.isEmpty) return [];
    try {
      return [for (final e in jsonDecode(raw) as List<dynamic>) Map<String, dynamic>.from(e as Map)];
    } catch (_) {
      return [];
    }
  }

  static Future<void> _write(List<Map<String, dynamic>> frames) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(key, jsonEncode(frames));
  }

  static Future<void> enqueue(Map<String, dynamic> frame) async {
    final frames = await read();
    final dedupe = '${frame['ids']}|${frame['action']}|${frame['suggestionId']}';
    frames.removeWhere((f) => '${f['ids']}|${f['action']}|${f['suggestionId']}' == dedupe);
    frames.add(frame);
    await _write(frames.length > limit ? frames.sublist(frames.length - limit) : frames);
  }

  static Future<int> drain(bool Function(Map<String, dynamic> frame) send) async {
    final frames = await read();
    if (frames.isEmpty) return 0;
    final remaining = <Map<String, dynamic>>[];
    var sent = 0;
    for (final frame in frames) {
      if (remaining.isEmpty && send(frame)) {
        sent++;
      } else {
        remaining.add(frame);
      }
    }
    await _write(remaining);
    return sent;
  }
}
