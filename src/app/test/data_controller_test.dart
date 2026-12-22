import 'dart:convert';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/data/data_controller.dart';
import 'package:jarvis/data/export_service.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';

import 'support/harness.dart';
import 'support/scripted_connection.dart';
import 'support/data_fakes.dart';

ProviderContainer build(ScriptedConnection conn, {MemoryExportSink? sink, DateTime? now}) {
  final c = ProviderContainer(overrides: [
    connectionControllerProvider.overrideWith(() => conn),
    chatControllerProvider.overrideWith(() => FakeChat(const ChatState())),
    if (sink != null) exportSinkProvider.overrideWithValue(sink),
    dataClockProvider.overrideWithValue(() => now ?? DateTime.utc(2026, 12, 22, 9, 30, 15)),
  ]);
  addTearDown(c.dispose);
  return c;
}

void main() {
  group('memories', () {
    test('loads stats and the first page, then pages on demand', () async {
      final server = DataServerFake();
      final c = build(ScriptedConnection(handler: server.call));
      final data = c.read(dataControllerProvider.notifier);
      await data.refresh();
      var s = c.read(dataControllerProvider);
      expect(s.stats!.memories.total, 45);
      expect(s.stats!.conversations, 12);
      expect(s.memories.length, 30);
      expect(s.hasMore, true);
      await data.loadMore();
      s = c.read(dataControllerProvider);
      expect(s.memories.length, 45);
      expect(s.hasMore, false);
      expect({for (final m in s.memories) m.id}.length, 45);
      final offsets = [for (final r in (c.read(connectionControllerProvider.notifier) as ScriptedConnection).requests) if (r['type'] == 'memories_list') r['offset']];
      expect(offsets, [0, 30]);
    });

    test('search restarts at the top, ignores offset and hides load more', () async {
      final server = DataServerFake();
      final c = build(ScriptedConnection(handler: server.call));
      final data = c.read(dataControllerProvider.notifier);
      await data.refresh();
      await data.search('  topic 7 ');
      var s = c.read(dataControllerProvider);
      expect(s.query, 'topic 7');
      expect(s.memories.map((m) => m.id), ['m7']);
      expect(s.hasMore, false);
      final last = (c.read(connectionControllerProvider.notifier) as ScriptedConnection).requests.last;
      expect(last['query'], 'topic 7');
      expect(last['offset'], 0);
      await data.search('');
      s = c.read(dataControllerProvider);
      expect(s.memories.length, 30);
      expect(s.hasMore, true);
    });

    test('pinned filter sends pinnedOnly and combines with search', () async {
      final server = DataServerFake();
      final c = build(ScriptedConnection(handler: server.call));
      final data = c.read(dataControllerProvider.notifier);
      await data.setPinnedOnly(true);
      var s = c.read(dataControllerProvider);
      expect(s.memories.map((m) => m.id), ['m10', 'm20', 'm30', 'm40']);
      expect((c.read(connectionControllerProvider.notifier) as ScriptedConnection).requests.last['pinnedOnly'], true);
      await data.search('topic 20');
      s = c.read(dataControllerProvider);
      expect(s.memories.map((m) => m.id), ['m20']);
      await data.setPinnedOnly(false);
      expect(c.read(dataControllerProvider).memories.map((m) => m.id), ['m20']);
    });

    test('removing a memory drops it locally and refreshes the stats', () async {
      final server = DataServerFake(count: 5);
      final c = build(ScriptedConnection(handler: server.call));
      final data = c.read(dataControllerProvider.notifier);
      await data.refresh();
      expect(await data.removeMemory('m2'), true);
      await Future<void>.delayed(Duration.zero);
      final s = c.read(dataControllerProvider);
      expect(s.memories.map((m) => m.id), ['m1', 'm3', 'm4', 'm5']);
      expect(s.stats!.memories.total, 4);
      expect(server.deletedMemories, ['m2']);
    });

    test('a failed delete keeps the memory and reports why', () async {
      final server = DataServerFake(count: 3);
      final conn = ScriptedConnection(handler: (f) {
        if (f['type'] == 'memory_delete') throw const ServerRequestError('PERMISSION_DENIED', 'This API key is missing the admin:* permission.');
        return server.call(f);
      });
      final c = build(conn);
      final data = c.read(dataControllerProvider.notifier);
      await data.refresh();
      expect(await data.removeMemory('m1'), false);
      final s = c.read(dataControllerProvider);
      expect(s.memories.length, 3);
      expect(s.actionError, contains('admin'));
      expect(s.deleting, isEmpty);
    });

    test('an old server shows the update message instead of failing', () async {
      final conn = ScriptedConnection(handler: (f) => throw const ServerRequestError('UNKNOWN_TYPE', 'No handler for message type: memories_list'));
      final c = build(conn);
      await c.read(dataControllerProvider.notifier).refresh();
      final s = c.read(dataControllerProvider);
      expect(s.unsupported, true);
      expect(s.problem, DataProblem.unsupported);
      expect(s.statsProblem, DataProblem.unsupported);
      expect(problemText(DataProblem.unsupported), contains('Update the Jarvis server'));
    });

    test('a key without admin rights is told so', () async {
      final conn = ScriptedConnection(handler: (f) => throw const ServerRequestError('PERMISSION_DENIED', 'nope'));
      final c = build(conn);
      await c.read(dataControllerProvider.notifier).refresh();
      expect(c.read(dataControllerProvider).problem, DataProblem.forbidden);
      expect(problemText(DataProblem.forbidden), contains('admin key'));
    });

    test('nothing is requested while offline', () async {
      final conn = ScriptedConnection(initial: const ConnectionState(status: ConnectionStatus.disconnected), handler: (f) => throw StateError('should not be called'));
      final c = build(conn);
      await c.read(dataControllerProvider.notifier).refresh();
      expect(conn.requests, isEmpty);
    });
  });

  group('export', () {
    DataServerFake withChats() {
      final server = DataServerFake(count: 1);
      server.sessions.addAll([sessionJson('s1', 'Trip', updatedAt: 3000, count: 3), sessionJson('s2', 'Recipes', updatedAt: 2000, count: 1), sessionJson('s3', 'Jarvis', updatedAt: 1000, count: 2)]);
      server.histories['s1'] = [for (var i = 1; i <= 5; i++) historyMsg(i, i.isOdd ? 'user' : 'assistant', 'line $i')];
      server.histories['s2'] = [historyMsg(1, 'user', 'carbonara?')];
      return server;
    }

    test('writes every chat with its full history across pages', () async {
      final server = withChats();
      final sink = MemoryExportSink();
      final c = build(ScriptedConnection(handler: server.call), sink: sink);
      final path = await c.read(dataControllerProvider.notifier).exportChats();
      expect(path, '/exports/jarvis-chats-2026-12-22T09-30-15.json');
      final json = jsonDecode(sink.saved.single.$2) as Map<String, dynamic>;
      expect(json['exportedAt'], '2026-12-22T09:30:15.000Z');
      final sessions = json['sessions'] as List<dynamic>;
      expect(sessions.length, 3);
      expect((sessions[0]['messages'] as List).map((m) => m['content']), ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
      expect(sessions[1]['title'], 'Recipes');
      expect(sessions[2]['messages'], isEmpty);
      final s = c.read(dataControllerProvider);
      expect(s.work, isNull);
      expect(s.lastExport, path);
      expect(s.notice, 'Saved 3 chats.');
    });

    test('exporting twice never overwrites the earlier file', () async {
      final server = withChats();
      final sink = MemoryExportSink();
      final c = build(ScriptedConnection(handler: server.call), sink: sink);
      final data = c.read(dataControllerProvider.notifier);
      final a = await data.exportChats();
      final b = await data.exportChats();
      expect(a, isNot(b));
      expect(sink.saved.map((e) => e.$1), ['jarvis-chats-2026-12-22T09-30-15.json', 'jarvis-chats-2026-12-22T09-30-15-1.json']);
    });

    test('a failure leaves no half state and says what went wrong', () async {
      final conn = ScriptedConnection(handler: (f) => throw const ServerRequestError('HANDLER_ERROR', 'History is unavailable'));
      final c = build(conn, sink: MemoryExportSink());
      expect(await c.read(dataControllerProvider.notifier).exportChats(), isNull);
      final s = c.read(dataControllerProvider);
      expect(s.work, isNull);
      expect(s.actionError, 'History is unavailable');
    });
  });

  group('delete all chats', () {
    test('removes every chat and refreshes', () async {
      final server = DataServerFake(count: 1);
      server.sessions.addAll([sessionJson('a', 'A'), sessionJson('b', 'B'), sessionJson('c', 'C')]);
      final c = build(ScriptedConnection(handler: server.call));
      final removed = await c.read(dataControllerProvider.notifier).clearChats();
      expect(removed, 3);
      expect(server.deletedSessions, ['a', 'b', 'c']);
      expect(c.read(dataControllerProvider).notice, 'Deleted 3 chats.');
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });

    test('reports how many were gone when it stops halfway', () async {
      final server = DataServerFake(count: 1);
      server.sessions.addAll([sessionJson('a', 'A'), sessionJson('b', 'B')]);
      final conn = ScriptedConnection(handler: (f) {
        if (f['type'] == 'session_delete' && f['sessionId'] == 'b') throw const ServerRequestError('HANDLER_ERROR', 'Disk is busy.');
        return server.call(f);
      });
      final c = build(conn);
      expect(await c.read(dataControllerProvider.notifier).clearChats(), isNull);
      expect(c.read(dataControllerProvider).actionError, 'Disk is busy. 1 chats were deleted before it stopped.');
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
  });

  group('export files', () {
    test('file names are stamped in UTC and de-duplicated', () {
      expect(exportFileName(DateTime.utc(2026, 1, 2, 3, 4, 5, 678)), 'jarvis-chats-2026-01-02T03-04-05.json');
      final taken = {'a.json', 'a-1.json'};
      expect(uniqueFileName('a.json', taken.contains), 'a-2.json');
      expect(uniqueFileName('b.json', taken.contains), 'b.json');
    });

    test('the share sink keeps earlier files on disk', () async {
      final dir = await Directory.systemTemp.createTemp('jarvis-export-test');
      addTearDown(() => dir.delete(recursive: true));
      final sink = ShareExportSink(directory: () async => dir);
      final first = await sink.save('x.json', utf8.encode('one'));
      final second = await sink.save('x.json', utf8.encode('two'));
      expect(first, isNot(second));
      expect(File(first).readAsStringSync(), 'one');
      expect(File(second).readAsStringSync(), 'two');
    });
  });
}
