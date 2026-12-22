import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/briefing/briefing_controller.dart';
import 'package:jarvis/chat/proactive_controller.dart';
import 'package:jarvis/home/google_status.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/home/home_screen.dart';
import 'package:jarvis/ui/shell/app_shell.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/harness.dart';
import 'support/home_rig.dart';
import 'support/phone.dart';

Future<ProviderContainer> pumpHome(WidgetTester tester, HomeRig rig) async {
  useTallPhone(tester);
  await tester.pumpWidget(harnessApp(HomeScreen(now: () => homeNow), rig.overrides));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump(const Duration(milliseconds: 100));
  return ProviderScope.containerOf(tester.element(find.byType(HomeScreen)));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('the landing screen greets you and lists what is coming up', (tester) async {
    final rig = HomeRig();
    await pumpHome(tester, rig);
    expect(find.text('Good morning'), findsOneWidget);
    expect(find.text('Tuesday, December 22'), findsOneWidget);
    final card = find.byKey(const ValueKey('card-coming-up'));
    expect(find.descendant(of: card, matching: find.text('Dentist')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Main Street 4')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Team lunch')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Send the weekly report')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.textContaining('weekly')), findsWidgets);
    expect(find.descendant(of: card, matching: find.text('Tomorrow')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('The renewal endpoint timed out')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Failed')), findsOneWidget);
    final request = rig.conn.requests.firstWhere((r) => r['type'] == 'agenda_get');
    expect(request['horizonHours'], 48);
  });

  testWidgets('rows are ordered by time', (tester) async {
    final rig = HomeRig();
    await pumpHome(tester, rig);
    double top(String text) => tester.getTopLeft(find.descendant(of: find.byKey(const ValueKey('card-coming-up')), matching: find.text(text))).dy;
    expect(top('Renew the certificate'), lessThan(top('Dentist')));
    expect(top('Dentist'), lessThan(top('Send the weekly report')));
    expect(top('Send the weekly report'), lessThan(top('Team lunch')));
  });

  testWidgets('shows the weather', (tester) async {
    final rig = HomeRig();
    await pumpHome(tester, rig);
    final card = find.byKey(const ValueKey('card-weather'));
    expect(find.descendant(of: card, matching: find.text('4°C')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.textContaining('Light rain')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.textContaining('Feels like 1°')), findsOneWidget);
  });

  testWidgets('an old server gets an update hint for the agenda and the weather', (tester) async {
    final rig = HomeRig(
      agendaError: const ServerRequestError('UNKNOWN_TYPE', 'No handler'),
      weatherError: const ServerRequestError('UNKNOWN_TYPE', 'No handler'),
    );
    await pumpHome(tester, rig);
    expect(find.textContaining('too old to share your schedule'), findsOneWidget);
    expect(find.textContaining('too old to share the weather'), findsOneWidget);
  });

  testWidgets('a weather failure is shown quietly', (tester) async {
    final rig = HomeRig(weatherError: const ServerRequestError('HANDLER_ERROR', 'Weather is not available right now.'));
    await pumpHome(tester, rig);
    expect(find.descendant(of: find.byKey(const ValueKey('card-weather')), matching: find.text('Weather is not available right now.')), findsOneWidget);
  });

  testWidgets('messages from Jarvis show up as they arrive and open the Jarvis chat', (tester) async {
    final rig = HomeRig();
    final container = await pumpHome(tester, rig);
    final card = find.byKey(const ValueKey('card-from-jarvis'));
    expect(find.descendant(of: card, matching: find.textContaining('No new messages')), findsOneWidget);
    container.read(proactiveControllerProvider.notifier).receive([
      ProactiveEntry(id: 'p1', title: 'Backup report', firedAt: homeNow.subtract(const Duration(minutes: 20)).millisecondsSinceEpoch, status: 'ok', content: 'All 12 volumes backed up.'),
      ProactiveEntry(id: 'p2', title: 'Cert renewal', firedAt: homeNow.subtract(const Duration(hours: 3)).millisecondsSinceEpoch, status: 'failed', content: 'The endpoint timed out.'),
    ]);
    await tester.pump();
    expect(find.descendant(of: card, matching: find.text('FROM JARVIS · 2 NEW')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Backup report')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('20 min ago')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Cert renewal')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('open-jarvis-chat')));
    await tester.pump();
    expect(rig.chat.opened, ['jarvis-proactive']);
    expect(container.read(shellTabProvider), ShellTab.chat);
  });

  testWidgets('recent chats open on tap, newest first, without the Jarvis chat', (tester) async {
    final rig = HomeRig();
    final container = await pumpHome(tester, rig);
    final card = find.byKey(const ValueKey('card-recent-chats'));
    expect(find.descendant(of: card, matching: find.text('Trip to Lisbon')), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('Jarvis')), findsNothing);
    expect(find.descendant(of: card, matching: find.text('12 min ago')), findsOneWidget);
    expect(tester.getTopLeft(find.text('Trip to Lisbon')).dy, lessThan(tester.getTopLeft(find.text('Pasta recipes')).dy));
    await tester.tap(find.byKey(const ValueKey('recent-s2')));
    await tester.pump();
    expect(rig.chat.opened, ['s2']);
    expect(container.read(shellTabProvider), ShellTab.chat);
  });

  testWidgets('new chat starts one and switches to Chat', (tester) async {
    final rig = HomeRig();
    final container = await pumpHome(tester, rig);
    await tester.tap(find.byKey(const ValueKey('home-new-chat')));
    await tester.pump();
    expect(rig.chat.newChats, 1);
    expect(container.read(shellTabProvider), ShellTab.chat);
  });

  testWidgets('the status card shows connection, models, subagents, autonomy and Google', (tester) async {
    final rig = HomeRig(running: 2);
    final container = await pumpHome(tester, rig);
    Finder inCard(String key, Finder f) => find.descendant(of: find.byKey(ValueKey(key)), matching: f);
    expect(inCard('status-connection', find.text('38MS')), findsOneWidget);
    expect(inCard('status-fast', find.text('Claude Haiku')), findsOneWidget);
    expect(inCard('status-deep', find.text('Claude Sonnet')), findsOneWidget);
    expect(inCard('status-subagents', find.text('2 running')), findsOneWidget);
    expect(inCard('status-autonomy', find.text('Auto-approve')), findsOneWidget);
    expect(inCard('status-google', find.text('Not reported')), findsOneWidget);
    rig.conn.push({'type': 'google_account_status', 'connected': true});
    await tester.pump();
    expect(container.read(googleStatusProvider), true);
    expect(inCard('status-google', find.text('Connected')), findsOneWidget);
    rig.conn.push({'type': 'google_account_status', 'connected': false});
    await tester.pump();
    expect(inCard('status-google', find.text('Not connected')), findsOneWidget);
  });

  testWidgets('no subagents running says so', (tester) async {
    final rig = HomeRig();
    await pumpHome(tester, rig);
    expect(find.descendant(of: find.byKey(const ValueKey('status-subagents')), matching: find.text('None running')), findsOneWidget);
  });

  testWidgets('offline shows the banner, a retrying status and no Brief me now', (tester) async {
    final rig = HomeRig(connection: const ConnectionState(status: ConnectionStatus.disconnected));
    await pumpHome(tester, rig);
    expect(find.textContaining('You are offline'), findsOneWidget);
    expect(tester.widget<FilledButton>(find.byKey(const ValueKey('home-brief-now'))).onPressed, isNull);
    expect(find.descendant(of: find.byKey(const ValueKey('status-connection')), matching: find.text('OFFLINE')), findsOneWidget);
  });

  testWidgets('Brief me now builds a card with snooze and dismiss', (tester) async {
    final rig = HomeRig();
    final container = await pumpHome(tester, rig);
    expect(find.byKey(const ValueKey('briefing-card')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('home-brief-now')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('briefing-card')), findsOneWidget);
    expect(find.text('Good morning'), findsWidgets);
    expect(find.text('Snooze 15 min'), findsOneWidget);
    expect(find.text('Snooze 1 hour'), findsOneWidget);
    await tester.ensureVisible(find.byKey(const ValueKey('snooze-15')));
    await tester.tap(find.byKey(const ValueKey('snooze-15')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('briefing-card')), findsNothing);
    expect(container.read(briefingControllerProvider).snoozes.length, 1);
  });

  testWidgets('dismissing removes the card', (tester) async {
    final rig = HomeRig();
    await pumpHome(tester, rig);
    await tester.tap(find.byKey(const ValueKey('home-brief-now')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.ensureVisible(find.byKey(const ValueKey('briefing-dismiss')));
    await tester.tap(find.byKey(const ValueKey('briefing-dismiss')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('briefing-card')), findsNothing);
  });
}
