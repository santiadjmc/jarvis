
import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart' hide ChatMessage;
import 'package:jarvis/chat/chat_controller.dart' as app show ChatMessage;
import 'package:jarvis/chat/proactive_controller.dart';
import 'package:jarvis/chat/sessions_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/history/history_drawer.dart';

import 'support/harness.dart';
import 'support/scripted_connection.dart';

ProviderContainer containerFor(ScriptedConnection conn) {
  final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
  addTearDown(c.dispose);
  return c;
}

Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

ServerMessage Function(Map<String, dynamic>) sessionsServer(
  List<Map<String, dynamic>> all, {
  Map<String, List<Map<String, dynamic>>> histories = const {},
  int page = 2,
}) {
  return (f) {
    final id = f['id'] as String;
    switch (f['type']) {
      case 'sessions_list':
        final query = (f['query'] as String? ?? '').toLowerCase();
        final matching = [for (final s in all) if (query.isEmpty || '${s['title']} ${s['preview']}'.toLowerCase().contains(query)) s];
        final start = f['before'] == null ? 0 : int.parse(f['before'] as String);
        final slice = matching.skip(start).take(page).toList();
        final hasMore = start + page < matching.length;
        return parseFrame(sessionsReply(id, slice, next: hasMore ? '${start + page}' : null));
      case 'history_get':
        final sid = f['sessionId'] as String;
        final all = histories[sid];
        if (all == null) throw const ServerRequestError('CONVERSATION_NOT_FOUND', 'No such conversation');
        final end = f['before'] == null ? all.length : int.parse(f['before'] as String);
        final limit = f['limit'] as int? ?? 40;
        final start = (end - limit).clamp(0, end);
        return parseFrame(historyReply(id, sid, all.sublist(start, end), next: start > 0 ? '$start' : null, model: sid == 's1' ? 'claude/sonnet' : null));
      case 'session_rename':
        return parseFrame({'type': 'session_rename_result', 'id': 'x', 'requestId': id, 'sessionId': f['sessionId'], 'title': f['title']});
      case 'session_delete':
        return parseFrame({'type': 'session_delete_result', 'id': 'x', 'requestId': id, 'sessionId': f['sessionId'], 'deleted': true});
    }
    throw StateError('unhandled ${f['type']}');
  };
}

void main() {
  group('protocol', () {
    test('sessions, history and live frames parse', () {
      final list = parseFrame(sessionsReply('q', [sessionJson('a', 'Trip planning', preview: 'Lisbon?')], next: 'c1')) as SessionsListResponse;
      expect(list.sessions.single.title, 'Trip planning');
      expect(list.nextCursor, 'c1');
      final history = parseFrame(historyReply('q', 'a', [
        historyMsg(1, 'user', 'hi', extra: {'images': [{'ref': 'ref1', 'name': 'cat.png', 'mime': 'image/png'}]}),
        historyMsg(2, 'user', 'old', extra: {'imageRef': 'legacy'}),
      ], model: 'm')) as HistoryResponse;
      expect(history.messages.first.images.single.name, 'cat.png');
      expect(history.messages.last.images.single.ref, 'legacy');
      expect(history.model, 'm');
      expect(parseFrame({'type': 'session_updated', 'id': 'u', 'sessionId': 'a', 'title': 'T', 'updatedAt': 5, 'messageCount': 3}), isA<SessionUpdatedMessage>());
      expect(parseFrame({'type': 'session_deleted', 'id': 'u', 'sessionId': 'a'}), isA<SessionDeletedMessage>());
      final proactive = parseFrame({
        'type': 'proactive_message',
        'id': 'p',
        'message': {'id': 'e1', 'title': 'Morning brief', 'firedAt': 1, 'status': 'failed', 'content': 'x'},
      }) as ProactiveMessage;
      expect(proactive.message.failed, true);
    });

    test('requests carry only the optional fields that are set', () {
      expect(SessionRequests.list('i'), {'type': 'sessions_list', 'id': 'i'});
      expect(SessionRequests.list('i', before: 'c', limit: 30, query: ' foo '), {'type': 'sessions_list', 'id': 'i', 'before': 'c', 'limit': 30, 'query': 'foo'});
      expect(SessionRequests.history('i', 's', limit: 40), {'type': 'history_get', 'id': 'i', 'sessionId': 's', 'limit': 40});
      expect(SessionRequests.delete('i', 's')['type'], 'session_delete');
      expect(SessionRequests.proactiveAck('i', ['a'])['ids'], ['a']);
    });

    test('chat frames include attachments only when present', () {
      const plain = ChatMessage(id: 'a', content: 'hi', timestamp: 1);
      expect(plain.toJson().containsKey('attachments'), false);
      const withFile = ChatMessage(id: 'a', content: '', timestamp: 1, attachments: [AttachmentRef(name: 'a.png', mime: 'image/png', ref: 'r1')]);
      expect(withFile.toJson()['attachments'], [
        {'name': 'a.png', 'mime': 'image/png', 'ref': 'r1'},
      ]);
    });
  });

  group('history mapping', () {
    test('groups assistant turns, tool calls and results, and splits text attachments out of user messages', () {
      final messages = historyToMessages([
        const HistoryMessage(seq: 1, role: 'user', content: 'look\n<attachment name="notes.txt">\nhello world\n</attachment>', createdAt: 1000, images: [HistoryImage(ref: 'img1', name: 'cat.png', mime: 'image/png')]),
        const HistoryMessage(seq: 2, role: 'assistant', content: 'Let me check', createdAt: 2000, model: 'm', toolCalls: [HistoryToolCall(id: 'c1', name: 'web.search', arguments: {'q': 'cat'})]),
        const HistoryMessage(seq: 3, role: 'tool', content: 'found it', createdAt: 3000, toolName: 'web.search', toolCallId: 'c1'),
        const HistoryMessage(seq: 4, role: 'assistant', content: 'It is a cat.', createdAt: 4000, model: 'm'),
        const HistoryMessage(seq: 5, role: 'user', content: 'thanks', createdAt: 5000),
      ]);
      expect(messages.map((m) => m.role), [MessageRole.user, MessageRole.assistant, MessageRole.user]);
      final user = messages.first;
      expect(user.content, 'look');
      expect(user.attachments.map((a) => a.name), ['cat.png', 'notes.txt']);
      expect(user.attachments.first.isImage, true);
      expect(user.attachments.last.inlineText, 'hello world');
      final reply = messages[1];
      expect(reply.content, 'Let me check\n\nIt is a cat.');
      expect(reply.tools.single.result, 'found it');
      expect(reply.tools.single.status, ToolStepStatus.done);
      expect(reply.complete, true);
      expect(messages.every((m) => m.restored), true);
    });

    test('image-only user messages survive and empty assistant rows are dropped', () {
      final messages = historyToMessages([
        const HistoryMessage(seq: 1, role: 'user', content: '', createdAt: 1, images: [HistoryImage(ref: 'r', name: 'a.jpg', mime: 'image/jpeg')]),
        const HistoryMessage(seq: 2, role: 'assistant', content: '  ', createdAt: 2),
      ]);
      expect(messages.length, 1);
      expect(messages.single.content, '');
      expect(messages.single.attachments.length, 1);
    });

    test('older pages merge into the boundary assistant turn without duplicating tool cards', () {
      final newer = historyToMessages([
        const HistoryMessage(seq: 3, role: 'tool', content: 'result', createdAt: 3, toolName: 'web.search', toolCallId: 'c1'),
        const HistoryMessage(seq: 4, role: 'assistant', content: 'done', createdAt: 4),
      ]);
      final older = historyToMessages([
        const HistoryMessage(seq: 1, role: 'user', content: 'q', createdAt: 1),
        const HistoryMessage(seq: 2, role: 'assistant', content: 'checking', createdAt: 2, toolCalls: [HistoryToolCall(id: 'c1', name: 'web.search', arguments: {'q': 'x'})]),
      ]);
      final merged = mergeOlderMessages(older, newer);
      expect(merged.length, 2);
      final reply = merged.last;
      expect(reply.content, 'checking\n\ndone');
      expect(reply.tools.length, 1);
      expect(reply.tools.single.params, {'q': 'x'});
      expect(reply.tools.single.result, 'result');
    });

    test('the live tail replaces the persisted copy of the same turn', () {
      final history = historyToMessages([
        const HistoryMessage(seq: 1, role: 'user', content: 'earlier', createdAt: 1),
        const HistoryMessage(seq: 2, role: 'assistant', content: 'ok', createdAt: 2),
        const HistoryMessage(seq: 3, role: 'user', content: 'now', createdAt: 3),
        const HistoryMessage(seq: 4, role: 'assistant', content: 'partial', createdAt: 4, toolCalls: [HistoryToolCall(id: 'c', name: 't')]),
      ]);
      final live = [
        app.ChatMessage(id: 'u', role: MessageRole.user, content: 'now', complete: true),
        app.ChatMessage(id: 'req', role: MessageRole.assistant, content: 'streaming'),
      ];
      expect(liveTail([...history, ...live]).map((m) => m.id), ['u', 'req']);
      final merged = mergeTailMessages(history, liveTail(live));
      expect(merged.map((m) => m.content), ['earlier', 'ok', 'now', 'streaming']);
      expect(liveTail(history), isEmpty);
    });
  });

  group('SessionsController', () {
    final all = [
      sessionJson('s1', 'Trip to Lisbon', updatedAt: 5000, preview: 'flights'),
      sessionJson('s2', 'Tax questions', updatedAt: 4000),
      sessionJson('s3', 'Recipe ideas', updatedAt: 3000),
      sessionJson(proactiveSessionId, 'Jarvis', updatedAt: 2000),
    ];

    test('loads the first page, pages on demand and sorts by recency', () async {
      final conn = ScriptedConnection(handler: sessionsServer(all));
      final c = containerFor(conn);
      final sessions = c.read(sessionsControllerProvider.notifier);
      await settle();
      await sessions.reload();
      var s = c.read(sessionsControllerProvider);
      expect(s.items.map((e) => e.sessionId), ['s1', 's2']);
      expect(s.nextCursor, '2');
      expect(conn.requests.first['limit'], sessionsPageSize);
      await sessions.loadMore();
      s = c.read(sessionsControllerProvider);
      expect(s.items.map((e) => e.sessionId), ['s1', 's2', 's3', proactiveSessionId]);
      expect(s.nextCursor, isNull);
      expect(s.proactive?.title, 'Jarvis');
      expect(s.regular.map((e) => e.sessionId), ['s1', 's2', 's3']);
      expect(conn.requests.last['before'], '2');
    });

    test('search sends the query and resets paging', () async {
      final conn = ScriptedConnection(handler: sessionsServer(all));
      final c = containerFor(conn);
      final sessions = c.read(sessionsControllerProvider.notifier);
      await settle();
      await sessions.reload();
      await sessions.setQuery('tax');
      expect(conn.requests.last['query'], 'tax');
      expect(conn.requests.last.containsKey('before'), false);
      expect(c.read(sessionsControllerProvider).items.map((e) => e.sessionId), ['s2']);
      await sessions.setQuery('');
      expect(c.read(sessionsControllerProvider).items.length, 2);
    });

    test('rename updates the title; a server refusal is returned and the title is kept', () async {
      var refuse = false;
      final server = sessionsServer(all);
      final conn = ScriptedConnection(handler: (f) {
        if (f['type'] == 'session_rename' && refuse) throw const ServerRequestError('PERMISSION_DENIED', 'Not allowed');
        return server(f);
      });
      final c = containerFor(conn);
      final sessions = c.read(sessionsControllerProvider.notifier);
      await settle();
      await sessions.reload();
      expect(await sessions.rename('s1', '  Lisbon trip  '), isNull);
      expect(conn.requests.last['title'], 'Lisbon trip');
      expect(c.read(sessionsControllerProvider).items.first.title, 'Lisbon trip');
      refuse = true;
      expect(await sessions.rename('s1', 'Other'), 'Not allowed');
      expect(c.read(sessionsControllerProvider).items.first.title, 'Lisbon trip');
      expect(await sessions.rename('s1', '   '), isNotNull);
      expect(c.read(sessionsControllerProvider).busy, isEmpty);
    });

    test('delete removes the row and starts a new chat when it was the open one', () async {
      final conn = ScriptedConnection(handler: sessionsServer(all, histories: {'s1': []}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      final sessions = c.read(sessionsControllerProvider.notifier);
      await settle();
      await sessions.reload();
      await chat.openSession('s1');
      expect(c.read(chatControllerProvider).sessionId, 's1');
      expect(await sessions.remove('s1'), isNull);
      expect(c.read(sessionsControllerProvider).items.any((s) => s.sessionId == 's1'), false);
      expect(c.read(chatControllerProvider).sessionId, isNot('s1'));
      expect(conn.requests.last['type'], 'session_delete');
    });

    test('live updates from other devices: new, renamed and deleted chats', () async {
      final conn = ScriptedConnection(handler: sessionsServer(all));
      final c = containerFor(conn);
      c.read(chatControllerProvider);
      final sessions = c.read(sessionsControllerProvider.notifier);
      await settle();
      await sessions.reload();
      conn.push({'type': 'session_updated', 'id': 'u1', 'sessionId': 'new', 'title': 'Fresh chat', 'updatedAt': 9000, 'messageCount': 2});
      await settle();
      expect(c.read(sessionsControllerProvider).items.first.sessionId, 'new');
      conn.push({'type': 'session_updated', 'id': 'u2', 'sessionId': 's2', 'title': 'Taxes 2026', 'updatedAt': 9500, 'messageCount': 4});
      await settle();
      var items = c.read(sessionsControllerProvider).items;
      expect(items.first.sessionId, 's2');
      expect(items.first.title, 'Taxes 2026');
      conn.push({'type': 'session_deleted', 'id': 'd1', 'sessionId': 's2'});
      await settle();
      items = c.read(sessionsControllerProvider).items;
      expect(items.any((s) => s.sessionId == 's2'), false);
      await sessions.setQuery('lisbon');
      conn.push({'type': 'session_updated', 'id': 'u3', 'sessionId': 'unrelated', 'title': 'Not matching', 'updatedAt': 9900, 'messageCount': 1});
      await settle();
      expect(c.read(sessionsControllerProvider).items.any((s) => s.sessionId == 'unrelated'), false);
    });

    test('a reconnect reloads the list', () async {
      final conn = ScriptedConnection(handler: sessionsServer(all));
      final c = containerFor(conn);
      c.read(sessionsControllerProvider);
      await settle();
      final before = conn.requests.where((r) => r['type'] == 'sessions_list').length;
      conn.emit(const ConnectionState(status: ConnectionStatus.retrying, hasConnectedOnce: true));
      await settle();
      conn.emit(const ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true));
      await settle();
      expect(conn.requests.where((r) => r['type'] == 'sessions_list').length, before + 1);
    });

    test('a failing list surfaces the error', () async {
      final conn = ScriptedConnection(handler: (f) => throw const ServerRequestError('HANDLER_ERROR', 'database is locked'));
      final c = containerFor(conn);
      c.read(sessionsControllerProvider);
      await settle();
      await c.read(sessionsControllerProvider.notifier).reload();
      final s = c.read(sessionsControllerProvider);
      expect(s.error, 'database is locked');
      expect(s.loaded, true);
      expect(s.loading, false);
    });
  });

  group('ChatController history', () {
    List<Map<String, dynamic>> conversation(int pairs) => [
          for (var i = 0; i < pairs; i++) ...[
            historyMsg(i * 2 + 1, 'user', 'question ${i + 1}'),
            historyMsg(i * 2 + 2, 'assistant', 'answer ${i + 1}', extra: {'model': 'm'}),
          ],
        ];

    test('opening a chat loads the latest page, adopts the chat model and pages back on demand', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {'s1': conversation(30)}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.openSession('s1');
      var s = c.read(chatControllerProvider);
      expect(s.sessionId, 's1');
      expect(s.model, 'claude/sonnet');
      expect(s.messages.length, historyPageSize);
      expect(s.messages.last.content, 'answer 30');
      expect(s.hasOlder, true);
      expect(s.historyLoaded, true);
      final history = conn.requests.where((r) => r['type'] == 'history_get').toList();
      expect(history.last['sessionId'], 's1');
      expect(history.last['limit'], historyPageSize);
      await chat.loadOlder();
      s = c.read(chatControllerProvider);
      expect(s.messages.length, 60);
      expect(s.messages.first.content, 'question 1');
      expect(s.hasOlder, false);
      expect(conn.requests.last['before'], isNotNull);
      await chat.loadOlder();
      expect(conn.requests.where((r) => r['type'] == 'history_get').length, history.length + 1);
    });

    test('switching chats clears the old messages and the per-chat model; new chat starts empty and loaded', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {'s1': conversation(1), 's2': conversation(2)}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.openSession('s1');
      expect(c.read(chatControllerProvider).model, 'claude/sonnet');
      await chat.openSession('s2');
      var s = c.read(chatControllerProvider);
      expect(s.messages.length, 4);
      expect(s.model, isNull);
      chat.newChat();
      s = c.read(chatControllerProvider);
      expect(s.messages, isEmpty);
      expect(s.historyLoaded, true);
      expect(s.sessionId, isNot(anyOf('s1', 's2')));
    });

    test('a chat that does not exist on the server opens empty without an error', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const []));
      final c = containerFor(conn);
      await c.read(chatControllerProvider.notifier).openSession('ghost');
      final s = c.read(chatControllerProvider);
      expect(s.historyError, isNull);
      expect(s.historyLoaded, true);
      expect(s.messages, isEmpty);
    });

    test('a failed history load is reported and can be retried', () async {
      var fail = true;
      final server = sessionsServer(const [], histories: {'s1': conversation(1)});
      final conn = ScriptedConnection(handler: (f) {
        if (fail) throw const ServerRequestError('HANDLER_ERROR', 'boom');
        return server(f);
      });
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.openSession('s1');
      expect(c.read(chatControllerProvider).historyError, 'boom');
      fail = false;
      await chat.syncHistory();
      expect(c.read(chatControllerProvider).historyError, isNull);
      expect(c.read(chatControllerProvider).messages.length, 2);
    });

    test('opening a chat while Jarvis is answering stops the reply and ignores its late frames', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {'s1': conversation(1)}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.send('hello');
      final requestId = conn.chats.single['id'] as String;
      await chat.openSession('s1');
      expect(conn.sent.any((f) => f['type'] == 'cancel' && f['requestId'] == requestId), true);
      conn.push({'type': 'token', 'id': 't', 'content': 'late', 'requestId': requestId});
      conn.push({'type': 'stream_end', 'id': 'e', 'requestId': requestId, 'fullResponse': 'late', 'model': 'm'});
      await settle();
      final contents = c.read(chatControllerProvider).messages.map((m) => m.content);
      expect(contents, ['question 1', 'answer 1']);
    });

    test('a chat deleted on another device sends the open chat back to a fresh one', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {'s1': conversation(1)}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.openSession('s1');
      conn.push({'type': 'session_deleted', 'id': 'd', 'sessionId': 'other'});
      await settle();
      expect(c.read(chatControllerProvider).sessionId, 's1');
      conn.push({'type': 'session_deleted', 'id': 'd', 'sessionId': 's1'});
      await settle();
      expect(c.read(chatControllerProvider).sessionId, isNot('s1'));
      expect(c.read(chatControllerProvider).messages, isEmpty);
    });

    test('the live reply survives the history sync after a reconnect', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.send('hello');
      final requestId = conn.chats.single['id'] as String;
      conn.push({'type': 'token', 'id': 't', 'content': 'Hi th', 'requestId': requestId});
      await settle();
      await chat.syncHistory();
      final messages = c.read(chatControllerProvider).messages;
      expect(messages.map((m) => m.content), ['hello', 'Hi th']);
    });
  });

  group('Jarvis chat and unread', () {
    ProactiveEntry entry(String id) => ProactiveEntry(id: id, title: 'Brief', firedAt: 1, status: 'ok', content: 'text');

    test('pending and live entries count once; acknowledging sends the ids and clears the badge', () async {
      final conn = ScriptedConnection();
      final c = containerFor(conn);
      c.read(proactiveControllerProvider);
      conn.push({
        'type': 'proactive_pending',
        'id': 'p',
        'messages': [
          {'id': 'e1', 'title': 'Brief', 'firedAt': 1, 'status': 'ok', 'content': 'a'},
          {'id': 'e2', 'title': 'Brief', 'firedAt': 2, 'status': 'failed', 'content': 'b'},
        ],
      });
      conn.push({'type': 'proactive_message', 'id': 'p2', 'message': {'id': 'e2', 'title': 'Brief', 'firedAt': 2, 'status': 'failed', 'content': 'b'}});
      conn.push({'type': 'proactive_message', 'id': 'p3', 'message': {'id': 'e3', 'title': 'Brief', 'firedAt': 3, 'status': 'ok', 'content': 'c'}});
      await settle();
      expect(c.read(proactiveControllerProvider).unreadCount, 3);
      expect(conn.sent.where((f) => f['type'] == 'proactive_ack'), isEmpty);
      expect(c.read(proactiveControllerProvider.notifier).reportSeen(), 3);
      expect(conn.sent.single['ids'], ['e1', 'e2', 'e3']);
      expect(c.read(proactiveControllerProvider).unreadCount, 0);
      c.read(proactiveControllerProvider.notifier).receive([entry('e1'), entry('e4')]);
      expect(c.read(proactiveControllerProvider).unread.map((e) => e.id), ['e4']);
    });

    test('scheduled-task frames only appear in the Jarvis chat', () async {
      final conn = ScriptedConnection(handler: sessionsServer(const [], histories: {proactiveSessionId: []}));
      final c = containerFor(conn);
      final chat = c.read(chatControllerProvider.notifier);
      conn.push({'type': 'token', 'id': 't', 'content': 'brief', 'requestId': 'job1', 'proactive': true});
      conn.push({'type': 'stream_end', 'id': 'e', 'requestId': 'job1', 'fullResponse': 'brief', 'model': 'm', 'proactive': true});
      await settle();
      expect(c.read(chatControllerProvider).messages, isEmpty);
      await chat.openSession(proactiveSessionId);
      expect(c.read(chatControllerProvider).isProactiveChat, true);
      conn.push({'type': 'token', 'id': 't2', 'content': 'brief 2', 'requestId': 'job2', 'proactive': true});
      conn.push({'type': 'stream_end', 'id': 'e2', 'requestId': 'job2', 'fullResponse': 'brief 2', 'model': 'm', 'proactive': true});
      await settle();
      final messages = c.read(chatControllerProvider).messages;
      expect(messages.single.content, 'brief 2');
      expect(messages.single.proactive, true);
    });
  });

  group('HistoryDrawer', () {
    final all = [
      sessionJson('s1', 'Trip to Lisbon', updatedAt: DateTime(2026, 12, 22, 9).millisecondsSinceEpoch, preview: 'Which flights are cheapest?'),
      sessionJson('s2', 'Tax questions', updatedAt: DateTime(2026, 12, 21, 18).millisecondsSinceEpoch, preview: 'Deadline for filing'),
      sessionJson('s3', 'Recipe ideas', updatedAt: DateTime(2026, 12, 10, 12).millisecondsSinceEpoch),
      sessionJson(proactiveSessionId, 'Jarvis', updatedAt: DateTime(2026, 12, 22, 7).millisecondsSinceEpoch, preview: 'Morning brief ready'),
    ];

    Future<ScriptedConnection> pumpDrawer(WidgetTester tester, {int page = 2, Map<String, List<Map<String, dynamic>>>? histories}) async {
      setSurface(tester, const Size(412, 880));
      final conn = ScriptedConnection(handler: sessionsServer(all, page: page, histories: histories ?? {'s1': [], 's2': []}));
      await tester.pumpWidget(harnessApp(
        Scaffold(
          appBar: AppBar(),
          drawer: HistoryDrawer(now: DateTime(2026, 12, 22, 12)),
          body: const SizedBox(),
        ),
        [connectionControllerProvider.overrideWith(() => conn)],
      ));
      final state = tester.state<ScaffoldState>(find.byType(Scaffold).first);
      state.openDrawer();
      await tester.pumpAndSettle();
      return conn;
    }

    testWidgets('lists chats with the Jarvis chat pinned first, and pages as you scroll', (tester) async {
      final conn = await pumpDrawer(tester, page: 1);
      expect(find.byKey(const ValueKey('session-jarvis')), findsOneWidget);
      expect(find.text('Trip to Lisbon'), findsOneWidget);
      expect(conn.requests.where((r) => r['type'] == 'sessions_list').length, greaterThanOrEqualTo(2));
      await tester.pumpAndSettle();
      expect(find.text('Tax questions'), findsOneWidget);
      final jarvis = tester.getTopLeft(find.byKey(const ValueKey('session-jarvis'))).dy;
      final trip = tester.getTopLeft(find.byKey(const ValueKey('session-s1'))).dy;
      expect(jarvis, lessThan(trip));
    });

    testWidgets('search sends the query after a pause and shows an empty state', (tester) async {
      final conn = await pumpDrawer(tester);
      await tester.enterText(find.byKey(const ValueKey('history-search')), 'tax');
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pumpAndSettle();
      expect(conn.requests.last['query'], 'tax');
      expect(find.text('Tax questions'), findsOneWidget);
      expect(find.text('Trip to Lisbon'), findsNothing);
      expect(find.byKey(const ValueKey('session-jarvis')), findsNothing);
      await tester.enterText(find.byKey(const ValueKey('history-search')), 'zzz');
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('history-empty')), findsOneWidget);
    });

    testWidgets('rename from the options menu', (tester) async {
      final conn = await pumpDrawer(tester);
      await tester.tap(find.byKey(const ValueKey('actions-s1')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('action-rename')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('rename-field')), 'Portugal 2027');
      await tester.tap(find.byKey(const ValueKey('rename-confirm')));
      await tester.pumpAndSettle();
      final rename = conn.requests.lastWhere((r) => r['type'] == 'session_rename');
      expect(rename['sessionId'], 's1');
      expect(rename['title'], 'Portugal 2027');
      expect(find.text('Portugal 2027'), findsOneWidget);
    });

    testWidgets('delete asks for confirmation first and cancelling keeps the chat', (tester) async {
      final conn = await pumpDrawer(tester);
      await tester.tap(find.byKey(const ValueKey('actions-s2')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('action-delete')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('delete-dialog')), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(conn.requests.where((r) => r['type'] == 'session_delete'), isEmpty);
      expect(find.text('Tax questions'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('actions-s2')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('action-delete')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('delete-confirm')));
      await tester.pumpAndSettle();
      expect(conn.requests.lastWhere((r) => r['type'] == 'session_delete')['sessionId'], 's2');
      expect(find.text('Tax questions'), findsNothing);
    });

    testWidgets('tapping a chat opens it and closes the drawer; new chat starts a fresh one', (tester) async {
      final conn = await pumpDrawer(tester);
      final container = ProviderScope.containerOf(tester.element(find.byKey(const ValueKey('history-drawer'))));
      await tester.tap(find.byKey(const ValueKey('session-s2')));
      await tester.pumpAndSettle();
      expect(container.read(chatControllerProvider).sessionId, 's2');
      expect(conn.requests.any((r) => r['type'] == 'history_get' && r['sessionId'] == 's2'), true);
      expect(find.byKey(const ValueKey('history-drawer')), findsNothing);
      tester.state<ScaffoldState>(find.byType(Scaffold).first).openDrawer();
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('new-chat')));
      await tester.pumpAndSettle();
      expect(container.read(chatControllerProvider).sessionId, isNot('s2'));
      expect(container.read(chatControllerProvider).messages, isEmpty);
      await tester.pump(const Duration(seconds: 1));
    });

    testWidgets('the Jarvis chat shows its unread count and drops it once acknowledged', (tester) async {
      final conn = await pumpDrawer(tester, page: 10);
      final container = ProviderScope.containerOf(tester.element(find.byKey(const ValueKey('history-drawer'))));
      expect(find.byKey(const ValueKey('unread-badge')), findsNothing);
      conn.push({
        'type': 'proactive_pending',
        'id': 'p',
        'messages': [
          {'id': 'e1', 'title': 'Brief', 'firedAt': 1, 'status': 'ok', 'content': 'a'},
          {'id': 'e2', 'title': 'Brief', 'firedAt': 2, 'status': 'ok', 'content': 'b'},
        ],
      });
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byKey(const ValueKey('unread-badge')), matching: find.text('2')), findsOneWidget);
      expect(find.textContaining('Morning brief ready', findRichText: true), findsOneWidget);
      container.read(proactiveControllerProvider.notifier).reportSeen();
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('unread-badge')), findsNothing);
    });
  });
}
