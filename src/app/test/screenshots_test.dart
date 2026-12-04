// Renders reference screenshots. Only runs when SCREENSHOT_DIR is set:
//   SCREENSHOT_DIR=/tmp/shots flutter test test/screenshots_test.dart
import 'dart:io';

import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart' show ChatStatus;
import 'package:jarvis/ui/chat_screen.dart';
import 'package:jarvis/ui/setup_screen.dart';
import 'package:jarvis/ui/settings_sheet.dart';

import 'support/harness.dart';

final _dir = Platform.environment['SCREENSHOT_DIR'];

ChatState _sample() => ChatState(online: true, messages: [
      ChatMessage(id: '1', role: MessageRole.user, content: 'Summarise my day and write a quick script to rename the files in ~/Downloads.', complete: true),
      ChatMessage(
        id: '2',
        role: MessageRole.assistant,
        complete: true,
        model: 'llama3.2',
        content: 'Here you go. You have **two meetings** and one deadline:\n\n'
            '| Time | Event |\n|---|---|\n| 10:00 | Standup |\n| 15:30 | Design review |\n\n'
            '```bash\nfor f in ~/Downloads/*; do\n  mv "\$f" "\${f// /_}"\ndone\n```\n\n'
            'See the [docs](https://example.com) for details.',
        tools: const [
          ToolStep(callId: 'a', name: 'calendar.list', params: {'day': 'today'}, status: ToolStepStatus.done, result: '2 events'),
          ToolStep(callId: 'b', name: 'shell.run', params: {'cmd': 'mv ~/Downloads/a b'}, requiresApproval: true, status: ToolStepStatus.awaitingApproval),
        ],
      ),
      ChatMessage(id: '3', role: MessageRole.user, content: 'Thanks, run it.', complete: true),
      ChatMessage(id: '4', role: MessageRole.assistant, complete: false, status: ChatStatus.generating, content: 'Running the rename now'),
      ChatMessage(id: '5', role: MessageRole.error, complete: true, errorMessage: 'Provider timed out after 30s'),
    ]);

void main() {
  final tag = Platform.environment['SCREENSHOT_TAG'] ?? 'after';
  setUpAll(loadAppFonts);

  Future<void> shot(WidgetTester tester, String name, Widget home, Size size, {ChatState? chat, dynamic conn}) async {
    setSurface(tester, size);
    final key = GlobalKey();
    await tester.pumpWidget(harnessApp(
      home,
      conn == null ? fakeOverrides(chat: chat ?? _sample()) : fakeOverrides(chat: chat ?? _sample(), connection: conn),
      boundaryKey: key,
    ));
    await tester.pump(const Duration(milliseconds: 600));
    await savePng(tester, key, '$_dir/$tag-$name.png');
  }

  group('screenshots', skip: _dir == null ? 'SCREENSHOT_DIR not set' : false, () {
    testWidgets('chat phone', (t) => shot(t, 'chat-phone', const ChatScreen(), const Size(412, 880)));
    testWidgets('chat desktop', (t) => shot(t, 'chat-desktop', const ChatScreen(), const Size(1200, 800)));
    testWidgets('chat empty', (t) => shot(t, 'chat-empty', const ChatScreen(), const Size(412, 700), chat: const ChatState(online: true)));
    testWidgets('setup', (t) => shot(t, 'setup', const SetupScreen(), const Size(412, 800)));
    testWidgets('settings', (t) => shot(t, 'settings', const Scaffold(body: SettingsSheet()), const Size(412, 1000)));
  });
}
