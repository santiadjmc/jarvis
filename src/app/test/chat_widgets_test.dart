import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/chat/composer.dart';
import 'package:jarvis/ui/chat/connection_badge.dart';
import 'package:jarvis/ui/chat/markdown_view.dart';
import 'package:jarvis/ui/chat/message_bubbles.dart';
import 'package:jarvis/ui/chat/tool_card.dart';
import 'package:jarvis/ui/chat_screen.dart';
import 'package:jarvis/ui/settings_sheet.dart';
import 'package:jarvis/ui/setup_screen.dart';

import 'support/harness.dart';

Future<void> pumpScreen(WidgetTester tester, Widget home, ChatState chat,
    {ConnectionState? connection, FakeChat? fake, Size size = const Size(412, 880)}) async {
  setSurface(tester, size);
  await tester.pumpWidget(harnessApp(
    home,
    connection == null
        ? fakeOverrides(chat: chat, chatFake: fake)
        : fakeOverrides(chat: chat, connection: connection, chatFake: fake),
  ));
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  group('ToolCard', () {
    testWidgets('approval shows full params and fires callbacks', (tester) async {
      var approved = 0, denied = 0;
      await tester.pumpWidget(MaterialApp(
        home: ProviderScope(
          child: Scaffold(
            body: ToolCard(
              step: const ToolStep(
                  callId: 'c', name: 'shell.run', params: {'cmd': 'rm -rf /tmp/some/very/long/path/that/must/not/be/truncated/at/forty'},
                  requiresApproval: true, status: ToolStepStatus.awaitingApproval),
              onApprove: () => approved++,
              onDeny: () => denied++,
            ),
          ),
        ),
      ));
      expect(find.textContaining('must/not/be/truncated/at/forty'), findsOneWidget);
      expect(find.text('needs approval'), findsOneWidget);
      await tester.tap(find.text('Allow'));
      await tester.tap(find.text('Deny'));
      expect((approved, denied), (1, 1));
    });

    testWidgets('finished tool has no approval buttons', (tester) async {
      await tester.pumpWidget(const MaterialApp(
        home: ProviderScope(
          child: Scaffold(
            body: ToolCard(step: ToolStep(callId: 'c', name: 'calendar.list', params: {}, status: ToolStepStatus.done, result: 'ok')),
          ),
        ),
      ));
      expect(find.text('Allow'), findsNothing);
      expect(find.text('done'), findsOneWidget);
    });
  });

  group('markdown', () {
    testWidgets('code block renders with language and copy button', (tester) async {
      String? clip;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') clip = (call.arguments as Map)['text'] as String;
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
      await tester.pumpWidget(const MaterialApp(
        home: Scaffold(body: SingleChildScrollView(child: JarvisMarkdown(data: 'Hi\n\n```bash\necho hello\n```\n'))),
      ));
      expect(find.text('bash'), findsOneWidget);
      expect(find.text('echo hello'), findsOneWidget);
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(clip, 'echo hello');
      expect(find.text('Copied'), findsOneWidget);
      await tester.pump(const Duration(seconds: 3));
    });

    testWidgets('links go through onLink; tables render', (tester) async {
      String? opened;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: JarvisMarkdown(
              data: '[docs](https://example.com)\n\n| A | B |\n|---|---|\n| 1 | 2 |\n',
              onLink: (href) async {
                opened = href;
                return true;
              },
            ),
          ),
        ),
      ));
      expect(find.byType(Table), findsOneWidget);
      await tester.tap(find.text('docs'));
      expect(opened, 'https://example.com');
    });
  });

  group('message list', () {
    testWidgets('time divider, grouping and retry only on latest failed message', (tester) async {
      final t0 = DateTime(2026, 12, 4, 9, 0);
      final chat = ChatState(online: true, messages: [
        ChatMessage(id: '1', role: MessageRole.user, content: 'first', complete: true, createdAt: t0),
        ChatMessage(id: '2', role: MessageRole.assistant, content: 'answer', complete: true, createdAt: t0.add(const Duration(minutes: 1))),
        ChatMessage(id: '3', role: MessageRole.user, content: 'later', complete: true, createdAt: t0.add(const Duration(hours: 2))),
        ChatMessage(id: '4', role: MessageRole.error, errorMessage: 'Provider timed out', complete: true, createdAt: t0.add(const Duration(hours: 2, minutes: 1))),
      ]);
      await pumpScreen(tester, const ChatScreen(), chat);
      expect(find.textContaining('09:00'), findsWidgets);
      expect(find.byType(TimeDivider), findsNWidgets(2));
      expect(find.text('Provider timed out'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);
    });

    testWidgets('Retry resends the last user message', (tester) async {
      final fake = FakeChat(ChatState(online: true, messages: [
        ChatMessage(id: '1', role: MessageRole.user, content: 'hello', complete: true),
        ChatMessage(id: '2', role: MessageRole.error, errorMessage: 'boom', complete: true),
      ]));
      await pumpScreen(tester, const ChatScreen(), fake.initial, fake: fake);
      await tester.tap(find.text('Retry'));
      await tester.pump();
      expect(fake.retries, 1);
    });

    testWidgets('long user messages collapse behind Show more', (tester) async {
      final long = List.generate(30, (i) => 'line $i').join('\n');
      await pumpScreen(tester, const ChatScreen(),
          ChatState(online: true, messages: [ChatMessage(id: '1', role: MessageRole.user, content: long, complete: true)]));
      expect(find.text('Show more'), findsOneWidget);
      await tester.tap(find.text('Show more'));
      await tester.pump();
      expect(find.text('Show less'), findsOneWidget);
    });

    testWidgets('empty state', (tester) async {
      await pumpScreen(tester, const ChatScreen(), const ChatState(online: true));
      expect(find.text('Connected to Jarvis'), findsOneWidget);
    });

    testWidgets('jump-to-bottom appears after scrolling up and returns', (tester) async {
      final msgs = [
        for (var i = 0; i < 40; i++)
          ChatMessage(id: '$i', role: i.isEven ? MessageRole.user : MessageRole.assistant, content: 'message $i', complete: true),
      ];
      await pumpScreen(tester, const ChatScreen(), ChatState(online: true, messages: msgs));
      expect(find.byKey(const ValueKey('jump-to-bottom')), findsNothing);
      await tester.pump(const Duration(milliseconds: 100));
      await tester.drag(find.byType(ListView), const Offset(0, 1000));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(const ValueKey('jump-to-bottom')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('jump-to-bottom')));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.byKey(const ValueKey('jump-to-bottom')), findsNothing);
    });
  });

  group('markdown segments', () {
    test('splits fences, keeps language, handles unclosed fence', () {
      final segs = splitMarkdownSegments('intro\n\n```dart\nvar a = 1;\n```\nafter\n~~~\nopen');
      expect(segs.map((s) => s.isCode), [false, true, false, true]);
      expect(segs[1].language, 'dart');
      expect(segs[1].text, 'var a = 1;');
      expect(segs[3].text, 'open');
    });

    test('plain text is one segment', () {
      expect(splitMarkdownSegments('just `inline` text').length, 1);
      expect(splitMarkdownSegments('').length, 0);
    });
  });

  group('connection', () {
    test('presentation covers every status', () {
      ConnectionState c(ConnectionStatus s, {int? ms}) => ConnectionState(status: s, latencyMs: ms);
      expect(connectionPresentation(c(ConnectionStatus.connected, ms: 80)).label, '80MS');
      expect(connectionPresentation(c(ConnectionStatus.connected)).label, 'ONLINE');
      expect(connectionPresentation(c(ConnectionStatus.connecting)).label, 'CONNECTING');
      expect(connectionPresentation(c(ConnectionStatus.retrying)).label, 'RECONNECTING');
      expect(connectionPresentation(c(ConnectionStatus.disconnected)).label, 'OFFLINE');
    });

    testWidgets('offline banner with reconnect', (tester) async {
      await pumpScreen(tester, const ChatScreen(), const ChatState(),
          connection: const ConnectionState(status: ConnectionStatus.disconnected, hasConnectedOnce: true));
      expect(find.text('OFFLINE'), findsOneWidget);
      expect(find.textContaining('You are offline'), findsOneWidget);
      expect(find.text('Reconnect'), findsOneWidget);
    });
  });

  group('composer', () {
    testWidgets('Enter sends, Shift+Enter does not', (tester) async {
      final fake = FakeChat(const ChatState(online: true));
      await pumpScreen(tester, const Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer())), fake.initial, fake: fake);
      await tester.enterText(find.byType(TextField), 'hi there');
      await tester.pump();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pump();
      expect(fake.sent, isEmpty);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(fake.sent, ['hi there']);
    });

    testWidgets('send button is disabled while offline', (tester) async {
      await pumpScreen(tester, const Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer())),
          const ChatState(online: false));
      await tester.enterText(find.byType(TextField), 'hi');
      await tester.pump();
      final button = tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward));
      expect(button.onPressed, isNull);
      expect(find.text('Offline — reconnecting…'), findsOneWidget);
    });
  });

  group('setup & settings', () {
    testWidgets('setup shows inline validation for a bad server', (tester) async {
      await pumpScreen(tester, const SetupScreen(), const ChatState(),
          connection: const ConnectionState(status: ConnectionStatus.disconnected));
      await tester.enterText(find.widgetWithText(TextField, 'Server'), 'ftp://x');
      await tester.tap(find.text('Connect'));
      await tester.pump();
      expect(find.textContaining('Unsupported scheme'), findsOneWidget);
    });

    testWidgets('settings are grouped and reserve a Models section', (tester) async {
      await pumpScreen(tester, const Scaffold(body: SettingsSheet()), const ChatState(online: true), size: const Size(412, 1400));
      for (final t in ['CONNECTION', 'MODELS', 'VOICE', 'SAFETY', 'INTEGRATIONS', 'SESSION']) {
        expect(find.text(t), findsOneWidget, reason: t);
      }
      expect(find.byKey(const ValueKey('settings-models')), findsOneWidget);
    });
  });

  group('persistence', () {
    test('createdAt round-trips and defaults for old history', () {
      final m = ChatMessage(id: 'x', role: MessageRole.user, content: 'a', createdAt: DateTime.utc(2026, 1, 2, 3));
      expect(ChatMessage.fromJson(m.toJson()).createdAt.toUtc(), DateTime.utc(2026, 1, 2, 3));
      final old = ChatMessage.fromJson({'id': 'y', 'role': 'user', 'content': 'b'});
      expect(old.createdAt, isA<DateTime>());
    });
  });
}
