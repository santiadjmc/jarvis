import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/data/data_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/data/memory_screen.dart';

import 'support/harness.dart';
import 'support/phone.dart';
import 'support/scripted_connection.dart';
import 'support/data_fakes.dart';

const adminState = ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true, admin: true, latencyMs: 42);

Widget screen(ScriptedConnection conn, {MemoryExportSink? sink}) => harnessApp(
      MemoryScreen(now: DateTime.fromMillisecondsSinceEpoch(1700000000000)),
      [
        connectionControllerProvider.overrideWith(() => conn),
        chatControllerProvider.overrideWith(() => FakeChat(const ChatState())),
        if (sink != null) exportSinkProvider.overrideWithValue(sink),
      ],
    );

Future<void> scrollToEnd(WidgetTester tester) async {
  for (var i = 0; i < 3; i++) {
    await tester.drag(find.byKey(const ValueKey('memory-list')), const Offset(0, -3000));
    await tester.pump();
  }
}

Future<void> settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

void main() {
  testWidgets('shows the stats and the first page, then loads more', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake();
    final conn = ScriptedConnection(initial: adminState, handler: server.call);
    await tester.pumpWidget(screen(conn));
    await settle(tester);
    expect(find.byKey(const ValueKey('data-stats')), findsOneWidget);
    expect(find.text('45'), findsWidgets);
    expect(find.text('2.3 MB'), findsOneWidget);
    expect(find.text('Memory number 1 about topic 1'), findsOneWidget);
    expect(find.byKey(const ValueKey('memory-list')), findsOneWidget);
    await scrollToEnd(tester);
    await settle(tester);
    await scrollToEnd(tester);
    expect(find.byKey(const ValueKey('memory-load-more')), findsNothing);
    expect(find.text('Memory number 45 about topic 45'), findsOneWidget);
    expect([for (final r in conn.requests) if (r['type'] == 'memories_list') r['offset']], [0, 30]);
  });

  testWidgets('searching narrows the list and clearing brings it back', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake();
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call)));
    await settle(tester);
    await tester.enterText(find.byKey(const ValueKey('memory-search')), 'topic 7');
    await tester.pump(const Duration(milliseconds: 400));
    await settle(tester);
    expect(find.text('Memory number 7 about topic 7'), findsOneWidget);
    expect(find.text('Memory number 1 about topic 1'), findsNothing);
    await tester.enterText(find.byKey(const ValueKey('memory-search')), 'nothing like this');
    await tester.pump(const Duration(milliseconds: 400));
    await settle(tester);
    expect(find.textContaining('No memories match'), findsOneWidget);
    await tester.tap(find.byTooltip('Clear search'));
    await settle(tester);
    expect(find.text('Memory number 1 about topic 1'), findsOneWidget);
  });

  testWidgets('the pinned filter shows only pinned memories', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake();
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call)));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('memory-pinned-filter')));
    await settle(tester);
    expect(find.text('Memory number 10 about topic 10'), findsOneWidget);
    expect(find.text('Memory number 1 about topic 1'), findsNothing);
  });

  testWidgets('deleting asks first, and cancel keeps the memory', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake(count: 3);
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call)));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('memory-delete-m2')));
    await tester.pumpAndSettle();
    expect(find.text('Delete this memory?'), findsOneWidget);
    expect(find.text('Memory number 2 about topic 2'), findsNWidgets(2));
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(server.deletedMemories, isEmpty);
    expect(find.text('Memory number 2 about topic 2'), findsOneWidget);
  });

  testWidgets('confirming deletes the memory and updates the list and count', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake(count: 3);
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call)));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('memory-delete-m2')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('confirm-delete-memory')));
    await tester.pumpAndSettle();
    expect(server.deletedMemories, ['m2']);
    expect(find.text('Memory number 2 about topic 2'), findsNothing);
    expect(find.text('Memory number 3 about topic 3'), findsOneWidget);
  });

  testWidgets('without admin rights the list is read-only', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake(count: 3);
    const viewer = ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true, admin: false);
    await tester.pumpWidget(screen(ScriptedConnection(initial: viewer, handler: server.call)));
    await settle(tester);
    expect(find.text('Memory number 1 about topic 1'), findsOneWidget);
    expect(find.byKey(const ValueKey('memory-delete-m1')), findsNothing);
    expect(find.byKey(const ValueKey('admin-needed')), findsNothing);
    expect(find.textContaining('Read-only'), findsOneWidget);
    expect(find.byKey(const ValueKey('export-chats')), findsOneWidget);
  });

  testWidgets('an old server gets an update message, not an error', (tester) async {
    useTallPhone(tester);
    final conn = ScriptedConnection(initial: adminState, handler: (f) => throw const ServerRequestError('UNKNOWN_TYPE', 'No handler for message type'));
    await tester.pumpWidget(screen(conn));
    await settle(tester);
    expect(find.byKey(const ValueKey('update-server')), findsOneWidget);
    expect(find.textContaining('Update the Jarvis server'), findsOneWidget);
    expect(find.byKey(const ValueKey('memory-search')), findsNothing);
    expect(find.textContaining('Could not reach'), findsNothing);
    expect(find.byKey(const ValueKey('export-chats')), findsOneWidget);
  });

  testWidgets('a key that is refused is told it needs the admin key', (tester) async {
    useTallPhone(tester);
    final conn = ScriptedConnection(initial: adminState, handler: (f) => throw const ServerRequestError('PERMISSION_DENIED', 'no'));
    await tester.pumpWidget(screen(conn));
    await settle(tester);
    expect(find.byKey(const ValueKey('admin-needed')), findsOneWidget);
    expect(find.byKey(const ValueKey('memory-search')), findsNothing);
  });

  testWidgets('exporting saves a file and shows where', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake(count: 1);
    server.sessions.add(sessionJson('s1', 'Trip'));
    server.histories['s1'] = [historyMsg(1, 'user', 'hello')];
    final sink = MemoryExportSink();
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call), sink: sink));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('export-chats')));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    expect(sink.saved.length, 1);
    expect(find.byKey(const ValueKey('last-export')), findsOneWidget);
    expect(find.byKey(const ValueKey('action-notice')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('export-chats')));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    expect(sink.saved.length, 2);
    expect(sink.saved[0].$1, isNot(sink.saved[1].$1));
  });

  testWidgets('delete all chats needs the word DELETE typed first', (tester) async {
    useTallPhone(tester);
    final server = DataServerFake(count: 1);
    server.sessions.addAll([sessionJson('a', 'A'), sessionJson('b', 'B')]);
    await tester.pumpWidget(screen(ScriptedConnection(initial: adminState, handler: server.call)));
    await settle(tester);
    await tester.ensureVisible(find.byKey(const ValueKey('delete-all-chats')));
    await tester.tap(find.byKey(const ValueKey('delete-all-chats')));
    await tester.pumpAndSettle();
    expect(find.text('Delete every chat?'), findsOneWidget);
    TextButton confirm() => tester.widget<TextButton>(find.byKey(const ValueKey('delete-all-confirm')));
    expect(confirm().onPressed, isNull);
    await tester.enterText(find.byKey(const ValueKey('delete-all-field')), 'delete');
    await tester.pump();
    expect(confirm().onPressed, isNotNull);
    await tester.enterText(find.byKey(const ValueKey('delete-all-field')), 'del');
    await tester.pump();
    expect(confirm().onPressed, isNull);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(server.deletedSessions, isEmpty);

    await tester.tap(find.byKey(const ValueKey('delete-all-chats')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('delete-all-field')), 'DELETE');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('delete-all-confirm')));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    expect(server.deletedSessions, ['a', 'b']);
    expect(find.byKey(const ValueKey('action-notice')), findsOneWidget);
    await tester.pump(const Duration(seconds: 2));
  });
}
