import 'dart:async';

import 'package:jarvis/data/export_service.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';

import 'scripted_connection.dart';

Map<String, dynamic> memoryJson(int n, {bool pinned = false, bool untrusted = false, String? content, int? createdAt}) => {
      'id': 'm$n',
      'content': content ?? 'Memory number $n about topic $n',
      'type': n.isEven ? 'fact' : 'note',
      'source': 'seed',
      'untrusted': untrusted,
      'pinned': pinned,
      'tags': <String>[],
      'createdAt': createdAt ?? 1700000000000 - n * 60000,
      'updatedAt': createdAt ?? 1700000000000 - n * 60000,
    };

Map<String, dynamic> statsReply(String id, {int memories = 45}) => {
      'type': 'data_stats_response',
      'id': 'r-$id',
      'requestId': id,
      'stats': {
        'dbSizeBytes': 2411724,
        'memories': {'total': memories, 'trusted': memories - 3, 'untrusted': 3, 'pinned': 4, 'embedded': 0},
        'conversations': {'conversations': 12, 'messages': 340, 'compactions': 1},
        'tasks': 3,
        'events': 2,
        'subagentRuns': 5,
      },
    };

class DataServerFake {
  DataServerFake({int count = 45, this.page = 30}) : memories = [for (var i = 1; i <= count; i++) memoryJson(i, pinned: i % 10 == 0, untrusted: i % 15 == 0)];

  final List<Map<String, dynamic>> memories;
  final int page;
  final List<Map<String, dynamic>> sessions = [];
  final Map<String, List<Map<String, dynamic>>> histories = {};
  final List<String> deletedSessions = [];
  final List<String> deletedMemories = [];
  Object? failWith;

  FutureOr<ServerMessage> call(Map<String, dynamic> f) {
    final id = f['id'] as String;
    final fail = failWith;
    if (fail != null && f['type'] != 'sessions_list' && f['type'] != 'history_get' && f['type'] != 'session_delete') throw fail;
    switch (f['type']) {
      case 'data_stats':
        return parseFrame(statsReply(id, memories: memories.length));
      case 'memories_list':
        final query = (f['query'] as String? ?? '').toLowerCase();
        final pinned = f['pinnedOnly'] == true;
        var rows = [for (final m in memories) if ((!pinned || m['pinned'] == true) && (query.isEmpty || '${m['content']}'.toLowerCase().contains(query))) m];
        final limit = f['limit'] as int? ?? 50;
        final offset = query.isNotEmpty ? 0 : (f['offset'] as int? ?? 0);
        final slice = rows.skip(offset).take(limit).toList();
        return parseFrame({
          'type': 'memories_list_response',
          'id': 'r-$id',
          'requestId': id,
          'memories': slice,
          'hasMore': offset + limit < rows.length,
        });
      case 'memory_delete':
        final target = f['memoryId'] as String;
        final removed = memories.indexWhere((m) => m['id'] == target);
        if (removed >= 0) memories.removeAt(removed);
        deletedMemories.add(target);
        return parseFrame({'type': 'memory_delete_response', 'id': 'r-$id', 'requestId': id, 'memoryId': target, 'deleted': removed >= 0});
      case 'sessions_list':
        final start = f['before'] == null ? 0 : int.parse(f['before'] as String);
        final limit = f['limit'] as int? ?? 30;
        final slice = sessions.skip(start).take(limit).toList();
        final more = start + limit < sessions.length;
        return parseFrame(sessionsReply(id, slice, next: more ? '${start + limit}' : null));
      case 'history_get':
        final sid = f['sessionId'] as String;
        final all = histories[sid] ?? const <Map<String, dynamic>>[];
        final end = f['before'] == null ? all.length : int.parse(f['before'] as String);
        final limit = f['limit'] as int? ?? 40;
        final start = (end - limit).clamp(0, end);
        return parseFrame(historyReply(id, sid, all.sublist(start, end), next: start > 0 ? '$start' : null));
      case 'session_delete':
        final sid = f['sessionId'] as String;
        deletedSessions.add(sid);
        sessions.removeWhere((s) => s['sessionId'] == sid);
        return parseFrame({'type': 'session_delete_result', 'id': 'r-$id', 'requestId': id, 'sessionId': sid, 'deleted': true});
    }
    throw StateError('unhandled ${f['type']}');
  }
}

class MemoryExportSink implements ExportSink {
  final List<(String, String)> saved = [];
  final Set<String> names = {};

  @override
  Future<String> save(String fileName, List<int> bytes) async {
    final name = uniqueFileName(fileName, names.contains);
    names.add(name);
    saved.add((name, String.fromCharCodes(bytes)));
    return '/exports/$name';
  }
}
